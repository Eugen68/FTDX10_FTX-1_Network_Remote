/* SPDX-License-Identifier: GPL-3.0-only */
// Adapted from main/tci.c of ESP32-YaesuRemoteBridge (Fun4Hams/FTDX10_FTX-1_Network_Remote, GPL-3.0)
#include "tci.h"

#include <errno.h>
#include <inttypes.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "app_config.h"
#include "cat.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"
#include "rx_hub.h"
#include "tci_proto.h"
#include "tx.h"
#include "tx_voice.h"

/*
 * Everything runs on the TCI server's own httpd task (its stack in PSRAM): the client's commands in the WebSocket
 * handler, and a 30 ms tick (queued there by an esp_timer) that greets new clients, sends what changed on the
 * radio, the S meter and the audio blocks. One task writes to the sockets, so no frames interleave. It never waits
 * to send: what a slow client's socket does not take stays in that client's slot (out) and goes on the next ticks,
 * so it costs only that client's audio. The radio state is the CAT client's snapshot: TCI adds no CAT polling, and
 * every set goes through cat.c's allow-list.
 *
 * Transmit (serial menu x -> TX, off by default; the owner's decision of 2027-01-02) only with an allowed IPv4 set
 * (never "any"), not read-only, remote TX on and the TX password set. One client at a time keys through tx.c, as
 * the web TX panel does, so the TX time limit, the SWR stop, the heartbeat, the RX confirmation and one
 * transmitting source at a time all apply. TRX:0,true,tci takes the client's TX audio (TX_CHRONO asks for it, every
 * block keeps the heartbeat); TRX:0,true (PTT only) and TUNE (a tone) are kept alive by WebSocket PONGs and the
 * client's messages. TX ends (TX0) when the client says so, disconnects, a send to it fails, or it goes quiet.
 */

static const char *TAG = "tci";

#define TCI_CTRL_PORT     (ESP_HTTPD_DEF_CTRL_PORT + 3)   // + 0 the port 80 redirect, + 1 HTTPS, + 2 ACC Scope
#define TCI_TICK_MS       30                               // the spec's server sends changes on a 30 ms tick
#define TCI_TEXT_MAX      2048                             // one text message from a client
#define TCI_IN_FRAMES     960                              // radio frames read from the ring at a time (20 ms)
#define TCI_PEND_MAX      (TCI_SAMPLES_MAX + 2 * TCI_IN_FRAMES)
// A Wi-Fi link stalls for up to ~1.5 s now and then (a TCP retransmission); the audio waits in the ring and goes
// out late but whole, which WSJT-X / JTDX place by arrival and decode. Only a client further behind skips.
#define TCI_LAG_MAX_MS    2500                             // a client this far behind skips ...
#define TCI_LAG_KEEP_MS   300                              // ... to the newest audio
#define TCI_WS_HEAD_MAX   4                                // the server's WebSocket header: payloads below 64 KB
#define TCI_OUT_MAX       (TCI_WS_HEAD_MAX + TCI_HEADER_BYTES + TCI_SAMPLES_MAX * 4 + 4096)  // a block + texts
#define TCI_STUCK_US      (5 * 1000 * 1000)                // the socket takes nothing for this long: closed
#define TCI_PROGRAM       "FTDX10_FTX-1_Network_Remote"
#define TCI_MIN_DRAM_FREE (12 * 1024)                      // internal RAM below this: no new client, no audio block
#define TCI_CTL_MAX       125
#define TCI_BIN_MAX       (TCI_HEADER_BYTES + 16384)        // the largest binary message (the spec's data[16384])
#define TCI_TX_OWNER      0xFFFFFF00u                      // + the slot: tx.c owners (the web counts up from 1)
#define TCI_PING_US       (500 * 1000)                     // a WebSocket ping to the keying client
#define TCI_TX_LEAD_MS    200                              // TX_CHRONO asks this far ahead at least
#define TCI_OWED_RESET_US 500000                           // no TX block for this long: forget what is owed
#define TCI_CHRONO_MIN_MS 20                               // TX_CHRONO asks for at least this much audio

typedef struct {
    int fd;                    // -1: free
    tci_client_t cl;
    bool audio_ready;          // the reader and the decimator are set for the current settings
    uint32_t audio_rate;       // ... for this rate and channel count
    uint8_t audio_channels;
    uint32_t in_rate;          // ... and this radio format
    uint8_t in_channels;
    bool rd_open;
    rx_hub_reader_t rd;
    uint64_t lost_seen;        // rd.lost_bytes already counted
    tci_decim_t dec;
    int16_t *pend;             // [TCI_PEND_MAX] samples waiting for a whole block (PSRAM)
    size_t pend_n;
    uint8_t *out;              // [TCI_OUT_MAX] whole WebSocket frames not yet taken by the socket (PSRAM)
    size_t out_at, out_n;      // out[out_at .. out_n - 1] waits
    int64_t stall_us;          // the socket has been full since then, 0: it is not
    int64_t moved_us;          // ... and last took something
    uint32_t count;            // Stream.count
    int64_t sensors_next_us;
    int last_dbm;
    bool closing;              // a send failed: closed soon, nothing more is sent to it
} slot_t;

typedef enum { TCI_TX_NONE, TCI_TX_PTT, TCI_TX_AUDIO, TCI_TX_TUNE } tci_tx_mode_t;

typedef struct {
    httpd_handle_t srv;
    esp_timer_handle_t timer;
    atomic_bool tick_queued;
    bool read_only;
    bool restricted;           // only the allowed IPv4 (NET rigctl's) may connect
    uint32_t allowed;          // network order
    uint16_t port;
    slot_t slot[TCI_MAX_CLIENTS];
    tci_state_t last;          // what the clients were last told
    bool have_last;
    int16_t *in;               // [TCI_IN_FRAMES * 2]
    int16_t *dec_out;          // [TCI_IN_FRAMES * 2]
    uint8_t *block;            // [TCI_HEADER_BYTES + TCI_SAMPLES_MAX * 4] one RX audio block
    char *text;                // [TCI_TEXT_MAX + 1]
    uint8_t *bin;              // [TCI_BIN_MAX] a binary message (TX audio, or read and dropped)
    cat_state_t *cs;           // the CAT snapshot, read on the server's task only
    // Transmit: the keying client, if any
    bool tx_cfg;               // TCI transmit on, not read-only, an allowed IPv4 set (remote TX: checked live)
    int tx_slot;               // -1 none
    tci_tx_mode_t tx_mode;
    int64_t tx_ping_us, chrono_us;
    uint64_t owed;             // frames asked for and not received yet
    uint64_t chrono_due_q;     // frames asked for so far
    uint32_t chrono_count;
    tci_txconv_t txc;
    uint8_t voice[TX_VOICE_FRAME_BYTES];
    struct {                   // this transmission, logged at its end (what the program sent back)
        uint64_t asked, got;   // frames asked for (TX_CHRONO) and received in good TX audio blocks
        uint32_t chronos, blocks, bad, other, last_len, last_bytes, last_rate, last_ch, last_fmt;
        int64_t first_us, last_us, max_gap_us;
        unsigned underruns0;
    } diag;
    portMUX_TYPE stats_lock;
    tci_stats_t stats;
} tci_ctx_t;

static tci_ctx_t *s_tci;

#define STAT(expr) do { portENTER_CRITICAL(&s_tci->stats_lock); expr; portEXIT_CRITICAL(&s_tci->stats_lock); } while (0)

tci_stats_t tci_stats(void)
{
    tci_stats_t out = {0};
    tci_ctx_t *t = s_tci;
    if (!t) return out;
    portENTER_CRITICAL(&t->stats_lock);
    out = t->stats;
    portEXIT_CRITICAL(&t->stats_lock);
    return out;
}

static void *psram_calloc(size_t n, size_t size)
{
    return heap_caps_calloc(n, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

// ---- Radio state ---------------------------------------------------------------------------------------------

static void read_state(tci_state_t *t)
{
    cat_state_t *sp = s_tci->cs;
    cat_get_state(sp);
    const cat_state_t *s = sp;
    memset(t, 0, sizeof(*t));
    t->connected = s->connected && s->freq_main && s->can_control;
    snprintf(t->device, sizeof(t->device), "%s", s->rig_name[0] ? s->rig_name : "Yaesu");
    t->vfo_min = s->freq_min;
    t->vfo_max = s->freq_max;
    t->vfo[0] = s->freq_main;
    t->vfo[1] = s->freq_sub;
    // FTDX10: MD0 / MD1 follow the active VFO (cat_modes_swapped)
    const bool swapped = cat_modes_swapped(s);
    t->mode[0] = swapped ? s->mode_sub_raw : s->mode_main_raw;
    t->mode[1] = swapped ? s->mode_main_raw : s->mode_sub_raw;
    t->split = s->tx_vfo == CAT_TX_VFO_SUB;
    t->tx = s->tx;
    t->tune = s->tune_active || (s_tci->tx_slot >= 0 && s_tci->tx_mode == TCI_TX_TUNE);
    t->tx_allowed = s_tci->tx_cfg && app_config_tx_enabled() && t->connected;
    const int max_w = s->tx_power_head == 1 ? 10 : 100;
    t->drive = s->tx_power_w > 0 ? (s->tx_power_w * 100 + max_w / 2) / max_w : -1;
    if (t->drive > 100) t->drive = 100;
    t->volume_db = tci_volume_db(s->vol_main);
    t->smeter_dbm = tci_smeter_dbm(s->s_main);
}

// ---- Sending (on the server's task only) -----------------------------------------------------------------------

static void tx_release_slot(slot_t *sl, const char *why);

static void close_slot(slot_t *sl, const char *why)
{
    if (sl->fd < 0 || sl->closing) return;
    // Once: a dead connection otherwise fails every send of every tick until httpd notices
    sl->closing = true;
    if (why) ESP_LOGW(TAG, "Client fd %d: %s", sl->fd, why);
    tx_release_slot(sl, "TCI client connection lost");   // TX0 at once, not when the socket is closed
    httpd_sess_trigger_close(s_tci->srv, sl->fd);
}

/** Give the socket what waits for it, without blocking. False once the client is being closed. */
static bool flush_out(slot_t *sl)
{
    if (sl->closing) return false;
    if (sl->out_at == sl->out_n) return true;
    const int64_t now = esp_timer_get_time();
    const ssize_t n = send(sl->fd, sl->out + sl->out_at, sl->out_n - sl->out_at, MSG_DONTWAIT);
    if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
        close_slot(sl, "send failed");
        return false;
    }
    if (n > 0) {
        sl->out_at += (size_t)n;
        sl->moved_us = now;
    }
    const bool full = sl->out_at < sl->out_n;
    if (!full) sl->out_at = sl->out_n = 0;
    const bool began = full && !sl->stall_us;
    if (began) sl->stall_us = sl->moved_us = now;
    if (sl->stall_us) {
        const unsigned ms = (unsigned)((now - sl->stall_us) / 1000);
        STAT(s_tci->stats.stalls += began; if (ms > s_tci->stats.stall_max_ms) s_tci->stats.stall_max_ms = ms);
    }
    if (!full) {
        sl->stall_us = 0;
    } else if (now - sl->moved_us >= TCI_STUCK_US) {
        close_slot(sl, "takes no data");
        return false;
    }
    return true;
}

/** One whole WebSocket frame, header and payload in one send (httpd_ws_send_frame_async sends them apart, waits
 *  for a full socket, and takes a partly sent frame for a sent one) */
static bool send_frame(slot_t *sl, httpd_ws_type_t type, const uint8_t *data, size_t len)
{
    if (sl->closing) return false;
    if (sl->out_at) {
        memmove(sl->out, sl->out + sl->out_at, sl->out_n - sl->out_at);
        sl->out_n -= sl->out_at;
        sl->out_at = 0;
    }
    if (sl->out_n + TCI_WS_HEAD_MAX + len > TCI_OUT_MAX) {
        close_slot(sl, "too far behind");
        return false;
    }
    uint8_t *p = sl->out + sl->out_n;
    *p++ = 0x80 | (uint8_t)type;   // FIN: never fragmented
    if (len <= 125) {
        *p++ = (uint8_t)len;
    } else {
        *p++ = 126;
        *p++ = (uint8_t)(len >> 8);
        *p++ = (uint8_t)len;
    }
    memcpy(p, data, len);
    sl->out_n = (size_t)(p - sl->out) + len;
    return flush_out(sl);
}

static void emit_one(void *arg, const char *cmd)
{
    slot_t *sl = arg;
    if (sl->fd >= 0) send_frame(sl, HTTPD_WS_TYPE_TEXT, (const uint8_t *)cmd, strlen(cmd));
}

static void emit_all(void *arg, const char *cmd)
{
    (void)arg;
    for (int i = 0; i < TCI_MAX_CLIENTS; ++i) {
        if (s_tci->slot[i].fd >= 0) emit_one(&s_tci->slot[i], cmd);
    }
}

static void update_counts(void)
{
    unsigned n = 0, a = 0;
    for (int i = 0; i < TCI_MAX_CLIENTS; ++i) {
        n += s_tci->slot[i].fd >= 0;
        a += s_tci->slot[i].fd >= 0 && s_tci->slot[i].cl.audio;
    }
    STAT(s_tci->stats.clients = n; s_tci->stats.audio_clients = a);
}

/** A new client: the initialization commands, the whole state, then START and READY */
static slot_t *greet(int fd)
{
    slot_t *sl = NULL;
    for (int i = 0; i < TCI_MAX_CLIENTS && !sl; ++i) {
        if (s_tci->slot[i].fd < 0) sl = &s_tci->slot[i];
    }
    if (!sl) return NULL;
    int16_t *pend = sl->pend;
    uint8_t *out = sl->out;
    memset(sl, 0, sizeof(*sl));
    sl->pend = pend;
    sl->out = out;
    sl->fd = fd;
    sl->last_dbm = 1;   // none sent yet
    tci_client_defaults(&sl->cl);
    tci_state_t st;
    read_state(&st);
    tci_emit_init(&st, TCI_PROGRAM, emit_one, sl);
    if (st.connected) tci_emit_state(NULL, &st, emit_one, sl);
    char line[48];
    snprintf(line, sizeof(line), "audio_samplerate:%lu;", (unsigned long)sl->cl.rate);
    emit_one(sl, line);
    emit_one(sl, "audio_stream_sample_type:float32;");
    emit_one(sl, "audio_stream_channels:2;");
    snprintf(line, sizeof(line), "audio_stream_samples:%u;", tci_client_length(&sl->cl));
    emit_one(sl, line);
    emit_one(sl, "start;");
    emit_one(sl, "ready;");
    ESP_LOGI(TAG, "Client fd %d connected%s", fd, s_tci->read_only ? " (read-only)" : "");
    update_counts();
    return sl;
}

static slot_t *slot_of(int fd)
{
    for (int i = 0; i < TCI_MAX_CLIENTS; ++i) {
        if (s_tci->slot[i].fd == fd) return &s_tci->slot[i];
    }
    return NULL;
}

// ---- Audio ---------------------------------------------------------------------------------------------------

static void send_block(slot_t *sl, unsigned len)
{
    if (heap_caps_get_free_size(MALLOC_CAP_INTERNAL) < TCI_MIN_DRAM_FREE) {
        // Internal RAM low (TLS, Wi-Fi buffers of the other listeners): this block is dropped, not queued
        STAT(s_tci->stats.dropped++);
        return;
    }
    const tci_client_t *c = &sl->cl;
    tci_audio_header(s_tci->block, 0, c->rate, c->format, len, TCI_STREAM_RX_AUDIO, c->channels, sl->count++);
    const size_t bytes = tci_put_samples(s_tci->block + TCI_HEADER_BYTES, sl->pend, len, c->format);
    if (send_frame(sl, HTTPD_WS_TYPE_BINARY, s_tci->block, TCI_HEADER_BYTES + bytes)) STAT(s_tci->stats.blocks++);
}

static void note_skipped(size_t bytes, size_t bytes_per_ms)
{
    if (!bytes || !bytes_per_ms) return;
    STAT(s_tci->stats.skips++; s_tci->stats.skipped_ms += (unsigned)(bytes / bytes_per_ms));
}

/** Whole blocks from pend, until the socket is full. True when less than a block is left. */
static bool send_pend(slot_t *sl, unsigned len)
{
    while (sl->pend_n >= len) {
        if (sl->closing || sl->out_n) return false;
        send_block(sl, len);
        sl->pend_n -= len;
        memmove(sl->pend, sl->pend + len, sl->pend_n * sizeof(int16_t));
    }
    return true;
}

static void audio_stop(slot_t *sl)
{
    sl->rd_open = false;   // a polling reader holds nothing in the hub
    sl->audio_ready = false;
}

static void audio_client(slot_t *sl)
{
    tci_client_t *c = &sl->cl;
    usb_audio_format_t fmt;
    if (!rx_hub_format(&fmt)) return;   // no radio audio now: the client hears nothing until it comes
    if (fmt.subframe_size != 2 || fmt.channels < 1 || fmt.channels > 2 || fmt.sample_rate < 1000) return;
    if (!sl->rd_open) {
        rx_hub_open_poll(&sl->rd);
        sl->rd_open = true;
        sl->lost_seen = 0;
        sl->audio_ready = false;
    }
    const unsigned in_ch = fmt.channels;
    const uint32_t in_rate = fmt.sample_rate;
    if (!sl->audio_ready || sl->audio_rate != c->rate || sl->audio_channels != c->channels || sl->in_rate != in_rate ||
        sl->in_channels != in_ch) {
        if (c->rate > in_rate || in_rate % c->rate) {
            // Only whole divisors of the radio's rate (48 kHz: all four TCI rates)
            c->rate = in_rate;
            char line[40];
            snprintf(line, sizeof(line), "audio_samplerate:%lu;", (unsigned long)c->rate);
            emit_one(sl, line);
        }
        tci_decim_init(&sl->dec, in_rate / c->rate, c->channels);
        rx_hub_skip(&sl->rd, 0);   // from the live audio
        sl->pend_n = 0;
        sl->count = 0;
        sl->audio_rate = c->rate;
        sl->audio_channels = c->channels;
        sl->in_rate = in_rate;
        sl->in_channels = (uint8_t)in_ch;
        sl->audio_ready = true;
    }
    const size_t frame_bytes = in_ch * 2;
    const size_t bytes_per_ms = in_rate / 1000 * frame_bytes;
    const unsigned lag_ms = (unsigned)(rx_hub_avail(&sl->rd) / bytes_per_ms);
    if (lag_ms > s_tci->stats.lag_max_ms) STAT(s_tci->stats.lag_max_ms = lag_ms);
    if (rx_hub_avail(&sl->rd) > TCI_LAG_MAX_MS * bytes_per_ms) {
        ESP_LOGW(TAG, "Client fd %d %u ms behind: skipping to the newest audio", sl->fd, lag_ms);
        note_skipped(rx_hub_skip(&sl->rd, TCI_LAG_KEEP_MS * bytes_per_ms), bytes_per_ms);
    }
    const unsigned len = tci_client_length(c);
    // A full socket: the audio waits in the ring (up to TCI_LAG_MAX_MS), the other client goes on
    for (int guard = 0; guard < 64 && send_pend(sl, len) && !sl->closing && !sl->out_n; ++guard) {
        uint32_t n = 0;
        const esp_err_t r = rx_hub_read(&sl->rd, (uint8_t *)s_tci->in, TCI_IN_FRAMES * frame_bytes, &n, 0);
        if (sl->rd.lost_bytes > sl->lost_seen) {
            note_skipped((size_t)(sl->rd.lost_bytes - sl->lost_seen), bytes_per_ms);
            sl->lost_seen = sl->rd.lost_bytes;
        }
        if (r == ESP_ERR_INVALID_STATE) {
            audio_stop(sl);   // the device or its format changed: start again at its live audio
            break;
        }
        if (r != ESP_OK || n == 0) break;   // nothing yet, or RX paused for USB TX
        const size_t frames = n / frame_bytes;
        tci_map_channels(s_tci->in, frames, in_ch, c->channels, s_tci->in);
        const size_t out = tci_decim_run(&sl->dec, s_tci->in, frames, s_tci->dec_out);
        size_t values = out * c->channels;
        if (sl->pend_n + values > TCI_PEND_MAX) values = TCI_PEND_MAX - sl->pend_n;
        memcpy(sl->pend + sl->pend_n, s_tci->dec_out, values * sizeof(int16_t));
        sl->pend_n += values;
    }
}

// ---- Transmit ------------------------------------------------------------------------------------------------

static uint32_t tx_owner(const slot_t *sl)
{
    return TCI_TX_OWNER + (uint32_t)(sl - s_tci->slot);
}

static void tx_note(const char *why, bool refused, bool started)
{
    portENTER_CRITICAL(&s_tci->stats_lock);
    if (why) snprintf(s_tci->stats.tx_last, sizeof(s_tci->stats.tx_last), "%s", why);
    s_tci->stats.tx_refused += refused;
    s_tci->stats.tx_starts += started;
    s_tci->stats.tx_keyed = s_tci->tx_slot >= 0;
    portEXIT_CRITICAL(&s_tci->stats_lock);
}

/** What the program sent back during a TCI audio transmission, logged at its end */
static void tx_diag_log(void)
{
    tci_ctx_t *t = s_tci;
    if (t->tx_mode != TCI_TX_AUDIO) return;
    ESP_LOGI(TAG, "TX audio: asked %llu frames in %lu chronos; got %lu blocks, %llu frames in %lld ms (largest gap "
             "%lld ms), %lu refused, %lu other binary; last block %lu Hz, %lu ch, type %lu, length %lu, %lu bytes; "
             "voice underruns %u",
             (unsigned long long)t->diag.asked, (unsigned long)t->diag.chronos, (unsigned long)t->diag.blocks,
             (unsigned long long)t->diag.got, (long long)((t->diag.last_us - t->diag.first_us) / 1000),
             (long long)(t->diag.max_gap_us / 1000), (unsigned long)t->diag.bad, (unsigned long)t->diag.other,
             (unsigned long)t->diag.last_rate, (unsigned long)t->diag.last_ch, (unsigned long)t->diag.last_fmt,
             (unsigned long)t->diag.last_len, (unsigned long)t->diag.last_bytes,
             tx_voice_stats().underruns - t->diag.underruns0);
}

/** The keying client keys no more (it said so, tx.c stopped it, or it is gone): tell it, if it is still there */
static void tx_forget(const char *why)
{
    tci_ctx_t *t = s_tci;
    if (t->tx_slot < 0) return;
    tx_diag_log();
    slot_t *sl = &t->slot[t->tx_slot];
    const tci_tx_mode_t mode = t->tx_mode;
    t->tx_slot = -1;
    t->tx_mode = TCI_TX_NONE;
    if (sl->fd >= 0) emit_one(sl, mode == TCI_TX_TUNE ? "tune:0,false;" : "trx:0,false;");
    ESP_LOGI(TAG, "TX off (fd %d): %s", sl->fd, why);
    tx_note(why, false, false);
}

/** This client ends its transmission: tx.c sends TX0 and waits for the radio's RX */
static void tx_release_slot(slot_t *sl, const char *why)
{
    if (s_tci->tx_slot != (int)(sl - s_tci->slot)) return;
    tx_release(tx_owner(sl), why);
    tx_forget(why);
}

/** TX_CHRONO: ask the keying client for the audio of the time gone by, plus its buffer (TX_STREAM_AUDIO_BUFFERING) */
static void chrono_tick(slot_t *sl, int64_t now)
{
    tci_ctx_t *t = s_tci;
    const tci_client_t *c = &sl->cl;
    // At least TCI_TX_LEAD_MS ahead: the voice path waits for that much before it plays (tx_voice_set_target_ms),
    // so a late block over Wi-Fi does not break the audio
    const unsigned lead_ms = c->tx_buffer_ms > TCI_TX_LEAD_MS ? c->tx_buffer_ms : TCI_TX_LEAD_MS;
    const uint64_t target = (uint64_t)(now - t->chrono_us) * c->rate / 1000000u + (uint64_t)c->rate * lead_ms / 1000u;
    if (target < t->chrono_due_q + c->rate * TCI_CHRONO_MIN_MS / 1000u) return;
    // Asked for but not received yet: at most twice the lead. A program (or a link) slower than real time would
    // otherwise pile up seconds of audio in the TCP stream, and its TRX:0,false; would wait behind them. Without a
    // block for 500 ms the debt is dropped (a request it did not answer).
    const int64_t last = t->diag.blocks ? t->diag.last_us : t->chrono_us;
    if (now - last > TCI_OWED_RESET_US) t->owed = 0;
    const uint64_t owed_max = (uint64_t)c->rate * lead_ms * 2 / 1000u;
    if (t->owed >= owed_max) return;
    uint64_t left = target - t->chrono_due_q;
    if (left > owed_max - t->owed) left = owed_max - t->owed;
    const unsigned max_frames = TCI_SAMPLES_MAX / c->channels;
    uint8_t h[TCI_HEADER_BYTES];
    while (left > 0 && sl->fd >= 0) {
        const unsigned n = left > max_frames ? max_frames : (unsigned)left;
        tci_audio_header(h, 0, c->rate, c->format, n * c->channels, TCI_STREAM_TX_CHRONO, c->channels,
                         t->chrono_count++);
        if (!send_frame(sl, HTTPD_WS_TYPE_BINARY, h, sizeof(h))) return;
        t->chrono_due_q += n;
        t->diag.asked += n;
        t->owed += n;
        t->diag.chronos++;
        left -= n;
    }
}

static const char *tx_mode_name(tci_tx_mode_t m)
{
    return m == TCI_TX_AUDIO ? "TCI audio" : m == TCI_TX_TUNE ? "tune tone" : "PTT";
}

/** Key the radio for this client through tx.c (all its checks and stops). False with the reason logged. */
static bool tx_start(slot_t *sl, tci_tx_mode_t mode)
{
    tci_ctx_t *t = s_tci;
    const int idx = (int)(sl - t->slot);
    if (t->tx_slot == idx) {
        if (t->tx_mode == mode) return true;   // TRX twice: already keyed
        tx_release_slot(sl, "TCI TX mode changed while keyed");   // e.g. TUNE during TRX: unkey, then refuse
        return false;
    }
    const uint32_t owner = tx_owner(sl);
    const char *why = NULL;
    if (!t->tx_cfg || t->read_only) {
        why = "TCI transmit is off";   // tci_proto answers TRX / TUNE itself then; this is the second lock
    } else if (t->tx_slot >= 0) {
        why = "another TCI client transmits";
    } else if (!tx_acquire(owner)) {
        why = "TX busy or unavailable (remote TX off, USB recovery, or another source transmits)";
    } else {
        const bool keyed = mode == TCI_TX_AUDIO ? tx_key_tci_audio(owner)
                         : mode == TCI_TX_TUNE  ? tx_key_tone(owner, TX_TONE_SINGLE, TX_TONE_DEFAULT_DBFS)
                                                : tx_key(owner);
        if (!keyed) {
            const tx_state_t s = tx_get_state();
            why = s.reason && s.reason[0] ? s.reason : "PTT unavailable";
            tx_release(owner, why);
        }
    }
    if (why) {
        ESP_LOGW(TAG, "TX refused (fd %d, %s): %s", sl->fd, tx_mode_name(mode), why);
        tx_note(why, true, false);
        return false;
    }
    t->tx_slot = idx;
    t->tx_mode = mode;
    const int64_t now = esp_timer_get_time();
    t->tx_ping_us = now;
    t->chrono_us = now;
    t->chrono_due_q = 0;
    t->chrono_count = 0;
    memset(&t->diag, 0, sizeof(t->diag));
    t->owed = 0;
    t->diag.underruns0 = tx_voice_stats().underruns;
    tci_txconv_reset(&t->txc);
    ESP_LOGI(TAG, "TX on (fd %d): %s", sl->fd, tx_mode_name(mode));
    tx_note("", false, true);
    if (mode == TCI_TX_AUDIO) chrono_tick(sl, now);   // its buffer at once
    return true;
}

/** On the tick: follow tx.c (a stop it made), keep the client answering (pings) and ask it for audio */
static void tx_tick(int64_t now)
{
    tci_ctx_t *t = s_tci;
    if (t->tx_slot < 0) return;
    slot_t *sl = &t->slot[t->tx_slot];
    const tx_state_t s = tx_get_state();
    if (s.owner != tx_owner(sl) || s.phase == TX_IDLE) {
        tx_forget(s.reason && s.reason[0] ? s.reason : "TX ended");
        return;
    }
    if (s.stopping) return;   // TX0 sent, waiting for the radio's RX
    if (now - t->tx_ping_us >= TCI_PING_US) {
        t->tx_ping_us = now;
        static const uint8_t ping[1] = {'t'};
        send_frame(sl, HTTPD_WS_TYPE_PING, ping, sizeof(ping));
    }
    if (t->tx_mode == TCI_TX_AUDIO) chrono_tick(sl, now);
}

/** One 20 ms frame of the client's TX audio, 16 kHz mono, to the voice path (as the web TX panel's type 3) */
static void tx_frame(void *arg, const int16_t frame[TCI_TX_FRAME])
{
    slot_t *sl = arg;
    uint8_t *p = s_tci->voice;
    p[0] = 3;
    p[1] = TX_VOICE_RATE / 8000;
    for (int i = 0; i < TCI_TX_FRAME; ++i) {
        p[2 + 2 * i] = (uint8_t)((uint16_t)frame[i] & 0xFF);
        p[3 + 2 * i] = (uint8_t)((uint16_t)frame[i] >> 8);
    }
    tx_submit_voice(tx_owner(sl), p, TX_VOICE_FRAME_BYTES);
}

static uint32_t get_le32(const uint8_t *p)
{
    return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

/** One block from the keying client, for the log at the end of the transmission */
static void tx_diag_block(const uint8_t *b, size_t len, int frames)
{
    tci_ctx_t *t = s_tci;
    const int64_t now = esp_timer_get_time();
    if (frames <= 0) {
        t->diag.bad++;
    } else {
        if (t->diag.blocks && now - t->diag.last_us > t->diag.max_gap_us) t->diag.max_gap_us = now - t->diag.last_us;
        if (!t->diag.blocks) t->diag.first_us = now;
        t->diag.last_us = now;
        t->diag.blocks++;
        t->diag.got += (unsigned)frames;
        t->owed = t->owed > (unsigned)frames ? t->owed - (unsigned)frames : 0;
    }
    t->diag.last_rate = get_le32(b + 4);
    t->diag.last_fmt = get_le32(b + 8);
    t->diag.last_len = get_le32(b + 20);
    t->diag.last_ch = get_le32(b + 28);
    t->diag.last_bytes = (uint32_t)len;
}

// ---- The tick ------------------------------------------------------------------------------------------------

static void tick_work(void *arg)
{
    (void)arg;
    tci_ctx_t *t = s_tci;
    static int64_t last_tick_us;
    const int64_t tick_us = esp_timer_get_time();
    const unsigned gap_ms = last_tick_us ? (unsigned)((tick_us - last_tick_us) / 1000) : 0;
    last_tick_us = tick_us;
    STAT(t->stats.ticks++; if (gap_ms > t->stats.tick_gap_max_ms) t->stats.tick_gap_max_ms = gap_ms);
    if (t->stats.ticks == 1) ESP_LOGI(TAG, "Server task running");
    // New WebSocket clients (this IDF calls no handler when a handshake completes)
    int fds[TCI_MAX_CLIENTS + 1];
    size_t n = TCI_MAX_CLIENTS + 1;
    if (httpd_get_client_list(t->srv, &n, fds) != ESP_OK) n = 0;
    for (size_t i = 0; i < n; ++i) {
        if (httpd_ws_get_fd_info(t->srv, fds[i]) == HTTPD_WS_CLIENT_WEBSOCKET && !slot_of(fds[i])) greet(fds[i]);
    }
    // What a full socket did not take on the last tick
    for (int i = 0; i < TCI_MAX_CLIENTS; ++i) {
        if (t->slot[i].fd >= 0) flush_out(&t->slot[i]);
    }
    // What changed on the radio, to everyone
    tci_state_t st;
    read_state(&st);
    if (st.connected) {
        if (t->have_last) tci_emit_state(&t->last, &st, emit_all, NULL);
        t->last = st;
        t->have_last = true;
    }
    // The S meter for the clients that asked (RX_SENSORS_ENABLE), when it changes
    const int64_t now = esp_timer_get_time();
    for (int i = 0; i < TCI_MAX_CLIENTS; ++i) {
        slot_t *sl = &t->slot[i];
        if (sl->fd < 0 || !sl->cl.sensors || now < sl->sensors_next_us || !st.connected) continue;
        sl->sensors_next_us = now + sl->cl.sensors_ms * 1000LL;
        if (st.smeter_dbm == sl->last_dbm) continue;
        sl->last_dbm = st.smeter_dbm;
        char line[32];
        snprintf(line, sizeof(line), "rx_sensors:0,%d;", st.smeter_dbm);
        emit_one(sl, line);
    }
    tx_tick(now);
    for (int i = 0; i < TCI_MAX_CLIENTS; ++i) {
        slot_t *sl = &t->slot[i];
        if (sl->fd < 0 || sl->closing) continue;
        if (sl->cl.audio) audio_client(sl);
        else if (sl->rd_open) audio_stop(sl);
    }
    atomic_store(&t->tick_queued, false);
}

static void tick_timer(void *arg)
{
    (void)arg;
    if (atomic_exchange(&s_tci->tick_queued, true)) return;   // the last one has not run yet
    if (httpd_queue_work(s_tci->srv, tick_work, NULL) != ESP_OK) atomic_store(&s_tci->tick_queued, false);
}

// ---- Client commands -----------------------------------------------------------------------------------------

static void act_on_radio(slot_t *sl, const tci_cmd_t *cmd, const tci_action_t *a, const tci_state_t *st)
{
    esp_err_t err = ESP_OK;
    switch (a->kind) {
    case TCI_ACT_FREQ: err = cat_set_freq(a->sub, a->hz); break;
    case TCI_ACT_MODE: {
        const char code[2] = {a->mode, 0};
        err = cat_set_vfo_mode(false, code);
        break;
    }
    case TCI_ACT_SPLIT: err = cat_set_split(a->on); break;
    case TCI_ACT_VOLUME: err = cat_set_volume(false, a->af); break;
    case TCI_ACT_AUDIO:
        sl->audio_ready = false;
        update_counts();
        return;
    case TCI_ACT_TRX:
    case TCI_ACT_TUNE: {
        // Only with tx_allowed (tci_proto): TCI transmit on with all its conditions
        const bool tune = a->kind == TCI_ACT_TUNE;
        bool on = false;
        if (a->on) {
            on = tx_start(sl, tune ? TCI_TX_TUNE : a->tci_audio ? TCI_TX_AUDIO : TCI_TX_PTT);
        } else if (s_tci->tx_slot == (int)(sl - s_tci->slot)) {
            tx_release_slot(sl, tune ? "TCI TUNE off" : "TCI TRX off");
            return;   // tx_forget answered
        }
        emit_one(sl, tune ? (on ? "tune:0,true;" : "tune:0,false;") : (on ? "trx:0,true;" : "trx:0,false;"));
        return;
    }
    case TCI_ACT_DRIVE: {
        // Percent of the radio's maximum (FTX-1 field head 10 W, SPA-1 and FTDX10 100 W); the radio's minimum is 5 W
        const int max_w = s_tci->cs->tx_power_head == 1 ? 10 : 100;
        int w = (a->percent * max_w + 50) / 100;
        if (w < 5) w = 5;
        err = cat_set_tx_power((unsigned)w);
        break;
    }
    default:
        return;
    }
    if (err == ESP_OK) STAT(s_tci->stats.writes++);
    if (err != ESP_OK) {
        // Refused by the CAT client (transmitting, no radio, not on the allow-list ...): the current value back
        tci_client_t keep = sl->cl;
        tci_action_t none;
        tci_handle(cmd, st, &keep, true, &none, emit_one, sl);
    }
}

/** Read a binary frame (or the rest of one we do not use) */
static esp_err_t read_bin(httpd_req_t *req, httpd_ws_frame_t *f)
{
    // httpd_ws_recv_frame reads the whole payload at once: larger than any TCI message, the client is closed
    if (f->len > TCI_BIN_MAX) return ESP_FAIL;
    f->payload = s_tci->bin;
    return f->len ? httpd_ws_recv_frame(req, f, TCI_BIN_MAX) : ESP_OK;
}

static esp_err_t ws_handler(httpd_req_t *req)
{
    if (req->method == HTTP_GET) return ESP_OK;
    httpd_ws_frame_t f = {0};
    esp_err_t err = httpd_ws_recv_frame(req, &f, 0);
    if (err != ESP_OK) return err;
    const int fd = httpd_req_to_sockfd(req);
    slot_t *const keyer = s_tci->tx_slot >= 0 && s_tci->slot[s_tci->tx_slot].fd == fd ? &s_tci->slot[s_tci->tx_slot]
                                                                                        : NULL;
    if (f.type == HTTPD_WS_TYPE_PING || f.type == HTTPD_WS_TYPE_CLOSE) {
        // Answered here, not by httpd: its answer could land inside a frame of ours that is only partly sent
        uint8_t ctl[TCI_CTL_MAX];
        f.payload = ctl;
        if (f.len > sizeof(ctl)) return ESP_FAIL;
        if (f.len && (err = httpd_ws_recv_frame(req, &f, sizeof(ctl))) != ESP_OK) return err;
        slot_t *const from = slot_of(fd);
        const bool ping = f.type == HTTPD_WS_TYPE_PING;
        if (from) send_frame(from, ping ? HTTPD_WS_TYPE_PONG : HTTPD_WS_TYPE_CLOSE, ctl, ping ? f.len : 0);
        return ping ? ESP_OK : ESP_FAIL;   // ESP_FAIL: httpd closes the session
    }
    if (f.type == HTTPD_WS_TYPE_PONG) {
        // The keying client answers our pings: PTT and TUNE stay keyed while it does (TCI audio needs its audio)
        if ((err = read_bin(req, &f)) != ESP_OK) return err;
        if (keyer && s_tci->tx_mode != TCI_TX_AUDIO) tx_heartbeat(tx_owner(keyer));
        return ESP_OK;
    }
    if (f.type != HTTPD_WS_TYPE_TEXT) {
        // Binary: the keying client's TX audio, or read and dropped (continuation frames too)
        if ((err = read_bin(req, &f)) != ESP_OK) return err;
        if (f.type != HTTPD_WS_TYPE_BINARY || !keyer) return ESP_OK;
        if (s_tci->tx_mode != TCI_TX_AUDIO || f.len < TCI_HEADER_BYTES) {
            s_tci->diag.other++;
            return ESP_OK;
        }
        // TX audio: each good block keeps the transmission alive and goes to the radio in 20 ms frames
        const int n = tci_txconv_block(&s_tci->txc, s_tci->bin, f.len, tx_frame, keyer);
        tx_diag_block(s_tci->bin, f.len, n);
        if (n > 0) {
            tx_heartbeat(tx_owner(keyer));
            STAT(s_tci->stats.tx_blocks++);
        }
        return ESP_OK;
    }
    if (f.len > TCI_TEXT_MAX) return ESP_FAIL;
    f.payload = (uint8_t *)s_tci->text;
    if (f.len && (err = httpd_ws_recv_frame(req, &f, TCI_TEXT_MAX)) != ESP_OK) return err;
    if (keyer && s_tci->tx_mode != TCI_TX_AUDIO) tx_heartbeat(tx_owner(keyer));
    slot_t *sl = slot_of(fd);
    if (!sl) sl = greet(fd);
    if (!sl) return ESP_FAIL;
    tci_state_t st;
    read_state(&st);
    size_t pos = 0, len;
    const char *cmd_text;
    unsigned count = 0;
    while (tci_next(s_tci->text, f.len, &pos, &cmd_text, &len)) {
        tci_cmd_t cmd;
        if (!tci_parse(cmd_text, len, &cmd)) continue;
        ++count;
        tci_action_t act;
        tci_handle(&cmd, &st, &sl->cl, s_tci->read_only || !st.connected, &act, emit_one, sl);
        if (act.kind != TCI_ACT_NONE) act_on_radio(sl, &cmd, &act, &st);
        if (sl->fd < 0 || sl->closing) break;
    }
    STAT(s_tci->stats.commands += count);
    return ESP_OK;
}

// ---- Connections ---------------------------------------------------------------------------------------------

static bool peer_ipv4(int fd, uint32_t *ip)
{
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getpeername(fd, (struct sockaddr *)&ss, &len) != 0) return false;
    if (ss.ss_family == AF_INET) {
        *ip = ((struct sockaddr_in *)&ss)->sin_addr.s_addr;
        return true;
    }
#if CONFIG_LWIP_IPV6
    if (ss.ss_family == AF_INET6) {
        const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)&ss;
        const uint32_t *w = (const uint32_t *)&a->sin6_addr;
        if (w[0] == 0 && w[1] == 0 && w[2] == htonl(0xffff)) {
            *ip = w[3];
            return true;
        }
    }
#endif
    return false;
}

static esp_err_t on_open(httpd_handle_t hd, int fd)
{
    uint32_t ip = 0;
    const char *why = NULL;
    // The server takes one session more than TCI_MAX_CLIENTS, so a third client is refused at once rather
    // than left waiting in the listen queue
    int fds[TCI_MAX_CLIENTS + 1];
    size_t open_n = TCI_MAX_CLIENTS + 1;
    if (httpd_get_client_list(hd, &open_n, fds) != ESP_OK) open_n = TCI_MAX_CLIENTS + 1;
    if (!peer_ipv4(fd, &ip) || (s_tci->restricted && ip != s_tci->allowed)) why = "not the allowed client";
    else if (open_n > TCI_MAX_CLIENTS) why = "too many clients";
    else if (heap_caps_get_free_size(MALLOC_CAP_INTERNAL) < TCI_MIN_DRAM_FREE + 4096) why = "internal RAM low";
    {
        char addr[16];
        inet_ntop(AF_INET, &ip, addr, sizeof(addr));
        ESP_LOGI(TAG, "Connection from %s (fd %d, %u open)", addr, fd, (unsigned)open_n);
    }
    if (why) STAT(s_tci->stats.refused++);
    else STAT(s_tci->stats.opened++);
    if (why) {
        char addr[16];
        inet_ntop(AF_INET, &ip, addr, sizeof(addr));
        ESP_LOGW(TAG, "Refused %s: %s", addr, why);
        return ESP_FAIL;
    }
    // No Nagle wait for the client's ACK (up to 200 ms on Windows) before the end of a block goes out
    const int one = 1;
    if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) != 0) ESP_LOGW(TAG, "TCP_NODELAY not set");
    return ESP_OK;
}

static void on_close(httpd_handle_t hd, int fd)
{
    (void)hd;
    slot_t *sl = slot_of(fd);
    if (sl) {
        sl->closing = true;   // nothing more is sent to it
        tx_release_slot(sl, "TCI client disconnected");   // TX0 at once
    }
    if (sl) {
        audio_stop(sl);
        sl->fd = -1;
        sl->cl.audio = false;
        ESP_LOGI(TAG, "Client fd %d closed", fd);
        update_counts();
    }
    close(fd);   // with a close_fn, the server leaves this to us
}

esp_err_t tci_start(void)
{
    app_config_t *cfg = psram_calloc(1, sizeof(*cfg));
    if (!cfg) return ESP_ERR_NO_MEM;
    app_config_get(cfg);
    const bool enabled = cfg->tci_enabled, read_only = cfg->tci_read_only;
    // Transmit: never with read-only, never open to any address (remote TX and its password: checked live)
    const bool tx_cfg = cfg->tci_tx && !read_only && cfg->rigctl_ip[0] != '\0';
    const bool cfg_tx_wanted = cfg->tci_tx;
    const uint16_t port = cfg->tci_port;
    struct in_addr allowed = {0};
    const bool restricted = cfg->rigctl_ip[0] != '\0';
    const bool ip_ok = !restricted || inet_pton(AF_INET, cfg->rigctl_ip, &allowed) == 1;
    memset(cfg, 0, sizeof(*cfg));   // it holds the passwords too
    free(cfg);
    if (!enabled) return ESP_OK;
    if (!ip_ok) {
        ESP_LOGE(TAG, "TCI off: the allowed client IPv4 does not parse");
        return ESP_OK;
    }
    tci_ctx_t *t = psram_calloc(1, sizeof(*t));
    if (!t) return ESP_ERR_NO_MEM;
    t->stats_lock = (portMUX_TYPE)portMUX_INITIALIZER_UNLOCKED;
    t->read_only = read_only;
    t->restricted = restricted;
    t->allowed = allowed.s_addr;
    t->port = port;
    t->in = psram_calloc(TCI_IN_FRAMES * 2, sizeof(int16_t));
    t->dec_out = psram_calloc(TCI_IN_FRAMES * 2, sizeof(int16_t));
    t->block = psram_calloc(1, TCI_HEADER_BYTES + TCI_SAMPLES_MAX * 4);
    t->text = psram_calloc(1, TCI_TEXT_MAX + 1);
    t->bin = psram_calloc(1, TCI_BIN_MAX);
    t->cs = psram_calloc(1, sizeof(*t->cs));
    t->tx_slot = -1;
    t->tx_cfg = tx_cfg && ip_ok;
    bool ok = t->in && t->dec_out && t->block && t->text && t->bin && t->cs;
    for (int i = 0; i < TCI_MAX_CLIENTS && ok; ++i) {
        t->slot[i].fd = -1;
        t->slot[i].pend = psram_calloc(TCI_PEND_MAX, sizeof(int16_t));
        t->slot[i].out = psram_calloc(1, TCI_OUT_MAX);
        ok = t->slot[i].pend && t->slot[i].out;
    }
    t->stats.enabled = true;
    t->stats.read_only = t->read_only;
    t->stats.port = t->port;
    t->stats.tx_allowed = t->tx_cfg;
    if (!ok) {
        ESP_LOGE(TAG, "No memory");
        return ESP_ERR_NO_MEM;
    }
    s_tci = t;

    httpd_config_t hc = HTTPD_DEFAULT_CONFIG();
    hc.server_port = t->port;
    hc.ctrl_port = TCI_CTRL_PORT;
    hc.max_open_sockets = TCI_MAX_CLIENTS + 1;   // the extra one only to refuse a third (on_open)
    hc.max_uri_handlers = 1;
    hc.backlog_conn = TCI_MAX_CLIENTS + 1;
    hc.lru_purge_enable = false;       // a third client is refused, the two keep their connection
    hc.stack_size = 6144;
    hc.task_caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    hc.task_priority = 4;
    hc.core_id = 1;                    // the audio's decimation away from Wi-Fi and lwIP on core 0
    hc.send_wait_timeout = 2;          // seconds: only httpd's own answers (the handshake) wait, see flush_out
    hc.recv_wait_timeout = 5;
    hc.open_fn = on_open;
    hc.close_fn = on_close;
    hc.uri_match_fn = httpd_uri_match_wildcard;
    esp_err_t err = httpd_start(&t->srv, &hc);
    if (err == ESP_OK) {
        static const httpd_uri_t ws = {.uri = "/*", .method = HTTP_GET, .handler = ws_handler, .is_websocket = true,
                                       .handle_ws_control_frames = true};
        err = httpd_register_uri_handler(t->srv, &ws);
    }
    if (err == ESP_OK) {
        const esp_timer_create_args_t ta = {.callback = tick_timer, .name = "tci_tick"};
        err = esp_timer_create(&ta, &t->timer);
        if (err == ESP_OK) err = esp_timer_start_periodic(t->timer, TCI_TICK_MS * 1000);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Port %u: %s", t->port, esp_err_to_name(err));
        if (t->srv) httpd_stop(t->srv);
        t->srv = NULL;
        s_tci = NULL;
        return err;
    }
    t->stats.listening = true;
    ESP_LOGI(TAG, "TCI %s on ws://<board>:%u/%s, allowed IPv4: %s", TCI_PROTOCOL_VER, t->port,
             t->read_only ? " read-only" : t->tx_cfg ? " transmit allowed" : " receive only",
             restricted ? inet_ntoa(allowed) : "any");
    if (cfg_tx_wanted && !t->tx_cfg) ESP_LOGW(TAG, "TCI transmit stays off: it needs RW and an allowed IPv4");
    return ESP_OK;
}
