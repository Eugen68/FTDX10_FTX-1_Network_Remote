/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * Wavelog client (see wavelog.h). One worker task (stack in PSRAM) does every request to Wavelog, one at a time,
 * reads the UDP port and watches the radio; the HTTP handlers only change the settings or queue QSOs. Protocol
 * logic is in wavelog_proto.c and wavelog_cfg.c (host tested). Written for this firmware after WaveLogGate's
 * protocol (MIT, DJ7NT); no code of it is used.
 */
#include "wavelog.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <sys/time.h>

#include "build_info.h"
#include "cat.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_https_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "app_config.h"
#include "https_identity.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"
#include "nvs.h"
#include "psram_alloc.h"
#include "tx.h"
#include "wavelog_cfg.h"
#include "wavelog_proto.h"
#include "web_auth.h"
#include "web_server.h"

static const char *TAG = "wavelog";

#define WL_NVS            "wavelog"
#define WL_TASK_STACK     (12 * 1024)   // TLS handshake (mbedTLS) and the HTTP client; in PSRAM
#define WL_TASK_PRIO      2             // below the web server and the audio
#define WL_KEEPALIVE_MS   (5 * 60 * 1000)   // the radio status is sent at least this often
#define WL_RADIO_MIN_MS   2000          // and at most this often while the VFO turns
#define WL_IDLE_CLOSE_MS  30000         // an idle connection to Wavelog is closed (its buffers are internal RAM)
#define WL_RESP_BYTES     2048
#define WL_BODY_BYTES     (WL_ADIF_MAX * 2 + 256)
#define WL_UDP_BYTES      4096
#define WL_QSO_POST_MAX   8192          // POST /wavelog/qso: ADIF text, one or more records
#define WL_LIST_RESP_BYTES (96 * 1024) // a station list answer: it is cut, not refused, past this
#define WL_STATIONS_BYTES (12 * 1024)   // the station profiles as JSON (about 100)
#define WL_STATUS_BYTES   (4096 + WL_STATIONS_BYTES)
#define WL_WS_MAX_CLIENTS 3
#define WL_QSY_CTRL_PORT  (ESP_HTTPD_DEF_CTRL_PORT + 3)   // + 0 redirect, + 1 HTTPS, + 2 ACC page
#define WL_WS_CTRL_PORT   (ESP_HTTPD_DEF_CTRL_PORT + 4)

typedef struct {
    char *buf;
    size_t cap, len;
    size_t max;                // the buffer grows (PSRAM) up to this; cap when 0
    bool truncated;            // the answer did not fit
} wl_resp_t;

typedef struct {
    SemaphoreHandle_t lock;
    TaskHandle_t task;
    wl_cfg_t cfg;
    net_acl_t acl;
    bool cfg_changed;          // the worker resends the radio status and retries now
    wl_queue_t queue;
    wl_dedupe_t dedupe;
    // Test connection
    bool test_req, test_busy;
    int64_t test_ms;
    char test_result[360];
    // Station profiles from Wavelog (for the page's list; admin only)
    bool stations_req, stations_busy;
    int64_t stations_ms;
    char *stations;            // JSON array, "" before the first answer
    char stations_err[200];
    // Radio status
    wl_radio_t radio_sent;     // the last one Wavelog accepted
    int64_t radio_ok_ms, radio_try_ms, radio_next_ms;
    bool radio_ok;
    unsigned radio_pushes;
    char radio_why[200];
    // QSOs
    int64_t qso_ms;
    bool qso_ok;
    char qso_call[16];
    char qso_why[200];
    unsigned qso_sent, qso_failed, qso_received;
    // Listeners
    httpd_handle_t qsy_srv, ws_srv;
    uint16_t qsy_port_running, ws_port_running, udp_port_running;
    char listen_err[96];
    int64_t qsy_ms;
    unsigned qsy_count, qsy_refused;
    char qsy_last[48];
    unsigned udp_count;
    char ws_status[320];       // the last status message, sent to a new WebSocket client
    int ws_greeted[WL_WS_MAX_CLIENTS];   // WebSocket clients already welcomed (WebSocket server task only)
    wl_radio_t ws_radio;
    int64_t ws_ms;
    // Worker-only
    esp_http_client_handle_t http;
    char http_base[WL_URL_MAX + 1];
    bool http_verify, http_used;
    int64_t http_last_ms;
    wl_resp_t resp;
    char *body;
    char *adif;
    uint8_t *udp_buf;
    int udp_fd;
} wl_ctx_t;

static wl_ctx_t *s_wl;

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

static void *wl_alloc(size_t n)
{
    return psram_calloc(1, n);
}

static void lock(void) { xSemaphoreTake(s_wl->lock, portMAX_DELAY); }
static void unlock(void) { xSemaphoreGive(s_wl->lock); }

static void wake_worker(void)
{
    if (s_wl && s_wl->task) xTaskNotifyGive(s_wl->task);
}

// ---- Settings in NVS ---------------------------------------------------------------------------------------

#define F_ENABLED 0x01u
#define F_RADIO   0x02u
#define F_QSO     0x04u
#define F_VERIFY  0x08u
#define F_QSY     0x10u
#define F_WS      0x20u
#define F_UDP     0x40u

static void get_str(nvs_handle_t h, const char *key, char *out, size_t size)
{
    size_t n = size;
    char tmp[WL_URL_MAX + 1];
    if (size > sizeof(tmp)) return;
    if (nvs_get_str(h, key, tmp, &n) == ESP_OK) snprintf(out, size, "%s", tmp);
}

static void cfg_load(wl_cfg_t *c)
{
    wl_cfg_defaults(c);
    nvs_handle_t h;
    if (nvs_open(WL_NVS, NVS_READONLY, &h) != ESP_OK) return;
    get_str(h, "url", c->url, sizeof(c->url));
    get_str(h, "key", c->key, sizeof(c->key));
    get_str(h, "station", c->station, sizeof(c->station));
    get_str(h, "radio", c->radio, sizeof(c->radio));
    get_str(h, "allow", c->allow, sizeof(c->allow));
    uint32_t f;
    if (nvs_get_u32(h, "flags", &f) == ESP_OK) {
        c->enabled = f & F_ENABLED;
        c->radio_push = f & F_RADIO;
        c->qso_upload = f & F_QSO;
        c->verify_tls = f & F_VERIFY;
        c->qsy_on = f & F_QSY;
        c->ws_on = f & F_WS;
        c->udp_on = f & F_UDP;
    }
    uint16_t port;
    if (nvs_get_u16(h, "qsy_port", &port) == ESP_OK && port) c->qsy_port = port;
    if (nvs_get_u16(h, "ws_port", &port) == ESP_OK && port) c->ws_port = port;
    if (nvs_get_u16(h, "udp_port", &port) == ESP_OK && port) c->udp_port = port;
    nvs_close(h);
    if (c->url[0] && !wl_url_valid(c->url)) c->url[0] = '\0';
}

static esp_err_t cfg_save(const wl_cfg_t *c)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(WL_NVS, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    const uint32_t f = (c->enabled ? F_ENABLED : 0) | (c->radio_push ? F_RADIO : 0) | (c->qso_upload ? F_QSO : 0) |
                       (c->verify_tls ? F_VERIFY : 0) | (c->qsy_on ? F_QSY : 0) | (c->ws_on ? F_WS : 0) |
                       (c->udp_on ? F_UDP : 0);
    if (err == ESP_OK) err = nvs_set_str(h, "url", c->url);
    if (err == ESP_OK) err = nvs_set_str(h, "key", c->key);
    if (err == ESP_OK) err = nvs_set_str(h, "station", c->station);
    if (err == ESP_OK) err = nvs_set_str(h, "radio", c->radio);
    if (err == ESP_OK) err = nvs_set_str(h, "allow", c->allow);
    if (err == ESP_OK) err = nvs_set_u32(h, "flags", f);
    if (err == ESP_OK) err = nvs_set_u16(h, "qsy_port", c->qsy_port);
    if (err == ESP_OK) err = nvs_set_u16(h, "ws_port", c->ws_port);
    if (err == ESP_OK) err = nvs_set_u16(h, "udp_port", c->udp_port);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

static bool configured(const wl_cfg_t *c)
{
    return c->enabled && c->url[0] && c->key[0];
}

// ---- Client addresses --------------------------------------------------------------------------------------

/* The peer's IPv4 address (host byte order); an IPv4-mapped IPv6 address counts as IPv4 */
static bool peer_ipv4(int fd, uint32_t *ip)
{
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (getpeername(fd, (struct sockaddr *)&ss, &len) != 0) return false;
    if (ss.ss_family == AF_INET) {
        *ip = ntohl(((struct sockaddr_in *)&ss)->sin_addr.s_addr);
        return true;
    }
#if CONFIG_LWIP_IPV6
    if (ss.ss_family == AF_INET6) {
        const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)&ss;
        const uint32_t *w = (const uint32_t *)&a->sin6_addr;
        if (w[0] == 0 && w[1] == 0 && w[2] == htonl(0xffff)) {
            *ip = ntohl(w[3]);
            return true;
        }
    }
#endif
    return false;
}

static bool ip_allowed(uint32_t ip)
{
    lock();
    const bool ok = net_acl_allows(&s_wl->acl, ip);
    unlock();
    return ok;
}

static bool fd_allowed(int fd, uint32_t *ip)
{
    uint32_t a = 0;
    const bool ok = peer_ipv4(fd, &a) && ip_allowed(a);
    if (ip) *ip = a;
    return ok;
}

// ---- Requests to Wavelog (worker task only) ----------------------------------------------------------------

static esp_err_t http_event(esp_http_client_event_t *evt)
{
    wl_resp_t *r = evt->user_data;
    if (evt->event_id == HTTP_EVENT_ON_DATA && r && evt->data_len > 0) {
        size_t n = (size_t)evt->data_len;
        if (r->len + n >= r->cap && r->cap < r->max) {
            size_t want = r->cap * 2;
            while (want <= r->len + n && want < r->max) want *= 2;
            if (want > r->max) want = r->max;
            char *bigger = heap_caps_realloc(r->buf, want, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
            if (bigger) {
                r->buf = bigger;
                r->cap = want;
            }
        }
        if (r->len + n >= r->cap) {
            r->truncated = true;
            n = r->len + 1 < r->cap ? r->cap - 1 - r->len : 0;
        }
        if (!n) return ESP_OK;
        memcpy(r->buf + r->len, evt->data, n);
        r->len += n;
        r->buf[r->len] = '\0';
    }
    return ESP_OK;
}

static void http_close(wl_ctx_t *c)
{
    if (c->http) esp_http_client_cleanup(c->http);
    c->http = NULL;
    c->http_used = false;
}

/* One request; the HTTP status, or 0 without an answer. The connection is kept for the next request. */
static int http_do(wl_ctx_t *c, const wl_cfg_t *cfg, esp_http_client_method_t method, const char *url, const char *body)
{
    const bool v2 = wl_key_is_v2(cfg->key);
    c->resp.len = 0;
    c->resp.buf[0] = '\0';
    c->resp.truncated = false;
    for (int attempt = 0; attempt < 2; ++attempt) {
        if (c->http && (strcmp(c->http_base, cfg->url) != 0 || c->http_verify != cfg->verify_tls)) http_close(c);
        if (!c->http) {
            const esp_http_client_config_t hc = {
                .url = url,
                .event_handler = http_event,
                .user_data = &c->resp,
                .timeout_ms = 6000,
                .user_agent = "WavelogGate-ESP32/" FTX1_VERSION,
                .keep_alive_enable = true,
                .buffer_size = 1024,
                .buffer_size_tx = 1024,
                .max_redirection_count = 3,
                // Off: no certificate check (a self-signed Wavelog, as WaveLogGate does); see sdkconfig.defaults
                .crt_bundle_attach = cfg->verify_tls ? esp_crt_bundle_attach : NULL,
            };
            c->http = esp_http_client_init(&hc);
            if (!c->http) return 0;
            snprintf(c->http_base, sizeof(c->http_base), "%s", cfg->url);
            c->http_verify = cfg->verify_tls;
        } else if (esp_http_client_set_url(c->http, url) != ESP_OK) {
            http_close(c);
            continue;
        }
        esp_http_client_set_method(c->http, method);
        esp_http_client_set_header(c->http, "Accept", "application/json");
        if (v2) {
            char auth[WL_KEY_MAX + 8];
            snprintf(auth, sizeof(auth), "Bearer %s", cfg->key);
            esp_http_client_set_header(c->http, "Authorization", auth);
        } else {
            esp_http_client_delete_header(c->http, "Authorization");
        }
        if (body) {
            esp_http_client_set_header(c->http, "Content-Type", "application/json");
            esp_http_client_set_post_field(c->http, body, (int)strlen(body));
        } else {
            esp_http_client_delete_header(c->http, "Content-Type");
            esp_http_client_set_post_field(c->http, NULL, 0);
        }
        const bool reused = c->http_used;
        const esp_err_t err = esp_http_client_perform(c->http);
        c->http_last_ms = now_ms();
        if (err == ESP_OK) {
            c->http_used = true;
            const int status = esp_http_client_get_status_code(c->http);
            return status > 0 ? status : 0;
        }
        ESP_LOGW(TAG, "Request failed: %s", esp_err_to_name(err));
        http_close(c);
        c->resp.len = 0;
        c->resp.buf[0] = '\0';
        c->resp.truncated = false;
        if (!reused) break;   // a kept connection the server closed: once more on a new one
    }
    return 0;
}

/* No answer from an https Wavelog while its certificate is checked: often a self-signed certificate */
static void tls_hint(const wl_cfg_t *cfg, int status, char *why, size_t size)
{
    if (status > 0 || !cfg->verify_tls || strncmp(cfg->url, "https://", 8) != 0) return;
    const size_t n = strlen(why);
    snprintf(why + n, size - n, " (or its certificate is not trusted: a self-signed one needs \"Check the certificate\" off)");
}

/* A station list answer is far larger than the others: the response buffer may grow for it, and shrinks after */
static void resp_allow_big(wl_ctx_t *c, bool big)
{
    c->resp.max = big ? WL_LIST_RESP_BYTES : WL_RESP_BYTES;
    if (big || c->resp.cap <= WL_RESP_BYTES) return;
    char *small = psram_calloc(1, WL_RESP_BYTES);
    if (!small) return;   // keep the big one
    free(c->resp.buf);
    c->resp.buf = small;
    c->resp.cap = WL_RESP_BYTES;
    c->resp.len = 0;
}

/* Keep the station list of the answer in c->resp for the page; false if there is none */
static bool keep_stations(wl_ctx_t *c, bool v2)
{
    char *list = psram_calloc(1, WL_STATIONS_BYTES);
    if (!list) return false;
    const int n = wl_stations_json(c->resp.buf, v2, list, WL_STATIONS_BYTES);
    // Sizes only: the answer itself is not logged
    if (n >= 0) ESP_LOGI(TAG, "Station list: %d profile%s (answer %u bytes%s)", n, n == 1 ? "" : "s",
                         (unsigned)c->resp.len, c->resp.truncated ? ", cut: too long" : "");
    else ESP_LOGW(TAG, "Station list: none in the answer (%u bytes)", (unsigned)c->resp.len);
    lock();
    if (n >= 0) {
        memcpy(c->stations, list, strlen(list) + 1);
        c->stations_err[0] = '\0';
    } else {
        snprintf(c->stations_err, sizeof(c->stations_err), "No station profile in Wavelog's answer (key refused?)");
    }
    c->stations_ms = now_ms();
    unlock();
    free(list);
    return n >= 0;
}

/* The station profiles only (the page's list), without the token check of the test */
static void fetch_stations(wl_ctx_t *c, const wl_cfg_t *cfg)
{
    char url[WL_URL_MAX + WL_KEY_MAX + 32], why[200] = "";
    const bool v2 = wl_key_is_v2(cfg->key);
    if (!cfg->url[0] || !cfg->key[0]) {
        snprintf(why, sizeof(why), "Set the Wavelog URL and the API key first");
    } else if (wl_build_url(url, sizeof(url), cfg->url, cfg->key, WL_EP_STATIONS) < 0) {
        snprintf(why, sizeof(why), "The URL and key do not fit");
    } else {
        resp_allow_big(c, true);
        const int st = http_do(c, cfg, HTTP_METHOD_GET, url, NULL);
        if (wl_classify_other(st, c->resp.buf, v2, why, sizeof(why)) != WL_OK) {
            tls_hint(cfg, st, why, sizeof(why));
        } else {
            why[0] = '\0';
            keep_stations(c, v2);
        }
        resp_allow_big(c, false);
    }
    lock();
    if (why[0]) {
        snprintf(c->stations_err, sizeof(c->stations_err), "%s", why);
        c->stations_ms = now_ms();
    }
    c->stations_busy = false;
    unlock();
}

static void run_test(wl_ctx_t *c, const wl_cfg_t *cfg)
{
    char url[WL_URL_MAX + WL_KEY_MAX + 32], why[200], out[sizeof(c->test_result)];
    const bool v2 = wl_key_is_v2(cfg->key);
    char missing[48] = "";
    if (!cfg->url[0] || !cfg->key[0]) {
        snprintf(out, sizeof(out), "Set the Wavelog URL and the API key first");
        goto done;
    }
    if (v2) {
        wl_build_url(url, sizeof(url), cfg->url, cfg->key, WL_EP_TOKEN);
        const int st = http_do(c, cfg, HTTP_METHOD_GET, url, NULL);
        if (wl_classify_other(st, c->resp.buf, true, why, sizeof(why)) != WL_OK) {
            tls_hint(cfg, st, why, sizeof(why));
            snprintf(out, sizeof(out), "Token check failed: %s", why);
            goto done;
        }
        wl_token_missing_scopes(c->resp.buf, missing, sizeof(missing));
    }
    if (wl_build_url(url, sizeof(url), cfg->url, cfg->key, WL_EP_STATIONS) < 0) {
        snprintf(out, sizeof(out), "The URL and key do not fit");
        goto done;
    }
    resp_allow_big(c, true);
    const int st = http_do(c, cfg, HTTP_METHOD_GET, url, NULL);
    if (wl_classify_other(st, c->resp.buf, v2, why, sizeof(why)) != WL_OK) {
        resp_allow_big(c, false);
        tls_hint(cfg, st, why, sizeof(why));
        snprintf(out, sizeof(out), "Station list failed: %s", why);
        goto done;
    }
    keep_stations(c, v2);
    char stations[240];
    const int n = wl_format_stations(c->resp.buf, v2, stations, sizeof(stations));
    resp_allow_big(c, false);
    if (n < 0) {
        snprintf(out, sizeof(out), "Connected, but no station profile in the answer (key refused?)");
        goto done;
    }
    // The saved id in the whole list (the text above is cut after a few profiles)
    bool found = false;
    if (cfg->station[0]) {
        char needle[WL_STATION_MAX + 12];
        snprintf(needle, sizeof(needle), "{\"id\":\"%s\"", cfg->station);
        lock();
        found = strstr(c->stations, needle) != NULL;
        unlock();
    }
    // Wavelog's version (v1 POST /api/version, Wavelog 2.0+; for v2 only an admin token may read it)
    char version[24] = "", api[40];
    if (!v2 && wl_build_url(url, sizeof(url), cfg->url, cfg->key, WL_EP_VERSION) > 0 &&
        wl_json_key(c->body, WL_BODY_BYTES, cfg->key) > 0) {
        const int vs = http_do(c, cfg, HTTP_METHOD_POST, url, c->body);
        if (vs < 200 || vs >= 300 || !wl_version_parse(c->resp.buf, version, sizeof(version))) version[0] = '\0';
    }
    snprintf(api, sizeof(api), "%s API%s%s", v2 ? "v2" : "v1", version[0] ? ", Wavelog " : "", version);
    // A long station list is cut; the length check keeps GCC's -Wformat-truncation quiet
    int len = snprintf(out, sizeof(out), "OK (%s). Stations: %s.%s%s%s%s", api, stations,
                       cfg->station[0] && !found ? " Station profile id " : "", cfg->station[0] && !found ? cfg->station : "",
                       cfg->station[0] && !found ? " is not in the list." : "", missing[0] ? " Missing token scopes: " : "");
    if (missing[0] && len >= 0 && (size_t)len < sizeof(out)) {
        snprintf(out + len, sizeof(out) - len, "%s", missing);
    }
done:
    lock();
    snprintf(c->test_result, sizeof(c->test_result), "%s", out);
    c->test_busy = false;
    c->test_ms = now_ms();
    unlock();
    ESP_LOGI(TAG, "Test: %s", out);
}

// ---- WebSocket status (port 54322) -------------------------------------------------------------------------

typedef struct {
    size_t len;
    int fd;   // -1: every client
    char text[];
} ws_msg_t;

#define WS_WELCOME "{\"type\":\"welcome\",\"message\":\"Connected to the " NETWORK_REMOTE_NAME \
                   " WavelogGate WebSocket server\"}"

static void ws_send(httpd_handle_t srv, int fd, const char *text)
{
    httpd_ws_frame_t f = {.final = true, .type = HTTPD_WS_TYPE_TEXT, .payload = (uint8_t *)text, .len = strlen(text)};
    httpd_ws_send_frame_async(srv, fd, &f);
}

/* This IDF calls no handler when a WebSocket handshake completes: new clients are found here, on the server's own
 * task, and welcomed as WaveLogGate does (welcome, then the last status) */
static void ws_greet_work(void *arg)
{
    (void)arg;
    httpd_handle_t srv = s_wl->ws_srv;
    if (!srv) return;
    int fds[WL_WS_MAX_CLIENTS], now[WL_WS_MAX_CLIENTS];
    size_t n = WL_WS_MAX_CLIENTS, k = 0;
    if (httpd_get_client_list(srv, &n, fds) != ESP_OK) n = 0;
    char last[sizeof(s_wl->ws_status)];
    lock();
    snprintf(last, sizeof(last), "%s", s_wl->ws_status);
    unlock();
    for (size_t i = 0; i < n; ++i) {
        if (httpd_ws_get_fd_info(srv, fds[i]) != HTTPD_WS_CLIENT_WEBSOCKET) continue;
        bool known = false;
        for (size_t j = 0; j < WL_WS_MAX_CLIENTS; ++j) known |= s_wl->ws_greeted[j] == fds[i];
        if (!known) {
            ws_send(srv, fds[i], WS_WELCOME);
            if (last[0]) ws_send(srv, fds[i], last);
        }
        now[k++] = fds[i];
    }
    for (size_t j = 0; j < WL_WS_MAX_CLIENTS; ++j) s_wl->ws_greeted[j] = j < k ? now[j] : -1;
}

static void ws_send_work(void *arg)
{
    ws_msg_t *m = arg;
    httpd_handle_t srv = s_wl->ws_srv;
    if (srv) {
        int fds[WL_WS_MAX_CLIENTS];
        size_t n = WL_WS_MAX_CLIENTS;
        if (m->fd >= 0) {
            fds[0] = m->fd;
            n = 1;
        } else if (httpd_get_client_list(srv, &n, fds) != ESP_OK) {
            n = 0;
        }
        for (size_t i = 0; i < n; ++i) {
            if (httpd_ws_get_fd_info(srv, fds[i]) != HTTPD_WS_CLIENT_WEBSOCKET) continue;
            ws_send(srv, fds[i], m->text);
        }
    }
    free(m);
}

static void ws_queue(httpd_handle_t srv, int fd, const char *text)
{
    const size_t len = strlen(text);
    ws_msg_t *m = psram_calloc(1, sizeof(*m) + len + 1);
    if (!m) return;
    m->len = len;
    m->fd = fd;
    memcpy(m->text, text, len + 1);
    if (httpd_queue_work(srv, ws_send_work, m) != ESP_OK) free(m);
}

static esp_err_t ws_open(httpd_handle_t hd, int fd)
{
    (void)hd;
    uint32_t ip;
    if (!fd_allowed(fd, &ip)) {
        ESP_LOGW(TAG, "WebSocket client %" PRIu32 ".%" PRIu32 ".%" PRIu32 ".%" PRIu32 " not allowed",
                 ip >> 24, (ip >> 16) & 255, (ip >> 8) & 255, ip & 255);
        return ESP_FAIL;
    }
    return ESP_OK;
}

static esp_err_t ws_handler(httpd_req_t *req)
{
    if (req->method == HTTP_GET) return ESP_OK;   // not called by this IDF after the handshake (see ws_greet_work)
    httpd_ws_frame_t f = {0};
    esp_err_t err = httpd_ws_recv_frame(req, &f, 0);
    if (err != ESP_OK) return err;
    if (f.len > 256) return ESP_FAIL;   // nothing a client sends is used: read and drop small frames only
    uint8_t buf[257];
    f.payload = buf;
    return f.len ? httpd_ws_recv_frame(req, &f, sizeof(buf) - 1) : ESP_OK;
}

static void ws_start(wl_ctx_t *c, uint16_t port)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.server_port = port;
    cfg.ctrl_port = WL_WS_CTRL_PORT;
    cfg.max_open_sockets = WL_WS_MAX_CLIENTS;
    cfg.max_uri_handlers = 1;
    cfg.lru_purge_enable = true;
    cfg.stack_size = 4096;
    cfg.task_caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    cfg.task_priority = WL_TASK_PRIO + 1;
    cfg.open_fn = ws_open;
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    httpd_handle_t h = NULL;
    esp_err_t err = httpd_start(&h, &cfg);
    if (err == ESP_OK) {
        static const httpd_uri_t ws = {.uri = "/*", .method = HTTP_GET, .handler = ws_handler, .is_websocket = true};
        err = httpd_register_uri_handler(h, &ws);
        if (err != ESP_OK) httpd_stop(h);
    }
    lock();
    if (err == ESP_OK) {
        for (size_t j = 0; j < WL_WS_MAX_CLIENTS; ++j) c->ws_greeted[j] = -1;
        c->ws_srv = h;
        c->ws_port_running = port;
    } else {
        snprintf(c->listen_err, sizeof(c->listen_err), "WebSocket port %u: %s", port, esp_err_to_name(err));
    }
    unlock();
    if (err == ESP_OK) ESP_LOGI(TAG, "WebSocket radio status on port %u", port);
    else ESP_LOGW(TAG, "WebSocket port %u: %s", port, esp_err_to_name(err));
}

// ---- QSY (port 54321, HTTPS): Wavelog's CAT URL ------------------------------------------------------------

static esp_err_t qsy_reply(httpd_req_t *req, const char *status, const char *text)
{
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "text/plain");
    return httpd_resp_sendstr(req, text);
}

static esp_err_t qsy_handler(httpd_req_t *req)
{
    // A Wavelog page (another origin) reads the answer: CORS, and Chrome's Private Network Access preflight
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", "true");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    uint32_t ip;
    if (!fd_allowed(httpd_req_to_sockfd(req), &ip)) {
        lock();
        ++s_wl->qsy_refused;
        unlock();
        return qsy_reply(req, "403 Forbidden", "Client not allowed");
    }
    if (req->method == HTTP_OPTIONS) {
        httpd_resp_set_hdr(req, "Access-Control-Max-Age", "86400");
        httpd_resp_set_status(req, "204 No Content");
        return httpd_resp_send(req, NULL, 0);
    }
    uint32_t hz;
    char mode;
    if (!wl_qsy_parse(req->uri, &hz, &mode)) return qsy_reply(req, "400 Bad Request", "Invalid frequency");
    cat_state_t st;
    cat_get_state(&st);
    if (!st.connected || !st.can_control) return qsy_reply(req, "503 Service Unavailable", "Radio not connected");
    // A QSY never keys the radio, and none is made while it transmits
    if (st.tx || cat_radio_tx() || tx_get_state().phase == TX_KEYED) {
        return qsy_reply(req, "409 Conflict", "The radio is transmitting");
    }
    esp_err_t err = cat_set_freq(false, hz);
    if (err == ESP_ERR_INVALID_ARG) return qsy_reply(req, "400 Bad Request", "Frequency out of the radio's range");
    if (err != ESP_OK) return qsy_reply(req, "500 Internal Server Error", esp_err_to_name(err));
    if (mode) {
        err = cat_set_mode_char(false, mode);   // a mode the radio lacks: the frequency is set all the same
        if (err != ESP_OK) ESP_LOGW(TAG, "QSY mode %c: %s", mode, esp_err_to_name(err));
    }
    lock();
    ++s_wl->qsy_count;
    s_wl->qsy_ms = now_ms();
    snprintf(s_wl->qsy_last, sizeof(s_wl->qsy_last), "%" PRIu32 " Hz %s from %" PRIu32 ".%" PRIu32 ".%" PRIu32 ".%" PRIu32,
             hz, mode ? wl_mode_name(mode) : "", ip >> 24, (ip >> 16) & 255, (ip >> 8) & 255, ip & 255);
    unlock();
    ESP_LOGI(TAG, "QSY %" PRIu32 " Hz %s", hz, mode ? wl_mode_name(mode) : "");
    httpd_resp_set_type(req, "text/plain");
    return httpd_resp_sendstr(req, "OK");
}

static void qsy_start(wl_ctx_t *c, uint16_t port)
{
    httpd_ssl_config_t cfg = HTTPD_SSL_CONFIG_DEFAULT();
    cfg.port_secure = port;
    cfg.port_insecure = 0;
    cfg.httpd.ctrl_port = WL_QSY_CTRL_PORT;
    cfg.httpd.max_open_sockets = 3;
    cfg.httpd.max_uri_handlers = 3;
    cfg.httpd.lru_purge_enable = true;
    cfg.httpd.stack_size = 8192;   // the TLS handshake runs on it; in PSRAM
    cfg.httpd.task_caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT;
    cfg.httpd.task_priority = WL_TASK_PRIO + 1;
    cfg.httpd.uri_match_fn = httpd_uri_match_wildcard;
    cfg.tls_handshake_timeout_ms = 3000;
    httpd_handle_t h = NULL;
    esp_err_t err = https_identity_start_extra(&h, &cfg);
    if (err == ESP_OK) {
        static const httpd_uri_t uris[] = {
            {.uri = "/*", .method = HTTP_GET, .handler = qsy_handler},
            {.uri = "/*", .method = HTTP_POST, .handler = qsy_handler},
            {.uri = "/*", .method = HTTP_OPTIONS, .handler = qsy_handler},
        };
        for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]) && err == ESP_OK; ++i) {
            err = httpd_register_uri_handler(h, &uris[i]);
        }
        if (err != ESP_OK) httpd_ssl_stop(h);
    }
    lock();
    if (err == ESP_OK) {
        c->qsy_srv = h;
        c->qsy_port_running = port;
    } else {
        snprintf(c->listen_err, sizeof(c->listen_err), "QSY port %u: %s", port,
                 err == ESP_ERR_INVALID_STATE ? "needs the board's own certificate (menu c)" : esp_err_to_name(err));
    }
    unlock();
    if (err == ESP_OK) ESP_LOGI(TAG, "QSY (Wavelog CAT URL) on https port %u", port);
    else ESP_LOGW(TAG, "QSY port %u: %s", port, esp_err_to_name(err));
}

/* Start, stop or move the two TCP listeners to match the settings (from a web handler or at start) */
static void apply_listeners(void)
{
    wl_ctx_t *c = s_wl;
    lock();
    const wl_cfg_t cfg = c->cfg;
    httpd_handle_t qsy = c->qsy_srv, ws = c->ws_srv;
    const uint16_t qp = c->qsy_port_running, wp = c->ws_port_running;
    c->listen_err[0] = '\0';
    unlock();
    if (qsy && (!cfg.qsy_on || qp != cfg.qsy_port)) {
        lock();
        c->qsy_srv = NULL;
        c->qsy_port_running = 0;
        unlock();
        httpd_ssl_stop(qsy);
        qsy = NULL;
    }
    if (ws && (!cfg.ws_on || wp != cfg.ws_port)) {
        lock();
        c->ws_srv = NULL;
        c->ws_port_running = 0;
        unlock();
        httpd_stop(ws);
        ws = NULL;
    }
    if (cfg.qsy_on && !qsy) qsy_start(c, cfg.qsy_port);
    if (cfg.ws_on && !ws) ws_start(c, cfg.ws_port);
}

// ---- UDP (port 2333) ---------------------------------------------------------------------------------------

static void udp_close(wl_ctx_t *c)
{
    if (c->udp_fd >= 0) close(c->udp_fd);
    c->udp_fd = -1;
    c->udp_port_running = 0;
}

static void udp_open(wl_ctx_t *c, uint16_t port)
{
    const int fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd < 0) return;
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_ANY)};
    if (bind(fd, (struct sockaddr *)&a, sizeof(a)) != 0) {
        close(fd);
        lock();
        snprintf(c->listen_err, sizeof(c->listen_err), "UDP port %u is taken", port);
        unlock();
        ESP_LOGW(TAG, "UDP port %u: bind failed", port);
        return;
    }
    c->udp_fd = fd;
    c->udp_port_running = port;
    ESP_LOGI(TAG, "Logged QSOs (ADIF / WSJT-X) on UDP port %u", port);
}

static void udp_read(wl_ctx_t *c)
{
    struct sockaddr_in from;
    socklen_t flen = sizeof(from);
    const int n = recvfrom(c->udp_fd, c->udp_buf, WL_UDP_BYTES, 0, (struct sockaddr *)&from, &flen);
    if (n <= 0) return;
    if (!ip_allowed(ntohl(from.sin_addr.s_addr))) return;
    const char *adif;
    size_t len;
    const wl_udp_kind_t kind = wl_udp_payload(c->udp_buf, (size_t)n, &adif, &len);
    if (kind == WL_UDP_BAD) ESP_LOGW(TAG, "Broken WSJT-X datagram (%d bytes)", n);
    if (kind != WL_UDP_ADIF) return;
    lock();
    ++c->udp_count;
    unlock();
    wavelog_submit(adif, len);
}

// ---- The worker --------------------------------------------------------------------------------------------

static void radio_step(wl_ctx_t *c, const wl_cfg_t *cfg, bool force)
{
    cat_state_t st;
    cat_get_state(&st);
    if (!st.connected || st.freq_main == 0) return;
    const bool tx_sub = st.tx_vfo == CAT_TX_VFO_SUB;
    const bool rx_sub = st.rx_vfo_known && st.rx_vfo_sub;
    wl_radio_t r;
    wl_radio_from_cat(&r, rx_sub ? st.freq_sub : st.freq_main, rx_sub ? st.mode_sub_raw : st.mode_main_raw,
                      tx_sub ? st.freq_sub : st.freq_main, tx_sub ? st.mode_sub_raw : st.mode_main_raw,
                      tx_sub != rx_sub, st.tx_power_w);
    const int64_t now = now_ms();

    // WebSocket clients: every change (at most 3 per second)
    lock();
    httpd_handle_t ws = c->ws_srv;
    const bool ws_due = memcmp(&r, &c->ws_radio, sizeof(r)) != 0 && now - c->ws_ms >= 300;
    unlock();
    if (ws_due) {
        char msg[sizeof(c->ws_status)];
        // Unix time in ms like WaveLogGate once the clock is set (NTP), else the uptime
        struct timeval tv;
        gettimeofday(&tv, NULL);
        const int64_t stamp = tv.tv_sec > 1600000000 ? (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000 : now;
        if (wl_json_ws_status(msg, sizeof(msg), cfg->radio, &r, stamp) > 0) {
            lock();
            memcpy(&c->ws_radio, &r, sizeof(r));
            c->ws_ms = now;
            snprintf(c->ws_status, sizeof(c->ws_status), "%s", msg);
            unlock();
            if (ws) ws_queue(ws, -1, msg);
        }
    }

    if (!configured(cfg) || !cfg->radio_push) return;
    const bool changed = memcmp(&r, &c->radio_sent, sizeof(r)) != 0;
    const bool due = force || (changed && now - c->radio_try_ms >= WL_RADIO_MIN_MS) ||
                     now - c->radio_ok_ms >= WL_KEEPALIVE_MS;
    if (!due || now < c->radio_next_ms) return;
    char url[WL_URL_MAX + 32], cat_url[APP_CONFIG_HOSTNAME_MAX_LEN + 24] = "";
    lock();
    const uint16_t qsy_port = c->qsy_port_running;
    unlock();
    if (qsy_port) {
        // The QSY listener as the radio's CAT URL (Wavelog's documented "cat_url"), so a click on a spot reaches the board
        app_config_t *ac = psram_calloc(1, sizeof(*ac));
        if (ac) {
            app_config_get(ac);
            snprintf(cat_url, sizeof(cat_url), "https://%s.local:%u",
                     app_config_hostname_is_valid(ac->hostname) ? ac->hostname : APP_CONFIG_DEFAULT_HOSTNAME,
                     (unsigned)qsy_port);
            memset(ac, 0, sizeof(*ac));   // it holds the passwords too
            free(ac);
        }
    }
    if (wl_build_url(url, sizeof(url), cfg->url, cfg->key, WL_EP_RADIO) < 0 ||
        wl_json_radio(c->body, WL_BODY_BYTES, cfg->key, cfg->radio, &r, cat_url) < 0) return;
    c->radio_try_ms = now;
    const int status = http_do(c, cfg, HTTP_METHOD_POST, url, c->body);
    char why[sizeof(c->radio_why)];
    const wl_result_t res = wl_classify_other(status, c->resp.buf, wl_key_is_v2(cfg->key), why, sizeof(why));
    tls_hint(cfg, status, why, sizeof(why));
    lock();
    const bool was_ok = c->radio_ok;
    c->radio_ok = res == WL_OK;
    if (res == WL_OK) {
        c->radio_sent = r;
        c->radio_ok_ms = now_ms();
        c->radio_next_ms = 0;
        ++c->radio_pushes;
        c->radio_why[0] = '\0';
    } else {
        // Not every loop: 30 s after a passing problem, 5 min after a refusal (URL, key)
        c->radio_next_ms = now_ms() + (res == WL_RETRY ? 30000 : 300000);
        snprintf(c->radio_why, sizeof(c->radio_why), "%s", why);
    }
    unlock();
    if (res != WL_OK) ESP_LOGW(TAG, "Radio status: %s", why);
    else if (!was_ok) ESP_LOGI(TAG, "Radio status accepted by Wavelog (%" PRIu32 " Hz %s)", r.freq_hz, r.mode);
}

static void qso_step(wl_ctx_t *c, const wl_cfg_t *cfg)
{
    if (!configured(cfg) || !cfg->qso_upload || !cfg->station[0]) return;
    const int64_t now = now_ms();
    lock();
    wl_queue_entry_t *e = wl_queue_due(&c->queue, now);
    const char *head = e ? e->adif : NULL;
    char call[sizeof(c->qso_call)] = "";
    if (e) {
        snprintf(c->adif, WL_ADIF_MAX + 1, "%s", e->adif);
        snprintf(call, sizeof(call), "%s", e->call);
    }
    unlock();
    if (!head) return;
    char url[WL_URL_MAX + 32];
    char why[sizeof(c->qso_why)] = "";
    wl_result_t res = WL_FAIL;
    if (wl_build_url(url, sizeof(url), cfg->url, cfg->key, WL_EP_QSO) < 0 ||
        wl_json_qso(c->body, WL_BODY_BYTES, cfg->key, cfg->station, c->adif, false) < 0) {
        snprintf(why, sizeof(why), "the QSO does not fit");
    } else {
        const int status = http_do(c, cfg, HTTP_METHOD_POST, url, c->body);
        res = wl_classify_qso(status, c->resp.buf, wl_key_is_v2(cfg->key), why, sizeof(why));
        tls_hint(cfg, status, why, sizeof(why));
    }
    lock();
    // The head may have been dropped meanwhile (a full queue): only act on the QSO that was sent
    if (c->queue.count && c->queue.e[c->queue.head].adif == head) wl_queue_after(&c->queue, res != WL_RETRY, now_ms());
    c->qso_ms = now_ms();
    c->qso_ok = res == WL_OK;
    snprintf(c->qso_call, sizeof(c->qso_call), "%s", call);
    snprintf(c->qso_why, sizeof(c->qso_why), "%s", res == WL_OK ? "" : why);
    if (res == WL_OK) ++c->qso_sent;
    else if (res == WL_FAIL) ++c->qso_failed;
    unlock();
    if (res == WL_OK) ESP_LOGI(TAG, "QSO %s uploaded", call);
    else ESP_LOGW(TAG, "QSO %s: %s%s", call, why, res == WL_RETRY ? " (will retry)" : "");
}

static void worker(void *arg)
{
    wl_ctx_t *c = s_wl;
    (void)arg;
    for (;;) {
        lock();
        const wl_cfg_t cfg = c->cfg;
        const bool force = c->cfg_changed;
        c->cfg_changed = false;
        const bool test = c->test_req;
        c->test_req = false;
        const bool stations = c->stations_req;
        c->stations_req = false;
        unlock();

        if (c->udp_fd >= 0 && (!cfg.udp_on || c->udp_port_running != cfg.udp_port)) udp_close(c);
        if (cfg.udp_on && c->udp_fd < 0) udp_open(c, cfg.udp_port);
        if (force) {
            c->radio_try_ms = 0;
            memset(&c->radio_sent, 0, sizeof(c->radio_sent));
        }
        if (test) run_test(c, &cfg);
        if (stations) fetch_stations(c, &cfg);
        radio_step(c, &cfg, force);
        qso_step(c, &cfg);
        if (c->http && now_ms() - c->http_last_ms > WL_IDLE_CLOSE_MS) http_close(c);
        lock();
        httpd_handle_t ws = c->ws_srv;
        unlock();
        if (ws) httpd_queue_work(ws, ws_greet_work, NULL);

        if (c->udp_fd >= 0) {
            fd_set rd;
            FD_ZERO(&rd);
            FD_SET(c->udp_fd, &rd);
            struct timeval tv = {.tv_sec = 0, .tv_usec = 500000};
            if (select(c->udp_fd + 1, &rd, NULL, NULL, &tv) > 0 && FD_ISSET(c->udp_fd, &rd)) udp_read(c);
            ulTaskNotifyTake(pdTRUE, 0);
        } else {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(500));
        }
    }
}

// ---- Public ------------------------------------------------------------------------------------------------

bool wavelog_submit(const char *adif, size_t len)
{
    wl_ctx_t *c = s_wl;
    if (!c) return false;
    lock();
    const bool on = c->cfg.enabled && c->cfg.qso_upload;
    unlock();
    if (!on) return false;
    char *clean = psram_calloc(1, WL_ADIF_MAX + 1);
    if (!clean) return false;
    wl_qso_id_t id;
    bool queued = false;
    if (wl_adif_clean(adif, len, clean, WL_ADIF_MAX + 1, &id) > 0) {
        lock();
        if (!wl_dedupe_seen(&c->dedupe, &id, now_ms())) {
            queued = wl_queue_push(&c->queue, clean, id.call, now_ms());
            if (queued) ++c->qso_received;
        }
        unlock();
    }
    free(clean);
    if (queued) wake_worker();
    return queued;
}

esp_err_t wavelog_start(void)
{
    wl_ctx_t *c = s_wl;
    if (!c) return ESP_ERR_INVALID_STATE;
    c->resp.cap = c->resp.max = WL_RESP_BYTES;
    c->resp.buf = psram_calloc(1, WL_RESP_BYTES);
    c->body = psram_calloc(1, WL_BODY_BYTES);
    c->adif = psram_calloc(1, WL_ADIF_MAX + 1);
    c->udp_buf = psram_calloc(1, WL_UDP_BYTES);
    c->stations = psram_calloc(1, WL_STATIONS_BYTES);
    if (!c->resp.buf || !c->body || !c->adif || !c->udp_buf || !c->stations) return ESP_ERR_NO_MEM;
    c->stations_req = c->stations_busy = c->cfg.url[0] && c->cfg.key[0];   // the page's list, ready when it opens
    if (xTaskCreatePinnedToCoreWithCaps(worker, "wavelog", WL_TASK_STACK, NULL, WL_TASK_PRIO, &c->task,
                                        tskNO_AFFINITY, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
        return ESP_ERR_NO_MEM;
    }
    apply_listeners();
    return ESP_OK;
}

// ---- Web handlers (main HTTPS server) ----------------------------------------------------------------------

static int age_s(int64_t t)
{
    return t ? (int)((now_ms() - t) / 1000) : -1;
}

static const char *jb(bool b)
{
    return b ? "true" : "false";
}

static esp_err_t send_status(httpd_req_t *req, bool admin)
{
    wl_ctx_t *c = s_wl;
    char *out = psram_calloc(1, WL_STATUS_BYTES);
    char *tmp = psram_calloc(1, 5 * 400);
    if (!out || !tmp) {
        free(out);
        free(tmp);
        return httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Out of memory");
    }
    char *radio_why = tmp, *qso_why = tmp + 400, *test = tmp + 800, *misc = tmp + 1200, *stations_err = tmp + 1600;
    char cfg_json[WL_CFG_OUT_BYTES] = "null";
    int ws_clients = 0;
    lock();
    const wl_cfg_t *cfg = &c->cfg;
    wl_json_escape(radio_why, 400, c->radio_why);
    wl_json_escape(qso_why, 400, c->qso_why);
    wl_json_escape(test, 400, c->test_result);
    wl_json_escape(misc, 400, c->listen_err);
    wl_json_escape(stations_err, 400, c->stations_err);
    if (admin && wl_cfg_format(cfg, cfg_json, sizeof(cfg_json)) < 0) snprintf(cfg_json, sizeof(cfg_json), "null");
    httpd_handle_t ws = c->ws_srv;
    unlock();
    if (ws) {
        int fds[WL_WS_MAX_CLIENTS];
        size_t n = WL_WS_MAX_CLIENTS;
        if (httpd_get_client_list(ws, &n, fds) == ESP_OK) {
            for (size_t i = 0; i < n; ++i) ws_clients += httpd_ws_get_fd_info(ws, fds[i]) == HTTPD_WS_CLIENT_WEBSOCKET;
        }
    }
    lock();
    const int n = snprintf(out, WL_STATUS_BYTES,
        "{\"enabled\":%s,\"configured\":%s,\"radio_push\":%s,\"qso_upload\":%s,"
        "\"queue\":%u,\"queue_max\":%u,\"dropped\":%u,"
        "\"radio\":{\"ok\":%s,\"age\":%d,\"why\":\"%s\",\"pushes\":%u},"
        "\"qso\":{\"ok\":%s,\"age\":%d,\"call\":\"%s\",\"why\":\"%s\",\"sent\":%u,\"failed\":%u,\"received\":%u},"
        "\"test\":{\"busy\":%s,\"age\":%d,\"result\":\"%s\"},"
        "\"qsy\":{\"on\":%s,\"port\":%u,\"count\":%u,\"refused\":%u,\"age\":%d,\"last\":\"%s\"},"
        "\"ws\":{\"on\":%s,\"port\":%u,\"clients\":%d},\"udp\":{\"on\":%s,\"port\":%u,\"count\":%u},"
        "\"listen_err\":\"%s\",\"cfg\":%s,\"stations\":%s,\"stations_busy\":%s,\"stations_age\":%d,"
        "\"stations_err\":\"%s\"}",
        jb(cfg->enabled), jb(configured(cfg) && cfg->station[0]), jb(cfg->radio_push), jb(cfg->qso_upload),
        c->queue.count, (unsigned)WL_QUEUE_MAX, c->queue.dropped,
        jb(c->radio_ok), age_s(c->radio_ok_ms), radio_why, c->radio_pushes,
        jb(c->qso_ok), age_s(c->qso_ms), c->qso_call, qso_why, c->qso_sent, c->qso_failed, c->qso_received,
        jb(c->test_busy), age_s(c->test_ms), test,
        jb(c->qsy_srv != NULL), c->qsy_port_running, c->qsy_count, c->qsy_refused, age_s(c->qsy_ms), c->qsy_last,
        jb(c->ws_srv != NULL), c->ws_port_running, ws_clients, jb(c->udp_fd >= 0), c->udp_port_running, c->udp_count,
        misc, cfg_json, admin && c->stations && c->stations[0] ? c->stations : "null", jb(c->stations_busy),
        age_s(c->stations_ms), admin ? stations_err : "");
    unlock();
    esp_err_t err;
    if (n < 0 || n >= WL_STATUS_BYTES) {
        err = httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "Status too long");
    } else {
        httpd_resp_set_type(req, "application/json");
        httpd_resp_set_hdr(req, "Cache-Control", "no-store");
        err = httpd_resp_send(req, out, n);
    }
    free(out);
    free(tmp);
    return err;
}

static bool read_body(httpd_req_t *req, char *buf, size_t size)
{
    const size_t total = req->content_len;
    if (total == 0 || total >= size) return false;
    size_t got = 0;
    int timeouts = 0;
    while (got < total) {
        const int n = httpd_req_recv(req, buf + got, total - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT && ++timeouts <= 3) continue;
        if (n <= 0) return false;
        got += (size_t)n;
    }
    buf[got] = '\0';
    return strlen(buf) == total;
}

static esp_err_t send_error_json(httpd_req_t *req, const char *status, const char *why)
{
    char esc[200], out[240];
    if (wl_json_escape(esc, sizeof(esc), why) < 0) esc[0] = '\0';
    snprintf(out, sizeof(out), "{\"ok\":false,\"error\":\"%s\"}", esc);
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, out);
}

static esp_err_t get_handler(httpd_req_t *req)
{
    web_user_t who;
    if (!web_auth_check_user(req, USER_ROLE_LISTENER, false, &who)) return ESP_OK;
    web_auth_set_common_headers(req);
    return send_status(req, who.role >= USER_ROLE_ADMIN);
}

static esp_err_t post_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    if (req->content_len >= WL_CFG_JSON_BYTES) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return send_error_json(req, "413 Payload Too Large", "Request body is too large");
    }
    char *json = psram_calloc(1, WL_CFG_JSON_BYTES);
    wl_cfg_t *cfg = psram_calloc(1, sizeof(*cfg));
    esp_err_t err = ESP_OK;
    char why[128] = "";
    if (!json || !cfg) {
        err = send_error_json(req, "500 Internal Server Error", "Out of memory");
        goto out;
    }
    if (!read_body(req, json, WL_CFG_JSON_BYTES)) {
        err = send_error_json(req, "400 Bad Request", "Invalid body");
        goto out;
    }
    lock();
    *cfg = s_wl->cfg;
    unlock();
    if (!wl_cfg_apply_json(json, cfg, why, sizeof(why))) {
        err = send_error_json(req, "400 Bad Request", why);
        goto out;
    }
    if (web_server_flash_busy()) {
        httpd_resp_set_hdr(req, "Retry-After", "3");
        err = send_error_json(req, "503 Service Unavailable", "Transmitting: try again after the frame");
        goto out;
    }
    const esp_err_t saved = cfg_save(cfg);
    if (saved != ESP_OK) {
        ESP_LOGW(TAG, "Settings not saved: %s", esp_err_to_name(saved));
        err = send_error_json(req, "500 Internal Server Error", "The settings could not be saved");
        goto out;
    }
    lock();
    s_wl->cfg = *cfg;
    if (!net_acl_parse(cfg->allow, &s_wl->acl)) memset(&s_wl->acl, 0, sizeof(s_wl->acl));
    s_wl->cfg_changed = true;
    s_wl->radio_next_ms = 0;
    if (cfg->url[0] && cfg->key[0]) s_wl->stations_req = s_wl->stations_busy = true;   // the list for the new URL / key
    for (unsigned i = 0; i < s_wl->queue.count; ++i) s_wl->queue.e[(s_wl->queue.head + i) % WL_QUEUE_MAX].due_ms = 0;
    unlock();
    ESP_LOGI(TAG, "Settings saved: uploads %s, QSY %s, WebSocket %s, UDP %s", cfg->enabled ? "on" : "off",
             cfg->qsy_on ? "on" : "off", cfg->ws_on ? "on" : "off", cfg->udp_on ? "on" : "off");
    apply_listeners();
    wake_worker();
    err = send_status(req, true);
out:
    free(json);
    free(cfg);
    return err;
}

/* POST /wavelog/op {"op":"test"|"stations"|"retry"|"clear"}: test or reload the station list (admin), retry now
 * (operator), empty the queue (admin) */
static esp_err_t op_handler(httpd_req_t *req)
{
    web_user_t who;
    if (!web_auth_check_user(req, USER_ROLE_OPERATOR, true, &who)) return ESP_OK;
    web_auth_set_common_headers(req);
    char body[64], op[12];
    if (!read_body(req, body, sizeof(body)) || !wl_json_get(body, strlen(body), "op", op, sizeof(op))) {
        return send_error_json(req, "400 Bad Request", "Invalid body");
    }
    const bool admin = who.role >= USER_ROLE_ADMIN;
    lock();
    bool ok = true;
    if (!strcmp(op, "test") && admin) {
        s_wl->test_req = true;
        s_wl->test_busy = true;
        snprintf(s_wl->test_result, sizeof(s_wl->test_result), "Testing ...");
    } else if (!strcmp(op, "stations") && admin) {
        s_wl->stations_req = true;
        s_wl->stations_busy = true;
    } else if (!strcmp(op, "retry")) {
        for (unsigned i = 0; i < s_wl->queue.count; ++i) s_wl->queue.e[(s_wl->queue.head + i) % WL_QUEUE_MAX].due_ms = 0;
        s_wl->radio_next_ms = 0;
    } else if (!strcmp(op, "clear") && admin) {
        wl_queue_clear(&s_wl->queue);
    } else {
        ok = false;
    }
    unlock();
    if (!ok) return send_error_json(req, admin ? "400 Bad Request" : "403 Forbidden", "Unknown or not allowed");
    wake_worker();
    return send_status(req, admin);
}

/* POST /wavelog/qso: ADIF text (a header and one or more records) from the page, queued for upload */
static esp_err_t qso_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_OPERATOR, true)) return ESP_OK;
    web_auth_set_common_headers(req);
    lock();
    const bool on = s_wl->cfg.enabled && s_wl->cfg.qso_upload;
    unlock();
    if (!on) return send_error_json(req, "409 Conflict", "Wavelog QSO uploads are off");
    if (req->content_len >= WL_QSO_POST_MAX) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return send_error_json(req, "413 Payload Too Large", "At most 8 KB of ADIF at a time");
    }
    char *text = psram_calloc(1, WL_QSO_POST_MAX);
    if (!text) return send_error_json(req, "500 Internal Server Error", "Out of memory");
    if (!read_body(req, text, WL_QSO_POST_MAX)) {
        free(text);
        return send_error_json(req, "400 Bad Request", "Invalid body");
    }
    // A header ends with <EOH>; each record with <EOR>
    const char *p = text;
    for (const char *h = text; *h; ++h) {
        if (*h == '<' && !strncasecmp(h, "<EOH>", 5)) { p = h + 5; break; }
    }
    unsigned queued = 0, skipped = 0;
    while (*p) {
        const char *end = p;
        while (*end && !(*end == '<' && !strncasecmp(end, "<EOR>", 5))) ++end;
        const size_t len = (size_t)(end - p) + (*end ? 5 : 0);
        bool any = false;
        for (const char *q = p; q < p + len; ++q) any |= *q == '<';
        if (any) {
            if (wavelog_submit(p, len)) ++queued;
            else ++skipped;
        }
        p += len;
    }
    free(text);
    char out[160];
    lock();
    snprintf(out, sizeof(out), "{\"ok\":%s,\"queued\":%u,\"skipped\":%u,\"queue\":%u%s}", jb(queued > 0), queued,
             skipped, s_wl->queue.count, queued ? "" : ",\"error\":\"No QSO queued (no CALL, or a duplicate)\"");
    unlock();
    if (!queued) httpd_resp_set_status(req, "400 Bad Request");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, out);
}

esp_err_t wavelog_register(httpd_handle_t server)
{
    if (!s_wl) {
        wl_ctx_t *c = psram_calloc(1, sizeof(*c));
        if (!c) return ESP_ERR_NO_MEM;
        c->lock = xSemaphoreCreateMutex();
        if (!c->lock) {
            free(c);
            return ESP_ERR_NO_MEM;
        }
        c->queue.alloc = wl_alloc;
        c->queue.release = free;
        c->udp_fd = -1;
        cfg_load(&c->cfg);
        if (!net_acl_parse(c->cfg.allow, &c->acl)) {   // a damaged list: the listeners stay off (fail closed)
            c->cfg.qsy_on = c->cfg.ws_on = c->cfg.udp_on = false;
        }
        s_wl = c;
    }
    static const httpd_uri_t uris[] = {
        {.uri = "/wavelog",     .method = HTTP_GET,  .handler = get_handler},
        {.uri = "/wavelog",     .method = HTTP_POST, .handler = post_handler},
        {.uri = "/wavelog/op",  .method = HTTP_POST, .handler = op_handler},
        {.uri = "/wavelog/qso", .method = HTTP_POST, .handler = qso_handler},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); ++i) {
        const esp_err_t err = httpd_register_uri_handler(server, &uris[i]);
        if (err != ESP_OK) return err;
    }
    return ESP_OK;
}
