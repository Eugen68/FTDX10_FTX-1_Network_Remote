/* SPDX-License-Identifier: GPL-3.0-only */
#include "acc_web.h"

#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "acc_scope.h"
#include "app_config.h"
#include "build_info.h"
#include "conn_list.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define ACC_WEB_CLIENTS   4       // sockets: the page, its /status polls and the WebSockets
#define ACC_WEB_VIEWERS   2       // WebSockets that get the frames (each about 78 kB/s at 25 frames a second)
#define ACC_WEB_CHECK_US  20000   // how often a new frame is looked for

static const char *TAG = "acc_web";
static httpd_handle_t s_server;
static TaskHandle_t s_task;       // the server's task, for its stack watermark in /status
static uint8_t *s_frame;          // the frame being sent (PSRAM), ACC_SCOPE_RAW_BYTES
static atomic_bool s_sending;
static uint32_t s_sent_seq;

extern const uint8_t acc_web_html_gz_start[] asm("_binary_acc_web_html_gz_start");
extern const uint8_t acc_web_html_gz_end[] asm("_binary_acc_web_html_gz_end");

/* The WebSocket clients, from the server's own session list */
static size_t ws_clients(int fds[ACC_WEB_CLIENTS])
{
    size_t count = ACC_WEB_CLIENTS;
    int all[ACC_WEB_CLIENTS];
    if (!s_server || httpd_get_client_list(s_server, &count, all) != ESP_OK) return 0;
    size_t n = 0;
    for (size_t i = 0; i < count; ++i) {
        if (httpd_ws_get_fd_info(s_server, all[i]) == HTTPD_WS_CLIENT_WEBSOCKET) fds[n++] = all[i];
    }
    return n;
}

size_t acc_web_clients_json(char *out, size_t size)
{
    int fds[ACC_WEB_CLIENTS];
    const size_t n = ws_clients(fds);
    size_t len = 0;
    if (size) out[0] = '\0';
    for (size_t i = 0; i < n; ++i) {
        char ip[16];
        conn_list_peer(fds[i], ip);
        const int w = snprintf(out + len, size - len, "%s{\"acc\":%d,\"kind\":\"accpage\",\"ip\":\"%s\"}",
                               len ? "," : "", fds[i], ip);
        if (w < 0 || (size_t)w >= size - len) {
            out[len] = '\0';
            break;
        }
        len += (size_t)w;
    }
    return len;
}

bool acc_web_kick(int fd)
{
    int fds[ACC_WEB_CLIENTS];
    const size_t n = ws_clients(fds);
    for (size_t i = 0; i < n; ++i) {
        if (fds[i] == fd) return httpd_sess_trigger_close(s_server, fd) == ESP_OK;
    }
    return false;
}

/* On the server's task: the latest frame to every WebSocket. A client that cannot take it is closed. */
static void send_frame(void *arg)
{
    (void)arg;
    int fds[ACC_WEB_CLIENTS];
    const size_t n = ws_clients(fds);
    for (size_t i = 0; i < n; ++i) {
        httpd_ws_frame_t frame = {.final = true, .type = HTTPD_WS_TYPE_BINARY, .payload = s_frame,
                                  .len = ACC_SCOPE_RAW_BYTES};
        if (httpd_ws_send_frame_async(s_server, fds[i], &frame) != ESP_OK) httpd_sess_trigger_close(s_server, fds[i]);
    }
    atomic_store(&s_sending, false);
}

/* Every 20 ms: a new frame from the radio goes out to the viewers (the previous one first has to be sent) */
static void check_frames(void *arg)
{
    (void)arg;
    if (atomic_load(&s_sending) || acc_scope_seq() == s_sent_seq) return;
    int fds[ACC_WEB_CLIENTS];
    if (!ws_clients(fds)) {
        s_sent_seq = acc_scope_seq();
        return;
    }
    const uint32_t seq = acc_scope_get_raw(s_frame);
    if (!seq || seq == s_sent_seq) return;
    s_sent_seq = seq;
    atomic_store(&s_sending, true);
    if (httpd_queue_work(s_server, send_frame, NULL) != ESP_OK) atomic_store(&s_sending, false);
}

static esp_err_t page_handler(httpd_req_t *req)
{
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    return httpd_resp_send(req, (const char *)acc_web_html_gz_start, acc_web_html_gz_end - acc_web_html_gz_start);
}

/* One line for the page's footer */
static esp_err_t status_handler(httpd_req_t *req)
{
    acc_scope_stats_t st;
    acc_scope_get_stats(&st);
    wifi_ap_record_t ap;
    const int rssi = esp_wifi_sta_get_ap_info(&ap) == ESP_OK ? ap.rssi : 0;
    int fds[ACC_WEB_CLIENTS];
    const unsigned viewers = (unsigned)ws_clients(fds);
    if (!s_task) s_task = xTaskGetCurrentTaskHandle();
    char line[224];
    snprintf(line, sizeof(line), "FTDX10 / FTX-1 Network Remote %s · ACC %s, %lu frames/s, %lu accepted · "
             "%u viewer%s · wifi rssi %d · stack free %u B",
             FTX1_VERSION, st.enabled ? "on" : "waiting for an FTDX10", (unsigned long)st.fps,
             (unsigned long)st.accepted, viewers, viewers == 1 ? "" : "s", rssi,
             (unsigned)uxTaskGetStackHighWaterMark(s_task));
    httpd_resp_set_type(req, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "Connection", "close");
    return httpd_resp_sendstr(req, line);
}

static esp_err_t ws_handler(httpd_req_t *req)
{
    if (req->method == HTTP_GET) {
        // A new viewer: refused beyond ACC_WEB_VIEWERS (it counts itself already)
        int fds[ACC_WEB_CLIENTS];
        if (ws_clients(fds) > ACC_WEB_VIEWERS) return ESP_FAIL;
        ESP_LOGI(TAG, "Viewer connected (fd %d)", httpd_req_to_sockfd(req));
        return ESP_OK;
    }
    // The page sends nothing; anything that comes (a ping, a close) is read and dropped
    uint8_t buf[64];
    httpd_ws_frame_t frame = {.payload = buf};
    if (httpd_ws_recv_frame(req, &frame, 0) != ESP_OK || frame.len > sizeof(buf)) return ESP_FAIL;
    return frame.len ? httpd_ws_recv_frame(req, &frame, frame.len) : ESP_OK;
}

esp_err_t acc_web_start(void)
{
    app_config_t cfg;
    app_config_get(&cfg);
    if (!cfg.acc_web_enabled) return ESP_OK;
    s_frame = heap_caps_malloc(ACC_SCOPE_RAW_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_frame) return ESP_ERR_NO_MEM;
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.server_port = cfg.acc_web_port;
    config.ctrl_port = ESP_HTTPD_DEF_CTRL_PORT + 2;   // + 0 the port 80 redirect, + 1 HTTPS
    config.max_open_sockets = ACC_WEB_CLIENTS;
    config.max_uri_handlers = 3;
    config.lru_purge_enable = false;                  // a viewer's WebSocket is never pushed out by a page load
    config.send_wait_timeout = 1;                     // a viewer that stops reading is dropped, not waited for
    config.stack_size = 3072;                         // internal RAM; /status reports how much is left unused
    config.core_id = 0;
    esp_err_t err = httpd_start(&s_server, &config);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "ACC Scope page on port %u not started: %s", cfg.acc_web_port, esp_err_to_name(err));
        return err;
    }
    static const httpd_uri_t page = {.uri = "/", .method = HTTP_GET, .handler = page_handler};
    static const httpd_uri_t status = {.uri = "/status", .method = HTTP_GET, .handler = status_handler};
    static const httpd_uri_t ws = {.uri = "/ws", .method = HTTP_GET, .handler = ws_handler, .is_websocket = true};
    httpd_register_uri_handler(s_server, &page);
    httpd_register_uri_handler(s_server, &status);
    httpd_register_uri_handler(s_server, &ws);
    const esp_timer_create_args_t timer = {.callback = check_frames, .name = "acc_web"};
    esp_timer_handle_t handle;
    err = esp_timer_create(&timer, &handle);
    if (err == ESP_OK) err = esp_timer_start_periodic(handle, ACC_WEB_CHECK_US);
    ESP_LOGI(TAG, "ACC Scope page on http://<board>:%u/ (plain HTTP, no password, view only)", cfg.acc_web_port);
    return err;
}
