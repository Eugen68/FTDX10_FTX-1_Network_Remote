/* SPDX-License-Identifier: GPL-3.0-only */
// Host test of the TCI server (main/tci.c) against stubs of the HTTP server, the CAT client, the RX audio hub and
// tx.c: who may connect, the greeting, frequency / mode sets through the CAT client (none when read-only), the RX
// audio blocks; TRX / TUNE / DRIVE never reach the radio unless TCI transmit is on with all its conditions, and
// then only through tx.c, released when the client says so, disconnects, its socket fails or tx.c stops it.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#define portENTER_CRITICAL(m) do { (void)(m); } while (0)
#define portEXIT_CRITICAL(m) do { (void)(m); } while (0)

#include "../../main/tci.c"

#ifndef ESP_ERR_NOT_FINISHED
#define ESP_ERR_NOT_FINISHED 0x10C
#endif

int64_t g_now_us = 1000000;

// ---- The HTTP server and the sockets ----------------------------------------------------------------------------

static httpd_open_func_t s_open;
static httpd_close_func_t s_close;
static esp_err_t (*s_handler)(httpd_req_t *);
static int s_fds[8], s_nfds;
static char s_text[32][16384];        // the text frames each client got
static unsigned s_blocks[32];         // RX audio blocks each client got
static unsigned s_chronos[32], s_chrono_frames[32];   // TX_CHRONO requests, and the frames they asked for
static bool s_send_fail[32];          // the socket is reset
static uint32_t s_block_hdr[32][16];  // the last one's header
static uint8_t s_wire[32][65536];
static size_t s_wire_n[32];
static uint32_t s_peer[32];           // host order
static unsigned s_triggered[32];

bool httpd_uri_match_wildcard(const char *t, const char *u, size_t n) { (void)t; (void)u; (void)n; return true; }
esp_err_t httpd_start(httpd_handle_t *h, const httpd_config_t *c)
{
    *h = (void *)1;
    s_open = c->open_fn;
    s_close = c->close_fn;
    assert(c->max_open_sockets == TCI_MAX_CLIENTS + 1);
    return ESP_OK;
}
esp_err_t httpd_stop(httpd_handle_t h) { (void)h; return ESP_OK; }
esp_err_t httpd_register_uri_handler(httpd_handle_t h, const httpd_uri_t *u)
{
    (void)h;
    assert(u->is_websocket);
    s_handler = u->handler;
    return ESP_OK;
}
esp_err_t httpd_queue_work(httpd_handle_t h, httpd_work_fn_t fn, void *arg) { (void)h; fn(arg); return ESP_OK; }
esp_err_t httpd_get_client_list(httpd_handle_t h, size_t *n, int *fds)
{
    (void)h;
    size_t k = 0;
    for (int i = 0; i < s_nfds && k < *n; ++i) fds[k++] = s_fds[i];
    *n = k;
    return ESP_OK;
}
httpd_ws_client_info_t httpd_ws_get_fd_info(httpd_handle_t h, int fd) { (void)h; (void)fd; return HTTPD_WS_CLIENT_WEBSOCKET; }
esp_err_t httpd_sess_trigger_close(httpd_handle_t h, int fd) { (void)h; s_triggered[fd]++; return ESP_OK; }
size_t heap_caps_get_free_size(unsigned caps) { (void)caps; return 100000; }

static uint32_t le32(const uint8_t *p) { return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }

/** Split what the server sent into WebSocket frames (unmasked, at most 16-bit lengths) */
static void parse_wire(int fd)
{
    size_t at = 0;
    for (;;) {
        if (s_wire_n[fd] - at < 2) break;
        const uint8_t *p = s_wire[fd] + at;
        size_t len = p[1] & 0x7F, head = 2;
        assert(!(p[1] & 0x80));   // a server never masks
        if (len == 126) {
            if (s_wire_n[fd] - at < 4) break;
            len = (size_t)p[2] << 8 | p[3];
            head = 4;
        }
        assert(len != 127);
        if (s_wire_n[fd] - at < head + len) break;
        const unsigned type = p[0] & 0x0F;
        assert(p[0] & 0x80);
        if (type == HTTPD_WS_TYPE_TEXT) {
            strncat(s_text[fd], (const char *)p + head, len);
        } else if (type == HTTPD_WS_TYPE_BINARY) {
            assert(len >= TCI_HEADER_BYTES);
            if (le32(p + head + 24) == TCI_STREAM_TX_CHRONO) {
                assert(len == TCI_HEADER_BYTES);
                s_chronos[fd]++;
                s_chrono_frames[fd] += le32(p + head + 20) / le32(p + head + 28);
            } else {
                for (int i = 0; i < 16; ++i) s_block_hdr[fd][i] = le32(p + head + 4 * i);
                s_blocks[fd]++;
            }
        }
        at += head + len;
    }
    memmove(s_wire[fd], s_wire[fd] + at, s_wire_n[fd] - at);
    s_wire_n[fd] -= at;
}

ssize_t test_send(int fd, const void *data, size_t len, int flags)
{
    (void)flags;
    if (s_send_fail[fd]) {
        errno = ECONNRESET;
        return -1;
    }
    assert(s_wire_n[fd] + len <= sizeof(s_wire[fd]));
    memcpy(s_wire[fd] + s_wire_n[fd], data, len);
    s_wire_n[fd] += len;
    parse_wire(fd);
    return (ssize_t)len;
}
int test_getpeername(int fd, struct sockaddr *addr, socklen_t *len)
{
    struct sockaddr_in *a = (struct sockaddr_in *)addr;
    memset(a, 0, sizeof(*a));
    a->sin_family = AF_INET;
    a->sin_addr.s_addr = htonl(s_peer[fd]);
    *len = sizeof(*a);
    return 0;
}
int test_close(int fd) { (void)fd; return 0; }
int test_setsockopt(int fd, int level, int name, const void *value, socklen_t len)
{
    (void)fd; (void)level; (void)name; (void)value; (void)len;
    return 0;
}

// The frame a client "sends": the handler first asks for its length (max 0), then for its payload
static httpd_ws_frame_t s_in;
static int s_req_fd;
esp_err_t httpd_ws_recv_frame(httpd_req_t *r, httpd_ws_frame_t *f, size_t max)
{
    (void)r;
    if (max == 0) {
        f->type = s_in.type;
        f->len = s_in.len;
        return ESP_OK;
    }
    assert(f->len <= max);
    memcpy(f->payload, s_in.payload, f->len);
    return ESP_OK;
}
int httpd_req_to_sockfd(httpd_req_t *r) { (void)r; return s_req_fd; }

static esp_err_t client_sends(int fd, httpd_ws_type_t type, const void *data, size_t len)
{
    s_in.type = type;
    s_in.payload = (uint8_t *)data;
    s_in.len = len;
    s_req_fd = fd;
    httpd_req_t req = {.method = 0, .fd = fd};
    return s_handler(&req);
}

static esp_err_t client_says(int fd, const char *text)
{
    return client_sends(fd, HTTPD_WS_TYPE_TEXT, text, strlen(text));
}

static bool connect_client(int fd, uint32_t ip)
{
    s_peer[fd] = ip;
    s_fds[s_nfds++] = fd;
    if (s_open((void *)1, fd) != ESP_OK) {
        s_nfds--;
        return false;
    }
    return true;
}

static void disconnect(int fd)
{
    for (int i = 0; i < s_nfds; ++i) {
        if (s_fds[i] == fd) s_fds[i] = s_fds[--s_nfds];
    }
    s_close((void *)1, fd);
}

static void tick(void) { tick_timer(NULL); }

// ---- The configuration, the CAT client and the RX hub ------------------------------------------------------------

static app_config_t s_cfg;
void app_config_get(app_config_t *cfg) { *cfg = s_cfg; }

static cat_state_t s_cat;
static unsigned s_freq_sets, s_mode_sets, s_other_sets;
static uint32_t s_last_hz;
static bool s_last_sub;
static char s_last_mode;
void cat_get_state(cat_state_t *st) { *st = s_cat; }
esp_err_t cat_set_freq(bool sub, uint32_t hz) { s_freq_sets++; s_last_sub = sub; s_last_hz = hz; return ESP_OK; }
esp_err_t cat_set_vfo_mode(bool vfo_b, const char *mode)
{
    assert(!vfo_b && strlen(mode) == 1);
    s_mode_sets++;
    s_last_mode = mode[0];
    return ESP_OK;
}
esp_err_t cat_set_split(bool on) { (void)on; s_other_sets++; return ESP_OK; }
esp_err_t cat_set_volume(bool sub, uint8_t v) { (void)sub; (void)v; s_other_sets++; return ESP_OK; }
static unsigned s_power_w;
esp_err_t cat_set_tx_power(unsigned w) { s_power_w = w; s_other_sets++; return ESP_OK; }

// ---- tx.c: one owner at a time, what it keyed, its heartbeats ------------------------------------------------------

static bool s_remote_tx = true;       // remote TX on and the TX password set
static tx_state_t s_tx;
static unsigned s_acquires, s_releases, s_heartbeats, s_voice_frames;
static enum { KEY_NONE, KEY_PTT, KEY_AUDIO, KEY_TUNE } s_key;
static bool s_key_fails;
bool app_config_tx_enabled(void) { return s_remote_tx; }
bool tx_acquire(uint32_t owner)
{
    if (!s_remote_tx || s_tx.phase != TX_IDLE) return false;
    s_acquires++;
    s_tx = (tx_state_t){.phase = TX_ARMED, .owner = owner, .reason = ""};
    return true;
}
static bool key(uint32_t owner, int how)
{
    assert(s_tx.phase == TX_ARMED && s_tx.owner == owner);
    if (s_key_fails) {
        s_tx.reason = "Select USB or DATA-USB";
        return false;
    }
    s_tx.phase = TX_KEYED;
    s_key = how;
    return true;
}
bool tx_key(uint32_t owner) { return key(owner, KEY_PTT); }
bool tx_key_tci_audio(uint32_t owner) { return key(owner, KEY_AUDIO); }
bool tx_key_tone(uint32_t owner, tx_tone_t tone, int dbfs)
{
    assert(tone == TX_TONE_SINGLE);
    (void)dbfs;
    return key(owner, KEY_TUNE);
}
void tx_release(uint32_t owner, const char *reason)
{
    if (s_tx.owner != owner || s_tx.phase == TX_IDLE) return;
    s_releases++;
    s_key = KEY_NONE;
    s_tx = (tx_state_t){.phase = TX_IDLE, .reason = reason};
}
void tx_heartbeat(uint32_t owner) { if (s_tx.owner == owner && s_tx.phase != TX_IDLE) s_heartbeats++; }
tx_state_t tx_get_state(void) { return s_tx; }
bool tx_submit_voice(uint32_t owner, const uint8_t *frame, size_t length)
{
    assert(s_tx.owner == owner && s_tx.phase == TX_KEYED && s_key == KEY_AUDIO);
    assert(length == TX_VOICE_FRAME_BYTES && frame[0] == 3 && frame[1] == 2);
    s_voice_frames++;
    return true;
}
tx_voice_stats_t tx_voice_stats(void) { return (tx_voice_stats_t){0}; }

// 48 kHz stereo 16-bit: a ramp the test writes, and positions that count bytes
static bool s_hub_ready = true, s_hub_paused;
static uint8_t s_hub[1 << 20];
static uint64_t s_hub_written;
bool rx_hub_format(usb_audio_format_t *fmt)
{
    if (!s_hub_ready) return false;
    memset(fmt, 0, sizeof(*fmt));
    fmt->sample_rate = 48000;
    fmt->channels = 2;
    fmt->subframe_size = 2;
    return true;
}
void rx_hub_open_poll(rx_hub_reader_t *rd)
{
    memset(rd, 0, sizeof(*rd));
    rd->slot = -1;
    rd->bound = true;
    rd->pos = s_hub_written;
}
size_t rx_hub_avail(const rx_hub_reader_t *rd) { return (size_t)(s_hub_written - rd->pos); }
size_t rx_hub_skip(rx_hub_reader_t *rd, size_t keep)
{
    const size_t avail = rx_hub_avail(rd);
    if (avail <= keep) return 0;
    rd->pos = s_hub_written - keep;
    return avail - keep;
}
esp_err_t rx_hub_read(rx_hub_reader_t *rd, uint8_t *buf, uint32_t size, uint32_t *n, TickType_t timeout)
{
    assert(timeout == 0);   // the server's task never waits
    *n = 0;
    if (s_hub_paused) return ESP_ERR_NOT_FINISHED;
    size_t avail = rx_hub_avail(rd);
    if (!avail) return ESP_ERR_TIMEOUT;
    if (avail > size) avail = size / 4 * 4;
    memcpy(buf, s_hub + rd->pos % sizeof(s_hub), avail);
    rd->pos += avail;
    *n = (uint32_t)avail;
    return ESP_OK;
}
static void hub_add_ms(unsigned ms)
{
    for (unsigned i = 0; i < ms * 48 * 4; ++i, ++s_hub_written) s_hub[s_hub_written % sizeof(s_hub)] = 0;
}

// ---- The tests -------------------------------------------------------------------------------------------------

static bool s_start_tx;   // the serial menu's TCI transmit

static void start(bool read_only, const char *allowed_ip)
{
    memset(&s_cfg, 0, sizeof(s_cfg));
    s_cfg.tci_enabled = true;
    s_cfg.tci_read_only = read_only;
    s_cfg.tci_tx = s_start_tx;
    s_cfg.tci_port = 40001;
    strcpy(s_cfg.rigctl_ip, allowed_ip);
    s_tci = NULL;
    s_nfds = 0;
    memset(s_text, 0, sizeof(s_text));
    memset(s_blocks, 0, sizeof(s_blocks));
    memset(s_chronos, 0, sizeof(s_chronos));
    memset(s_chrono_frames, 0, sizeof(s_chrono_frames));
    memset(s_send_fail, 0, sizeof(s_send_fail));
    memset(s_wire_n, 0, sizeof(s_wire_n));
    s_tx = (tx_state_t){.phase = TX_IDLE, .reason = ""};
    s_acquires = s_releases = s_heartbeats = s_voice_frames = 0;
    s_key = KEY_NONE;
    s_freq_sets = s_mode_sets = s_other_sets = 0;
    assert(tci_start() == ESP_OK && s_tci && s_tci->stats.listening);
}

static void test_connect_and_greet(void)
{
    start(false, "192.168.1.5");
    assert(!connect_client(5, 0xC0A80106));   // 192.168.1.6: not the allowed client
    assert(connect_client(5, 0xC0A80105));
    tick();
    const char *t = s_text[5];
    assert(strstr(t, "protocol:"));
    assert(strstr(t, "device:FTDX10;"));
    assert(strstr(t, "vfo:0,0,14074000;"));
    assert(strstr(t, "tx_enable:0,false;"));
    assert(strstr(t, "ready;"));
    // Two clients at most: a third is refused at once
    start(false, "");
    assert(connect_client(5, 0x0A000001) && connect_client(6, 0x0A000002));
    assert(!connect_client(7, 0x0A000003));
    assert(s_tci->stats.refused == 1);
    puts("tci server: allowed IPv4, two clients, greeting with TX_ENABLE false: ok");
}

static void test_sets(void)
{
    start(false, "");
    assert(connect_client(5, 0x0A000001));
    tick();
    assert(client_says(5, "vfo:0,0,7074000;modulation:0,lsb;") == ESP_OK);
    assert(s_freq_sets == 1 && !s_last_sub && s_last_hz == 7074000);
    assert(s_mode_sets == 1 && s_last_mode == '1');
    assert(client_says(5, "vfo:0,1,7076000;") == ESP_OK);
    assert(s_freq_sets == 2 && s_last_sub && s_last_hz == 7076000);
    // Transmit asks: answered false, nothing reaches the radio
    s_text[5][0] = 0;
    assert(client_says(5, "trx:0,true;tune:0,true;drive:0,50;trx:0,true,tci;") == ESP_OK);
    assert(strstr(s_text[5], "trx:0,false;") && strstr(s_text[5], "tune:0,false;"));
    assert(s_freq_sets == 2 && s_mode_sets == 1 && s_other_sets == 0);
    // Read-only: sets are answered with the radio's state
    start(true, "");
    assert(connect_client(5, 0x0A000001));
    tick();
    s_text[5][0] = 0;
    assert(client_says(5, "vfo:0,0,7074000;") == ESP_OK);
    assert(s_freq_sets == 0 && strstr(s_text[5], "vfo:0,0,14074000;"));
    puts("tci server: frequency / mode sets, TRX / TUNE / DRIVE refused, read-only: ok");
}

static void test_audio(void)
{
    start(false, "");
    assert(connect_client(5, 0x0A000001) && connect_client(6, 0x0A000002));
    tick();
    assert(client_says(5, "audio_samplerate:12000;audio_stream_channels:1;audio_stream_sample_type:int16;"
                          "audio_start:0;") == ESP_OK);
    assert(strstr(s_text[5], "audio_start:0;"));
    tick();   // the reader starts at the live audio
    for (int i = 0; i < 100; ++i) {
        hub_add_ms(30);
        tick();
    }
    // 3 s at 12 kHz mono in blocks of the rate's default length
    const unsigned len = s_block_hdr[5][5];
    assert(s_blocks[5] > 0 && s_blocks[6] == 0);   // only the client that asked
    assert(s_block_hdr[5][1] == 12000 && s_block_hdr[5][2] == TCI_INT16 && s_block_hdr[5][7] == 1 &&
           s_block_hdr[5][6] == TCI_STREAM_RX_AUDIO);
    const unsigned got = s_blocks[5] * len;
    assert(got > 12000 * 3 - 2 * len && got <= 12000 * 3);
    // RX paused for USB TX: no blocks, then on again
    const unsigned before = s_blocks[5];
    s_hub_paused = true;
    hub_add_ms(300);
    for (int i = 0; i < 10; ++i) tick();
    assert(s_blocks[5] == before);
    s_hub_paused = false;
    tick();
    assert(s_blocks[5] > before);
    // A Wi-Fi stall of 1.5 s: the audio waits and goes out whole, nothing skipped
    const unsigned before_stall = s_blocks[5];
    hub_add_ms(1500);
    tick();
    tick();
    assert(s_tci->stats.skips == 0 && s_tci->stats.lag_max_ms >= 1400);
    assert((s_blocks[5] - before_stall) * len >= 12000 * 3 / 2 - 2 * len);
    // A client 3 s behind skips to the newest audio
    hub_add_ms(3000);
    tick();
    assert(s_tci->stats.skips >= 1 && s_tci->stats.skipped_ms >= 2500);
    // TX audio from a client is read and dropped; the client stays
    uint8_t txblock[TCI_HEADER_BYTES + 4096] = {0};
    tci_audio_header(txblock, 0, 48000, TCI_FLOAT32, 1024, TCI_STREAM_TX_AUDIO, 1, 0);
    assert(client_sends(5, HTTPD_WS_TYPE_BINARY, txblock, sizeof(txblock)) == ESP_OK);
    assert(s_triggered[5] == 0);
    assert(client_says(5, "audio_stop:0;") == ESP_OK);
    const unsigned stopped = s_blocks[5];
    hub_add_ms(300);
    for (int i = 0; i < 10; ++i) tick();
    assert(s_blocks[5] == stopped);
    disconnect(5);
    assert(s_tci->stats.clients == 1);
    puts("tci server: RX audio blocks, pause, skip, TX audio dropped, stop: ok");
}

/** A TX audio block as WSJT-X / JTDX send it: 48 kHz stereo float32, a tone */
static size_t tx_block(uint8_t *b, unsigned frames, unsigned *phase)
{
    tci_audio_header(b, 0, 48000, TCI_FLOAT32, frames * 2, TCI_STREAM_TX_AUDIO, 2, 0);
    for (unsigned i = 0; i < frames; ++i, ++*phase) {
        const float v = (float)((*phase % 48) < 24 ? 0.25 : -0.25);
        memcpy(b + TCI_HEADER_BYTES + 8 * i, &v, 4);
        memcpy(b + TCI_HEADER_BYTES + 8 * i + 4, &v, 4);
    }
    return TCI_HEADER_BYTES + 8 * frames;
}

/** Keying asked for without every condition: answered false, tx.c never asked */
static void tx_refused_setup(bool read_only, const char *ip, bool menu_tx, bool remote_tx)
{
    s_start_tx = menu_tx;
    s_remote_tx = remote_tx;
    start(read_only, ip);
    assert(connect_client(5, 0x0A000001));
    tick();
    assert(strstr(s_text[5], "tx_enable:0,false;"));
    s_text[5][0] = 0;
    assert(client_says(5, "trx:0,true;tune:0,true;drive:0,50;trx:0,true,tci;") == ESP_OK);
    assert(strstr(s_text[5], "trx:0,false;") && strstr(s_text[5], "tune:0,false;"));
    assert(s_acquires == 0 && s_tx.phase == TX_IDLE && s_other_sets == 0);
    assert(!s_tci->stats.tx_allowed || !remote_tx);
    // The server's own lock behind the protocol's: no TCI transmit configured, tx.c is not even asked
    if (!s_tci->stats.tx_allowed) assert(!tx_start(slot_of(5), TCI_TX_PTT) && s_acquires == 0);
    disconnect(5);
}

static void test_tx(void)
{
    // Off in the menu; on but open to any address; on but read-only; on but remote TX off (or no TX password)
    tx_refused_setup(false, "10.0.0.1", false, true);
    tx_refused_setup(false, "", true, true);
    tx_refused_setup(true, "10.0.0.1", true, true);
    tx_refused_setup(false, "10.0.0.1", true, false);
    s_remote_tx = true;

    // All conditions: TX_ENABLE true; PTT through tx.c, kept by PONGs and messages, released on TRX false
    s_start_tx = true;
    start(false, "10.0.0.1");
    assert(s_tci->stats.tx_allowed);
    assert(connect_client(5, 0x0A000001) && connect_client(6, 0x0A000001));
    tick();
    assert(strstr(s_text[5], "tx_enable:0,true;"));
    s_text[5][0] = 0;
    assert(client_says(5, "trx:0,true;") == ESP_OK);
    assert(s_acquires == 1 && s_tx.phase == TX_KEYED && s_key == KEY_PTT && strstr(s_text[5], "trx:0,true;"));
    assert(s_tci->stats.tx_keyed && s_tci->stats.tx_starts == 1);
    // The other client cannot key meanwhile, nor unkey it
    s_text[6][0] = 0;
    assert(client_says(6, "trx:0,true;") == ESP_OK && strstr(s_text[6], "trx:0,false;"));
    assert(client_says(6, "trx:0,false;") == ESP_OK && s_tx.phase == TX_KEYED);
    assert(s_tci->stats.tx_refused == 1);
    // Pings to the keying client; its PONG and its messages are the heartbeat
    g_now_us += TCI_PING_US;
    tick();
    const unsigned hb = s_heartbeats;
    assert(client_sends(5, HTTPD_WS_TYPE_PONG, "t", 1) == ESP_OK && s_heartbeats == hb + 1);
    assert(client_says(5, "vfo:0,0,7074000;") == ESP_OK && s_heartbeats == hb + 2);
    assert(client_sends(6, HTTPD_WS_TYPE_PONG, "t", 1) == ESP_OK && s_heartbeats == hb + 2);
    // A binary message in PTT mode is not TX audio
    uint8_t b[TCI_HEADER_BYTES + 8 * 2048];
    unsigned ph = 0;
    size_t blen = tx_block(b, 960, &ph);
    assert(client_sends(5, HTTPD_WS_TYPE_BINARY, b, blen) == ESP_OK && s_voice_frames == 0);
    s_text[5][0] = 0;
    assert(client_says(5, "trx:0,false;") == ESP_OK);
    assert(s_tx.phase == TX_IDLE && s_releases == 1 && strstr(s_text[5], "trx:0,false;") && !s_tci->stats.tx_keyed);

    // TUNE: a tone through tx.c; DRIVE: the power in watts
    assert(client_says(5, "tune:0,true;") == ESP_OK && s_key == KEY_TUNE);
    assert(client_says(5, "trx:0,true;") == ESP_OK && s_tx.phase == TX_IDLE);   // a mode change while keyed: off
    assert(client_says(5, "drive:0,50;") == ESP_OK && s_power_w == 50);
    assert(client_says(5, "drive:0,1;") == ESP_OK && s_power_w == 5);

    // TCI audio: TX_CHRONO asks 200 ms ahead; each block goes to the voice path in 20 ms frames and is a heartbeat
    assert(client_says(5, "audio_start:0;") == ESP_OK);
    assert(client_says(5, "trx:0,true,tci;") == ESP_OK && s_key == KEY_AUDIO);
    assert(s_chrono_frames[5] == 9600);
    g_now_us += 30000;
    tick();
    assert(s_chrono_frames[5] == 9600 + 1440);
    const unsigned hb2 = s_heartbeats;
    assert(client_sends(5, HTTPD_WS_TYPE_BINARY, b, blen) == ESP_OK);
    assert(s_voice_frames == 1 && s_heartbeats == hb2 + 1 && s_tci->stats.tx_blocks == 1);
    // Text and PONG do not keep TCI audio alive: only its audio does
    assert(client_sends(5, HTTPD_WS_TYPE_PONG, "t", 1) == ESP_OK && s_heartbeats == hb2 + 1);
    // A program slower than real time: at most 400 ms asked for and not answered (within 500 ms of its last block)
    for (int k = 0; k < 14; ++k) {
        g_now_us += 30000;
        tick();
    }
    assert(s_chrono_frames[5] - 960 == 19200);
    // The client disconnects while keyed: TX0 at once
    const unsigned rel = s_releases;
    disconnect(5);
    assert(s_tx.phase == TX_IDLE && s_releases == rel + 1 && !s_tci->stats.tx_keyed);

    // tx.c stops it (time limit, SWR, heartbeat): the client is told
    assert(client_says(6, "trx:0,true;") == ESP_OK && s_tx.phase == TX_KEYED);
    s_tx = (tx_state_t){.phase = TX_IDLE, .reason = "Stopped: TX time limit"};
    s_text[6][0] = 0;
    tick();
    assert(strstr(s_text[6], "trx:0,false;") && !strcmp(s_tci->stats.tx_last, "Stopped: TX time limit"));
    // tx.c refuses to key (wrong mode): released, answered false
    s_key_fails = true;
    s_text[6][0] = 0;
    assert(client_says(6, "trx:0,true;") == ESP_OK && s_tx.phase == TX_IDLE && strstr(s_text[6], "trx:0,false;"));
    s_key_fails = false;
    // The socket fails while keyed: TX0 at the first failed send, the client closed once
    assert(client_says(6, "trx:0,true;") == ESP_OK && s_tx.phase == TX_KEYED);
    s_send_fail[6] = true;
    g_now_us += TCI_PING_US;
    tick();
    tick();
    assert(s_tx.phase == TX_IDLE && s_triggered[6] == 1);
    disconnect(6);
    s_start_tx = false;
    puts("tci server: transmit only with all its conditions, through tx.c, released on every end: ok");
}

int main(void)
{
    s_cat.connected = true;
    s_cat.can_control = true;
    strcpy(s_cat.rig_name, "FTDX10");
    s_cat.freq_main = 14074000;
    s_cat.freq_sub = 14076000;
    s_cat.freq_min = 30000;
    s_cat.freq_max = 75000000;
    s_cat.mode_main_raw = 'C';
    s_cat.mode_sub_raw = 'C';
    s_cat.tx_power_w = 50;
    test_connect_and_greet();
    test_sets();
    test_audio();
    test_tx();
    puts("host_tci server: OK");
    return 0;
}
