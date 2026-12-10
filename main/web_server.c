/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * The HTTPS server: serves the embedded pages (/, /map), the status JSON (/status, /cat), the CAT command
 * input (POST /cat) and the audio streams (/stream.wav, /stream.pcm). Every request goes through web_auth.
 */

#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_check.h"
#include "esp_https_server.h"
#include "https_identity.h"
#include "adpcm.h"
#include "opus_stream.h"
#include "rx_ring.h"
#include "psram_alloc.h"

#ifdef CONFIG_RX_OPUS_ENABLE
#define RX_OPUS_ENABLED 1
#else
#define RX_OPUS_ENABLED 0   // built without Opus: ?codec=opus gets ADPCM
#endif
#include "http_chunk.h"
#include "stream_backlog.h"
#include "tcp_queue.h"
#include "ft8_tx.h"
#include "esp_system.h"
#include "esp_random.h"
#include "build_info.h"
#include "acc_scope.h"
#include "cat.h"
#include "ota.h"
#include "app_config.h"
#include "tx.h"
#include "tx_voice.h"
#include "cw_key.h"
#include "cw_sched.h"
#include "cw_cfg.h"
#include "rigctld.h"
#include "yaesu_catd.h"
#include "tci.h"
#include "lwip/sockets.h"
#include "esp_heap_caps.h"
#include "esp_memory_utils.h"
#include <math.h>
#include "esp_timer.h"
#include "esp_wifi.h"
#include "esp_netif.h"
#include "usb_audio.h"
#include "web_auth.h"
#include "ui_prefs.h"
#include "qso_adif.h"
#include "qso_log.h"
#include "log_udp.h"
#include "net_cfg.h"
#include "board_log.h"
#include "mbedtls/platform_util.h"
#include "nvs.h"
#include "web_server.h"
#include "wavelog.h"

#define WEB_CORE             0
#define STREAM_CHUNK_BYTES   4096
// Room before and after a chunk for its HTTP chunked framing (http_chunk.h), so that the framing and the audio
// go out in one send, one TLS record (httpd_resp_send_chunk makes three records of every chunk)
#define CHUNK_HEAD           HTTP_CHUNK_HEAD
#define CHUNK_TAIL           HTTP_CHUNK_TAIL
// One chunk at most every so often: about 90 small chunks a second (one per USB read) cost more in TLS, TCP
// and VPN headers than the compressed audio itself on mobile data. Plain PCM keeps a short pace.
#define STREAM_PACE_MS       20
#define STREAM_PACE_ADPCM_MS 40
// Opus: three 20 ms packets per TLS write. Fewer sends per listener mean less work on core 0 (TLS, lwIP, Wi-Fi),
// which also evicts the Opus encoder's code and data from the cache both cores share; 20 ms more delay.
#define STREAM_PACE_OPUS_MS  60
// Audio allowed to wait in the TCP send buffer (65 KB, about 8 s of compressed audio). After a mobile network
// stall the whole buffer used to arrive in a burst that the browser could only throw away: the board now skips
// audio while more than this is waiting, and the stream goes on with fresh audio once the link moves again.
#define STREAM_MAX_BACKLOG_MS 800
// A link stuck that long ends the stream (as the 5 s send timeout did before audio was skipped): the page then
// reconnects, also from a new mobile or VPN address
#define STREAM_STUCK_END_US  (4 * 1000 * 1000)
// The same rule for the board's own buffer: when a send has blocked (the board's Wi-Fi link stalled) and more than
// this has gathered, only the last STREAM_FIFO_KEEP_MS is kept. Measured on 4G: the buffer reached 1.3 s, all of
// which went out late afterwards.
#define STREAM_FIFO_MAX_MS   800
#define STREAM_FIFO_KEEP_MS  200
#define TLS_RECORD_BYTES     29      // header, explicit nonce and tag of one AES-GCM record (for the wire rate)
#define CAT_POST_MAX_BYTES   192     // largest accepted POST /cat body, including the NUL
#define CAT_JSON_BYTES       2048    // measured worst-case GET /cat JSON after adding FTX-1 state
#define STREAM_READ_TIMEOUT  pdMS_TO_TICKS(200)
#define KEEPALIVE_IDLE_READS 5       // idle waits (about 1 s) before a keep-alive silence block is sent
#define KEEPALIVE_FRAMES     64      // length of that block in audio frames
// Audio buffer between the USB reader and the network sender. A Wi-Fi / TCP stall then delays the audio
// instead of losing it: while the sender is blocked, the reader keeps draining the radio into this buffer.
// It lives in PSRAM when the board has it; without PSRAM a short internal buffer is used.
#define STREAM_BUF_MS        1500    // the browser plays at most about 1.2 s + 0.35 s behind anyway
#define STREAM_BUF_MS_SMALL  250
#define USB_READ_BYTES       2048    // one read from the USB audio driver
#define OVERFLOW_DROP_MS     300     // audio dropped at once when the stream buffer is full
// Optional lower stream rate (?rate=24000 or ?rate=16000): a third of the data at 16 kHz, for a Wi-Fi
// link that cannot carry 48 kHz stereo (1.5 Mbit/s) steadily. Low-pass FIR, then keep every Nth frame.
#define DECIM_TAPS           64
#define DECIM_MAX_FACTOR     6
#define DECIM_MIN_RATE       8000
#define DECIM_MAX_CHANNELS   2
#define WAV_HEADER_SIZE      44

extern const char tx_mic_js_start[] asm("_binary_tx_mic_js_start");
extern const char tx_mic_js_end[] asm("_binary_tx_mic_js_end");
extern const char index_html_start[] asm("_binary_index_html_start");
extern const char index_html_end[] asm("_binary_index_html_end");
extern const char map_html_start[] asm("_binary_map_html_start");
extern const char map_html_end[] asm("_binary_map_html_end");
// Gzipped copies (main/CMakeLists.txt, tools/gzip_file.py)
extern const uint8_t index_html_gz_start[] asm("_binary_index_html_gz_start");
extern const uint8_t index_html_gz_end[] asm("_binary_index_html_gz_end");
extern const uint8_t map_html_gz_start[] asm("_binary_map_html_gz_start");
extern const uint8_t map_html_gz_end[] asm("_binary_map_html_gz_end");
extern const uint8_t ft8_wasm_gz_start[] asm("_binary_ft8_wasm_gz_start");
extern const uint8_t ft8_wasm_gz_end[] asm("_binary_ft8_wasm_gz_end");
// Self-signed certificate and key (embedded as NUL-terminated PEM, the terminator is part of the length)
extern const uint8_t servercert_pem_start[] asm("_binary_servercert_pem_start");
extern const uint8_t servercert_pem_end[] asm("_binary_servercert_pem_end");
extern const uint8_t prvtkey_pem_start[] asm("_binary_prvtkey_pem_start");
extern const uint8_t prvtkey_pem_end[] asm("_binary_prvtkey_pem_end");

// What a listener asked for (start_stream): the format of its stream
typedef struct {
    bool wav;
    uint32_t out_rate;          // what is streamed: the radio's rate / decim
    uint8_t decim;              // 1 = as the radio sends it
    uint8_t out_channels;       // ?ch=1: only the left channel (MAIN), otherwise the radio's channels
    bool adpcm;                 // ?codec=adpcm: IMA ADPCM blocks (adpcm.h), a quarter of the data
    bool opus;                  // ?codec=opus: 20 ms Opus packets (opus_packet.h), about 1/20 of 16 kHz PCM
} stream_ctx_t;

static const char *TAG = "web_server";
static atomic_uint s_scope_clients;   // open /scope.bin streams (ACC scope)
// A chunk of 16-bit samples (any channel count) as one block: 4 bits a sample plus the largest header
#define ADPCM_OUT_BYTES (ADPCM_HEADER_BYTES(ADPCM_MAX_CHANNELS) + STREAM_CHUNK_BYTES / 4 + 1)
// Opus records gathered for one send: 40 ms pace, more after a stall (up to about 0.4 s)
#define OPUS_OUT_RECORDS 20
#define OPUS_OUT_BYTES   (OPUS_OUT_RECORDS * OPUS_PKT_MAX_RECORD)
#define OPUS_RATE        16000
#define OPUS_RING_SLOTS  (STREAM_BUF_MS / OPUS_PKT_FRAME_MS)   // 1.5 s of packets per channel mode
#define OPUS_KEEPALIVE   0x00   // one byte the page's record parser skips (it resyncs on 'O')

// ---- Receive audio for several listeners -----------------------------------------------------------------------
// One USB reader writes the radio's audio, as it comes, into one ring in PSRAM (rx_ring.h). Each listener has its
// own sender task (its stack in PSRAM), read position, rate conversion, codec state and stuck-link rules: a slow
// listener skips only its own audio and never holds up the reader or another listener. Opus is encoded once per
// channel mode by one encoder task, and its listeners share the packets (pkt_ring_t). The count is a guard for
// the board's resources (CONFIG_RX_STREAM_MAX_LISTENERS), not a feature limit.
#define MAX_LISTENERS        CONFIG_RX_STREAM_MAX_LISTENERS
#define LISTENER_STACK       8192    // TLS record encryption runs in the sender, in PSRAM
#define OPUS_LAG_MAX_MS      300     // the Opus task this far behind the USB audio drops the oldest
#define OPUS_LAG_KEEP_MS     240     // ... down to this (60 ms, three Opus frames)
#define OPUS_TASK_CORE       1
#define OPUS_TASK_PRIO       1
#define OPUS_TASK_STACK      12288   // SILK keeps some arrays on the stack: in PSRAM (12 KB of the main DRAM heap)
#define RING_MS_SMALL        100     // without PSRAM (internal RAM)
#define IDLE_POLL_MS         5

#define SLOW_SEND_US 100000   // a chunk send that blocks this long means TCP/Wi-Fi back-pressure

// Per listener, kept after its stream ends for /status (written by its sender, read racy but harmless)
typedef struct {
    bool active;
    uint32_t id;               // stream number since boot (X-Stream-Id): /status?stream=<id>
    char codec[6];
    uint32_t rate;
    uint8_t channels;
    int64_t started_us;
    uint32_t chunks, slow_sends, max_send_ms, buf_ms, buf_max_ms, overflows, backlog_max_ms, net_drop_ms;
} listener_stats_t;

typedef struct decimator decimator_t;

typedef struct {
    atomic_bool used;          // from start_stream until the sender task ends
    httpd_req_t *req;
    stream_ctx_t ctx;
    bool headers_sent;         // the response headers have gone out
    uint64_t pos;              // PCM ring position (PCM, ADPCM, WAV)
    uint32_t pkt_idx;          // Opus ring position
    unsigned opus_mode;
    decimator_t *dec;          // PSRAM, only with a lower rate
    adpcm_state_t adpcm[ADPCM_MAX_CHANNELS];
    uint8_t *chunk_mem;        // PSRAM: CHUNK_HEAD + STREAM_CHUNK_BYTES + CHUNK_TAIL
    uint8_t *in;               // PSRAM: USB_READ_BYTES of the radio's frames, read from the ring
    uint8_t *out_mem;          // PSRAM: CHUNK_HEAD + the ADPCM block or the Opus records + CHUNK_TAIL
    listener_stats_t st;
} listener_t;

static listener_t s_listeners[MAX_LISTENERS];
static volatile uint32_t s_st_starts;        // streams started since boot
static volatile uint32_t s_st_usb_timeouts;  // 200 ms without USB audio data (the reader)
static volatile uint32_t s_st_last_id;       // the newest stream, shown when /status names none
static volatile uint32_t s_st_refused;       // streams refused because all listener places were taken
static volatile uint32_t s_st_low_ram;       // streams refused because internal RAM was low
static volatile uint32_t s_st_stuck_ends;    // streams ended because the link stayed stuck (since boot)
// A new stream is refused (503, the page asks again later) while the main DRAM heap has less than this free: a
// stream itself lives in PSRAM, but its socket, TLS records and Wi-Fi TX buffers need internal RAM, and below about
// 8 KB TLS and Wi-Fi start to fail for everyone already listening. MALLOC_CAP_RETENTION is only on the DIRAM heaps:
// the 32 KB pool kept for DMA and the RTC RAM are left out, as they take allocations only once that heap is full
// (with them counted the guard could never act).
#define DRAM_MAIN_CAPS           (MALLOC_CAP_INTERNAL | MALLOC_CAP_RETENTION)
#define STREAM_MIN_DRAM_FREE     (12 * 1024)

static struct {
    SemaphoreHandle_t lock;    // listeners joining and leaving; starts and stops the reader and the Opus task
    unsigned listeners;
    usb_audio_format_t fmt;    // what the radio sends (the ring's frames)
    uint32_t bytes_per_ms;     // of the radio's audio
    uint32_t ring_ms;
    rx_ring_t ring;
    uint8_t *ring_mem;
    size_t ring_mem_size;
    volatile bool reader_stop, reader_done, device_gone;
    bool reader_running;
    // Opus: one encoder task for every mode in use
    unsigned opus_users[OPUS_STREAM_MODES];
    pkt_ring_t opus_ring[OPUS_STREAM_MODES];
    uint8_t *opus_ring_mem[OPUS_STREAM_MODES];
    volatile bool opus_stop, opus_done;
    bool opus_running;
} s_hub;
static uint8_t *s_usb_read_buf;   // [USB_READ_BYTES], allocated with the first USB reader (PSRAM)

/** The link stayed stuck too long (audio skipped all the while, so no send fails): end the stream */
static bool stream_stuck_end(int64_t *since_us, bool stuck, int64_t now_us)
{
    if (!stream_stuck_too_long(since_us, stuck, now_us, STREAM_STUCK_END_US)) return false;
    s_st_stuck_ends++;
    ESP_LOGW(TAG, "Stream link stuck for %d s: ending it", STREAM_STUCK_END_US / 1000000);
    return true;
}

// Measure between the first and latest data reads. Time spent after playback ends
// must not lower the reported rate for the completed stream.
static portMUX_TYPE s_usb_rate_lock = portMUX_INITIALIZER_UNLOCKED;
static struct {
    uint64_t bytes;
    int64_t first_us;
    int64_t last_us;
    uint32_t frame_bytes;
} s_usb_rate;

static uint64_t usb_input_rate_dhz(void)
{
    portENTER_CRITICAL(&s_usb_rate_lock);
    const int64_t elapsed_us = s_usb_rate.last_us - s_usb_rate.first_us;
    const uint64_t bytes = s_usb_rate.bytes;
    const uint32_t frame_bytes = s_usb_rate.frame_bytes;
    portEXIT_CRITICAL(&s_usb_rate_lock);
    if (elapsed_us <= 1000000 || frame_bytes == 0) {
        return 0;
    }
    return (bytes / frame_bytes) * 10000000ULL / (uint64_t)elapsed_us;
}

// Decimator state: one per listener with a lower rate, and one in the Opus task (PSRAM)
struct decimator {
    uint8_t factor;
    uint8_t channels;
    uint8_t phase;
    uint16_t pos;
    float taps[DECIM_TAPS];
    float hist[DECIM_MAX_CHANNELS][2 * DECIM_TAPS];   // each sample stored twice: a contiguous window
    uint8_t carry[2 * DECIM_MAX_CHANNELS];             // a frame split between two reads
    uint8_t carry_len;
    uint8_t in[USB_READ_BYTES + 2 * DECIM_MAX_CHANNELS];
    int16_t out[USB_READ_BYTES / 2];
};

static void decimator_init(decimator_t *d, uint8_t factor, uint8_t channels, uint32_t in_rate, uint32_t out_rate)
{
    memset(d, 0, sizeof(*d));
    d->factor = factor;
    d->channels = channels;
    // Windowed-sinc low-pass (Blackman), cut-off at 45 % of the output rate, unity gain at DC
    const float fc = 0.45f * (float)out_rate / (float)in_rate;
    const float mid = (DECIM_TAPS - 1) / 2.0f;
    float sum = 0;
    for (int k = 0; k < DECIM_TAPS; k++) {
        const float x = (float)k - mid;
        const float sinc = (x == 0.0f) ? 2.0f * fc : sinf(2.0f * (float)M_PI * fc * x) / ((float)M_PI * x);
        const float w = 0.42f - 0.5f * cosf(2.0f * (float)M_PI * k / (DECIM_TAPS - 1)) +
                        0.08f * cosf(4.0f * (float)M_PI * k / (DECIM_TAPS - 1));
        d->taps[k] = sinc * w;
        sum += d->taps[k];
    }
    for (int k = 0; k < DECIM_TAPS; k++) {
        d->taps[k] /= sum;
    }
}

/** 16-bit little-endian frames in, decimated frames out (into d->out). Returns the output byte count.
 *  O2 although the project builds at -Og: one FIR runs per PCM listener with a lower rate and one in the Opus task,
 *  64 taps per output sample and channel (2 M multiply-adds a second for 16 kHz stereo). */
__attribute__((optimize("O2")))
static size_t decimate(decimator_t *d, const uint8_t *in, size_t n)
{
    const size_t frame_bytes = 2u * d->channels;
    if (n > USB_READ_BYTES) n = USB_READ_BYTES;
    memcpy(d->in, d->carry, d->carry_len);
    memcpy(d->in + d->carry_len, in, n);
    const size_t total = d->carry_len + n;
    const size_t frames = total / frame_bytes;
    d->carry_len = (uint8_t)(total - frames * frame_bytes);
    memcpy(d->carry, d->in + frames * frame_bytes, d->carry_len);

    size_t out = 0;
    const uint8_t *p = d->in;
    for (size_t f = 0; f < frames; f++, p += frame_bytes) {
        for (int c = 0; c < d->channels; c++) {
            const float v = (float)(int16_t)(p[2 * c] | (p[2 * c + 1] << 8));
            d->hist[c][d->pos] = v;
            d->hist[c][d->pos + DECIM_TAPS] = v;
        }
        if (++d->pos == DECIM_TAPS) d->pos = 0;
        if (++d->phase < d->factor) {
            continue;
        }
        d->phase = 0;
        for (int c = 0; c < d->channels; c++) {
            const float *h = &d->hist[c][d->pos];     // the last DECIM_TAPS samples, oldest first
            float acc = 0;
            for (int k = 0; k < DECIM_TAPS; k++) {
                acc += d->taps[k] * h[k];
            }
            const float r = acc >= 0.0f ? acc + 0.5f : acc - 0.5f;
            d->out[out++] = (int16_t)(r > 32767.0f ? 32767 : (r < -32768.0f ? -32768 : (int32_t)r));
        }
    }
    return out * sizeof(int16_t);
}

static decimator_t *decimator_new(uint8_t factor, uint8_t channels, uint32_t in_rate, uint32_t out_rate)
{
    decimator_t *d = heap_caps_malloc(sizeof(*d), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (d == NULL) d = malloc(sizeof(*d));
    if (d) decimator_init(d, factor, channels, in_rate, out_rate);
    return d;
}

/** Drains the radio's USB audio into the shared ring, whatever the network and the listeners are doing */
static void usb_reader_task(void *arg)
{
    (void)arg;
    rx_ring_t *r = &s_hub.ring;
    const uint32_t frame_bytes = r->frame_bytes;
    bool paused = false;
    while (!s_hub.reader_stop) {
        uint32_t n = 0;
        const esp_err_t res = usb_audio_read(s_usb_read_buf, USB_READ_BYTES, &n, STREAM_READ_TIMEOUT);
        if (res == ESP_ERR_NOT_FINISHED) {
            // RX paused for USB TX: keep the listeners' time moving with silence at the radio's rate, without
            // counting it as USB input
            paused = true;
            const size_t silence_bytes = (s_hub.fmt.sample_rate / 100) * frame_bytes;
            const size_t bytes = silence_bytes < USB_READ_BYTES ? silence_bytes :
                                 USB_READ_BYTES / frame_bytes * frame_bytes;
            memset(s_usb_read_buf, 0, bytes);
            rx_ring_write(r, s_usb_read_buf, bytes);
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        if (res == ESP_ERR_TIMEOUT) {
            if (!paused) {
                s_st_usb_timeouts++;
            }
            continue;
        }
        if (res != ESP_OK) {
            s_hub.device_gone = true;
            break;
        }
        if (n > USB_READ_BYTES) {
            n = USB_READ_BYTES;
        }
        if (n > 0) {
            const int64_t now_us = esp_timer_get_time();
            portENTER_CRITICAL(&s_usb_rate_lock);
            if (paused || s_usb_rate.first_us == 0) {
                s_usb_rate.bytes = 0;
                s_usb_rate.first_us = now_us;
                paused = false;
            } else {
                s_usb_rate.bytes += n;     // the first read only marks the start
            }
            s_usb_rate.last_us = now_us;
            portEXIT_CRITICAL(&s_usb_rate_lock);
            rx_ring_write(r, s_usb_read_buf, n);
        }
    }
    s_hub.reader_done = true;
    vTaskDelete(NULL);
}

// The Opus task's own load, for /status: per 10 s window, the time spent decimating and in all its work (read,
// decimate, encode, packets) per 20 ms of audio, and the catch-ups (more than OPUS_LAG_MAX_MS behind: skipped)
typedef struct {
    uint32_t dec_us, busy_us;      // per 20 ms of audio, last window
    uint32_t skips, skipped_ms;    // since the task started
} opus_load_t;
static opus_load_t s_opus_load;

/** Encodes the ring's audio once per Opus channel mode in use, into that mode's packet ring */
static void opus_task(void *arg)
{
    (void)arg;
    rx_ring_t *r = &s_hub.ring;
    const usb_audio_format_t fmt = s_hub.fmt;
    const uint32_t frame_bytes = r->frame_bytes;
    const uint8_t factor = (uint8_t)(fmt.sample_rate / OPUS_RATE);
    opus_pkt_t *pk[OPUS_STREAM_MODES] = {0};
    decimator_t *dec = factor > 1 ? decimator_new(factor, fmt.channels, fmt.sample_rate, OPUS_RATE) : NULL;
    uint8_t *in = heap_caps_malloc(USB_READ_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int16_t *mono = heap_caps_malloc(USB_READ_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint8_t *out = heap_caps_malloc(OPUS_OUT_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if ((factor > 1 && dec == NULL) || in == NULL || mono == NULL || out == NULL) {
        ESP_LOGE(TAG, "No memory for the Opus encoder task");
        s_hub.opus_stop = true;
    }
    uint64_t pos = rx_ring_head(r);
    memset(&s_opus_load, 0, sizeof(s_opus_load));
    int64_t win_start = esp_timer_get_time();
    uint64_t win_dec_us = 0, win_busy_us = 0, win_bytes = 0;
    while (!s_hub.opus_stop) {
        // Open the encoder of a mode when its first listener comes, close it after its last one left
        for (unsigned m = 0; m < OPUS_STREAM_MODES; m++) {
            const bool want = s_hub.opus_users[m] > 0;
            if (want && pk[m] == NULL) {
                pk[m] = opus_stream_open(m, OPUS_RATE);
            } else if (!want && pk[m] != NULL) {
                opus_stream_close(m);
                pk[m] = NULL;
            }
        }
        // Behind (the encoder was short of CPU): drop a little early, three frames, rather than 600 ms once it is
        // far behind; a passing overload then costs a short dropout. The packets' timestamps show the gap.
        uint64_t lost = 0;
        if (rx_ring_avail(r, pos) > (size_t)s_hub.bytes_per_ms * OPUS_LAG_MAX_MS) {
            const size_t skipped = rx_ring_skip(r, &pos, (size_t)s_hub.bytes_per_ms * OPUS_LAG_KEEP_MS);
            lost += skipped;
            s_opus_load.skips++;
            s_opus_load.skipped_ms += (uint32_t)(skipped / s_hub.bytes_per_ms);
        }
        const int64_t t_busy = esp_timer_get_time();
        size_t n = rx_ring_read(r, &pos, in, USB_READ_BYTES, &lost);
        if (lost > 0) {
            for (unsigned m = 0; m < OPUS_STREAM_MODES; m++) {
                if (pk[m]) opus_pkt_skip(pk[m], (size_t)(lost / frame_bytes / (factor ? factor : 1)));
            }
        }
        if (n == 0) {
            vTaskDelay(pdMS_TO_TICKS(IDLE_POLL_MS));
            continue;
        }
        win_bytes += n;
        const int16_t *pcm = (const int16_t *)(void *)in;
        if (dec) {
            const int64_t t_dec = esp_timer_get_time();
            n = decimate(dec, in, n);
            win_dec_us += (uint64_t)(esp_timer_get_time() - t_dec);
            pcm = dec->out;
        }
        const size_t frames = n / (2u * fmt.channels);
        for (unsigned m = 0; m < OPUS_STREAM_MODES; m++) {
            if (pk[m] == NULL) continue;
            const int16_t *src = pcm;
            if (m == OPUS_STREAM_MONO && fmt.channels > 1) {
                for (size_t i = 0; i < frames; i++) mono[i] = pcm[i * fmt.channels];   // MAIN (left)
                src = mono;
            }
            const size_t len = opus_pkt_feed(pk[m], src, frames, out, OPUS_OUT_BYTES);
            opus_stream_note(m, (uint32_t)len);
            for (size_t o = 0; o < len;) {
                const long rec = opus_pkt_parse(out + o, len - o, NULL);
                if (rec <= 0) break;
                pkt_ring_put(&s_hub.opus_ring[m], out + o, (size_t)rec);
                o += (size_t)rec;
            }
        }
        const int64_t now = esp_timer_get_time();
        win_busy_us += (uint64_t)(now - t_busy);
        if (now - win_start >= 10 * 1000000LL) {
            const uint64_t audio_ms = win_bytes / (s_hub.bytes_per_ms ? s_hub.bytes_per_ms : 1);
            if (audio_ms > 0) {
                s_opus_load.dec_us = (uint32_t)(win_dec_us * 20 / audio_ms);
                s_opus_load.busy_us = (uint32_t)(win_busy_us * 20 / audio_ms);
            }
            ESP_LOGI(TAG, "Opus task per 20 ms of audio: busy %lu us (decimate %lu us); %lu catch-ups, %lu ms skipped",
                     (unsigned long)s_opus_load.busy_us, (unsigned long)s_opus_load.dec_us,
                     (unsigned long)s_opus_load.skips, (unsigned long)s_opus_load.skipped_ms);
            win_start = now;
            win_dec_us = win_busy_us = win_bytes = 0;
        }
    }
    for (unsigned m = 0; m < OPUS_STREAM_MODES; m++) {
        if (pk[m]) opus_stream_close(m);
    }
    free(dec);
    free(in);
    free(mono);
    free(out);
    s_hub.opus_done = true;
    vTaskDeleteWithCaps(NULL);
}

static void wait_flag(volatile bool *flag, const char *what)
{
    for (int i = 0; i < 30 && !*flag; i++) {
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    if (!*flag) ESP_LOGE(TAG, "%s did not stop", what);
}

static uint32_t s_boot_id;

static void put_le32(uint8_t *p, uint32_t v)
{
    p[0] = v & 0xFF;
    p[1] = (v >> 8) & 0xFF;
    p[2] = (v >> 16) & 0xFF;
    p[3] = (v >> 24) & 0xFF;
}

static void put_le16(uint8_t *p, uint16_t v)
{
    p[0] = v & 0xFF;
    p[1] = (v >> 8) & 0xFF;
}

/** Build a WAV header with an open-ended (0xFFFFFFFF) data length for live streaming */
static void build_wav_header(uint8_t *h, const usb_audio_format_t *fmt)
{
    const uint16_t block_align = fmt->channels * fmt->subframe_size;
    memcpy(h, "RIFF", 4);
    put_le32(h + 4, 0xFFFFFFFF);
    memcpy(h + 8, "WAVEfmt ", 8);
    put_le32(h + 16, 16);
    put_le16(h + 20, 1);                       // PCM
    put_le16(h + 22, fmt->channels);
    put_le32(h + 24, fmt->sample_rate);
    put_le32(h + 28, fmt->sample_rate * block_align);
    put_le16(h + 32, block_align);
    put_le16(h + 34, fmt->subframe_size * 8);  // USB audio samples are left-justified in the subframe
    memcpy(h + 36, "data", 4);
    put_le32(h + 40, 0xFFFFFFFF);
}

/** Send without Nagle's wait for the ACK of the previous segment (the audio stream, the TX WebSocket) */
static void tcp_nodelay(httpd_req_t *req)
{
    const int one = 1;
    if (setsockopt(httpd_req_to_sockfd(req), IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) != 0) {
        ESP_LOGW(TAG, "TCP_NODELAY not set (errno %d)", errno);
    }
}

/** One HTTP chunk in one send. `data` has CHUNK_HEAD bytes free before it and CHUNK_TAIL after it. The first
 *  chunk goes through httpd_resp_send_chunk, which sends the response headers first. */
static esp_err_t send_framed(listener_t *l, uint8_t *data, size_t n)
{
    httpd_req_t *req = l->req;
    if (n == 0) return ESP_OK;
    if (!l->headers_sent) {
        l->headers_sent = true;
        return httpd_resp_send_chunk(req, (const char *)data, n);
    }
    uint8_t *p;
    size_t left = http_chunk_frame(data, n, &p);
    if (left == 0) return ESP_FAIL;
    while (left > 0) {
        const int sent = httpd_send(req, (const char *)p, left);
        if (sent <= 0) return ESP_FAIL;
        p += sent;
        left -= (size_t)sent;
    }
    return ESP_OK;
}

/** Send one chunk of 16-bit (or wider) PCM frames as the listener asked: all channels or the left one only,
 *  plain or as one ADPCM block. `buf` (the listener's chunk) may be rewritten in place. */
static esp_err_t send_audio(listener_t *l, uint8_t *buf, size_t n, size_t *wire)
{
    const stream_ctx_t *ctx = &l->ctx;
    const unsigned in_ch = s_hub.fmt.channels, width = s_hub.fmt.subframe_size;
    const size_t frames = n / (in_ch * width);
    if (ctx->out_channels < in_ch) {
        // Mono: keep the left channel (MAIN), in place; the FTDX10 has one receiver
        for (size_t i = 0; i < frames; ++i) memmove(buf + i * width, buf + i * in_ch * width, width);
        n = frames * width;
    }
    if (!ctx->adpcm) {
        if (wire) *wire = n;
        return send_framed(l, buf, n);
    }
    // buf is the listener's chunk, aligned for 16-bit samples
    uint8_t *out = l->out_mem + CHUNK_HEAD;
    const size_t block = adpcm_encode_block(l->adpcm, ctx->out_channels, (const int16_t *)(void *)buf,
                                            n / (ctx->out_channels * 2), out, ADPCM_OUT_BYTES);
    if (block == 0) return ESP_FAIL;
    if (wire) *wire = block;
    return send_framed(l, out, block);
}

static void stats_send(listener_stats_t *st, int64_t dt_us)
{
    st->chunks++;
    if (dt_us > SLOW_SEND_US) {
        st->slow_sends++;
    }
    if ((uint32_t)(dt_us / 1000) > st->max_send_ms) {
        st->max_send_ms = (uint32_t)(dt_us / 1000);
    }
}

/** PCM, ADPCM or WAV: this listener's share of the ring, at its rate, paced */
static esp_err_t stream_pcm(listener_t *l)
{
    const stream_ctx_t *ctx = &l->ctx;
    listener_stats_t *st = &l->st;
    rx_ring_t *r = &s_hub.ring;
    const uint32_t frame_bytes = s_hub.fmt.channels * s_hub.fmt.subframe_size;
    const uint32_t chunk_bytes = (STREAM_CHUNK_BYTES / frame_bytes) * frame_bytes;
    const uint32_t bytes_per_ms = (ctx->out_rate * frame_bytes + 999) / 1000;   // after the rate conversion
    const uint32_t ring_bpm = s_hub.bytes_per_ms;                                // the radio's audio in the ring
    const uint32_t pace_ms = ctx->adpcm ? STREAM_PACE_ADPCM_MS : STREAM_PACE_MS;
    size_t pace_bytes = (bytes_per_ms * pace_ms / frame_bytes) * frame_bytes;
    if (pace_bytes > chunk_bytes) pace_bytes = chunk_bytes;
    uint8_t *chunk = l->chunk_mem + CHUNK_HEAD;
    int64_t last_send_us = 0, last_audio_us = esp_timer_get_time();
    uint64_t sent_bytes = 0, sent_audio_ms = 0;    // on the wire so far, for the backlog in ms
    int64_t stuck_since_us = 0;
    const int fd = httpd_req_to_sockfd(l->req);
    esp_err_t err = ESP_OK;

    l->pos = rx_ring_head(r);   // start from the live audio
    while (err == ESP_OK && !s_hub.device_gone) {
        size_t avail = rx_ring_avail(r, l->pos);
        const uint32_t lag_ms = (uint32_t)(avail / ring_bpm);
        if (lag_ms > st->buf_max_ms) {
            st->buf_max_ms = lag_ms;
        }
        if (lag_ms > STREAM_FIFO_MAX_MS) {
            // Too late to be played in the browser: go on with the latest audio
            st->net_drop_ms += (uint32_t)(rx_ring_skip(r, &l->pos, (size_t)ring_bpm * STREAM_FIFO_KEEP_MS) / ring_bpm);
            avail = rx_ring_avail(r, l->pos);
        }
        // Wait until a paced chunk has gathered (or its time has come), then send what is there
        if (last_send_us && avail / ctx->decim < pace_bytes) {
            const int64_t wait_us = last_send_us + (int64_t)pace_ms * 1000 - esp_timer_get_time();
            if (wait_us > 0) {
                const TickType_t ticks = pdMS_TO_TICKS((uint32_t)((wait_us + 999) / 1000));
                vTaskDelay(ticks ? ticks : 1);
                continue;
            }
        }
        // Gather up to one chunk at the listener's rate
        size_t n = 0;
        uint64_t lost = 0;
        while (n + 2 * frame_bytes <= chunk_bytes) {
            // Room for one more output frame than asked for: the decimator's phase may give it
            size_t want = (chunk_bytes - n - (l->dec ? frame_bytes : 0)) * ctx->decim;
            if (want > USB_READ_BYTES) want = USB_READ_BYTES;
            const size_t got = rx_ring_read(r, &l->pos, l->in, want, &lost);
            if (got == 0) break;
            if (l->dec) {
                const size_t dn = decimate(l->dec, l->in, got);
                memcpy(chunk + n, l->dec->out, dn);
                n += dn;
            } else {
                memcpy(chunk + n, l->in, got);
                n += got;
            }
        }
        if (lost > 0) {
            st->overflows++;   // the reader lapped this listener (it was stalled longer than the ring)
            st->net_drop_ms += (uint32_t)(lost / ring_bpm);
        }
        if (n == 0) {
            // Without audio nothing is sent, so a vanished client would never be noticed and its place would
            // stay taken. Send a short block of silence about once a second: the failed send ends the task.
            if (esp_timer_get_time() - last_audio_us > (int64_t)KEEPALIVE_IDLE_READS * STREAM_READ_TIMEOUT * portTICK_PERIOD_MS * 1000) {
                last_audio_us = esp_timer_get_time();
                const uint32_t silence = (KEEPALIVE_FRAMES * frame_bytes < chunk_bytes) ? KEEPALIVE_FRAMES * frame_bytes
                                                                                         : chunk_bytes;
                memset(chunk, 0, silence);
                err = send_audio(l, chunk, silence, NULL);
            } else {
                vTaskDelay(pdMS_TO_TICKS(IDLE_POLL_MS));
            }
            continue;
        }
        last_audio_us = esp_timer_get_time();
        const int64_t t0 = esp_timer_get_time();
        last_send_us = t0;
        const uint32_t chunk_ms = (uint32_t)(n / bytes_per_ms);
        const uint32_t backlog_ms = stream_backlog_ms(tcp_queue_bytes(fd), sent_bytes, sent_audio_ms);
        if (backlog_ms > st->backlog_max_ms) {
            st->backlog_max_ms = backlog_ms;
        }
        if (backlog_ms > STREAM_MAX_BACKLOG_MS) {
            st->net_drop_ms += chunk_ms;   // the link is stuck: this audio would arrive too late to be played
            if (stream_stuck_end(&stuck_since_us, true, t0)) {
                err = ESP_ERR_TIMEOUT;
                break;
            }
            continue;
        }
        stream_stuck_end(&stuck_since_us, false, t0);
        size_t wire = 0;
        err = send_audio(l, chunk, n, &wire);
        sent_bytes += wire + TLS_RECORD_BYTES;
        sent_audio_ms += chunk_ms;
        stats_send(st, esp_timer_get_time() - t0);
    }
    return err;
}

/** Opus: the shared packets of this listener's channel mode, paced */
static esp_err_t stream_opus(listener_t *l)
{
    listener_stats_t *st = &l->st;
    pkt_ring_t *pr = &s_hub.opus_ring[l->opus_mode];
    uint8_t *out = l->out_mem + CHUNK_HEAD;
    int64_t last_send_us = 0, last_audio_us = esp_timer_get_time();
    uint64_t sent_bytes = 0, sent_audio_ms = 0;
    int64_t stuck_since_us = 0;
    const int fd = httpd_req_to_sockfd(l->req);
    esp_err_t err = ESP_OK;

    l->pkt_idx = pkt_ring_head(pr);
    while (err == ESP_OK && !s_hub.device_gone) {
        uint32_t waiting = pkt_ring_head(pr) - l->pkt_idx;
        if (waiting > pr->count) waiting = pr->count;
        const uint32_t lag_ms = waiting * OPUS_PKT_FRAME_MS;
        if (lag_ms > st->buf_max_ms) {
            st->buf_max_ms = lag_ms;
        }
        if (lag_ms > STREAM_FIFO_MAX_MS) {
            const uint32_t keep = STREAM_FIFO_KEEP_MS / OPUS_PKT_FRAME_MS;
            st->net_drop_ms += (waiting - keep) * OPUS_PKT_FRAME_MS;   // the packets' timestamps show the gap
            l->pkt_idx = pkt_ring_head(pr) - keep;
            waiting = keep;
        }
        if (last_send_us && waiting * OPUS_PKT_FRAME_MS < STREAM_PACE_OPUS_MS) {
            const int64_t wait_us = last_send_us + (int64_t)STREAM_PACE_OPUS_MS * 1000 - esp_timer_get_time();
            if (wait_us > 0) {
                const TickType_t ticks = pdMS_TO_TICKS((uint32_t)((wait_us + 999) / 1000));
                vTaskDelay(ticks ? ticks : 1);
                continue;
            }
        }
        size_t n = 0;
        uint32_t packets = 0, lost = 0;
        while (n + OPUS_PKT_MAX_RECORD <= OPUS_OUT_BYTES) {
            const long rec = pkt_ring_get(pr, &l->pkt_idx, out + n, OPUS_OUT_BYTES - n, &lost);
            if (rec == 0) break;
            if (rec < 0) continue;
            n += (size_t)rec;
            packets++;
        }
        if (lost > 0) {
            st->overflows++;
            st->net_drop_ms += lost * OPUS_PKT_FRAME_MS;
        }
        if (n == 0) {
            // Keep-alive, as for PCM: one byte the page's parser skips
            if (esp_timer_get_time() - last_audio_us > (int64_t)KEEPALIVE_IDLE_READS * STREAM_READ_TIMEOUT * portTICK_PERIOD_MS * 1000) {
                last_audio_us = esp_timer_get_time();
                out[0] = OPUS_KEEPALIVE;
                err = send_framed(l, out, 1);
            } else {
                vTaskDelay(pdMS_TO_TICKS(OPUS_PKT_FRAME_MS));   // the next packet comes in 20 ms at the soonest
            }
            continue;
        }
        last_audio_us = esp_timer_get_time();
        const int64_t t0 = esp_timer_get_time();
        last_send_us = t0;
        const uint32_t chunk_ms = packets * OPUS_PKT_FRAME_MS;
        const uint32_t backlog_ms = stream_backlog_ms(tcp_queue_bytes(fd), sent_bytes, sent_audio_ms);
        if (backlog_ms > st->backlog_max_ms) {
            st->backlog_max_ms = backlog_ms;
        }
        if (backlog_ms > STREAM_MAX_BACKLOG_MS) {
            st->net_drop_ms += chunk_ms;
            if (stream_stuck_end(&stuck_since_us, true, t0)) {
                err = ESP_ERR_TIMEOUT;
                break;
            }
            continue;
        }
        stream_stuck_end(&stuck_since_us, false, t0);
        err = send_framed(l, out, n);
        sent_bytes += n + TLS_RECORD_BYTES;
        sent_audio_ms += chunk_ms;
        stats_send(st, esp_timer_get_time() - t0);
    }
    return err;
}

/** A listener leaves: the last one stops the reader, the last Opus one of a mode lets its encoder go */
static void hub_leave(listener_t *l)
{
    xSemaphoreTake(s_hub.lock, portMAX_DELAY);
    if (l->ctx.opus && s_hub.opus_users[l->opus_mode] > 0) {
        s_hub.opus_users[l->opus_mode]--;
    }
    if (s_hub.opus_running && s_hub.opus_users[OPUS_STREAM_MONO] == 0 && s_hub.opus_users[OPUS_STREAM_STEREO] == 0) {
        s_hub.opus_stop = true;
        wait_flag(&s_hub.opus_done, "Opus encoder");
        s_hub.opus_running = !s_hub.opus_done;
    }
    if (s_hub.listeners > 0) {
        s_hub.listeners--;
    }
    if (s_hub.listeners == 0 && s_hub.reader_running) {
        s_hub.reader_stop = true;
        wait_flag(&s_hub.reader_done, "USB reader");
        s_hub.reader_running = !s_hub.reader_done;
        s_hub.device_gone = false;
    }
    xSemaphoreGive(s_hub.lock);
}

static void listener_free(listener_t *l)
{
    free(l->dec);
    free(l->chunk_mem);
    free(l->in);
    free(l->out_mem);
    l->dec = NULL;
    l->chunk_mem = l->in = l->out_mem = NULL;
}

static void listener_task(void *arg)
{
    listener_t *l = (listener_t *)arg;
    httpd_req_t *req = l->req;
    const stream_ctx_t *ctx = &l->ctx;
    char rate_s[12], ch_s[4], width_s[4], id_s[12];

    httpd_resp_set_type(req, ctx->wav ? "audio/wav" : "application/octet-stream");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    web_auth_set_common_headers(req);
    snprintf(id_s, sizeof(id_s), "%lu", (unsigned long)l->st.id);
    httpd_resp_set_hdr(req, "X-Stream-Id", id_s);
    if (!ctx->wav) {
        snprintf(rate_s, sizeof(rate_s), "%lu", (unsigned long)ctx->out_rate);
        snprintf(ch_s, sizeof(ch_s), "%u", ctx->out_channels);
        snprintf(width_s, sizeof(width_s), "%u", s_hub.fmt.subframe_size);
        httpd_resp_set_hdr(req, "X-Sample-Rate", rate_s);
        httpd_resp_set_hdr(req, "X-Channels", ch_s);
        httpd_resp_set_hdr(req, "X-Bytes-Per-Sample", width_s);   // after decoding, for ADPCM and Opus
        if (ctx->adpcm) httpd_resp_set_hdr(req, "X-Codec", "adpcm");
        if (ctx->opus) httpd_resp_set_hdr(req, "X-Codec", "opus");
    }

    // Audio goes out as soon as it is sent: with Nagle, a chunk waited for the ACK of the one before, which tied
    // the audio's timing to the round trip (worst on mobile data and a VPN)
    tcp_nodelay(req);
    l->headers_sent = false;
    esp_err_t err = ESP_OK;
    if (ctx->wav) {
        uint8_t header[WAV_HEADER_SIZE];
        usb_audio_format_t out_fmt = s_hub.fmt;
        out_fmt.sample_rate = ctx->out_rate;
        build_wav_header(header, &out_fmt);
        err = httpd_resp_send_chunk(req, (const char *)header, sizeof(header));
        l->headers_sent = true;
    }
    ESP_LOGI(TAG, "Stream %lu started (%s, %lu Hz, %u ch), %u listener(s)", (unsigned long)l->st.id, l->st.codec,
             (unsigned long)ctx->out_rate, ctx->out_channels, s_hub.listeners);
    if (err == ESP_OK) {
        err = ctx->opus ? stream_opus(l) : stream_pcm(l);
    }

    l->st.active = false;
    const uint64_t usb_in_dhz = usb_input_rate_dhz();
    ESP_LOGI(TAG, "Stream %lu ended (%s), fd=%d, chunks=%lu, usb_in_hz=%lu.%lu, usb_bus_resets=%lu, stack left %u",
             (unsigned long)l->st.id, s_hub.device_gone ? "USB input read failed" : esp_err_to_name(err),
             httpd_req_to_sockfd(req), (unsigned long)l->st.chunks, (unsigned long)(usb_in_dhz / 10),
             (unsigned long)(usb_in_dhz % 10), (unsigned long)usb_audio_bus_resets(),
             (unsigned)uxTaskGetStackHighWaterMark(NULL));
    httpd_resp_send_chunk(req, NULL, 0);
    httpd_req_async_handler_complete(req);
    hub_leave(l);
    listener_free(l);
    atomic_store(&l->used, false);
    vTaskDeleteWithCaps(NULL);
}

/** A listener joins (start_stream, under no lock): starts the reader for the first one and the Opus encoder for
 *  the first Opus one. Returns an HTTP-style reason on failure. */
static const char *hub_join(listener_t *l, const usb_audio_format_t *fmt)
{
    const char *fail = NULL;
    xSemaphoreTake(s_hub.lock, portMAX_DELAY);
    if (s_hub.device_gone || (s_hub.listeners == 0 && (s_hub.reader_running || s_hub.opus_running))) {
        fail = "The radio's audio is restarting";   // the last stream's tasks have not finished yet
    } else if (s_hub.listeners == 0) {
        // The first listener: (re)make the ring for the radio's format and start the reader
        const uint32_t frame_bytes = fmt->channels * fmt->subframe_size;
        const uint32_t bpm = (fmt->sample_rate * frame_bytes + 999) / 1000;
        uint32_t ring_ms = STREAM_BUF_MS;
        size_t size = ((size_t)bpm * ring_ms / frame_bytes) * frame_bytes;
        if (s_hub.ring_mem == NULL || s_hub.ring_mem_size != size) {
            free(s_hub.ring_mem);
            s_hub.ring_mem = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (s_hub.ring_mem == NULL) {
                ring_ms = RING_MS_SMALL;
                size = ((size_t)bpm * ring_ms / frame_bytes) * frame_bytes;
                s_hub.ring_mem = heap_caps_malloc(size, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
            }
            s_hub.ring_mem_size = s_hub.ring_mem ? size : 0;
        } else {
            ring_ms = (uint32_t)(size / bpm);
        }
        if (s_hub.ring_mem == NULL) {
            fail = "No memory for the audio buffer";
        } else {
            s_hub.fmt = *fmt;
            s_hub.bytes_per_ms = bpm;
            s_hub.ring_ms = ring_ms;
            rx_ring_init(&s_hub.ring, s_hub.ring_mem, size, frame_bytes);
            usb_audio_flush();   // start from live audio, not stale buffered data
            portENTER_CRITICAL(&s_usb_rate_lock);
            s_usb_rate.bytes = 0;
            s_usb_rate.first_us = 0;
            s_usb_rate.last_us = 0;
            s_usb_rate.frame_bytes = frame_bytes;
            portEXIT_CRITICAL(&s_usb_rate_lock);
            s_st_usb_timeouts = 0;
            s_hub.reader_stop = false;
            s_hub.reader_done = false;
            // Core 1, away from the Wi-Fi driver and LwIP on core 0, at 19: above LwIP (18), the web server and
            // the senders, below the USB host tasks (20). At 6 on core 0 it fell behind while the network was
            // busy, the UAC driver's buffer filled, and about 1.3 % of the radio's audio was dropped there.
            if (!s_usb_read_buf) s_usb_read_buf = psram_calloc(1, USB_READ_BYTES);
            if (!s_usb_read_buf) {
                fail = "No memory for the USB reader";
            } else if (xTaskCreatePinnedToCore(usb_reader_task, "usb_rd", 3072, NULL, 19, NULL, 1) != pdPASS) {
                fail = "Could not start the USB reader";
            } else {
                s_hub.reader_running = true;
                ESP_LOGI(TAG, "Audio ring: %u ms in %s", (unsigned)ring_ms,
                         esp_ptr_external_ram(s_hub.ring_mem) ? "PSRAM" : "internal RAM");
            }
        }
    } else if (fmt->sample_rate != s_hub.fmt.sample_rate || fmt->channels != s_hub.fmt.channels ||
               fmt->subframe_size != s_hub.fmt.subframe_size || fmt->bit_resolution != s_hub.fmt.bit_resolution) {
        // Field by field: a memcmp also compares the struct's padding byte, left as it was on each caller's stack
        fail = "The radio's audio format changed";   // the listeners already there end soon (device gone)
    }

    if (fail == NULL && l->ctx.opus) {
        const unsigned m = l->opus_mode;
        if (s_hub.opus_ring_mem[m] == NULL) {
            s_hub.opus_ring_mem[m] = heap_caps_malloc(pkt_ring_bytes(OPUS_PKT_MAX_RECORD, OPUS_RING_SLOTS),
                                                      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (s_hub.opus_ring_mem[m]) {
                pkt_ring_init(&s_hub.opus_ring[m], s_hub.opus_ring_mem[m], OPUS_PKT_MAX_RECORD, OPUS_RING_SLOTS);
            }
        }
        if (s_hub.opus_ring_mem[m] == NULL) {
            l->ctx.opus = false;   // no memory: this listener gets PCM (no X-Codec), as an older board would send
        } else {
            s_hub.opus_users[m]++;
            if (!s_hub.opus_running) {
                s_hub.opus_stop = false;
                s_hub.opus_done = false;
                // The stack in PSRAM, as the senders': with 4 listeners the main DRAM heap was down to ~8 KB, and
                // the encoder (no flash writes) was no slower with it there (stereo, 4 listeners: 5.5-9.5 ms a frame).
                // Core 1, lowest priority: core 0 carries Wi-Fi, lwIP, httpd and the TLS of every listener, which
                // preempted the encoder there until it ran slower than real time (37 ms per 20 ms frame, stereo,
                // 4 listeners). On core 1 only the USB audio tasks (short, priority 19-20), the ACC scope and
                // FT8 TX run; they all stay above the encoder, which takes the time they leave.
                if (xTaskCreatePinnedToCoreWithCaps(opus_task, "opus", OPUS_TASK_STACK, NULL, OPUS_TASK_PRIO, NULL,
                                                    OPUS_TASK_CORE, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS) {
                    s_hub.opus_running = true;
                } else {
                    s_hub.opus_users[m]--;
                    l->ctx.opus = false;
                }
            }
        }
    }
    if (fail == NULL) {
        s_hub.listeners++;
    } else if (s_hub.listeners == 0 && s_hub.reader_running) {
        s_hub.reader_stop = true;
        wait_flag(&s_hub.reader_done, "USB reader");
        s_hub.reader_running = !s_hub.reader_done;
    }
    xSemaphoreGive(s_hub.lock);
    return fail;
}

// ---- The receive audio for other servers (TCI): one more listener of the ring, PCM only ----------------------------

static listener_t *s_tap;   // PSRAM; only its ctx.opus (false) is read by hub_join / hub_leave
static bool s_tap_joined;

const char *web_rx_tap_join(usb_audio_format_t *fmt_out)
{
    usb_audio_format_t fmt;
    if (s_tap_joined) return "Already joined";
    // While the reader runs, the hub's format: usb_audio_get_format waits for the USB lock, which the reader
    // (priority 19, core 1) takes again at once after each read, so a low-priority caller on core 1 (TCI) waited
    // there for as long as the web listeners stayed
    xSemaphoreTake(s_hub.lock, portMAX_DELAY);
    const bool running = s_hub.listeners > 0 && !s_hub.device_gone;
    if (running) fmt = s_hub.fmt;
    xSemaphoreGive(s_hub.lock);
    if ((!running && !usb_audio_get_format(&fmt)) || fmt.channels == 0 || fmt.channels > 2 ||
        fmt.subframe_size != 2 || fmt.sample_rate == 0) {
        return "No 16-bit USB audio from the radio";
    }
    if (!s_tap) s_tap = psram_calloc(1, sizeof(*s_tap));
    if (!s_tap) return "No memory";
    const char *fail = hub_join(s_tap, &fmt);
    if (fail) return fail;
    s_tap_joined = true;
    *fmt_out = fmt;
    return NULL;
}

const rx_ring_t *web_rx_tap_ring(void)
{
    return &s_hub.ring;
}

bool web_rx_tap_gone(void)
{
    return s_hub.device_gone;
}

void web_rx_tap_leave(void)
{
    if (!s_tap_joined) return;
    hub_leave(s_tap);
    s_tap_joined = false;
}

static esp_err_t start_stream(httpd_req_t *req, bool wav)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) {
        return ESP_OK;
    }

    usb_audio_format_t fmt;
    // The format comes from a USB device descriptor: refuse values the stream code cannot handle
    // (a zero frame size would divide by zero, a huge one would not fit the chunk buffer)
    if (!usb_audio_get_format(&fmt) || fmt.channels == 0 || fmt.channels > 8 ||
        fmt.subframe_size == 0 || fmt.subframe_size > 4 || fmt.sample_rate == 0) {
        web_auth_set_common_headers(req);
        httpd_resp_set_status(req, "503 Service Unavailable");
        return httpd_resp_send(req, "No usable USB audio device streaming", HTTPD_RESP_USE_STRLEN);
    }

    // Optional ?rate=N: a lower stream rate, an exact divisor of the radio's rate (16-bit audio only)
    uint32_t out_rate = fmt.sample_rate;
    uint8_t decim = 1;
    char query[64], value[12];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
        httpd_query_key_value(query, "rate", value, sizeof(value)) == ESP_OK) {
        const unsigned long want = strtoul(value, NULL, 10);
        if (want >= DECIM_MIN_RATE && want < fmt.sample_rate && fmt.sample_rate % want == 0 &&
            fmt.sample_rate / want <= DECIM_MAX_FACTOR && fmt.subframe_size == 2 &&
            fmt.channels <= DECIM_MAX_CHANNELS) {
            out_rate = (uint32_t)want;
            decim = (uint8_t)(fmt.sample_rate / want);
        }
    }

    // Optional ?ch=1 (left channel only) and ?codec=adpcm or ?codec=opus, for 16-bit audio on /stream.pcm; an
    // older page sends neither and gets the plain stream
    uint8_t out_channels = fmt.channels;
    bool adpcm = false, opus = false;
    if (!wav && fmt.subframe_size == 2 && httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK) {
        if (httpd_query_key_value(query, "ch", value, sizeof(value)) == ESP_OK && strcmp(value, "1") == 0) {
            out_channels = 1;
        }
        if (httpd_query_key_value(query, "codec", value, sizeof(value)) == ESP_OK) {
            adpcm = (strcmp(value, "adpcm") == 0 || (!RX_OPUS_ENABLED && strcmp(value, "opus") == 0)) &&
                    out_channels <= ADPCM_MAX_CHANNELS;
            // Opus is encoded at 16 kHz from the radio's rate, one or two channels
            opus = RX_OPUS_ENABLED && strcmp(value, "opus") == 0 && out_channels <= OPUS_PKT_MAX_CHANNELS && fmt.channels <= 2 &&
                   fmt.sample_rate % OPUS_RATE == 0 && fmt.sample_rate / OPUS_RATE <= DECIM_MAX_FACTOR;
        }
    }
    if (opus) {
        // The Opus task converts the rate, once for all its listeners; the decimator below is only used if
        // this listener has to fall back to PCM (no memory for Opus)
        out_rate = OPUS_RATE;
        decim = (uint8_t)(fmt.sample_rate / OPUS_RATE);
    }

    if (heap_caps_get_free_size(DRAM_MAIN_CAPS) < STREAM_MIN_DRAM_FREE) {
        s_st_low_ram++;
        web_auth_set_common_headers(req);
        httpd_resp_set_status(req, "503 Service Unavailable");
        httpd_resp_set_hdr(req, "X-Reason", "low-memory");
        return httpd_resp_send(req, "The board is short of internal RAM: no new listener for now", HTTPD_RESP_USE_STRLEN);
    }

    // A free listener place: the count only guards the board's resources (sockets, TLS, RAM, Wi-Fi time)
    listener_t *l = NULL;
    for (int i = 0; i < MAX_LISTENERS && l == NULL; i++) {
        bool expected = false;
        if (atomic_compare_exchange_strong(&s_listeners[i].used, &expected, true)) l = &s_listeners[i];
    }
    if (l == NULL) {
        s_st_refused++;
        char msg[96];
        snprintf(msg, sizeof(msg), "The board is full: %d listeners already (the most it serves at once)", MAX_LISTENERS);
        web_auth_set_common_headers(req);
        httpd_resp_set_status(req, "503 Service Unavailable");
        httpd_resp_set_hdr(req, "X-Reason", "listeners-full");
        return httpd_resp_send(req, msg, HTTPD_RESP_USE_STRLEN);
    }
    l->ctx = (stream_ctx_t) {.wav = wav, .out_rate = out_rate, .decim = decim, .out_channels = out_channels,
                             .adpcm = adpcm, .opus = opus};
    l->opus_mode = out_channels == 1 ? OPUS_STREAM_MONO : OPUS_STREAM_STEREO;
    memset(l->adpcm, 0, sizeof(l->adpcm));
    const char *fail = NULL;
    // This listener's buffers, in PSRAM
    l->chunk_mem = heap_caps_malloc(CHUNK_HEAD + STREAM_CHUNK_BYTES + CHUNK_TAIL, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    l->in = heap_caps_malloc(USB_READ_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    l->out_mem = (adpcm || opus) ? heap_caps_malloc(CHUNK_HEAD + (opus ? OPUS_OUT_BYTES : ADPCM_OUT_BYTES) + CHUNK_TAIL,
                                                    MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
    l->dec = (decim > 1) ? decimator_new(decim, fmt.channels, fmt.sample_rate, out_rate) : NULL;
    if (l->chunk_mem == NULL || l->in == NULL || ((adpcm || opus) && l->out_mem == NULL) || (decim > 1 && l->dec == NULL)) {
        fail = "No memory for the stream";
    } else {
        fail = hub_join(l, &fmt);
    }
    if (fail) {
        listener_free(l);
        atomic_store(&l->used, false);
        web_auth_set_common_headers(req);
        httpd_resp_set_status(req, "503 Service Unavailable");
        return httpd_resp_send(req, fail, HTTPD_RESP_USE_STRLEN);
    }

    httpd_req_t *async_req = NULL;
    if (httpd_req_async_handler_begin(req, &async_req) != ESP_OK) {
        hub_leave(l);
        listener_free(l);
        atomic_store(&l->used, false);
        return httpd_resp_send_500(req);
    }
    l->req = async_req;
    l->st = (listener_stats_t) {.active = true, .id = ++s_st_starts, .rate = l->ctx.out_rate,
                                .channels = l->ctx.out_channels, .started_us = esp_timer_get_time(),
                                .buf_ms = s_hub.ring_ms};
    strlcpy(l->st.codec, l->ctx.wav ? "wav" : l->ctx.opus ? "opus" : l->ctx.adpcm ? "adpcm" : "pcm", sizeof(l->st.codec));
    s_st_last_id = l->st.id;
    // The stack in PSRAM: the sender only sends (TLS, sockets) and never writes the flash. Core WEB_CORE: keep
    // TLS encryption and sending together with the web server.
    if (xTaskCreatePinnedToCoreWithCaps(listener_task, "stream", LISTENER_STACK, l, 5, NULL, WEB_CORE,
                                        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
        l->st.active = false;
        httpd_req_async_handler_complete(async_req);
        hub_leave(l);
        listener_free(l);
        atomic_store(&l->used, false);
        return ESP_FAIL;
    }
    return ESP_OK;
}

/** The pages change only with the firmware: the version and build time identify them. The browser keeps a copy
 *  and asks again each time (no-cache); while the firmware is the same it gets "304 Not Modified" instead of
 *  the page, and after an update it gets the new page without Ctrl+F5. */
static const char *page_etag(void)
{
    static char etag[64];
    if (!etag[0]) {
        char raw[48];
        snprintf(raw, sizeof(raw), "%s %s", FTX1_VERSION, build_info_get());
        size_t n = 0;
        etag[n++] = '"';
        for (const char *p = raw; *p && n < sizeof(etag) - 2; ++p) etag[n++] = (*p == ' ' || *p == ':') ? '-' : *p;
        etag[n++] = '"';
        etag[n] = '\0';
    }
    return etag;
}

static bool request_header_has(httpd_req_t *req, const char *name, const char *needle)
{
    char value[160];
    return httpd_req_get_hdr_value_str(req, name, value, sizeof(value)) == ESP_OK && strstr(value, needle) != NULL;
}

/** Send an embedded page: 304 when the browser has this build's copy, gzip when the browser takes it */
static esp_err_t send_page(httpd_req_t *req, const char *plain, size_t plain_len, const uint8_t *gz, size_t gz_len)
{
    web_auth_set_common_headers(req);
    web_auth_set_html_headers(req);
    const char *etag = page_etag();
    httpd_resp_set_hdr(req, "ETag", etag);
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    httpd_resp_set_hdr(req, "Vary", "Accept-Encoding");
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    if (request_header_has(req, "If-None-Match", etag)) {
        httpd_resp_set_status(req, "304 Not Modified");
        return httpd_resp_send(req, NULL, 0);
    }
    if (gz_len > 0 && request_header_has(req, "Accept-Encoding", "gzip")) {
        httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
        return httpd_resp_send(req, (const char *)gz, gz_len);
    }
    return httpd_resp_send(req, plain, plain_len);
}

static esp_err_t index_handler(httpd_req_t *req)
{
    if (!web_auth_check_page(req)) {
        return ESP_OK;
    }
    return send_page(req, index_html_start, index_html_end - index_html_start - 1,
                     index_html_gz_start, index_html_gz_end - index_html_gz_start);
}

static esp_err_t tx_mic_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) return ESP_OK;
    web_auth_set_common_headers(req);
    httpd_resp_set_type(req, "text/javascript; charset=utf-8");
    return httpd_resp_send(req, tx_mic_js_start, tx_mic_js_end - tx_mic_js_start - 1);
}

/* GET /ft8.wasm: the FT8 decoder (ft8-rs, GPL-3.0) for the page's worker. Gzipped only (every browser that
 * runs WebAssembly accepts it); cached like the page, by firmware version and build. */
static esp_err_t ft8_wasm_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) return ESP_OK;
    web_auth_set_common_headers(req);
    const char *etag = page_etag();
    httpd_resp_set_hdr(req, "ETag", etag);
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    httpd_resp_set_type(req, "application/wasm");
    if (request_header_has(req, "If-None-Match", etag)) {
        httpd_resp_set_status(req, "304 Not Modified");
        return httpd_resp_send(req, NULL, 0);
    }
    httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
    return httpd_resp_send(req, (const char *)ft8_wasm_gz_start, ft8_wasm_gz_end - ft8_wasm_gz_start);
}

static esp_err_t map_handler(httpd_req_t *req)
{
    if (!web_auth_check_page(req)) {
        return ESP_OK;
    }
    return send_page(req, map_html_start, map_html_end - map_html_start - 1,
                     map_html_gz_start, map_html_gz_end - map_html_gz_start);
}

/** Send a JSON document that was formatted with snprintf; a truncated one is an error, never sent */
static esp_err_t send_json(httpd_req_t *req, const char *json, int formatted, size_t capacity)
{
    web_auth_set_common_headers(req);
    if (formatted < 0 || (size_t)formatted >= capacity) {
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Internal error");
    }
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_send(req, json, formatted);
}

/** Copy text into a JSON string body: printable ASCII only, '"' and '\' escaped, always NUL-terminated */
static void json_escape(const char *in, char *out, size_t out_size)
{
    size_t n = 0;
    for (; *in != '\0'; in++) {
        unsigned char c = (unsigned char)*in;
        if (c < 0x20 || c > 0x7e) {
            c = '.';
        }
        if (c == '"' || c == '\\') {
            if (n + 2 >= out_size) {
                break;
            }
            out[n++] = '\\';
        } else if (n + 1 >= out_size) {
            break;
        }
        out[n++] = (char)c;
    }
    out[n] = '\0';
}

/** A mode code as reported by the radio, restricted to what can safely sit inside a JSON string */
static char safe_mode_char(char c)
{
    return ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z')) ? c : ' ';
}

static atomic_uint s_tls_opened, s_tls_closed, s_tls_handshake_errors;

// When the internal heap reached its lowest point, and what ran then (/status int_low): sampled every 100 ms
// from an esp_timer callback (no task of its own)
static struct {
    uint32_t min, at_ms, tls_open, listeners;
    bool opus;
} s_int_low = {.min = UINT32_MAX};

static void int_low_sample(void *arg)
{
    (void)arg;
    const uint32_t m = (uint32_t)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL);
    if (m < s_int_low.min) {
        s_int_low.min = m;
        s_int_low.at_ms = (uint32_t)(esp_timer_get_time() / 1000);
        s_int_low.tls_open = atomic_load(&s_tls_opened) - atomic_load(&s_tls_closed);
        s_int_low.listeners = s_hub.listeners;
        s_int_low.opus = s_hub.opus_running;
    }
}

static void int_low_start(void)
{
    static esp_timer_handle_t timer;
    if (timer) return;
    const esp_timer_create_args_t args = {.callback = int_low_sample, .name = "int_low"};
    if (esp_timer_create(&args, &timer) == ESP_OK) esp_timer_start_periodic(timer, 100 * 1000);
}

static void count_tls_events(esp_https_server_user_cb_arg_t *event)
{
    switch (event->user_cb_state) {
    case HTTPD_SSL_USER_CB_SESS_CREATE:
        atomic_fetch_add(&s_tls_opened, 1);
        break;
    case HTTPD_SSL_USER_CB_SESS_CLOSE:
        atomic_fetch_add(&s_tls_closed, 1);
        break;
    case HTTPD_SSL_USER_CB_SESS_ERROR:
        atomic_fetch_add(&s_tls_handshake_errors, 1);
        break;
    default:
        break;
    }
}

static const char *tx_reason(const tx_state_t *tx, char formatted[32])
{
    if (!tx->stop_swr) {
        return tx->reason;
    }
    const unsigned tenths = (tx->stop_swr + 5) / 10;
    snprintf(formatted, 32, "SWR %u.%u:1 (%s)", tenths / 10, tenths % 10, tx->reason);
    return formatted;
}

static unsigned lwip_sockets_used(void)
{
    // ESP-IDF reserves this contiguous descriptor range for lwIP. F_GETFL is a
    // local descriptor check and doesn't make a TCP round trip or allocate a socket.
    const int saved_errno = errno;
    unsigned used = 0;
    for (int fd = LWIP_SOCKET_OFFSET; fd < LWIP_SOCKET_OFFSET + CONFIG_LWIP_MAX_SOCKETS; ++fd) {
        if (lwip_fcntl(fd, F_GETFL, 0) >= 0) ++used;
    }
    errno = saved_errno;
    return used;
}

// + cat_last_rejected, usb_last_loss / usb_last_reset, acc diagnostics, ip, opus, listeners
#define STATUS_JSON_BYTES (1280 + 48 + 80 + 32 + 11 * CONFIG_UAC_FREQ_NUM_MAX + 832 + 160 + 400 + 2 * RIGCTL_LINE_SIZE + 736 + \
                           2 * YAESU_CAT_CMD_MAX + 256 + 64 + 2 * CAT_LOG_TEXT_LEN + 2 * 112 + 192 + 32 + 224 + 96 + \
                           MAX_LISTENERS * 112 + 192 + 112 + 32 + 112 + 32 + 24 + 40 + 704)   // ... + stuck_ends, dram_*, tci

static esp_err_t status_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) {
        return ESP_OK;
    }
    usb_audio_format_t fmt;
    // About 5.5 KB: in PSRAM, not on the httpd task's stack, which also carries the TLS work
    char *json = heap_caps_malloc(STATUS_JSON_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (json == NULL) json = malloc(STATUS_JSON_BYTES);
    if (json == NULL) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "No memory");
    int n;
    // The audio stream shown under "stream": the asking page's own (?stream=<id>, X-Stream-Id), else the newest
    unsigned long want_id = s_st_last_id;
    {
        char query[32], value[12];
        if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
            httpd_query_key_value(query, "stream", value, sizeof(value)) == ESP_OK) {
            want_id = strtoul(value, NULL, 10);
        }
    }
    listener_stats_t ls = {0};
    unsigned ls_opus_mode = OPUS_STREAM_MONO;
    for (int i = 0; i < MAX_LISTENERS; i++) {
        if (s_listeners[i].st.id == want_id && want_id != 0) {
            ls = s_listeners[i].st;
            ls_opus_mode = s_listeners[i].opus_mode;
        }
    }
    if (usb_audio_get_format(&fmt)) {
        n = snprintf(json, STATUS_JSON_BYTES,
                     "{\"name\":\"" NETWORK_REMOTE_NAME "\",\"streaming\":true,\"sample_rate\":%lu,\"channels\":%u,\"bits\":%u,\"bytes_per_sample\":%u,\"version\":\"%s\",\"build\":\"%s\"",
                     (unsigned long)fmt.sample_rate, fmt.channels, fmt.bit_resolution, fmt.subframe_size,
                     FTX1_VERSION, build_info_get());
    } else {
        n = snprintf(json, STATUS_JSON_BYTES, "{\"name\":\"" NETWORK_REMOTE_NAME "\",\"streaming\":false,\"version\":\"%s\",\"build\":\"%s\"", FTX1_VERSION, build_info_get());
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        acc_scope_stats_t acc;
        acc_scope_get_stats(&acc);
        char acc_reason[2 * sizeof(acc.reason) + 1];
        json_escape(acc.reason, acc_reason, sizeof(acc_reason));
        const uint64_t usb_in_dhz = usb_input_rate_dhz();
        wifi_ap_record_t ap;
        const bool have_ap = esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
        const int rssi = have_ap ? ap.rssi : 0;
        // Which access point (several may share the SSID) and its channel
        char bssid[18] = "", ssid[2 * 32 + 1] = "";
        if (have_ap) {
            json_escape((const char *)ap.ssid, ssid, sizeof(ssid));
            snprintf(bssid, sizeof(bssid), "%02x:%02x:%02x:%02x:%02x:%02x", ap.bssid[0], ap.bssid[1],
                     ap.bssid[2], ap.bssid[3], ap.bssid[4], ap.bssid[5]);
        }
        // The board's IPv4 address (two boards on one LAN: which one this page talks to)
        char ip[16] = "";
        esp_netif_ip_info_t ip_info;
        esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
        if (sta && esp_netif_get_ip_info(sta, &ip_info) == ESP_OK && ip_info.ip.addr) {
            snprintf(ip, sizeof(ip), IPSTR, IP2STR(&ip_info.ip));
        }
        // The optional W5500 Ethernet's address ("" while it is down or not built in)
        char eth_ip[16] = "";
        esp_netif_t *eth = esp_netif_get_handle_from_ifkey("ETH_DEF");
        if (eth && esp_netif_get_ip_info(eth, &ip_info) == ESP_OK && ip_info.ip.addr) {
            snprintf(eth_ip, sizeof(eth_ip), IPSTR, IP2STR(&ip_info.ip));
        }
        // The last USB audio loss and bus reset: reason, seconds ago and the internal RAM at that moment
        char usb_loss[112], usb_reset[112];
        {
            usb_audio_event_t ev[2];
            usb_audio_last_events(&ev[0], &ev[1]);
            char *out[2] = {usb_loss, usb_reset};
            for (int i = 0; i < 2; i++) {
                if (!ev[i].reason) {
                    strcpy(out[i], "null");
                    continue;
                }
                snprintf(out[i], sizeof(usb_loss), "{\"reason\":\"%s\",\"age_s\":%lu,\"int_free\":%lu,\"int_min\":%lu}",
                         ev[i].reason, (unsigned long)((esp_timer_get_time() - ev[i].at_us) / 1000000),
                         (unsigned long)ev[i].int_free, (unsigned long)ev[i].int_min);
            }
        }
        // heap_* include PSRAM when it is enabled; int_* are the internal RAM only
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"cert_covers_ip\":%s,\"cert_covers_host\":%s,\"cert_sha256\":\"%s\",\"cert_source\":\"%s\","
                      "\"boot_id\":%lu,\"uptime_s\":%lu,\"heap_free\":%lu,\"heap_min\":%lu,\"heap_block\":%lu,"
                      "\"int_free\":%lu,\"int_min\":%lu,\"int_block\":%lu,\"dram_free\":%lu,\"dram_min\":%lu,\"rssi\":%d,\"ssid\":\"%s\",\"wifi_ch\":%u,\"bssid\":\"%s\",\"ip\":\"%s\",\"eth_ip\":\"%s\","
                      "\"conn_opened\":%u,\"conn_closed\":%u,\"tls_handshake_errors\":%u,"
                      "\"stream\":{\"active\":%s,\"starts\":%lu,\"chunks\":%lu,\"usb_timeouts\":%lu,\"slow_sends\":%lu,\"max_send_ms\":%lu,"
                      "\"buf_ms\":%lu,\"buf_max_ms\":%lu,\"overflows\":%lu,\"backlog_max_ms\":%lu,\"net_drop_ms\":%lu,\"stuck_ends\":%lu,\"rate\":%lu,\"usb_in_hz\":%lu.%lu,"
                      "\"usb_bus_resets\":%lu,\"usb_last_loss\":%s,\"usb_last_reset\":%s,\"rx_paused\":%s,"
                      "\"id\":%lu,\"codec\":\"%s\"},"
                      "\"acc\":{\"enabled\":%s,\"fps\":%lu,\"frames\":%lu,\"accepted\":%lu,\"rejected\":%lu,\"vfo_range_tx\":%lu,"
                      "\"age_ms\":%ld,\"last_len\":%lu,\"last_reject\":\"%s\","
                      "\"rej\":{\"length\":%lu,\"not_ftdx10\":%lu,\"vfo_copies\":%lu,\"vfo_range\":%lu,"
                      "\"span\":%lu,\"cat\":%lu},\"clients\":%lu,"
                      "\"lens\":[%lu,%lu,%lu,%lu,%lu,%lu,%lu,%lu],\"gap_ms\":[%lu,%lu],\"short_run\":%lu,\"resyncs\":%lu}",
                      https_identity_covers_ip() ? "true" : "false", https_identity_covers_host() ? "true" : "false",
                      https_identity_fingerprint(), https_identity_source(),
                      (unsigned long)s_boot_id, (unsigned long)(esp_timer_get_time() / 1000000),
                      (unsigned long)esp_get_free_heap_size(),
                      (unsigned long)esp_get_minimum_free_heap_size(),
                      (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_8BIT),
                      (unsigned long)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                      (unsigned long)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
                      (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
                      (unsigned long)heap_caps_get_free_size(DRAM_MAIN_CAPS),
                      (unsigned long)heap_caps_get_minimum_free_size(DRAM_MAIN_CAPS),
                      rssi, ssid, have_ap ? (unsigned)ap.primary : 0u, bssid, ip, eth_ip,
                      atomic_load(&s_tls_opened), atomic_load(&s_tls_closed), atomic_load(&s_tls_handshake_errors),
                      ls.active ? "true" : "false",
                      (unsigned long)s_st_starts, (unsigned long)ls.chunks,
                      (unsigned long)s_st_usb_timeouts, (unsigned long)ls.slow_sends,
                      (unsigned long)ls.max_send_ms,
                      (unsigned long)ls.buf_ms, (unsigned long)ls.buf_max_ms, (unsigned long)ls.overflows,
                      (unsigned long)ls.backlog_max_ms, (unsigned long)ls.net_drop_ms,
                      (unsigned long)s_st_stuck_ends,
                      (unsigned long)ls.rate, (unsigned long)(usb_in_dhz / 10), (unsigned long)(usb_in_dhz % 10),
                      (unsigned long)usb_audio_bus_resets(), usb_loss, usb_reset, usb_audio_rx_paused() ? "true" : "false",
                      (unsigned long)ls.id, ls.codec,
                      acc.enabled ? "true" : "false", (unsigned long)acc.fps, (unsigned long)acc.frames,
                      (unsigned long)acc.accepted, (unsigned long)acc.rejected, (unsigned long)acc.vfo_range_tx,
                      acc.age_ms == UINT32_MAX ? -1L : (long)acc.age_ms, (unsigned long)acc.last_len, acc_reason,
                      (unsigned long)acc.rej[1], (unsigned long)acc.rej[2], (unsigned long)acc.rej[3],
                      (unsigned long)acc.rej[4], (unsigned long)acc.rej[5], (unsigned long)acc.rej[6],
                      (unsigned long)atomic_load(&s_scope_clients),
                      (unsigned long)acc.lens[0], (unsigned long)acc.lens[1], (unsigned long)acc.lens[2],
                      (unsigned long)acc.lens[3], (unsigned long)acc.lens[4], (unsigned long)acc.lens[5],
                      (unsigned long)acc.lens[6], (unsigned long)acc.lens[7],
                      (unsigned long)acc.gap_min_ms, (unsigned long)acc.gap_max_ms,
                      (unsigned long)acc.short_run, (unsigned long)acc.resyncs);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        // The Opus encoder of that stream's channel mode: encode time per 20 ms frame over the last 10 s
        opus_stream_stats_t op;
        opus_stream_get_stats(ls_opus_mode, &op);
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"opus\":{\"active\":%s,\"rate\":%lu,\"channels\":%lu,\"bitrate\":%lu,\"complexity\":%lu,"
                      "\"packets\":%lu,\"errors\":%lu,\"dropped\":%lu,\"bytes\":%lu,"
                      "\"enc_avg_us\":%lu,\"enc_max_us\":%lu,\"enc_peak_us\":%lu}",
                      op.active ? "true" : "false", (unsigned long)op.rate, (unsigned long)op.channels,
                      (unsigned long)op.bitrate, (unsigned long)op.complexity, (unsigned long)op.packets,
                      (unsigned long)op.errors, (unsigned long)op.dropped, (unsigned long)op.bytes,
                      (unsigned long)op.enc_avg_us, (unsigned long)op.enc_max_us, (unsigned long)op.enc_peak_us);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        // The board's own Opus speed, measured once after boot: [avg, max, min] us per 20 ms frame
        opus_bench_t b;
        opus_stream_get_bench(&b);
        n += snprintf(json + n, STATUS_JSON_BYTES - n, ",\"opus_available\":%s,\"opus_bench\":{\"done\":%s",
                      RX_OPUS_ENABLED ? "true" : "false", b.done ? "true" : "false");
        for (unsigned i = 0; i < OPUS_BENCH_CASES && b.done && n > 0 && (size_t)n < STATUS_JSON_BYTES; i++) {
            n += snprintf(json + n, STATUS_JSON_BYTES - n, ",\"%s\":[%lu,%lu,%lu]", opus_stream_bench_name(i),
                          (unsigned long)b.avg_us[i], (unsigned long)b.max_us[i], (unsigned long)b.min_us[i]);
        }
        if (n > 0 && (size_t)n < STATUS_JSON_BYTES) n += snprintf(json + n, STATUS_JSON_BYTES - n, "}");
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        // The internal heap's lowest point: when (ms since boot) and what ran then
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"int_low\":{\"min\":%lu,\"at_ms\":%lu,\"tls_open\":%lu,\"listeners\":%lu,\"opus\":%s}",
                      (unsigned long)s_int_low.min, (unsigned long)s_int_low.at_ms, (unsigned long)s_int_low.tls_open,
                      (unsigned long)s_int_low.listeners, s_int_low.opus ? "true" : "false");
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        // The Opus task as a whole (shared by all Opus listeners): per 20 ms of audio, and its catch-ups
        const opus_load_t ol = s_opus_load;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"opus_task\":{\"running\":%s,\"busy_us\":%lu,\"dec_us\":%lu,\"skips\":%lu,\"skipped_ms\":%lu}",
                      s_hub.opus_running ? "true" : "false", (unsigned long)ol.busy_us, (unsigned long)ol.dec_us,
                      (unsigned long)ol.skips, (unsigned long)ol.skipped_ms);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        // Everyone listening now: the count is a resource guard (CONFIG_RX_STREAM_MAX_LISTENERS)
        n += snprintf(json + n, STATUS_JSON_BYTES - n, ",\"listeners\":%u,\"max_listeners\":%d,\"listeners_refused\":%lu,"
                      "\"listeners_low_ram\":%lu,\"listener_list\":[", s_hub.listeners, MAX_LISTENERS,
                      (unsigned long)s_st_refused, (unsigned long)s_st_low_ram);
        bool first = true;
        for (int i = 0; i < MAX_LISTENERS && n > 0 && (size_t)n < STATUS_JSON_BYTES; i++) {
            const listener_stats_t st = s_listeners[i].st;
            if (!st.active) continue;
            n += snprintf(json + n, STATUS_JSON_BYTES - n,
                          "%s{\"id\":%lu,\"codec\":\"%s\",\"rate\":%lu,\"ch\":%u,\"age_s\":%lu,\"chunks\":%lu,"
                          "\"net_drop_ms\":%lu,\"overflows\":%lu}",
                          first ? "" : ",", (unsigned long)st.id, st.codec, (unsigned long)st.rate, st.channels,
                          (unsigned long)((esp_timer_get_time() - st.started_us) / 1000000), (unsigned long)st.chunks,
                          (unsigned long)st.net_drop_ms, (unsigned long)st.overflows);
            first = false;
        }
        if (n > 0 && (size_t)n < STATUS_JSON_BYTES) n += snprintf(json + n, STATUS_JSON_BYTES - n, "]");
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        usb_audio_output_format_t output;
        const bool present = usb_audio_get_output_format(&output);
        char rates[11 * CONFIG_UAC_FREQ_NUM_MAX + 1] = {0};
        size_t used = 0;
        for (unsigned i = 0; i < output.rate_count; i++) {
            used += snprintf(rates + used, sizeof(rates) - used, "%s%lu",
                             i ? "," : "", (unsigned long)output.rates[i]);
        }
        char range[48] = {0};
        if (output.rate_max > 0) {
            snprintf(range, sizeof(range), ",\"rate_min\":%lu,\"rate_max\":%lu",
                     (unsigned long)output.rate_min, (unsigned long)output.rate_max);
        }
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"tx_audio\":{\"present\":%s,\"rates\":[%s],\"channels\":%u,\"bits\":%u,\"mps\":%u%s}}",
                      present ? "true" : "false", rates, output.channels, output.bits, output.mps, range);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const tx_state_t tx = tx_get_state();
        const usb_tx_stats_t audio = usb_audio_tx_stats();
        const usb_tx_transfer_stats_t transfers = usb_audio_tx_transfer_stats();
        const char *phase = tx.phase == TX_KEYED ? "KEYED" : tx.phase == TX_ARMED ? "ARMED" : "IDLE";
        char reason[32], swr[16], po[8];
        if (tx.swr_valid) {
            snprintf(swr, sizeof(swr), "%u.%02u", tx.swr / 100, tx.swr % 100);
        } else {
            strcpy(swr, "null");
        }
        if (tx.po_valid) {
            snprintf(po, sizeof(po), "%u", tx.po_raw);
        } else {
            strcpy(po, "null");
        }
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"tx\":{\"state\":\"%s\",\"owner\":%lu,\"left_s\":%u,\"reason\":\"%s\","
                      "\"stopping\":%s,\"rx_confirmed\":%s,\"off_attempts\":%u,\"off_error\":%d,"
                      "\"audio_rate\":%u,\"underruns\":%u,\"written_bytes\":%u,"
                      "\"completed_bytes\":%u,\"completed_packets\":%u,\"failed_packets\":%u,\"pcm_peak\":%u,\"submit_error\":%d,"
                      "\"swr\":%s,\"swr_raw\":%u,\"po\":%s,\"po_raw\":%u}}",
                      phase, (unsigned long)tx.owner, tx.left_s, tx_reason(&tx, reason),
                      tx.stopping ? "true" : "false", tx.rx_confirmed ? "true" : "false", tx.off_attempts, tx.off_error,
                      audio.audio_rate, audio.underruns, audio.written_bytes,
                      transfers.completed_bytes, transfers.completed_packets, transfers.failed_packets,
                      transfers.pcm_peak, transfers.submit_error,
                      swr, tx.swr_raw, po, tx.po_raw);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const cat_write_stats_t cat = cat_get_write_stats();
        char rejected[CAT_LOG_TEXT_LEN], rejected_json[2 * CAT_LOG_TEXT_LEN + 1], rejected_age[12];
        uint32_t age_s;
        const bool any_rejected = cat_last_rejected(rejected, sizeof(rejected), &age_s);
        json_escape(rejected, rejected_json, sizeof(rejected_json));   // bytes we sent, escaped anyway
        snprintf(rejected_age, sizeof(rejected_age), any_rejected ? "%lu" : "null", (unsigned long)age_s);
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"cat_last_rejected\":\"%s\",\"cat_last_rejected_age_s\":%s"
                      ",\"cat_rejected_commands\":%u,\"cat_write\":{\"budget_ms\":%u,\"keyed_poll_budget_ms\":%u,"
                      "\"all\":{\"calls\":%u,\"timeouts\":%u,\"over_budget\":%u,\"max_us\":%u},"
                      "\"keyed\":{\"calls\":%u,\"timeouts\":%u,\"over_budget\":%u,\"max_us\":%u},"
                      "\"meters\":{\"calls\":%u,\"timeouts\":%u,\"over_budget\":%u,\"max_us\":%u}}}",
                      rejected_json, rejected_age, cat_rejected_commands(), cat.budget_ms, cat.keyed_poll_budget_ms, cat.all.calls, cat.all.timeouts, cat.all.over_budget, cat.all.max_us,
                      cat.keyed.calls, cat.keyed.timeouts, cat.keyed.over_budget, cat.keyed.max_us,
                      cat.meters.calls, cat.meters.timeouts, cat.meters.over_budget, cat.meters.max_us);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const ft8_tx_status_t ft8 = ft8_tx_status(0);
        const ft8_audio_stats_t audio = usb_audio_ft8_stats();
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"ft8_tx\":{\"armed\":%s,\"sent\":%u,\"clock\":\"%s\","
                      "\"age_ms\":%" PRId64 ",\"offset_ms\":%" PRId64 ",\"rtt_ms\":%u,\"usb_lead_ms\":%u,"
                      "\"preparing\":%s,\"prepare_ms\":%u,\"reason\":\"%s\",\"audio\":{\"max_task_gap_us\":%u,\"late_threshold_us\":%u",
                      ft8.armed ? "true" : "false", ft8.sent, ft8.clock, ft8.age_ms,
                      ft8.offset_ms, ft8.rtt_ms, ft8.lead_ms,
                      ft8.preparing ? "true" : "false", ft8.prepare_ms, ft8.reason, audio.max_task_gap_us, USB_FT8_LATE_GAP_US);
        const struct { const char *name; ft8_audio_event_t event; } events[] = {
            {"task_late", audio.task_late}, {"write_timeout", audio.write_timeout},
            {"write_failed", audio.write_failed}, {"iso_failed", audio.iso_failed},
            {"iso_short", audio.iso_short}, {"queue_empty", audio.queue_empty},
        };
        for (size_t i = 0; i < sizeof(events) / sizeof(*events) && n > 0 && (size_t)n < STATUS_JSON_BYTES; ++i) {
            const ft8_audio_event_t event = events[i].event;
            n += snprintf(json + n, STATUS_JSON_BYTES - n,
                          ",\"%s\":{\"count\":%u,\"first_ms\":%d,\"last_ms\":%d}",
                          events[i].name, event.count, event.count ? event.first_ms : -1,
                          event.count ? event.last_ms : -1);
        }
        if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
            n += snprintf(json + n, STATUS_JSON_BYTES - n, "}}}");
        }
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const tx_voice_stats_t voice = tx_voice_stats();
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"tx_voice\":{\"level_ms\":%u,\"target_ms\":%u,\"underruns\":%u,"
                      "\"dropped_frames\":%u,\"rate_ppm\":%d}}",
                      voice.level_ms, voice.target_ms, voice.underruns, voice.dropped_frames, voice.rate_ppm);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const rigctld_stats_t rigctl = rigctld_stats();
        char last_rejected[2 * sizeof(rigctl.last_rejected) + 1];
        json_escape(rigctl.last_rejected, last_rejected, sizeof(last_rejected));
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"lwip\":{\"sockets_used\":%u,\"socket_limit\":%u},"
                      "\"rigctld\":{\"enabled\":%s,\"listening\":%s,\"port\":%u,"
                      "\"clients\":%u,\"commands\":%u,\"rejected\":%u,\"debug\":%s,\"last_rejected\":\"%s\","
                      "\"sockets_used\":%u,\"opened\":%u,\"closed\":%u,\"accept_errors\":%u,"
                      "\"send_errors\":%u,\"send_timeouts\":%u}}",
                      lwip_sockets_used(), (unsigned)CONFIG_LWIP_MAX_SOCKETS,
                      rigctl.enabled ? "true" : "false", rigctl.listening ? "true" : "false",
                      rigctl.port, rigctl.clients, rigctl.commands, rigctl.rejected,
                      rigctl.debug ? "true" : "false", last_rejected,
                      rigctl.clients + rigctl.listening, rigctl.opened, rigctl.closed,
                      rigctl.accept_errors, rigctl.send_errors, rigctl.send_timeouts);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const yaesu_catd_stats_t yaesu = yaesu_catd_stats();
        char last_rejected[2 * sizeof(yaesu.last_rejected) + 1];
        json_escape(yaesu.last_rejected, last_rejected, sizeof(last_rejected));
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"yaesu_cat\":{\"enabled\":%s,\"listening\":%s,\"port\":%u,\"clients\":%u,"
                      "\"commands\":%u,\"writes\":%u,\"rejected\":%u,\"debug\":%s,\"last_rejected\":\"%s\","
                      "\"opened\":%u,\"closed\":%u,\"accept_errors\":%u,\"send_errors\":%u}}",
                      yaesu.enabled ? "true" : "false", yaesu.listening ? "true" : "false",
                      yaesu.port, yaesu.clients, yaesu.commands, yaesu.writes, yaesu.rejected,
                      yaesu.debug ? "true" : "false", last_rejected,
                      yaesu.opened, yaesu.closed, yaesu.accept_errors, yaesu.send_errors);
    }
    if (n > 0 && (size_t)n < STATUS_JSON_BYTES) {
        const tci_stats_t tci = tci_stats();
        char last_error[2 * sizeof(tci.last_error) + 1], tx_last[2 * sizeof(tci.tx_last) + 1];
        json_escape(tci.last_error, last_error, sizeof(last_error));
        json_escape(tci.tx_last, tx_last, sizeof(tx_last));
        n--;
        n += snprintf(json + n, STATUS_JSON_BYTES - n,
                      ",\"tci\":{\"enabled\":%s,\"listening\":%s,\"read_only\":%s,\"port\":%u,\"clients\":%u,"
                      "\"audio_clients\":%u,\"opened\":%u,\"refused\":%u,\"commands\":%u,\"writes\":%u,"
                      "\"blocks\":%u,\"dropped\":%u,\"last_error\":\"%s\",\"tx_allowed\":%s,\"tx_keyed\":%s,"
                      "\"tx_starts\":%u,\"tx_refused\":%u,\"tx_blocks\":%u,\"tx_last\":\"%s\"}}",
                      tci.enabled ? "true" : "false", tci.listening ? "true" : "false",
                      tci.read_only ? "true" : "false", tci.port, tci.clients, tci.audio_clients, tci.opened,
                      tci.refused, tci.commands, tci.writes, tci.blocks, tci.dropped, last_error,
                      tci.tx_allowed ? "true" : "false", tci.tx_keyed ? "true" : "false", tci.tx_starts,
                      tci.tx_refused, tci.tx_blocks, tx_last);
    }
    const esp_err_t err = send_json(req, json, n, STATUS_JSON_BYTES);
    free(json);
    return err;
}

static esp_err_t tune_post_handler(httpd_req_t *req)
{
    web_user_t who;
    if (!web_auth_check_user(req, USER_ROLE_OPERATOR, true, &who)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (!who.may_tx) {
        // TUNE keys the tuner's carrier: only for a user with the TX flag
        httpd_resp_set_status(req, "403 Forbidden");
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"this user may not transmit\"}");
    }
    if (req->content_len != 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Empty request required");
    if (!app_config_tx_enabled()) {
        httpd_resp_set_status(req, "403 Forbidden");
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"TX disabled\"}");
    }
    cat_state_t state;
    cat_get_state(&state);
    if (state.tx_cat || state.tx_radio) {
        httpd_resp_set_status(req, "409 Conflict");
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"PTT active\"}");
    }
    const esp_err_t err = cat_tune_start(-1);
    if (err == ESP_OK) return httpd_resp_sendstr(req, "{\"ok\":true}");
    httpd_resp_set_status(req, "409 Conflict");
    const char *why = cat_tune_why();   // fixed ASCII strings, no JSON escaping needed
    char body[96];
    snprintf(body, sizeof(body), "{\"ok\":false,\"error\":\"%s\"}", why[0] ? why : "TUNE failed");
    return httpd_resp_sendstr(req, body);
}

static esp_err_t antenna_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len != 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Empty request required");
    char query[24], value[8];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK ||
        httpd_query_key_value(query, "n", value, sizeof(value)) != ESP_OK ||
        (strcmp(value, "0") != 0 && strcmp(value, "1") != 0))
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "n must be 0 or 1");
    cat_state_t st; cat_get_state(&st);
    if (!st.connected) {
        httpd_resp_set_status(req, "409 Conflict");
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"radio unavailable\"}");
    }
    if (st.rig != CAT_RIG_FTX1 || st.tx_power_head == 1) {
        httpd_resp_set_status(req, "409 Conflict");
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"not optima\"}");
    }
    if (st.tx_power_head != 2) {
        httpd_resp_set_status(req, "409 Conflict");
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"radio unavailable\"}");
    }
    const esp_err_t err = cat_set_hf_ant(value[0] - '0');
    if (err == ESP_OK) return httpd_resp_sendstr(req, "{\"ok\":true}");
    httpd_resp_set_status(req, "409 Conflict");
    if (st.tune_active) return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"tuning\"}");
    if (st.tx_cat || st.tx_radio) return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"TX active\"}");
    return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"radio unavailable\"}");
}

static esp_err_t tuner_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len != 0) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Empty request required");
    char query[24], value[8];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK ||
        httpd_query_key_value(query, "on", value, sizeof(value)) != ESP_OK ||
        (strcmp(value, "0") != 0 && strcmp(value, "1") != 0))
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "on must be 0 or 1");
    const esp_err_t err = cat_tuner_set(value[0] == '1');
    if (err == ESP_OK) return httpd_resp_sendstr(req, "{\"ok\":true}");
    httpd_resp_set_status(req, "409 Conflict");
    if (err == ESP_ERR_INVALID_SIZE) return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"tuner: HF/50 MHz only\"}");
    cat_state_t st; cat_get_state(&st);
    if (st.tune_active) return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"tuning\"}");
    if (st.tx_cat || st.tx_radio) return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"TX active\"}");
    if (st.rig == CAT_RIG_FTX1 && ((st.tx_power_head == 2 && st.antenna_select >= 0 &&
                                  st.antenna_select <= 1 && st.tuner_type[st.antenna_select] == 3) ||
                                  (st.tx_power_head == 1 && st.tuner_select == 3)))
        return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"ATAS\"}");
    return httpd_resp_sendstr(req, "{\"ok\":false,\"error\":\"radio unavailable\"}");
}

/** GET /sm: only the S meters and TX, about 60 bytes instead of the 1.3 KB of /cat. The page's Mobile mode reads
 *  it 4 times a second between the /cat reads, once a second, so the meter keeps moving on mobile data. */
static esp_err_t sm_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) {
        return ESP_OK;
    }
    cat_state_t st;
    cat_get_state(&st);
    char json[80];
    const int n = snprintf(json, sizeof(json), "{\"connected\":%s,\"tx\":%s,\"s_main\":%u,\"s_sub\":%u}",
                           st.connected ? "true" : "false", st.tx ? "true" : "false", st.s_main, st.s_sub);
    return send_json(req, json, n, sizeof(json));
}

static esp_err_t cat_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) {
        return ESP_OK;
    }
    cat_state_t st;
    char note[2 * sizeof(st.last_error) + 1], write_error[2 * sizeof(st.write_error) + 1];
    char json[CAT_JSON_BYTES];
    cat_get_state(&st);
    if (cat_modes_swapped(&st)) {
        // FTDX10 with VFO-B active: the radio's MD0 / MD1 are B / A; the page wants A / B
        const char raw = st.mode_main_raw;
        char name[sizeof(st.mode_main)];
        strlcpy(name, st.mode_main, sizeof(name));
        st.mode_main_raw = st.mode_sub_raw;
        strlcpy(st.mode_main, st.mode_sub, sizeof(st.mode_main));
        st.mode_sub_raw = raw;
        strlcpy(st.mode_sub, name, sizeof(st.mode_sub));
    }
    json_escape(st.write_error, write_error, sizeof(write_error));
    json_escape(st.last_error, note, sizeof(note));   // contains bytes echoed by the radio
    char rig_name[2 * sizeof(st.rig_name) + 1];
    char rig_id[2 * sizeof(st.rig_id) + 1];
    json_escape(st.rig_name, rig_name, sizeof(rig_name));
    json_escape(st.rig_id, rig_id, sizeof(rig_id));      // only alphanumerics or '?', escaped anyway
    int n = snprintf(json, sizeof(json),
             "{\"connected\":%s,\"rig\":\"%s\",\"rig_id\":\"%s\",\"dual_rx\":%s,\"can_control\":%s,"
             "\"c4fm\":%s,\"sq_max\":%u,\"freq_min\":%lu,\"freq_max\":%lu,"
             "\"busy\":%s,\"tx\":%s,\"tune_active\":%s,\"tune_result\":\"%s\",\"tune_swr\":%u,\"antenna_select\":%d,\"tuner_type\":[%d,%d],\"ant2_op\":%d,\"tuner_select\":%d,\"tuner_on\":%d,\"head\":%u,\"s_main\":%u,\"s_sub\":%u,"
             "\"freq_main\":%lu,\"freq_sub\":%lu,"
             "\"mode_main\":\"%s\",\"mode_sub\":\"%s\","
             "\"mode_main_raw\":\"%c\",\"mode_sub_raw\":\"%c\","
             "\"vol_main\":%u,\"vol_sub\":%u,"
             "\"sq_main\":%u,\"sq_sub\":%u,"
             "\"notch_main\":%s,\"notch_sub\":%s,\"notch_hz_main\":%u,\"notch_hz_sub\":%u,"
             "\"age_ms\":%lu,\"devices\":%u,\"cp210x\":%u,\"answered\":%u,\"waiting_for_cat\":%s,\"cat_usb_resets\":%u,\"note\":\"%s\"}",
             st.connected ? "true" : "false", rig_name, rig_id,
             st.dual_rx ? "true" : "false", st.can_control ? "true" : "false", st.c4fm ? "true" : "false",
             st.sq_max, (unsigned long)st.freq_min, (unsigned long)st.freq_max,
             st.busy ? "true" : "false",
             st.tx ? "true" : "false",
             st.tune_active ? "true" : "false",
             st.tune_result == 1 ? "ok" : st.tune_result == 2 ? "hi-swr" : st.tune_result == 3 ? "no-start" : "",
             (unsigned)st.tune_swr,
             st.antenna_select, st.tuner_type[0], st.tuner_type[1], st.ant2_op, st.tuner_select, st.tuner_on,
             st.tx_power_head, st.s_main, st.s_sub,
             (unsigned long)st.freq_main, (unsigned long)st.freq_sub,
             st.mode_main, st.mode_sub,
             safe_mode_char(st.mode_main_raw),
             safe_mode_char(st.mode_sub_raw),
             st.vol_main, st.vol_sub,
             st.sq_main, st.sq_sub,
             st.notch_main ? "true" : "false", st.notch_sub ? "true" : "false",
             st.notch_hz_main, st.notch_hz_sub,
             (unsigned long)st.age_ms, st.devices, st.cp210x, st.answered,
             st.waiting_for_cat ? "true" : "false", st.cat_usb_resets, note);
    if (n > 0 && (size_t)n < sizeof(json)) {
        const char *rx_vfo = st.connected && st.rx_vfo_known
                           ? (st.rx_vfo_sub ? "\"sub\"" : "\"main\"") : "null";
        char ifs[2][8];
        for (int i = 0; i < 2; i++) {
            if (st.if_shift_known[i]) snprintf(ifs[i], sizeof(ifs[i]), "%d", st.if_shift[i]);
            else strcpy(ifs[i], "null");
        }
        const char *tx_vfo = st.connected && st.tx_vfo == CAT_TX_VFO_MAIN ? "\"main\"" :
                             st.connected && st.tx_vfo == CAT_TX_VFO_SUB ? "\"sub\"" : "null";
        // TX power for the TX panel: the setting and the most the radio's current source allows
        char power[8] = "null";
        unsigned power_max = 0;
        if (st.connected && st.tx_power_w >= 0) {
            snprintf(power, sizeof(power), "%d", st.tx_power_w);
            power_max = st.rig == CAT_RIG_FTX1 ? (st.tx_power_head == 1 ? 10u : st.tx_power_head == 2 ? 100u : 0u)
                                               : st.rig == CAT_RIG_FTDX10 ? 100u : 0u;
        }
        char level[8] = "null";
        if (st.connected && st.scope_level_known) snprintf(level, sizeof(level), "%d", st.scope_level_x10);
        // CW pitch in Hz (KP code 0-75 = 300-1050 Hz in 10 Hz steps), for the CW decoder's RIG button
        char pitch[8] = "null";
        // Filter width (SH code, -1 unread) per receiver; the FTDX10's one receiver is the active VFO's
        int width[2] = {-1, -1};
        if (st.connected && st.dual_rx) {
            width[0] = st.width_code[0];
            width[1] = st.width_code[1];
        } else if (st.connected && st.rx_vfo_known) {
            width[0] = st.width_code[st.rx_vfo_sub];
        }
        if (st.connected && st.key_pitch >= 0 && st.key_pitch <= 75) snprintf(pitch, sizeof(pitch), "%d", 300 + 10 * st.key_pitch);
        n--;
        n += snprintf(json + n, sizeof(json) - n,
                      ",\"cat_console\":%s,\"tx_voice_source\":%u,\"tx_enabled\":%s,\"tx_cat\":%s,\"tx_radio\":%s,\"tx_radio_known\":%s,"
                      "\"rx_vfo\":%s,\"tx_vfo\":%s,\"write_error_seq\":%lu,\"write_error\":\"%s\","
                      "\"pa_bands\":%u,\"att_max\":%u,\"preamp\":[%d,%d,%d],\"att\":%d,\"rfg\":[%d,%d],\"agc\":[%d,%d],"
                      "\"nb_switch\":%s,\"dnr_max\":%u,\"nb\":[%d,%d],\"nb_level\":[%d,%d],\"dnr\":[%d,%d],"
                      "\"dnr_level\":[%d,%d],\"dnf\":[%d,%d],\"ifs\":[%s,%s],\"scope_level_x10\":%s,\"tx_power\":%s,\"tx_power_max\":%u,"
                      "\"key_pitch_hz\":%s,\"width\":[%d,%d],\"roofing\":%d,"
                      "\"rtty_mark_hz\":%d,\"rtty_mark_code\":%d,\"rtty_rev\":%d}",
                      app_config_cat_console_enabled() ? "true" : "false",
                      (unsigned)st.voice_source, app_config_tx_enabled() ? "true" : "false",
                      st.tx_cat ? "true" : "false", st.tx_radio ? "true" : "false",
                      st.tx_radio_known ? "true" : "false", rx_vfo, tx_vfo, (unsigned long)st.write_error_seq, write_error,
                      st.connected ? st.pa_bands : 0u, st.att_max, st.preamp[0], st.preamp[1], st.preamp[2], st.att,
                      st.rf_gain[0], st.rf_gain[1], st.agc[0], st.agc[1],
                      st.nb_switch ? "true" : "false", st.connected ? st.dnr_max : 0u,
                      st.nb_on[0], st.nb_on[1], st.nb_level[0], st.nb_level[1], st.dnr_on[0], st.dnr_on[1],
                      st.dnr_level[0], st.dnr_level[1], st.dnf[0], st.dnf[1], ifs[0], ifs[1], level, power, power_max,
                      pitch, width[0], width[1], st.connected ? st.roofing : -1,
                      st.connected ? cat_rtty_mark_hz(&st) : 0, st.connected ? st.rtty_mark_code : -1,
                      st.connected ? st.rtty_pol_code : -1);
    }
    if (n > 0 && (size_t)n < sizeof(json) - 24) {
        // The ACC scope may run without CAT (no radio on the USB port): the page then shows it all the same
        acc_scope_stats_t acc;
        acc_scope_get_stats(&acc);
        n--;
        n += snprintf(json + n, sizeof(json) - n, ",\"acc_live\":%s}",
                      acc.enabled && acc.age_ms < 2000 ? "true" : "false");
    }
    return send_json(req, json, n, sizeof(json));
}

// ---- POST /cat: strict, allocation free JSON reader ------------------------------------------------
// Accepted body: one flat JSON object, e.g. {"target":"sub","freq":14074000,"mode":"USB"}
//   target  "main" | "sub"                 (default "main")
//   freq    integer Hz                     (range checked again in cat.c)
//   mode    string, one of the CAT mode names or a single mode code
//   vol, sq integer 0-255
//   notch   0 | 1 | false | true           notch_hz integer 10-3200
//   power   0 | 1 | false | true
//   preamp  0-2 (with pa_band 0-2 on the FTX-1)   att 0-3   rfg 0-255   agc 0-4   (range checked again in cat.c)
//   nb, dnr, dnf  0 | 1 | false | true   nb_level 0-10   dnr_level 0-15 (with nb / dnr)   ifs -1200..1200
//   width 0-23 (filter width code)   roofing 1 | 2 | 4 | 5 (FTDX10: 12 kHz, 3 kHz, 500 Hz, 300 Hz)
//   scope_span 0-9 (FTDX10 scope span, 1 kHz - 1 MHz)   scope_level -300..300 (tenths of a dB, steps of 5)
//   action  "swap" | "copy_main_to_sub" | "copy_sub_to_main"
//   raw     the CAT LOG console line, e.g. "FA014074000;" (alone; allow-list checked, never transmit)
// Unknown or repeated keys, escapes, nesting and trailing data are rejected. There is no way to send a
// raw CAT string.
typedef struct {
    bool sub;
    bool has_target;
    bool has_freq;
    uint32_t freq;
    bool has_mode;
    char mode[16];
    bool has_vol;
    uint8_t vol;
    bool has_sq;
    uint8_t sq;
    bool has_notch;
    bool notch;
    bool has_notch_hz;
    uint16_t notch_hz;
    bool has_power;
    bool power;
    bool has_preamp, has_pa_band, has_att, has_rfg, has_agc;
    uint8_t preamp, pa_band, att, rfg, agc;
    bool has_nb, nb, has_nb_level, has_dnr, dnr, has_dnr_level, has_dnf, dnf, has_ifs;
    bool has_width, has_roofing;
    uint8_t width, roofing;
    uint8_t nb_level, dnr_level;
    int16_t ifs;
    bool has_scope_span;
    uint8_t scope_span;
    bool has_scope_level;
    int16_t scope_level;
    bool has_zero_in;         // CW zero in on the target receiver (the value must be true)
    bool has_action;
    char action[24];
    bool has_raw;
    char raw[CAT_CONSOLE_MAX_BYTES + 1];
    unsigned keys;            // keys in the request (raw must be alone)
} cat_req_t;

static void skip_ws(const char **p)
{
    while (**p == ' ' || **p == '\t' || **p == '\r' || **p == '\n') {
        (*p)++;
    }
}

/** A quoted string: printable ASCII, no escapes, shorter than out_size. Stops at the NUL of the input. */
static bool parse_string(const char **p, char *out, size_t out_size)
{
    if (**p != '"') {
        return false;
    }
    (*p)++;
    size_t n = 0;
    while (**p != '"') {
        const unsigned char c = (unsigned char)**p;
        if (c < 0x20 || c > 0x7e || c == '\\' || n + 1 >= out_size) {
            return false;
        }
        out[n++] = (char)c;
        (*p)++;
    }
    out[n] = '\0';
    (*p)++;
    return true;
}

/** A bare value: digits, '-' and lower-case letters (numbers, true, false, null) */
static bool parse_token(const char **p, char *out, size_t out_size)
{
    size_t n = 0;
    while ((**p >= '0' && **p <= '9') || (**p >= 'a' && **p <= 'z') || **p == '-') {
        if (n + 1 >= out_size) {
            return false;
        }
        out[n++] = **p;
        (*p)++;
    }
    out[n] = '\0';
    return n > 0;
}

typedef struct {
    uint32_t owner;      // 0 until the TX password is given (tx_auth)
    uint32_t user_id;    // the logged-in user who opened the socket (handshake)
    uint32_t user_gen;
} tx_ws_session_t;

typedef struct {
    char type[12];
    char pass[APP_CONFIG_PASS_MAX_LEN + 1];
    char message[FT8_TX_TEXT_SIZE];
    int64_t offset;
    unsigned hz, rtt, watts;
    bool on, odd;
    tx_tone_t tone;
    int dbfs;
} tx_ws_message_t;

static bool parse_tx_password(const char **p, char out[APP_CONFIG_PASS_MAX_LEN + 1])
{
    if (**p != '"') {
        return false;
    }
    ++*p;
    size_t n = 0;
    while (**p != '"') {
        unsigned char c = (unsigned char)**p;
        if (c < 0x20 || c > 0x7e || n == APP_CONFIG_PASS_MAX_LEN) {
            return false;
        }
        ++*p;
        if (c == '\\') {
            c = (unsigned char)**p;
            if (c != '\\' && c != '"') {
                return false;
            }
            ++*p;
        }
        out[n++] = (char)c;
    }
    ++*p;
    return true;
}

static bool parse_tx_message(const char *p, tx_ws_message_t *msg)
{
    skip_ws(&p);
    if (*p++ != '{') {
        return false;
    }
    enum { TYPE = 1, PASS = 2, ON = 4, TONE = 8, DBFS = 16,
           MESSAGE = 32, HZ = 64, ODD = 128, OFFSET = 256, RTT = 512, WATTS = 1024 };
    msg->dbfs = TX_TONE_DEFAULT_DBFS;
    unsigned fields = 0;
    for (;;) {
        char key[8];
        skip_ws(&p);
        if (!parse_string(&p, key, sizeof(key))) {
            return false;
        }
        skip_ws(&p);
        if (*p++ != ':') {
            return false;
        }
        skip_ws(&p);
        unsigned field;
        if (strcmp(key, "t") == 0) {
            field = TYPE;
            if (!parse_string(&p, msg->type, sizeof(msg->type))) {
                return false;
            }
        } else if (strcmp(key, "pass") == 0) {
            field = PASS;
            if (!parse_tx_password(&p, msg->pass)) {
                return false;
            }
        } else if (strcmp(key, "on") == 0) {
            field = ON;
            char token[8];
            if (!parse_token(&p, token, sizeof(token)) ||
                (strcmp(token, "true") != 0 && strcmp(token, "false") != 0)) {
                return false;
            }
            msg->on = strcmp(token, "true") == 0;
        } else if (strcmp(key, "tone") == 0) {
            field = TONE;
            char tone[8];
            if (!parse_string(&p, tone, sizeof(tone))) {
                return false;
            }
            if (strcmp(tone, "single") == 0) {
                msg->tone = TX_TONE_SINGLE;
            } else if (strcmp(tone, "dual") == 0) {
                msg->tone = TX_TONE_DUAL;
            } else if (strcmp(tone, "voice") == 0) {
                msg->tone = TX_TONE_VOICE;
            } else if (strcmp(tone, "off") != 0) {
                return false;
            }
        } else if (strcmp(key, "msg") == 0) {
            field = MESSAGE;
            if (!parse_string(&p, msg->message, sizeof(msg->message))) return false;
        } else if (strcmp(key, "hz") == 0 || strcmp(key, "rtt") == 0 || strcmp(key, "offset") == 0) {
            char token[16], *end;
            field = strcmp(key, "hz") == 0 ? HZ : strcmp(key, "rtt") == 0 ? RTT : OFFSET;
            if (!parse_token(&p, token, sizeof(token)) || token[0] < '0' || token[0] > '9') return false;
            long long value = strtoll(token, &end, 10);
            if (*end || (field != OFFSET && value > 3000)) return false;
            if (field == HZ) msg->hz = (unsigned)value;
            else if (field == RTT) msg->rtt = (unsigned)value;
            else msg->offset = value;
        } else if (strcmp(key, "w") == 0) {
            field = WATTS;
            char token[8], *end;
            if (!parse_token(&p, token, sizeof(token)) || token[0] < '0' || token[0] > '9') return false;
            const unsigned long value = strtoul(token, &end, 10);
            if (*end || value > 100) return false;
            msg->watts = (unsigned)value;
        } else if (strcmp(key, "odd") == 0) {
            field = ODD;
            char token[8];
            if (!parse_token(&p, token, sizeof(token)) ||
                (strcmp(token, "true") != 0 && strcmp(token, "false") != 0)) return false;
            msg->odd = strcmp(token, "true") == 0;
        } else if (strcmp(key, "dbfs") == 0) {
            field = DBFS;
            char token[5], *end;
            if (!parse_token(&p, token, sizeof(token)) || token[0] != '-' ||
                token[1] < '1' || token[1] > '9') {
                return false;
            }
            const long level = strtol(token, &end, 10);
            if (*end || level < TX_TONE_MIN_DBFS || level > TX_TONE_MAX_DBFS) {
                return false;
            }
            msg->dbfs = (int)level;
        } else {
            return false;
        }
        if (fields & field) {
            return false;
        }
        fields |= field;
        skip_ws(&p);
        if (*p == '}') {
            ++p;
            break;
        }
        if (*p++ != ',') {
            return false;
        }
    }
    skip_ws(&p);
    return *p == '\0' && ((fields == (TYPE | PASS) && strcmp(msg->type, "tx_auth") == 0) ||
                          ((fields & ~(TONE | DBFS)) == (TYPE | ON) &&
                           (!(fields & (TONE | DBFS)) || (msg->on && (fields & TONE))) && strcmp(msg->type, "ptt") == 0) ||
                          ((fields & ~DBFS) == (TYPE | MESSAGE | HZ | ODD) && strcmp(msg->type, "ft8_arm") == 0) ||
                          (fields == (TYPE | DBFS) && strcmp(msg->type, "ft8_level") == 0) ||
                          (fields == (TYPE | WATTS) && strcmp(msg->type, "power") == 0) ||
                          (fields == (TYPE | OFFSET | RTT) && strcmp(msg->type, "ft8_clock") == 0) ||
                          (fields == TYPE && (strcmp(msg->type, "hb") == 0 || strcmp(msg->type, "status") == 0 ||
                                              strcmp(msg->type, "ft8_ping") == 0 || strcmp(msg->type, "ft8_halt") == 0)));
}

static void free_tx_session(void *ctx)
{
    tx_ws_session_t *session = ctx;
    if (session->owner) {
        ft8_tx_halt(session->owner, "Client disconnected");
        tx_release(session->owner, "Client disconnected");
    }
    free(session);
}

/* The handshake carries the login cookie, the frames do not: the user is kept with the socket from here on */
static esp_err_t tx_ws_pre_handshake(httpd_req_t *req)
{
    web_user_t who;
    if (!web_auth_ws_check(req, &who)) return ESP_FAIL;
    tx_ws_session_t *session = calloc(1, sizeof(*session));
    if (!session) return ESP_FAIL;
    session->user_id = who.id;
    session->user_gen = who.gen;
    req->sess_ctx = session;
    req->free_ctx = free_tx_session;
    ESP_LOGI(TAG, "TX WebSocket opened by \"%s\"", who.name);
    return ESP_OK;
}

/** The TX JSON status sent after each control message (and the first frame of each CW burst) */
static esp_err_t send_tx_status(httpd_req_t *req, const tx_ws_session_t *session, const char *error)
{
    const tx_state_t state = tx_get_state();
    cat_state_t cat;
    cat_get_state(&cat);
    const char *tx_vfo = cat.tx_vfo == CAT_TX_VFO_MAIN ? "main" :
                         cat.tx_vfo == CAT_TX_VFO_SUB ? "sub" : "";
    const char *phase = state.phase == TX_KEYED ? "KEYED" : state.phase == TX_ARMED ? "ARMED" : "IDLE";
    const ft8_tx_status_t ft8 = ft8_tx_status(session ? session->owner : 0);
    const cw_key_status_t cw = cw_key_status(session ? session->owner : 0);
    static const char *const cw_menu[] = {"OFF", "RTS", "DTR"};
    char json[1024], reason[32];
    const int n = snprintf(json, sizeof(json),
                           "{\"t\":\"tx\",\"state\":\"%s\",\"left_s\":%u,\"reason\":\"%s\","
                           "\"on_air\":%s,\"stopping\":%s,\"rx_confirmed\":%s,\"rx_paused\":%s,\"tx_vfo\":\"%s\",\"auth\":%s,\"owner\":%s,\"error\":\"%s\","
                           "\"swr_x100\":%u,\"swr_raw\":%u,\"po_raw\":%u,\"po_valid\":%s,"
                           "\"alc_raw\":%u,\"alc_valid\":%s, "
                           "\"ft8_owned\":%s,\"ft8_preparing\":%s,\"ft8_stale\":%s,\"ft8_sent\":%u,\"ft8_reason\":\"%s\",\"ft8_clock\":\"%s\","
                           "\"cw\":%s,\"cw_line\":\"%s\",\"cw_delay_ms\":%u,\"cw_late\":%u,\"cw_queued\":%u,"
                           "\"cw_port\":%s,\"cw_port_why\":\"%s\",\"cw_menu\":\"%s\",\"bk_in\":%d}",
                           phase, state.left_s, tx_reason(&state, reason), state.on_air ? "true" : "false",
                           state.stopping ? "true" : "false", state.rx_confirmed ? "true" : "false",
                           usb_audio_rx_paused() ? "true" : "false", tx_vfo,
                           session ? "true" : "false", session && state.owner == session->owner ? "true" : "false",
                           error, state.swr, state.swr_raw, state.po_raw, state.po_valid ? "true" : "false",
                           state.alc_raw, state.alc_valid ? "true" : "false",
                           ft8.owned ? "true" : "false", ft8.preparing ? "true" : "false",
                           ft8.stale ? "true" : "false", ft8.sent, ft8.reason, ft8.clock,
                           cw.open ? "true" : "false", cw.line, cw.delay_ms, cw.late, cw.queued,
                           cat.cw_port ? "true" : "false", cat.cw_port_why, cat.cw_line >= 0 ? cw_menu[cat.cw_line] : "", cat.bk_in);
    if (n < 0 || (size_t)n >= sizeof(json)) {
        return ESP_FAIL;
    }
    httpd_ws_frame_t frame = {.type = HTTPD_WS_TYPE_TEXT, .payload = (uint8_t *)json, .len = n};
    return httpd_ws_send_frame(req, &frame);
}

static esp_err_t tx_ws_handler(httpd_req_t *req)
{
    static uint32_t next_owner;
    tx_ws_session_t *const user = req->free_ctx == free_tx_session ? req->sess_ctx : NULL;
    if (!user) return ESP_FAIL;   // no handshake of ours
    // session: TX authorized (the TX password given) on this socket
    tx_ws_session_t *session = user->owner ? user : NULL;
    httpd_ws_frame_t frame = {0};
    uint8_t input[TX_VOICE_PACKET_BYTES];
    if (httpd_ws_recv_frame(req, &frame, 0) != ESP_OK) return ESP_FAIL;
    _Static_assert(sizeof(input) >= CW_FRAME_MAX_BYTES, "a CW keyer frame fits the input buffer");
    if (frame.type == HTTPD_WS_TYPE_BINARY) {
        if (!session || !frame.final || frame.len == 0 ||
            (!tx_voice_packet_size_valid(frame.len) && frame.len > CW_FRAME_MAX_BYTES)) return ESP_FAIL;
        frame.payload = input;
        if (httpd_ws_recv_frame(req, &frame, frame.len) != ESP_OK) return ESP_FAIL;
        if (input[0] == CW_FRAME_TYPE) {
            // CW keyer elements: refusals go back in the TX status, the connection stays
            const char *refusal = cw_key_submit(session->owner, input, frame.len);
            if (!refusal && !(input[1] & CW_FLAG_FIRST)) return ESP_OK;   // one status per burst start
            return send_tx_status(req, session, refusal ? refusal : "");
        }
        if (!tx_voice_packet_size_valid(frame.len) || !tx_submit_voice(session->owner, input, frame.len)) return ESP_FAIL;
        // A burst of pending TLS records can keep httpd continuously runnable.
        // Block for one tick so lower priority tasks, including IDLE0, can run.
        vTaskDelay(1);
        return ESP_OK;
    }
    if (frame.type != HTTPD_WS_TYPE_TEXT || !frame.final || frame.len == 0 || frame.len >= 192) {
        ESP_LOGW(TAG, "TX WebSocket rejected: invalid control frame");
        return ESP_FAIL;
    }
    frame.payload = input;
    if (httpd_ws_recv_frame(req, &frame, frame.len) != ESP_OK || memchr(input, 0, frame.len)) {
        return ESP_FAIL;
    }
    input[frame.len] = 0;

    tx_ws_message_t msg = {0};
    if (!parse_tx_message((const char *)input, &msg)) {
        ESP_LOGW(TAG, "TX WebSocket rejected: invalid control message");
        return ESP_FAIL;
    }
    const char *error = "";
    if (strcmp(msg.type, "tx_auth") == 0) {
        if (session) {
            return ESP_FAIL;  // authenticate once per connection
        }
        if (!web_auth_user_may_tx(user->user_id, user->user_gen)) {
            error = "This user may not transmit";
        } else if (!web_auth_tx_check(req, msg.pass)) {
            error = "TX authorization refused";
        } else {
            session = user;
            if (++next_owner == 0) {
                ++next_owner;
            }
            session->owner = next_owner;
            // PTT confirmations and TX status reach the page at once (no Nagle wait for an ACK)
            tcp_nodelay(req);
            ESP_LOGI(TAG, "TX WebSocket authorized");
        }
    } else if (!session) {
        return ESP_FAIL;
    } else if (!web_auth_user_may_tx(session->user_id, session->user_gen)) {
        // The account was deleted or changed (TX flag, role, password) since the socket opened: stop and close
        ft8_tx_halt(session->owner, "User may no longer transmit");
        tx_release(session->owner, "User may no longer transmit");
        return ESP_FAIL;
    } else if (strcmp(msg.type, "hb") == 0) {
        ft8_tx_heartbeat(session->owner);
        tx_heartbeat(session->owner);
    } else if (strcmp(msg.type, "ft8_arm") == 0) {
        error = ft8_tx_arm(session->owner, msg.message, msg.hz, msg.odd, msg.dbfs);
    } else if (strcmp(msg.type, "ft8_level") == 0) {
        ft8_tx_set_level(session->owner, msg.dbfs);
    } else if (strcmp(msg.type, "power") == 0) {
        // TX power: only from this authenticated TX session (cat_set_tx_power refuses other paths)
        const esp_err_t err = cat_set_tx_power(msg.watts);
        if (err == ESP_ERR_INVALID_ARG) error = "Power out of range";
        else if (err != ESP_OK) error = "Power not set: radio busy or its power source not read yet";
    } else if (strcmp(msg.type, "ft8_halt") == 0) {
        ft8_tx_halt(session->owner, "FT8 halted");
    } else if (strcmp(msg.type, "ft8_clock") == 0) {
        ft8_tx_browser_clock(session->owner, msg.offset, msg.rtt);
    } else if (strcmp(msg.type, "ft8_ping") == 0) {
        char pong[64];
        const int n = snprintf(pong, sizeof(pong), "{\"t\":\"ft8_pong\",\"mono\":%" PRId64 "}",
                               esp_timer_get_time() / 1000);
        frame = (httpd_ws_frame_t){.type = HTTPD_WS_TYPE_TEXT, .payload = (uint8_t *)pong, .len = n};
        return httpd_ws_send_frame(req, &frame);
    } else if (strcmp(msg.type, "status") == 0) {
        // Inspect state without extending the heartbeat.
    } else if (!msg.on) {
        ft8_tx_halt(session->owner, "FT8 halted");
        tx_release(session->owner, "PTT released");
    } else if (!tx_acquire(session->owner)) {
        error = "TX busy or unavailable";
    } else if (!tx_key_tone(session->owner, msg.tone, msg.dbfs)) {
        const tx_state_t refused = tx_get_state();
        error = refused.reason[0] ? refused.reason : "PTT unavailable";
    }

    return send_tx_status(req, session, error);
}

static bool token_to_uint(const char *t, uint32_t max, uint32_t *out)
{
    const size_t len = strlen(t);
    if (len == 0 || len > 10) {
        return false;
    }
    uint64_t v = 0;
    for (size_t i = 0; i < len; i++) {
        if (t[i] < '0' || t[i] > '9') {
            return false;
        }
        v = v * 10 + (uint64_t)(t[i] - '0');
    }
    if (v > max) {
        return false;
    }
    *out = (uint32_t)v;
    return true;
}

static bool token_to_int(const char *t, int32_t min, int32_t max, int32_t *out)
{
    const bool neg = t[0] == '-';
    uint32_t v;
    if (!token_to_uint(t + neg, (uint32_t)(neg ? -(int64_t)min : max), &v)) {
        return false;
    }
    *out = neg ? -(int32_t)v : (int32_t)v;
    return *out >= min && *out <= max;
}

static bool token_to_bool(const char *t, bool *out)
{
    if (strcmp(t, "1") == 0 || strcmp(t, "true") == 0) {
        *out = true;
        return true;
    }
    if (strcmp(t, "0") == 0 || strcmp(t, "false") == 0) {
        *out = false;
        return true;
    }
    return false;
}

static bool parse_cat_request(const char *s, cat_req_t *r)
{
    memset(r, 0, sizeof(*r));
    skip_ws(&s);
    if (*s++ != '{') {
        return false;
    }
    for (;;) {
        skip_ws(&s);
        char key[12];
        if (!parse_string(&s, key, sizeof(key))) {
            return false;
        }
        skip_ws(&s);
        if (*s++ != ':') {
            return false;
        }
        skip_ws(&s);

        char text[CAT_CONSOLE_MAX_BYTES + 1] = {0};   // string value (the console line is the longest)
        char token[12] = {0};     // bare value
        const bool is_text = (*s == '"');
        if (is_text ? !parse_string(&s, text, sizeof(text)) : !parse_token(&s, token, sizeof(token))) {
            return false;
        }

        uint32_t num = 0;
        r->keys++;
        if (strcmp(key, "target") == 0) {
            if (!is_text || r->has_target) return false;
            if (strcmp(text, "main") == 0) r->sub = false;
            else if (strcmp(text, "sub") == 0) r->sub = true;
            else return false;
            r->has_target = true;
        } else if (strcmp(key, "freq") == 0) {
            if (is_text || r->has_freq || !token_to_uint(token, UINT32_MAX, &r->freq)) return false;
            r->has_freq = true;
        } else if (strcmp(key, "mode") == 0) {
            if (!is_text || r->has_mode || text[0] == '\0') return false;
            strlcpy(r->mode, text, sizeof(r->mode));
            r->has_mode = true;
        } else if (strcmp(key, "vol") == 0) {
            if (is_text || r->has_vol || !token_to_uint(token, 255, &num)) return false;
            r->vol = (uint8_t)num;
            r->has_vol = true;
        } else if (strcmp(key, "sq") == 0) {
            if (is_text || r->has_sq || !token_to_uint(token, 255, &num)) return false;
            r->sq = (uint8_t)num;
            r->has_sq = true;
        } else if (strcmp(key, "notch") == 0) {
            if (is_text || r->has_notch || !token_to_bool(token, &r->notch)) return false;
            r->has_notch = true;
        } else if (strcmp(key, "notch_hz") == 0) {
            if (is_text || r->has_notch_hz || !token_to_uint(token, 3200, &num) || num < 10) return false;
            r->notch_hz = (uint16_t)num;
            r->has_notch_hz = true;
        } else if (strcmp(key, "power") == 0) {
            if (is_text || r->has_power || !token_to_bool(token, &r->power)) return false;
            r->has_power = true;
        } else if (strcmp(key, "preamp") == 0) {
            if (is_text || r->has_preamp || !token_to_uint(token, 2, &num)) return false;
            r->preamp = (uint8_t)num;
            r->has_preamp = true;
        } else if (strcmp(key, "pa_band") == 0) {
            if (is_text || r->has_pa_band || !token_to_uint(token, 2, &num)) return false;
            r->pa_band = (uint8_t)num;
            r->has_pa_band = true;
        } else if (strcmp(key, "att") == 0) {
            if (is_text || r->has_att || !token_to_uint(token, 3, &num)) return false;
            r->att = (uint8_t)num;
            r->has_att = true;
        } else if (strcmp(key, "rfg") == 0) {
            if (is_text || r->has_rfg || !token_to_uint(token, 255, &num)) return false;
            r->rfg = (uint8_t)num;
            r->has_rfg = true;
        } else if (strcmp(key, "agc") == 0) {
            if (is_text || r->has_agc || !token_to_uint(token, 4, &num)) return false;
            r->agc = (uint8_t)num;
            r->has_agc = true;
        } else if (strcmp(key, "nb") == 0) {
            if (is_text || r->has_nb || !token_to_bool(token, &r->nb)) return false;
            r->has_nb = true;
        } else if (strcmp(key, "nb_level") == 0) {
            if (is_text || r->has_nb_level || !token_to_uint(token, 10, &num)) return false;
            r->nb_level = (uint8_t)num;
            r->has_nb_level = true;
        } else if (strcmp(key, "dnr") == 0) {
            if (is_text || r->has_dnr || !token_to_bool(token, &r->dnr)) return false;
            r->has_dnr = true;
        } else if (strcmp(key, "dnr_level") == 0) {
            if (is_text || r->has_dnr_level || !token_to_uint(token, 15, &num)) return false;
            r->dnr_level = (uint8_t)num;
            r->has_dnr_level = true;
        } else if (strcmp(key, "dnf") == 0) {
            if (is_text || r->has_dnf || !token_to_bool(token, &r->dnf)) return false;
            r->has_dnf = true;
        } else if (strcmp(key, "ifs") == 0) {
            int32_t v;
            if (is_text || r->has_ifs || !token_to_int(token, -1200, 1200, &v)) return false;
            r->ifs = (int16_t)v;
            r->has_ifs = true;
        } else if (strcmp(key, "width") == 0) {
            if (is_text || r->has_width || !token_to_uint(token, 23, &num)) return false;
            r->width = (uint8_t)num;
            r->has_width = true;
        } else if (strcmp(key, "roofing") == 0) {
            if (is_text || r->has_roofing || !token_to_uint(token, 5, &num)) return false;   // set codes checked in cat.c
            r->roofing = (uint8_t)num;
            r->has_roofing = true;
        } else if (strcmp(key, "scope_span") == 0) {
            if (is_text || r->has_scope_span || !token_to_uint(token, 9, &num)) return false;
            r->scope_span = (uint8_t)num;
            r->has_scope_span = true;
        } else if (strcmp(key, "scope_level") == 0) {
            // signed tenths of a dB; the range and the 0.5 dB step are checked in cat.c
            const bool neg = token[0] == '-';
            if (is_text || r->has_scope_level || !token_to_uint(token + neg, 300, &num)) return false;
            r->scope_level = (int16_t)(neg ? -(int)num : (int)num);
            r->has_scope_level = true;
        } else if (strcmp(key, "zero_in") == 0) {
            bool on = false;
            if (is_text || r->has_zero_in || !token_to_bool(token, &on) || !on) return false;
            r->has_zero_in = true;
        } else if (strcmp(key, "raw") == 0) {
            if (!is_text || r->has_raw || text[0] == '\0') return false;
            strlcpy(r->raw, text, sizeof(r->raw));
            r->has_raw = true;
        } else if (strcmp(key, "action") == 0) {
            if (!is_text || r->has_action) return false;
            strlcpy(r->action, text, sizeof(r->action));
            r->has_action = true;
        } else {
            return false;   // unknown key
        }

        skip_ws(&s);
        if (*s == ',') {
            s++;
            continue;
        }
        if (*s == '}') {
            s++;
            break;
        }
        return false;
    }
    skip_ws(&s);
    return *s == '\0';
}

/** Read the whole body (1 .. buf_size-1 bytes) into buf as a NUL-terminated string */
static bool read_body(httpd_req_t *req, char *buf, size_t buf_size)
{
    const size_t total = req->content_len;
    if (total == 0 || total >= buf_size) {
        return false;
    }
    size_t got = 0;
    int timeouts = 0;
    while (got < total) {
        const int n = httpd_req_recv(req, buf + got, total - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) {
            if (++timeouts > 3) {
                return false;
            }
            continue;
        }
        if (n <= 0) {
            return false;
        }
        got += (size_t)n;
    }
    buf[got] = '\0';
    return strlen(buf) == total;   // an embedded NUL would hide data from the parser
}

static bool content_type_is_json(httpd_req_t *req)
{
    char type[48];
    const size_t len = httpd_req_get_hdr_value_len(req, "Content-Type");
    if (len == 0 || len >= sizeof(type) || httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof(type)) != ESP_OK) {
        return false;
    }
    static const char json_type[] = "application/json";
    return strncasecmp(type, json_type, sizeof(json_type) - 1) == 0;
}

#define UI_PREFS_NAMESPACE "ui_prefs"
#define UI_PREFS_KEY "settings"

static esp_err_t prefs_load(ui_prefs_t *settings, char *json, size_t capacity)
{
    *settings = (ui_prefs_t){0};
    nvs_handle_t handle;
    esp_err_t err = nvs_open(UI_PREFS_NAMESPACE, NVS_READONLY, &handle);
    if (err == ESP_ERR_NVS_NOT_FOUND) return ESP_OK;
    if (err != ESP_OK) return err;
    err = nvs_get_str(handle, UI_PREFS_KEY, json, &capacity);
    nvs_close(handle);
    if (err == ESP_OK) {
        bool reset;
        if (!ui_prefs_parse(json, settings, &reset) || reset) *settings = (ui_prefs_t){0};
    } else if (err == ESP_ERR_NVS_NOT_FOUND || err == ESP_ERR_NVS_INVALID_LENGTH) {
        err = ESP_OK;
    }
    return err;
}

static esp_err_t prefs_get_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) return ESP_OK;
    ui_prefs_t settings;
    char json[UI_PREFS_JSON_BYTES];
    const int n = prefs_load(&settings, json, sizeof(json)) == ESP_OK
        ? ui_prefs_format(&settings, json, sizeof(json)) : -1;
    return send_json(req, json, n, sizeof(json));
}

/* A write to flash (NVS, the QSO log) stops the CPU caches for tens of milliseconds: during a transmission
 * that cut the USB audio to the radio ("FT8 USB playback interrupted", 6 failed ISO packets, a 65 ms gap).
 * While the radio transmits, or an FT8 frame is due within 2 s, such writes are refused with 503 and the
 * page tries again after the frame. */
static bool flash_write_would_disturb_tx(void)
{
    const tx_state_t tx = tx_get_state();
    return tx.phase == TX_KEYED || tx.stopping || ft8_tx_frame_near(2000000);
}

bool web_server_flash_busy(void)
{
    return flash_write_would_disturb_tx();
}

static esp_err_t send_tx_busy(httpd_req_t *req)
{
    httpd_resp_set_status(req, "503 Service Unavailable");
    httpd_resp_set_hdr(req, "Retry-After", "3");
    return httpd_resp_sendstr(req, "Transmitting: try again after the frame");
}

static esp_err_t prefs_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len >= UI_PREFS_JSON_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_413_CONTENT_TOO_LARGE, "Request body is too large");
    }
    char json[UI_PREFS_JSON_BYTES];
    ui_prefs_t patch, settings;
    bool reset;
    if (!content_type_is_json(req) || !read_body(req, json, sizeof(json))) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid JSON body");
    }
    if (!ui_prefs_parse(json, &patch, &reset)) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid UI preference");
    }
    if (flash_write_would_disturb_tx()) return send_tx_busy(req);

    // The HTTP server serializes these handlers. Merge only the fields changed by this client.
    esp_err_t err = reset ? ESP_OK : prefs_load(&settings, json, sizeof(json));
    if (err == ESP_OK && !reset) {
        const ui_prefs_t before = settings;
        ui_prefs_merge(&settings, &patch);
        if (memcmp(&settings, &before, sizeof(settings)) == 0) return send_json(req, "{}", 2, 3);
        if (ui_prefs_format(&settings, json, sizeof(json)) < 0) err = ESP_FAIL;
    }
    nvs_handle_t handle;
    if (err == ESP_OK) err = nvs_open(UI_PREFS_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        err = reset ? nvs_erase_key(handle, UI_PREFS_KEY) : nvs_set_str(handle, UI_PREFS_KEY, json);
        if (reset && err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
        if (err == ESP_OK) err = nvs_commit(handle);
        nvs_close(handle);
    }
    return send_json(req, "{}", err == ESP_OK ? 2 : -1, 3);
}

#define CW_CFG_NAMESPACE "cw_cfg"
#define CW_CFG_KEY "cfg"

/* GET /cwcfg: the CW keyer's settings and macros (main/cw_cfg.h), defaults when none are stored */
static esp_err_t cwcfg_get_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, false)) return ESP_OK;   // the CW keyer is an operator's tool
    char *json = malloc(CW_CFG_JSON_BYTES);
    cw_cfg_t *cfg = malloc(sizeof(*cfg));
    int n = -1;
    if (json && cfg) {
        size_t capacity = CW_CFG_JSON_BYTES;
        nvs_handle_t handle;
        bool stored = false;
        if (nvs_open(CW_CFG_NAMESPACE, NVS_READONLY, &handle) == ESP_OK) {
            stored = nvs_get_str(handle, CW_CFG_KEY, json, &capacity) == ESP_OK;
            nvs_close(handle);
        }
        if (!stored || !cw_cfg_parse(json, cfg)) cw_cfg_defaults(cfg);
        n = cw_cfg_format(cfg, json, CW_CFG_JSON_BYTES);
    }
    const esp_err_t err = json ? send_json(req, json, n, CW_CFG_JSON_BYTES) : httpd_resp_send_500(req);
    free(cfg);
    free(json);
    return err;
}

/* POST /cwcfg: the whole settings object, checked, stored normalized in its own NVS entry */
static esp_err_t cwcfg_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len >= CW_CFG_JSON_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_413_CONTENT_TOO_LARGE, "Request body is too large");
    }
    char *json = malloc(CW_CFG_JSON_BYTES);
    cw_cfg_t *cfg = malloc(sizeof(*cfg));
    esp_err_t result;
    if (!json || !cfg) {
        result = httpd_resp_send_500(req);
    } else if (!content_type_is_json(req) || !read_body(req, json, CW_CFG_JSON_BYTES)) {
        httpd_resp_set_hdr(req, "Connection", "close");
        result = httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid JSON body");
    } else if (!cw_cfg_parse(json, cfg) || cw_cfg_format(cfg, json, CW_CFG_JSON_BYTES) < 0) {
        result = httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid CW keyer setting");
    } else if (flash_write_would_disturb_tx()) {
        result = send_tx_busy(req);
    } else {
        nvs_handle_t handle;
        esp_err_t err = nvs_open(CW_CFG_NAMESPACE, NVS_READWRITE, &handle);
        if (err == ESP_OK) {
            err = nvs_set_str(handle, CW_CFG_KEY, json);
            if (err == ESP_OK) err = nvs_commit(handle);
            nvs_close(handle);
        }
        result = send_json(req, "{}", err == ESP_OK ? 2 : -1, 3);
    }
    free(cfg);
    free(json);
    return result;
}

static esp_err_t send_log_stats(httpd_req_t *req)
{
    unsigned count;
    size_t bytes;
    qso_log_stats(&count, &bytes);
    char json[96];
    const int n = snprintf(json, sizeof(json), "{\"ready\":%s,\"count\":%u,\"bytes\":%u,\"max_bytes\":%u}",
                           qso_log_ready() ? "true" : "false", count, (unsigned)bytes, (unsigned)QSO_LOG_MAX_BYTES);
    return send_json(req, json, n, sizeof(json));
}

static esp_err_t log_get_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) return ESP_OK;
    return send_log_stats(req);
}

/* POST /log: one completed FT8 QSO from the page, checked field by field and appended as an ADIF record */
static esp_err_t log_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len >= QSO_ADIF_JSON_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_413_CONTENT_TOO_LARGE, "Request body is too large");
    }
    char json[QSO_ADIF_JSON_BYTES];
    if (!content_type_is_json(req) || !read_body(req, json, sizeof(json))) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid JSON body");
    }
    qso_adif_t qso;
    char record[QSO_ADIF_RECORD_BYTES];
    if (!qso_adif_parse(json, &qso) || qso_adif_format(&qso, record, sizeof(record)) < 0) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid QSO");
    }
    if (flash_write_would_disturb_tx()) return send_tx_busy(req);
    const esp_err_t err = qso_log_append(record);
    if (err == ESP_ERR_NO_MEM) {
        httpd_resp_set_status(req, "507 Insufficient Storage");
        return httpd_resp_sendstr(req, "The QSO log is full");
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "QSO log append failed: %s", esp_err_to_name(err));
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "The QSO could not be stored");
    }
    ESP_LOGI(TAG, "QSO logged: %s %s", qso.call, qso_adif_band(qso.freq_hz));
    log_udp_send(record);   // to Log4OM, when its PC is set in the serial menu
    wavelog_submit(record, strlen(record));   // to Wavelog, when its QSO uploads are on
    return send_log_stats(req);
}

/* GET /log.adi: the whole log as an ADIF file (header + stored records) */
static esp_err_t log_adi_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (flash_write_would_disturb_tx()) return send_tx_busy(req);   // reading the FAT stops the caches too
    char buf[512];
    const int n = qso_adif_header(FTX1_VERSION, buf, sizeof(buf));
    if (n < 0) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Internal error");
    httpd_resp_set_type(req, "text/plain; charset=us-ascii");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "Content-Disposition", "attachment; filename=\"network_remote_ft8.adi\"");
    esp_err_t err = httpd_resp_send_chunk(req, buf, n);
    FILE *f = qso_log_open();
    if (f) {
        size_t got;
        while (err == ESP_OK && (got = fread(buf, 1, sizeof(buf), f)) > 0) {
            err = httpd_resp_send_chunk(req, buf, (ssize_t)got);
        }
        fclose(f);
    }
    return err == ESP_OK ? httpd_resp_send_chunk(req, NULL, 0) : err;
}

typedef struct {
    httpd_req_t *req;
    char *json;
    size_t size;
    esp_err_t err;
    bool first;
} log_json_ctx_t;

static bool log_json_emit(long offset, const char *line, void *arg)
{
    log_json_ctx_t *ctx = arg;
    const int head = snprintf(ctx->json, 48, "%s{\"o\":%ld,\"c\":%" PRIu32 ",\"a\":\"", ctx->first ? "" : ",", offset,
                              qso_adif_crc32(line, strlen(line)));
    json_escape(line, ctx->json + head, ctx->size - head - 3);
    strcat(ctx->json, "\"}");
    ctx->err = httpd_resp_send_chunk(ctx->req, ctx->json, strlen(ctx->json));
    ctx->first = false;
    return ctx->err == ESP_OK;
}

/* GET /log.json?last=N (1-200, default 100): the newest N QSOs of the log, each as its ADIF record, its byte
 * offset in the file and its CRC-32 (the key for editing it). Only the end of the file is read, so it stays quick
 * with thousands of QSOs: {"count":total,"records":[{"o":offset,"c":crc,"a":"<CALL:5>..."}, ...]}, oldest first. */
static esp_err_t log_json_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (flash_write_would_disturb_tx()) return send_tx_busy(req);
    unsigned last = 100;
    char query[32], value[8];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
        httpd_query_key_value(query, "last", value, sizeof(value)) == ESP_OK) {
        char *end;
        const unsigned long v = strtoul(value, &end, 10);
        if (*end || v < 1 || v > 200) return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "last must be 1-200");
        last = (unsigned)v;
    }
    unsigned count;
    size_t bytes;
    qso_log_stats(&count, &bytes);
    // Lines and their JSON form in PSRAM, not on the server task's stack
    char *line = heap_caps_malloc(QSO_ADIF_RECORD_BYTES + 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    char *json = heap_caps_malloc(2 * QSO_ADIF_RECORD_BYTES + 48, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!line || !json) {
        free(line);
        free(json);
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Out of memory");
    }
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    int n = snprintf(json, 48, "{\"count\":%u,\"records\":[", count);
    esp_err_t err = httpd_resp_send_chunk(req, json, n);
    log_json_ctx_t ctx = {.req = req, .json = json, .size = 2 * QSO_ADIF_RECORD_BYTES + 48, .err = err, .first = true};
    FILE *f = err == ESP_OK ? qso_log_open() : NULL;
    if (f) {
        qso_adif_tail(f, bytes, last, line, QSO_ADIF_RECORD_BYTES + 2, log_json_emit, &ctx);
        fclose(f);
    }
    err = ctx.err;
    free(line);
    free(json);
    if (err == ESP_OK) err = httpd_resp_send_chunk(req, "]}", 2);
    return err == ESP_OK ? httpd_resp_send_chunk(req, NULL, 0) : err;
}

/* POST /log/edit?o=OFFSET&c=CRC: replace that QSO with the one in the body (the same JSON as POST /log), or
 * POST /log/edit?o=OFFSET&c=CRC&del=1 with an empty body: delete it. The offset and CRC come from /log.json, so
 * a record that changed or moved since the page read it is refused (409). The page offers this only after TX
 * authorization; the board also refuses it when TX is disabled. */
static esp_err_t log_edit_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len >= QSO_ADIF_JSON_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_413_CONTENT_TOO_LARGE, "Request body is too large");
    }
    char query[64], value[16], *end;
    long offset;
    uint32_t crc;
    bool del = false;
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK ||
        httpd_query_key_value(query, "o", value, sizeof(value)) != ESP_OK ||
        (offset = strtol(value, &end, 10), *end || !value[0] || offset < 0) ||
        httpd_query_key_value(query, "c", value, sizeof(value)) != ESP_OK ||
        (crc = (uint32_t)strtoul(value, &end, 10), *end || !value[0] || value[0] == '-')) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "o and c required");
    }
    if (httpd_query_key_value(query, "del", value, sizeof(value)) == ESP_OK) {
        if (strcmp(value, "1") != 0 || req->content_len != 0) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "del=1 needs an empty body");
        }
        del = true;
    }
    if (!app_config_tx_enabled()) {
        httpd_resp_set_status(req, "403 Forbidden");
        return httpd_resp_sendstr(req, "TX disabled");
    }
    char json[QSO_ADIF_JSON_BYTES];
    qso_adif_t qso;
    char record[QSO_ADIF_RECORD_BYTES];
    if (!del) {
        if (!content_type_is_json(req) || !read_body(req, json, sizeof(json))) {
            httpd_resp_set_hdr(req, "Connection", "close");
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid JSON body");
        }
        if (!qso_adif_parse(json, &qso) || qso_adif_format(&qso, record, sizeof(record)) < 0) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid QSO");
        }
    }
    if (flash_write_would_disturb_tx()) return send_tx_busy(req);
    const esp_err_t err = qso_log_replace(offset, crc, del ? NULL : record);
    if (err == ESP_ERR_NOT_FOUND) {
        httpd_resp_set_status(req, "409 Conflict");
        return httpd_resp_sendstr(req, "That QSO changed in the log: reload it");
    }
    if (err == ESP_ERR_NO_MEM) {
        httpd_resp_set_status(req, "507 Insufficient Storage");
        return httpd_resp_sendstr(req, "The QSO log is full");
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "QSO log edit failed: %s", esp_err_to_name(err));
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "The log could not be changed");
    }
    ESP_LOGI(TAG, "QSO log: record at %ld %s", offset, del ? "deleted" : "edited");
    return send_log_stats(req);
}

static esp_err_t cat_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) {
        return ESP_OK;
    }
    web_auth_set_common_headers(req);
    // Close on a rejected or incomplete body. A fully consumed POST can reuse the session.
    if (!content_type_is_json(req)) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Content-Type must be application/json");
    }
    if (req->content_len >= CAT_POST_MAX_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_413_CONTENT_TOO_LARGE, "Request body is too large");
    }

    char buf[CAT_POST_MAX_BYTES];
    cat_req_t r;
    if (!read_body(req, buf, sizeof(buf))) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid request body");
    }
    if (!parse_cat_request(buf, &r)) {
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid request");
    }

    if (r.has_raw) {
        // The CAT LOG console: a line of commands, alone in the request (see cat_send_console)
        char why[96] = "", why_json[2 * sizeof(why) + 1], json[sizeof(why_json) + 48];
        const bool alone = r.keys == 1, enabled = app_config_cat_console_enabled();
        const esp_err_t err = enabled && alone ? cat_send_console(r.raw, why, sizeof(why)) : ESP_ERR_INVALID_ARG;
        if (!enabled) strlcpy(why, "The CAT console is off (serial menu, k)", sizeof(why));
        else if (!alone) strlcpy(why, "raw must be the only key", sizeof(why));
        json_escape(why, why_json, sizeof(why_json));
        httpd_resp_set_type(req, "application/json");
        if (err == ESP_OK) return httpd_resp_sendstr(req, "{\"status\":\"ok\"}");
        snprintf(json, sizeof(json), "{\"status\":\"error\",\"message\":\"%s\"}", why_json);
        httpd_resp_set_status(req, "400 Bad Request");
        return httpd_resp_sendstr(req, json);
    }

    esp_err_t err = ESP_OK;
    int ops = 0;
#define APPLY(call) do { esp_err_t e_ = (call); if (e_ != ESP_OK) { err = e_; } ops++; } while (0)
    if (r.has_action) {
        if (strcmp(r.action, "swap") == 0) APPLY(cat_swap_vfo());
        else if (strcmp(r.action, "copy_main_to_sub") == 0) APPLY(cat_copy_main_to_sub());
        else if (strcmp(r.action, "copy_sub_to_main") == 0) APPLY(cat_copy_sub_to_main());
        else if (strcmp(r.action, "split_on") == 0) APPLY(cat_set_split(true));
        else if (strcmp(r.action, "split_off") == 0) APPLY(cat_set_split(false));
        else err = ESP_ERR_INVALID_ARG, ops++;
    }
    if (r.has_freq) APPLY(cat_set_freq(r.sub, r.freq));
    if (r.has_mode) APPLY(cat_set_vfo_mode(r.sub, r.mode));
    if (r.has_vol) APPLY(cat_set_volume(r.sub, r.vol));
    if (r.has_sq) APPLY(cat_set_squelch(r.sub, r.sq));
    if (r.has_notch) APPLY(cat_set_notch(r.sub, r.notch));
    if (r.has_notch_hz) APPLY(cat_set_notch_freq(r.sub, r.notch_hz));
    if (r.has_power) APPLY(cat_set_power(r.power));
    if (r.has_pa_band && !r.has_preamp) err = ESP_ERR_INVALID_ARG, ops++;
    if (r.has_preamp) APPLY(cat_set_preamp(r.has_pa_band ? r.pa_band : 0, r.preamp));
    if (r.has_att) APPLY(cat_set_att(r.att));
    if (r.has_rfg) APPLY(cat_set_rf_gain(r.sub, r.rfg));
    if (r.has_agc) APPLY(cat_set_agc(r.sub, r.agc));
    if ((r.has_nb_level && !r.has_nb) || (r.has_dnr_level && !r.has_dnr)) err = ESP_ERR_INVALID_ARG, ops++;
    if (r.has_nb) APPLY(cat_set_nb(r.sub, r.nb, r.has_nb_level ? r.nb_level : CAT_LEVEL_KEEP));
    if (r.has_dnr) APPLY(cat_set_dnr(r.sub, r.dnr, r.has_dnr_level ? r.dnr_level : CAT_LEVEL_KEEP));
    if (r.has_dnf) APPLY(cat_set_dnf(r.sub, r.dnf));
    if (r.has_ifs) APPLY(cat_set_if_shift(r.sub, r.ifs));
    if (r.has_width) APPLY(cat_set_width(r.sub, r.width));
    if (r.has_roofing) APPLY(cat_set_roofing(r.roofing));
    if (r.has_scope_span) APPLY(cat_set_scope_span(r.scope_span));
    if (r.has_scope_level) APPLY(cat_set_scope_level(r.scope_level));
    if (r.has_zero_in) APPLY(cat_zero_in(r.sub));
#undef APPLY

    httpd_resp_set_type(req, "application/json");
    if (ops > 0 && err == ESP_OK) {
        return httpd_resp_send(req, "{\"status\":\"ok\"}", HTTPD_RESP_USE_STRLEN);
    }
    httpd_resp_set_status(req, "400 Bad Request");
    return httpd_resp_send(req, "{\"status\":\"error\",\"message\":\"Request rejected\"}", HTTPD_RESP_USE_STRLEN);
}

// GET /catlog?since=N: the CAT traffic newer than entry N, oldest first, at most CATLOG_MAX per answer.
// {"seq":<last entry sent>,"now":<ms since boot>,"e":[[seq,ms,"T"|"R",kind,"text"],...]}
#define CATLOG_MAX 64
static esp_err_t catlog_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, false)) {
        return ESP_OK;
    }
    uint32_t since = 0;
    char query[32], value[12];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
        httpd_query_key_value(query, "since", value, sizeof(value)) == ESP_OK) {
        since = (uint32_t)strtoul(value, NULL, 10);
    }
    const size_t cap = 64 + CATLOG_MAX * (48 + 2 * CAT_LOG_TEXT_LEN);
    cat_log_entry_t *entries = heap_caps_malloc(CATLOG_MAX * sizeof(cat_log_entry_t), MALLOC_CAP_8BIT);
    char *json = heap_caps_malloc(cap, MALLOC_CAP_8BIT);
    if (entries == NULL || json == NULL) {
        free(entries);
        free(json);
        web_auth_set_common_headers(req);
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "No memory");
    }
    const size_t n = cat_log_read(since, entries, CATLOG_MAX);
    const uint32_t last = n ? entries[n - 1].seq : since;
    int len = snprintf(json, cap, "{\"seq\":%lu,\"now\":%lu,\"e\":[", (unsigned long)last,
                       (unsigned long)(esp_timer_get_time() / 1000));
    for (size_t i = 0; i < n && len > 0 && (size_t)len < cap; i++) {
        char text[2 * CAT_LOG_TEXT_LEN + 1];
        json_escape(entries[i].text, text, sizeof(text));   // bytes echoed by the radio
        len += snprintf(json + len, cap - len, "%s[%lu,%lu,\"%c\",%u,\"%s\"]", i ? "," : "",
                        (unsigned long)entries[i].seq, (unsigned long)entries[i].ms,
                        entries[i].dir == 'R' ? 'R' : 'T', (unsigned)entries[i].kind, text);
    }
    if (len > 0 && (size_t)len < cap) {
        len += snprintf(json + len, cap - len, "]}");
    }
    const esp_err_t err = send_json(req, json, len, cap);
    free(entries);
    free(json);
    return err;
}

/* GET /netcfg: the network settings the page can change, and the serial-menu-only ones for display */
static esp_err_t netcfg_get_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, false)) return ESP_OK;
    app_config_t cfg;
    app_config_get(&cfg);
    char *json = heap_caps_malloc(NET_CFG_OUT_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    const int n = json ? net_cfg_format(&cfg, json, NET_CFG_OUT_BYTES) : -1;
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    const esp_err_t err = send_json(req, json ? json : "", n, NET_CFG_OUT_BYTES);
    free(json);
    return err;
}

/* POST /netcfg: change them (the owner's decision, 2026-12-04). Needs the web login and the TX password; saved
 * to NVS and applied at the next restart. Not while transmitting (a flash write would cut the USB audio). */
static esp_err_t netcfg_post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len >= NET_CFG_JSON_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_413_CONTENT_TOO_LARGE, "Request body is too large");
    }
    char *body = heap_caps_malloc(NET_CFG_JSON_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    app_config_t *cfg = heap_caps_malloc(sizeof(*cfg), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    char pass[APP_CONFIG_PASS_MAX_LEN + 1], why[96];
    esp_err_t result;
    if (!body || !cfg) {
        result = httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Out of memory");
    } else if (!content_type_is_json(req) || !read_body(req, body, NET_CFG_JSON_BYTES)) {
        httpd_resp_set_hdr(req, "Connection", "close");
        result = httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Invalid JSON body");
    } else {
        app_config_get(cfg);
        if (!net_cfg_apply_json(body, cfg, pass, sizeof(pass), why, sizeof(why))) {
            result = httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, why);
        } else if (strlen(cfg->tx_pass) < APP_CONFIG_MIN_TX_SECRET_LEN) {
            httpd_resp_set_status(req, "403 Forbidden");
            result = httpd_resp_sendstr(req, "No TX password is set on the board: set one in the serial menu first");
        } else if (!web_auth_tx_pass_check(req, pass)) {
            // The TX password guards these settings; remote TX itself may stay off (it was needed before 2026-12-06,
            // so a board with remote TX off could not change them at all)
            httpd_resp_set_status(req, "403 Forbidden");
            result = httpd_resp_sendstr(req, "Wrong TX password (or too many tries: wait a minute)");
        } else if (flash_write_would_disturb_tx()) {
            result = send_tx_busy(req);
        } else if (app_config_save(cfg) != ESP_OK) {
            result = httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Not saved");
        } else {
            ESP_LOGI(TAG, "Network settings changed from the web page; applied at the next restart");
            static const char ok[] = "{\"ok\":true,\"restart\":true}";
            result = send_json(req, ok, (int)strlen(ok), sizeof(ok));
        }
    }
    mbedtls_platform_zeroize(pass, sizeof(pass));
    if (cfg) mbedtls_platform_zeroize(cfg, sizeof(*cfg));
    if (body) mbedtls_platform_zeroize(body, NET_CFG_JSON_BYTES);
    free(cfg);
    free(body);
    return result;
}

/* GET /syslog?since=N: the board's log from byte N (serial menu b). Text; X-Log-Next is the N for next time.
 * 404 while the log is not kept (the page then hides its BOARD LOG panel). */
static esp_err_t syslog_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, false)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (!board_log_enabled()) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "Board log off (serial menu b)");
    uint32_t since = 0;
    char query[32], value[12];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
        httpd_query_key_value(query, "since", value, sizeof(value)) == ESP_OK) {
        since = (uint32_t)strtoul(value, NULL, 10);
    }
    const size_t size = 16 * 1024;   // at most this much per request; the page asks again for the rest
    char *text = heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!text) return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Out of memory");
    uint32_t next;
    const size_t n = board_log_read(since, text, size, &next);
    char next_text[12];
    snprintf(next_text, sizeof(next_text), "%lu", (unsigned long)next);
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "X-Log-Next", next_text);
    const esp_err_t err = httpd_resp_send(req, text, (ssize_t)n);
    free(text);
    return err;
}

/* POST /syscmd: a diagnostic command typed in the BOARD LOG panel (text body, one line). Only these, never Wi-Fi,
 * passwords or TX settings: help, status, log <none|error|warn|info|debug>, cat <commands> (the CAT console's
 * allow-list, when the CAT console is on), reboot. */
static esp_err_t syscmd_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (!board_log_enabled()) return httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "Board log off (serial menu b)");
    char cmd[96];
    if (req->content_len == 0 || req->content_len >= sizeof(cmd) || !read_body(req, cmd, sizeof(cmd))) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "One command, up to 95 characters");
    }
    for (char *c = cmd + strlen(cmd); c > cmd && (c[-1] == '\n' || c[-1] == '\r' || c[-1] == ' '); ) *--c = '\0';
    char out[512];
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    ESP_LOGI(TAG, "Board log command: %s", cmd);
    if (!strcmp(cmd, "help") || !cmd[0]) {
        snprintf(out, sizeof(out), "help · status · log none|error|warn|info|debug · cat FA;MD0; (CAT console's "
                 "allow-list) · reboot");
    } else if (!strcmp(cmd, "status")) {
        wifi_ap_record_t ap;
        const int rssi = esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0;
        const tx_state_t tx = tx_get_state();
        const rigctld_stats_t rig = rigctld_stats();
        const yaesu_catd_stats_t yc = yaesu_catd_stats();
        acc_scope_stats_t acc;
        acc_scope_get_stats(&acc);
        cat_state_t cat;
        cat_get_state(&cat);
        const unsigned long up = (unsigned long)(esp_timer_get_time() / 1000000);
        snprintf(out, sizeof(out),
                 "%s · up %lu h %lu min · wifi %d dBm\n"
                 "internal RAM %lu free, lowest %lu, largest %lu · PSRAM %lu free\n"
                 "CAT %s %s · TX %s · ACC %s %lu fps · rigctld %s %u clients · Yaesu CAT %s %u clients",
                 FTX1_VERSION, up / 3600, up / 60 % 60, rssi,
                 (unsigned long)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                 (unsigned long)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
                 (unsigned long)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
                 (unsigned long)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
                 cat.connected ? "connected" : "not connected", cat.rig_id,
                 tx.phase == TX_KEYED ? "KEYED" : tx.phase == TX_ARMED ? "ARMED" : "IDLE",
                 acc.enabled ? "on" : "off", (unsigned long)acc.fps,
                 rig.enabled ? "on" : "off", rig.clients, yc.enabled ? "on" : "off", yc.clients);
    } else if (!strncmp(cmd, "log ", 4)) {
        static const char *const names[] = {"none", "error", "warn", "info", "debug"};
        int level = -1;
        for (int i = 0; i < 5; ++i) if (!strcmp(cmd + 4, names[i])) level = i;
        if (level < 0) {
            snprintf(out, sizeof(out), "log none|error|warn|info|debug");
        } else {
            esp_log_level_set("*", (esp_log_level_t)level);
            snprintf(out, sizeof(out), "Log level: %s", names[level]);
        }
    } else if (!strncmp(cmd, "cat ", 4)) {
        char why[96] = "";
        if (!app_config_cat_console_enabled()) {
            snprintf(out, sizeof(out), "The CAT console is off (serial menu k, or Settings → Network)");
        } else if (cat_send_console(cmd + 4, why, sizeof(why)) == ESP_OK) {
            snprintf(out, sizeof(out), "Sent: %s (the answers show in the CAT LOG)", cmd + 4);
        } else {
            snprintf(out, sizeof(out), "Not sent: %s", why);
        }
    } else if (!strcmp(cmd, "reboot")) {
        if (!tx_quiesce("Reboot")) {
            httpd_resp_set_status(req, "503 Service Unavailable");
            return httpd_resp_sendstr(req, "Waiting for radio RX. Retry reboot.");
        }
        httpd_resp_set_hdr(req, "Connection", "close");
        httpd_resp_sendstr(req, "Rebooting...");
        vTaskDelay(pdMS_TO_TICKS(500));
        usb_audio_prepare_restart();
        esp_restart();
        return ESP_OK;
    } else {
        snprintf(out, sizeof(out), "Unknown command. help lists them");
    }
    return httpd_resp_sendstr(req, out);
}

static esp_err_t reboot_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, true)) {
        return ESP_OK;
    }
    if (!tx_quiesce("Reboot")) {
        httpd_resp_set_status(req, "503 Service Unavailable");
        return httpd_resp_sendstr(req, "Waiting for radio RX. Retry reboot.");
    }
    web_auth_set_common_headers(req);
    httpd_resp_set_hdr(req, "Connection", "close");
    httpd_resp_set_type(req, "application/json");
    ESP_LOGI(TAG, "Reboot requested via web API");
    httpd_resp_send(req, "{\"status\":\"ok\",\"message\":\"Rebooting...\"}", HTTPD_RESP_USE_STRLEN);
    vTaskDelay(pdMS_TO_TICKS(500));
    usb_audio_prepare_restart();
    esp_restart();
    return ESP_OK;
}

// ---- GET /scope.bin: the FTDX10's ACC scope rows as a binary stream ------------------------------------
// One record per accepted frame (up to 25 a second, ?fps=N for fewer), all little-endian:
//   u8 0xAC, u8 version 1, u8 placement (0 Center 1 Cursor 2 Fix), u8 scope mode byte,
//   u32 seq, u32 vfo_hz, u32 center_hz, u32 span_hz, u32 marker_hz, u16 points, u16 0,
//   then `points` levels (0-255, higher is stronger). points = 0 is a keep-alive sent about once a second
//   while no frame arrives, so a vanished client is noticed.
#define SCOPE_REC_HDR      28
#define SCOPE_MAX_CLIENTS  2

typedef struct {
    httpd_req_t *req;
    uint32_t min_interval_ms;
    int64_t requested_ms;
} scope_ctx_t;

static void put_scope_header(uint8_t *h, const acc_scope_row_t *r, uint16_t points)
{
    h[0] = 0xAC;
    h[1] = 1;
    h[2] = r ? r->placement : 3;
    h[3] = r ? r->scope_mode : 0;
    put_le32(h + 4, r ? r->seq : 0);
    put_le32(h + 8, r ? r->vfo_hz : 0);
    put_le32(h + 12, r ? r->center_hz : 0);
    put_le32(h + 16, r ? r->span_hz : 0);
    put_le32(h + 20, r ? r->marker_hz : 0);
    put_le16(h + 24, points);
    put_le16(h + 26, 0);
}

static void scope_task(void *arg)
{
    scope_ctx_t *sc = (scope_ctx_t *)arg;
    httpd_req_t *req = sc->req;
    acc_scope_row_t *row = heap_caps_malloc(sizeof(*row), MALLOC_CAP_8BIT);
    uint8_t *rec = heap_caps_malloc(SCOPE_REC_HDR + ACC_SCOPE_POINTS, MALLOC_CAP_8BIT);
    esp_err_t err = (row && rec) ? ESP_OK : ESP_ERR_NO_MEM;
    if (err == ESP_OK) {
        httpd_resp_set_type(req, "application/octet-stream");
        httpd_resp_set_hdr(req, "Cache-Control", "no-store");
        web_auth_set_common_headers(req);
    }
    uint32_t last_seq = 0;
    int64_t last_sent_ms = 0;
    int64_t last_any_ms = sc->requested_ms - 1000; // send headers on the first iteration, even without a frame
    while (err == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(10));
        const int64_t now = esp_timer_get_time() / 1000;
        const uint32_t seq = acc_scope_seq();
        if (seq != last_seq && seq != 0 && now - last_sent_ms >= sc->min_interval_ms && acc_scope_get_row(row)) {
            const bool first = last_seq == 0;
            last_seq = row->seq;
            last_sent_ms = now;
            last_any_ms = now;
            put_scope_header(rec, row, ACC_SCOPE_POINTS);
            memcpy(rec + SCOPE_REC_HDR, row->level, ACC_SCOPE_POINTS);
            err = httpd_resp_send_chunk(req, (const char *)rec, SCOPE_REC_HDR + ACC_SCOPE_POINTS);
            if (first && err == ESP_OK) {
                ESP_LOGI(TAG, "Scope first frame sent in %lld ms, fd=%d",
                         (long long)(esp_timer_get_time() / 1000 - sc->requested_ms),
                         httpd_req_to_sockfd(req));
            }
        } else if (now - last_any_ms >= 1000) {
            last_any_ms = now;
            put_scope_header(rec, NULL, 0);
            err = httpd_resp_send_chunk(req, (const char *)rec, SCOPE_REC_HDR);
        }
    }
    free(row);
    free(rec);
    ESP_LOGI(TAG, "Scope ended (%s), fd=%d", esp_err_to_name(err), httpd_req_to_sockfd(req));
    httpd_resp_send_chunk(req, NULL, 0);
    httpd_req_async_handler_complete(req);
    free(sc);
    atomic_fetch_sub(&s_scope_clients, 1);
    vTaskDelete(NULL);
}

static esp_err_t scope_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_LISTENER, false)) {
        return ESP_OK;
    }
    uint32_t fps = 25;
    char query[32], value[8];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK &&
        httpd_query_key_value(query, "fps", value, sizeof(value)) == ESP_OK) {
        const unsigned long v = strtoul(value, NULL, 10);
        if (v >= 1 && v <= 25) {
            fps = (uint32_t)v;
        }
    }
    if (atomic_fetch_add(&s_scope_clients, 1) >= SCOPE_MAX_CLIENTS) {
        atomic_fetch_sub(&s_scope_clients, 1);
        web_auth_set_common_headers(req);
        httpd_resp_set_status(req, "503 Service Unavailable");
        return httpd_resp_send(req, "Too many scope clients", HTTPD_RESP_USE_STRLEN);
    }
    scope_ctx_t *sc = calloc(1, sizeof(*sc));
    httpd_req_t *async_req = NULL;
    if (sc == NULL || httpd_req_async_handler_begin(req, &async_req) != ESP_OK) {
        free(sc);
        atomic_fetch_sub(&s_scope_clients, 1);
        return httpd_resp_send_500(req);
    }
    sc->req = async_req;
    sc->requested_ms = esp_timer_get_time() / 1000;
    ESP_LOGI(TAG, "Scope requested, fd=%d", httpd_req_to_sockfd(req));
    sc->min_interval_ms = 1000 / fps - 5;      // a little slack, so 25 fps really gets every frame
    // Core 1 with the web server; TLS record encryption runs in this task, hence the stack
    if (xTaskCreatePinnedToCore(scope_task, "scope", 6144, sc, 5, NULL, WEB_CORE) != pdPASS) {
        httpd_req_async_handler_complete(async_req);
        free(sc);
        atomic_fetch_sub(&s_scope_clients, 1);
        return ESP_FAIL;
    }
    return ESP_OK;
}

static esp_err_t pcm_handler(httpd_req_t *req)
{
    return start_stream(req, false);
}

static esp_err_t wav_handler(httpd_req_t *req)
{
    return start_stream(req, true);
}

// ---- Plain HTTP on port 80: only a redirect to HTTPS ---------------------------------------------------
// Typing just the IP address (or trx-remote.local) makes a browser try http:// first, where nothing answered.
// This server answers every request with 301 to the same host over https, and does nothing else: no page,
// no data, no authentication (the HTTPS server asks for it).

/** A host name or IPv4 address as it may appear in a Host header, without the port */
static bool redirect_host_ok(const char *h)
{
    const size_t n = strlen(h);
    if (n == 0 || n > 63) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        const char c = h[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-')) {
            return false;
        }
    }
    return true;
}

/** Keep the path of the request if it is plain (so http://<ip>/map lands on /map), otherwise "/" */
static bool redirect_path_ok(const char *p)
{
    const size_t n = strlen(p);
    if (n == 0 || n > 64 || p[0] != '/' || (n > 1 && p[1] == '/')) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        const char c = p[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
              c == '/' || c == '.' || c == '_' || c == '-')) {
            return false;
        }
    }
    return true;
}

static esp_err_t redirect_handler(httpd_req_t *req)
{
    char host[72] = "";
    if (httpd_req_get_hdr_value_len(req, "Host") < sizeof(host)) {
        httpd_req_get_hdr_value_str(req, "Host", host, sizeof(host));
    }
    char *colon = strchr(host, ':');            // drop ":80"
    if (colon) {
        *colon = '\0';
    }
    if (!redirect_host_ok(host)) {
        // No usable Host header: use this device's own address
        esp_netif_ip_info_t ip;
        esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
        if (netif == NULL || esp_netif_get_ip_info(netif, &ip) != ESP_OK) {
            return httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "Use https://");
        }
        snprintf(host, sizeof(host), IPSTR, IP2STR(&ip.ip));
    }
    char path[72] = "/";
    const char *q = strchr(req->uri, '?');
    const size_t plen = q ? (size_t)(q - req->uri) : strlen(req->uri);
    if (plen < sizeof(path)) {
        memcpy(path, req->uri, plen);
        path[plen] = '\0';
        if (!redirect_path_ok(path)) {
            strcpy(path, "/");
        }
    }
    char location[160];
    snprintf(location, sizeof(location), "https://%s%s", host, path);
    httpd_resp_set_status(req, "301 Moved Permanently");
    httpd_resp_set_hdr(req, "Location", location);
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "Connection", "close");
    return httpd_resp_send(req, NULL, 0);
}

static void redirect_server_start(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.server_port = 80;
    cfg.ctrl_port = ESP_HTTPD_DEF_CTRL_PORT;    // HTTPS reserves ESP_HTTPD_DEF_CTRL_PORT + 1
    cfg.max_open_sockets = 2;
    cfg.max_uri_handlers = 2;
    cfg.lru_purge_enable = true;
    cfg.core_id = WEB_CORE;
    cfg.stack_size = 3072;
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    httpd_handle_t h = NULL;
    const esp_err_t err = httpd_start(&h, &cfg);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "HTTP redirect port %u (control %u): %s", cfg.server_port, cfg.ctrl_port, esp_err_to_name(err));
        return;
    }
    static const httpd_uri_t any_get = {.uri = "/*", .method = HTTP_GET, .handler = redirect_handler};
    static const httpd_uri_t any_head = {.uri = "/*", .method = HTTP_HEAD, .handler = redirect_handler};
    httpd_register_uri_handler(h, &any_get);
    httpd_register_uri_handler(h, &any_head);
    ESP_LOGI(TAG, "HTTP port 80 redirects to HTTPS");
}

static bool audio_streaming(void)
{
    return s_hub.listeners > 0;
}

esp_err_t web_server_start(void)
{
    s_boot_id = esp_random();
    opus_stream_bench_start(audio_streaming);
    int_low_start();
    if (s_hub.lock == NULL) {
        s_hub.lock = xSemaphoreCreateMutex();
        if (s_hub.lock == NULL) return ESP_ERR_NO_MEM;
    }
    httpd_ssl_config_t config = HTTPD_SSL_CONFIG_DEFAULT();
    config.user_cb = count_tls_events;
    config.servercert = servercert_pem_start;
    config.servercert_len = servercert_pem_end - servercert_pem_start;
    config.prvtkey_pem = prvtkey_pem_start;
    config.prvtkey_len = prvtkey_pem_end - prvtkey_pem_start;
    // tls_version is left at ESP_TLS_VER_ANY: this mbedTLS build only provides TLS 1.2 and 1.3

    // Chrome (mobile/desktop) opens several parallel connections and TLS handshakes occupy
    // sockets until complete. The default of 4 fills up immediately, causing "Too many retries".
    // 8 is enough for a single browser client (page + /status poll + /cat poll + stream), + the ACC scope stream
    // (two browsers at most). Each more listener brings its audio stream and its page's polls: two more each.
    // The stream sockets themselves are never closed to make room (httpd's LRU purge skips async requests).
    config.httpd.max_open_sockets = 8 + 2 * MAX_LISTENERS;
    // Keep HTTPS and lwIP off the core that services USB audio and ACC.
    config.httpd.core_id = WEB_CORE;
    // The TLS handshake runs synchronously inside the single httpd task. Chrome (especially on Android)
    // opens speculative connections that never send a ClientHello; with the 10 s default each of them
    // freezes the whole server and the real request ends in ERR_TOO_MANY_RETRIES. A normal handshake
    // takes about 0.6 s here, so 3 s leaves plenty of margin even on a weak Wi-Fi link.
    config.tls_handshake_timeout_ms = 3000;
    // Resume the TLS session of a reconnecting browser instead of a new key exchange (see sdkconfig.defaults)
    config.session_tickets = true;
    // When all sockets are taken, drop the least recently used one instead of refusing new clients,
    // so idle or half-open connections cannot starve a legitimate user
    config.httpd.lru_purge_enable = true;
    // The routes below (30), /ota, the 6 of web_auth (login, logout, me, users), the 4 of Wavelog and one
    // spare; a route over the limit is not registered and the server does not start
    config.httpd.max_uri_handlers = 42;
    // A page response carries up to 8 extra headers (security headers, CSP, ETag, Cache-Control, Vary,
    // Content-Encoding): the default limit is exactly 8, so leave room
    config.httpd.max_resp_headers = 12;

    httpd_handle_t server = NULL;
    ESP_RETURN_ON_ERROR(https_identity_start(&server, &config), TAG, "HTTPS server start");

    static const httpd_uri_t uris[] = {
        {.uri = "/",           .method = HTTP_GET,  .handler = index_handler},
        {.uri = "/tx_mic.js",  .method = HTTP_GET,  .handler = tx_mic_handler},
        {.uri = "/ft8.wasm",   .method = HTTP_GET,  .handler = ft8_wasm_handler},
        {.uri = "/map",        .method = HTTP_GET,  .handler = map_handler},
        {.uri = "/status",     .method = HTTP_GET,  .handler = status_handler},
        {.uri = "/prefs",      .method = HTTP_GET,  .handler = prefs_get_handler},
        {.uri = "/prefs",      .method = HTTP_POST, .handler = prefs_post_handler},
        {.uri = "/log",        .method = HTTP_GET,  .handler = log_get_handler},
        {.uri = "/log",        .method = HTTP_POST, .handler = log_post_handler},
        {.uri = "/log.adi",    .method = HTTP_GET,  .handler = log_adi_handler},
        {.uri = "/log.json",   .method = HTTP_GET,  .handler = log_json_handler},
        {.uri = "/log/edit",   .method = HTTP_POST, .handler = log_edit_handler},
        {.uri = "/tune",       .method = HTTP_POST, .handler = tune_post_handler},
        {.uri = "/ant",        .method = HTTP_POST, .handler = antenna_post_handler},
        {.uri = "/tuner",      .method = HTTP_POST, .handler = tuner_post_handler},
        {.uri = "/cat",        .method = HTTP_GET,  .handler = cat_handler},
        {.uri = "/sm",         .method = HTTP_GET,  .handler = sm_handler},
        {.uri = "/cat",        .method = HTTP_POST, .handler = cat_post_handler},
        {.uri = "/reboot",     .method = HTTP_POST, .handler = reboot_handler},
        {.uri = "/netcfg",     .method = HTTP_GET,  .handler = netcfg_get_handler},
        {.uri = "/netcfg",     .method = HTTP_POST, .handler = netcfg_post_handler},
        {.uri = "/cwcfg",      .method = HTTP_GET,  .handler = cwcfg_get_handler},
        {.uri = "/cwcfg",      .method = HTTP_POST, .handler = cwcfg_post_handler},
        {.uri = "/syslog",     .method = HTTP_GET,  .handler = syslog_handler},
        {.uri = "/syscmd",     .method = HTTP_POST, .handler = syscmd_handler},
        {.uri = "/catlog",     .method = HTTP_GET,  .handler = catlog_handler},
        {.uri = "/ws",         .method = HTTP_GET,  .handler = tx_ws_handler, .is_websocket = true,
         .ws_pre_handshake_cb = tx_ws_pre_handshake},
        {.uri = "/scope.bin",  .method = HTTP_GET,  .handler = scope_handler},
        {.uri = "/stream.pcm", .method = HTTP_GET,  .handler = pcm_handler},
        {.uri = "/stream.wav", .method = HTTP_GET,  .handler = wav_handler},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) {
        ESP_RETURN_ON_ERROR(httpd_register_uri_handler(server, &uris[i]), TAG, "register handler");
    }
    ESP_RETURN_ON_ERROR(ota_register(server), TAG, "register ota");
    ESP_RETURN_ON_ERROR(web_auth_register(server), TAG, "register login");
    ESP_RETURN_ON_ERROR(wavelog_register(server), TAG, "register wavelog");
    ESP_LOGI(TAG, "HTTPS server started on port %d", config.port_secure);
    redirect_server_start();
    web_auth_log_startup();
    return ESP_OK;
}
