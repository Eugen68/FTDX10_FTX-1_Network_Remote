/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Access control for the HTTPS server (see web_auth.c): user accounts with roles, login sessions (cookie),
 * API tokens (Authorization: Bearer) and HTTP Basic with an account's name and password; the CSRF checks for
 * state changing requests and the security headers.
 */

#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_http_server.h"
#include "user_db.h"

#ifdef __cplusplus
extern "C" {
#endif

/** A state changing request must carry this header. A browser only adds it to a cross-origin request
 *  after a CORS preflight, which this server never grants, so other sites cannot forge such requests. */
#define WEB_AUTH_CSRF_HEADER "X-Requested-With"
#define WEB_AUTH_CSRF_VALUE  "ftx1"

typedef enum {
    WEB_VIA_SESSION,   // the login cookie
    WEB_VIA_TOKEN,     // Authorization: Bearer <API token>
    WEB_VIA_BASIC,     // Authorization: Basic with an account's name and password
    WEB_VIA_OTA,       // Authorization: Basic with the OTA credentials of the serial menu (POST /ota only)
} web_via_t;

typedef struct {
    uint32_t id;
    uint32_t gen;
    uint8_t role;      // user_role_t
    bool may_tx;       // the TX flag and at least the operator role
    web_via_t via;
    char name[USER_NAME_MAX + 1];
} web_user_t;

/**
 * @brief Authenticate a request and check its role
 *
 * - Credentials: the session cookie, else Authorization: Bearer <token>, else Authorization: Basic.
 * - No credentials: 401 (JSON, with "setup":true while the first admin has still to be created).
 *   Wrong credentials: 401 and a failure counted for the client address; after 5 failures the address is locked
 *   out for 30 s (429), and each further failure locks it again.
 * - A role below min_role: 403.
 * - For a state changing request (state_changing = true) the request must also carry WEB_AUTH_CSRF_HEADER, and its
 *   Origin / Sec-Fetch-Site headers, when present, must say same-origin. A Bearer token (never sent by a browser on
 *   its own) needs no CSRF header.
 *
 * On failure the response has already been sent: the caller just returns ESP_OK. On success who (may be NULL) is the
 * user, and the caller should call web_auth_set_common_headers() before it responds.
 *
 * Must be called from the HTTP server task (the session and lock-out tables are not locked).
 */
bool web_auth_check_user(httpd_req_t *req, user_role_t min_role, bool state_changing, web_user_t *who);

static inline bool web_auth_check(httpd_req_t *req, user_role_t min_role, bool state_changing)
{
    return web_auth_check_user(req, min_role, state_changing, NULL);
}

/** For a page (GET / and /map): like web_auth_check() for a listener, but a request without any credentials is
 *  sent to the login page (302 /login). */
bool web_auth_check_page(httpd_req_t *req);

/** POST /ota: an admin, or the OTA credentials of the serial menu (HTTP Basic, as before the accounts) */
bool web_auth_ota_check(httpd_req_t *req);

/** TX WebSocket handshake: same origin, the CSRF marker, a logged-in user who may transmit, remote TX enabled */
bool web_auth_ws_check(httpd_req_t *req, web_user_t *who);

/** The account still exists, unchanged since the login (same generation), and may transmit */
bool web_auth_user_may_tx(uint32_t id, uint32_t gen);

/** The TX password (serial menu), with its own lock-out of 60 s after 5 failures */
bool web_auth_tx_check(httpd_req_t *req, const char *pass);
/** The TX password alone (same lockout), also while remote TX is off: it guards Settings -> Network (POST /netcfg) */
bool web_auth_tx_pass_check(httpd_req_t *req, const char *pass);

/** Register GET/POST /login, POST /logout, GET /me, GET/POST /users (6 handlers) */
esp_err_t web_auth_register(httpd_handle_t server);

/** @brief Add X-Content-Type-Options, X-Frame-Options and Referrer-Policy to the response */
void web_auth_set_common_headers(httpd_req_t *req);

/** @brief Add a Content-Security-Policy suited to the embedded pages (index.html, map.html) */
void web_auth_set_html_headers(httpd_req_t *req);

/** @brief Log how the web UI is protected (accounts, or the first admin still to be created) */
void web_auth_log_startup(void);

/** Login sessions in use */
int web_auth_session_count(void);

#ifdef __cplusplus
}
#endif
