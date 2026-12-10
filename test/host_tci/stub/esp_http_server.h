/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// Just what main/tci.c uses of ESP-IDF's HTTP server, for test_tci_server.c
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

typedef void *httpd_handle_t;
typedef enum { HTTP_GET = 1 } httpd_method_t;
typedef struct { int method; int fd; } httpd_req_t;
typedef enum {
    HTTPD_WS_TYPE_CONTINUE = 0, HTTPD_WS_TYPE_TEXT = 1, HTTPD_WS_TYPE_BINARY = 2, HTTPD_WS_TYPE_CLOSE = 8,
    HTTPD_WS_TYPE_PING = 9, HTTPD_WS_TYPE_PONG = 10,
} httpd_ws_type_t;
typedef enum { HTTPD_WS_CLIENT_INVALID, HTTPD_WS_CLIENT_HTTP, HTTPD_WS_CLIENT_WEBSOCKET } httpd_ws_client_info_t;
typedef struct { bool final, fragmented; httpd_ws_type_t type; uint8_t *payload; size_t len; } httpd_ws_frame_t;
typedef bool (*httpd_uri_match_func_t)(const char *, const char *, size_t);
typedef esp_err_t (*httpd_open_func_t)(httpd_handle_t, int);
typedef void (*httpd_close_func_t)(httpd_handle_t, int);
typedef void (*httpd_work_fn_t)(void *);
typedef struct {
    unsigned server_port, ctrl_port, max_open_sockets, max_uri_handlers, backlog_conn, stack_size, task_priority,
        send_wait_timeout, recv_wait_timeout, task_caps;
    int core_id;
    bool lru_purge_enable;
    httpd_open_func_t open_fn;
    httpd_close_func_t close_fn;
    httpd_uri_match_func_t uri_match_fn;
} httpd_config_t;
typedef struct {
    const char *uri;
    int method;
    esp_err_t (*handler)(httpd_req_t *);
    bool is_websocket;
} httpd_uri_t;
#define ESP_HTTPD_DEF_CTRL_PORT 32768
#define HTTPD_DEFAULT_CONFIG() ((httpd_config_t){.server_port = 80})
bool httpd_uri_match_wildcard(const char *t, const char *u, size_t n);
esp_err_t httpd_start(httpd_handle_t *h, const httpd_config_t *c);
esp_err_t httpd_stop(httpd_handle_t h);
esp_err_t httpd_register_uri_handler(httpd_handle_t h, const httpd_uri_t *u);
esp_err_t httpd_queue_work(httpd_handle_t h, httpd_work_fn_t fn, void *arg);
esp_err_t httpd_get_client_list(httpd_handle_t h, size_t *n, int *fds);
httpd_ws_client_info_t httpd_ws_get_fd_info(httpd_handle_t h, int fd);
esp_err_t httpd_ws_send_frame_async(httpd_handle_t h, int fd, httpd_ws_frame_t *f);
esp_err_t httpd_ws_recv_frame(httpd_req_t *r, httpd_ws_frame_t *f, size_t max);
int httpd_req_to_sockfd(httpd_req_t *r);
esp_err_t httpd_sess_trigger_close(httpd_handle_t h, int fd);
