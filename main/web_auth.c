/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Access control for the HTTPS server: user accounts with roles (user_store.c), login sessions in a cookie,
 * API tokens, HTTP Basic, the temporary lock-out after repeated failures, the CSRF check for state changing
 * requests, the security / CSP headers, and the login, logout and user administration endpoints.
 */

#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "lwip/sockets.h"
#include "mbedtls/base64.h"
#include "mbedtls/constant_time.h"
#include "app_config.h"
#include "auth_session.h"
#include "pw_hash.h"
#include "user_api.h"
#include "user_store.h"
#include "web_auth.h"
#include "web_server.h"

#define AUTH_FIELD_BYTES    128                       // decoded "user:password", zero padded for a fixed-size compare
#define AUTH_HEADER_BYTES   (AUTH_FIELD_BYTES * 4 / 3 + 16)
#define HOST_HEADER_BYTES   256
#define ORIGIN_HEADER_BYTES (HOST_HEADER_BYTES + 16)
#define COOKIE_HEADER_BYTES 384
#define SESSION_COOKIE      "sid"

#define LOGIN_LOCK_AFTER    5
#define LOGIN_LOCK_US       (30LL * 1000000LL)        // 5 failed logins, then 30 s
#define TX_LOCK_US          (60LL * 1000000LL)        // the TX password, as before
#define FAIL_MEMORY_US      (10LL * 60LL * 1000000LL) // forget a client that stayed quiet this long
#define BASIC_CACHE_US      (5LL * 60LL * 1000000LL)  // a checked Basic header is trusted this long

_Static_assert((USER_NAME_MAX + 1 + USER_PASS_MAX + 1) <= AUTH_FIELD_BYTES, "credentials field is too small");
_Static_assert((APP_CONFIG_OTA_USER_MAX_LEN + 1 + APP_CONFIG_OTA_PASS_MAX_LEN + 1) <= AUTH_FIELD_BYTES, "OTA credentials field is too small");

// The embedded pages use inline scripts and styles and Google Fonts. The FT8 and CW decoders run in
// Web Workers created from Blob URLs (worker-src blob:). The CW decoder downloads its ONNX runtime
// and models from cdn.jsdelivr.net (too large for the firmware), checks their SHA-256, then imports
// the runtime from a blob: URL and compiles its WebAssembly ('wasm-unsafe-eval'). The AI noise reduction
// (HamNoise) does the same with its WebAssembly, in an AudioWorklet added from a blob: URL. Everything else
// (connections, frames, forms, <base>, plugins) is restricted to this device.
#define CONTENT_SECURITY_POLICY                                                         \
    "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; "   \
    "worker-src blob:; "                                                                 \
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "                    \
    "font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; " \
    "connect-src 'self' https://cdn.jsdelivr.net"
#define CONTENT_SECURITY_POLICY_END "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

extern const char login_html_start[] asm("_binary_login_html_start");
extern const char login_html_end[] asm("_binary_login_html_end");

static const char *TAG = "web_auth";

typedef struct {
    uint8_t key[PW_HASH_BYTES];   // SHA-256 of the Authorization header
    uint32_t id, gen;
    int64_t until_us;
} basic_cache_t;

// Only touched from the HTTP server task (esp_https_server runs every handler there). In PSRAM.
typedef struct {
    auth_sessions_t sessions;
    auth_lock_t login_lock;
    auth_lock_t tx_lock;
    basic_cache_t basic[2];
    char set_cookie[96];          // the Set-Cookie value, kept until the response is sent
} auth_state_t;

static auth_state_t *s_auth;

typedef enum { HDR_ABSENT, HDR_OK, HDR_BAD } hdr_result_t;
typedef enum { CRED_NONE, CRED_BAD, CRED_OK, CRED_LOCKED } cred_result_t;

static void rnd(void *buf, size_t n)
{
    esp_fill_random(buf, n);
}

static bool state_ready(void)
{
    if (s_auth) return true;
    s_auth = heap_caps_calloc(1, sizeof(*s_auth), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_auth) return false;
    auth_lock_init(&s_auth->login_lock, LOGIN_LOCK_AFTER, LOGIN_LOCK_US, FAIL_MEMORY_US);
    auth_lock_init(&s_auth->tx_lock, LOGIN_LOCK_AFTER, TX_LOCK_US, FAIL_MEMORY_US);
    return true;
}

/** Copy a request header into out. HDR_BAD means it exists but does not fit (never treat that as absent). */
static hdr_result_t read_hdr(httpd_req_t *req, const char *name, char *out, size_t out_size)
{
    size_t len = httpd_req_get_hdr_value_len(req, name);
    if (len == 0) {
        return HDR_ABSENT;
    }
    if (len >= out_size || httpd_req_get_hdr_value_str(req, name, out, out_size) != ESP_OK) {
        return HDR_BAD;
    }
    return HDR_OK;
}

void web_auth_set_common_headers(httpd_req_t *req)
{
    httpd_resp_set_hdr(req, "X-Content-Type-Options", "nosniff");
    httpd_resp_set_hdr(req, "X-Frame-Options", "DENY");
    httpd_resp_set_hdr(req, "Referrer-Policy", "no-referrer");
}

void web_auth_set_html_headers(httpd_req_t *req)
{
    // The HTTPS server sends these pages synchronously in its single handler task.
    // Some browsers do not match WSS against HTTPS 'self'. Permit only this Host's /ws.
    static char websocket_policy[sizeof(CONTENT_SECURITY_POLICY CONTENT_SECURITY_POLICY_END) + HOST_HEADER_BYTES + 10];
    const char *policy = CONTENT_SECURITY_POLICY CONTENT_SECURITY_POLICY_END;
    char host[HOST_HEADER_BYTES];
    if (app_config_tx_enabled() && read_hdr(req, "Host", host, sizeof(host)) == HDR_OK &&
        host[0] != '\0' && strspn(host, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-:[]") == strlen(host)) {
        const int n = snprintf(websocket_policy, sizeof(websocket_policy),
                               CONTENT_SECURITY_POLICY " wss://%s/ws" CONTENT_SECURITY_POLICY_END, host);
        if (n >= 0 && (size_t)n < sizeof(websocket_policy)) {
            policy = websocket_policy;
        }
    }
    httpd_resp_set_hdr(req, "Content-Security-Policy", policy);
}

static bool reject(httpd_req_t *req, const char *status, const char *body)
{
    httpd_resp_set_status(req, status);
    httpd_resp_send(req, body, HTTPD_RESP_USE_STRLEN);
    return false;
}

static bool reject_json(httpd_req_t *req, const char *status, const char *json)
{
    web_auth_set_common_headers(req);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return reject(req, status, json);
}

static void peer_key(httpd_req_t *req, uint8_t key[16], char *label, size_t label_size)
{
    memset(key, 0, 16);
    strlcpy(label, "unknown", label_size);

    int fd = httpd_req_to_sockfd(req);
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (fd < 0 || getpeername(fd, (struct sockaddr *)&ss, &len) != 0) {
        return;
    }
    if (ss.ss_family == AF_INET) {
        const struct sockaddr_in *a = (const struct sockaddr_in *)&ss;
        memcpy(key, &a->sin_addr, 4);
        snprintf(label, label_size, "%u.%u.%u.%u", key[0], key[1], key[2], key[3]);
    } else if (ss.ss_family == AF_INET6) {
        const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)&ss;
        memcpy(key, &a->sin6_addr, 16);
        strlcpy(label, "ipv6", label_size);
    }
}

static void user_from(const user_info_t *u, web_via_t via, web_user_t *who)
{
    if (!who) return;
    memset(who, 0, sizeof(*who));
    who->id = u->id;
    who->gen = u->gen;
    who->role = u->role;
    who->may_tx = user_info_may_tx(u);
    who->via = via;
    strlcpy(who->name, u->name, sizeof(who->name));
}

/** The value of our session cookie, if the request carries one that has the right length */
static bool session_cookie(httpd_req_t *req, char out[AUTH_SESSION_COOKIE_LEN + 1])
{
    char header[COOKIE_HEADER_BYTES];
    if (read_hdr(req, "Cookie", header, sizeof(header)) != HDR_OK) return false;
    for (char *p = header; p && *p;) {
        while (*p == ' ' || *p == ';') p++;
        char *end = strchr(p, ';');
        const size_t len = end ? (size_t)(end - p) : strlen(p);
        static const char name[] = SESSION_COOKIE "=";
        if (len == sizeof(name) - 1 + AUTH_SESSION_COOKIE_LEN && strncmp(p, name, sizeof(name) - 1) == 0) {
            memcpy(out, p + sizeof(name) - 1, AUTH_SESSION_COOKIE_LEN);
            out[AUTH_SESSION_COOKIE_LEN] = '\0';
            return true;
        }
        p = end;
    }
    return false;
}

/** A valid login session: its account still exists and has not changed since the login */
static bool from_session(httpd_req_t *req, int64_t now, web_user_t *who)
{
    char cookie[AUTH_SESSION_COOKIE_LEN + 1];
    if (!session_cookie(req, cookie)) return false;
    auth_session_t *s = auth_session_find(&s_auth->sessions, cookie, now);
    pw_hash_wipe(cookie, sizeof(cookie));
    if (!s) return false;
    user_info_t u;
    if (!user_store_get(s->user_id, &u) || u.gen != s->user_gen) {
        memset(s, 0, sizeof(*s));   // the account was deleted or changed: log out
        return false;
    }
    user_from(&u, WEB_VIA_SESSION, who);
    return true;
}

static cred_result_t check_basic_account(const char *header, int64_t now, web_user_t *who)
{
    uint8_t key[PW_HASH_BYTES];
    if (pw_hash_sha256(header, strlen(header), key)) return CRED_BAD;
    user_info_t u;
    // A recently checked header skips the slow hash, so a client that sends Basic with each request stays usable
    for (size_t i = 0; i < sizeof(s_auth->basic) / sizeof(s_auth->basic[0]); i++) {
        basic_cache_t *c = &s_auth->basic[i];
        if (c->id && now < c->until_us && pw_hash_equal(c->key, key, sizeof(key))) {
            if (user_store_get(c->id, &u) && u.gen == c->gen) {
                user_from(&u, WEB_VIA_BASIC, who);
                return CRED_OK;
            }
            memset(c, 0, sizeof(*c));
        }
    }
    static const char prefix[] = "Basic ";
    unsigned char given[AUTH_FIELD_BYTES] = {0};
    size_t given_len = 0;
    cred_result_t result = CRED_BAD;
    const char *b64 = header + sizeof(prefix) - 1;
    if (mbedtls_base64_decode(given, sizeof(given) - 1, &given_len, (const unsigned char *)b64, strlen(b64)) == 0) {
        given[given_len] = '\0';
        char *colon = strchr((char *)given, ':');
        if (colon && strlen((char *)given) == given_len) {
            *colon = '\0';
            if (user_store_login((const char *)given, colon + 1, &u)) {
                user_from(&u, WEB_VIA_BASIC, who);
                basic_cache_t *c = s_auth->basic[0].until_us <= s_auth->basic[1].until_us ? &s_auth->basic[0] : &s_auth->basic[1];
                memcpy(c->key, key, sizeof(key));
                c->id = u.id;
                c->gen = u.gen;
                c->until_us = now + BASIC_CACHE_US;
                result = CRED_OK;
            }
        }
    }
    pw_hash_wipe(given, sizeof(given));
    pw_hash_wipe(key, sizeof(key));
    return result;
}

/**
 * Find who sent the request: the session cookie, then the Authorization header. An address that is locked out
 * gets CRED_LOCKED instead of a password or token check. A wrong token or password counts as a failure.
 */
static cred_result_t authenticate(httpd_req_t *req, const uint8_t key[16], int64_t now, web_user_t *who)
{
    if (from_session(req, now, who)) return CRED_OK;

    char header[AUTH_HEADER_BYTES];
    const hdr_result_t h = read_hdr(req, "Authorization", header, sizeof(header));
    if (h == HDR_ABSENT) return CRED_NONE;
    if (auth_lock_remaining_s(&s_auth->login_lock, key, now) > 0) {
        pw_hash_wipe(header, sizeof(header));
        return CRED_LOCKED;
    }
    cred_result_t result = CRED_BAD;
    if (h == HDR_OK && strncasecmp(header, "Bearer ", 7) == 0) {
        user_info_t u;
        if (user_store_token(header + 7, &u)) {
            user_from(&u, WEB_VIA_TOKEN, who);
            result = CRED_OK;
        }
    } else if (h == HDR_OK && strncasecmp(header, "Basic ", 6) == 0) {
        result = check_basic_account(header, now, who);
    }
    pw_hash_wipe(header, sizeof(header));
    if (result == CRED_OK) {
        auth_lock_ok(&s_auth->login_lock, key, now);
    } else {
        auth_lock_fail(&s_auth->login_lock, key, now);
    }
    return result;
}

static bool request_origin_ok(httpd_req_t *req, bool require_origin)
{
    char site[24];
    switch (read_hdr(req, "Sec-Fetch-Site", site, sizeof(site))) {
    case HDR_BAD:
        return false;
    case HDR_OK:
        if (strcmp(site, "same-origin") != 0 && strcmp(site, "none") != 0) {
            return false;
        }
        break;
    default:
        break;
    }

    char origin[ORIGIN_HEADER_BYTES];
    switch (read_hdr(req, "Origin", origin, sizeof(origin))) {
    case HDR_BAD:
        return false;
    case HDR_OK: {
        // The origin must be this very server: https://<Host>
        char host[HOST_HEADER_BYTES];
        if (read_hdr(req, "Host", host, sizeof(host)) != HDR_OK) {
            return false;
        }
        char expected[ORIGIN_HEADER_BYTES];
        int n = snprintf(expected, sizeof(expected), "https://%s", host);
        if (n < 0 || (size_t)n >= sizeof(expected) || strcasecmp(origin, expected) != 0) {
            return false;
        }
        break;
    }
    default:
        return !require_origin;
    }
    return true;
}

/** Cross-site request forgery checks for a request that changes state */
static bool csrf_ok(httpd_req_t *req)
{
    char marker[16];
    if (read_hdr(req, WEB_AUTH_CSRF_HEADER, marker, sizeof(marker)) != HDR_OK ||
        strcmp(marker, WEB_AUTH_CSRF_VALUE) != 0) {
        return false;
    }

    return request_origin_ok(req, false);
}

static bool reject_unauthorized(httpd_req_t *req)
{
    return reject_json(req, "401 Unauthorized", user_store_web_setup_allowed()
                                                    ? "{\"error\":\"login required\",\"setup\":true}"
                                                    : "{\"error\":\"login required\",\"setup\":false}");
}

static bool reject_locked(httpd_req_t *req, const uint8_t key[16], int64_t now)
{
    static char retry[12];
    int s = auth_lock_remaining_s(&s_auth->login_lock, key, now);
    snprintf(retry, sizeof(retry), "%d", s > 0 ? s : 1);
    httpd_resp_set_hdr(req, "Retry-After", retry);
    return reject_json(req, "429 Too Many Requests", "{\"error\":\"too many failed attempts: wait 30 s\"}");
}

static bool check_role(httpd_req_t *req, const web_user_t *u, user_role_t min_role, bool state_changing,
                       const char *label)
{
    if (u->role < min_role) {
        static char body[96];
        snprintf(body, sizeof(body), "{\"error\":\"forbidden\",\"role\":\"%s\",\"need\":\"%s\"}",
                 user_role_name(u->role), user_role_name((uint8_t)min_role));
        return reject_json(req, "403 Forbidden", body);
    }
    if (state_changing && u->via != WEB_VIA_TOKEN && !csrf_ok(req)) {
        ESP_LOGW(TAG, "Rejected a cross-site or incomplete state changing request from %s", label);
        httpd_resp_set_hdr(req, "Connection", "close");
        return reject_json(req, "403 Forbidden", "{\"error\":\"forbidden (cross-site request)\"}");
    }
    return true;
}

bool web_auth_check_user(httpd_req_t *req, user_role_t min_role, bool state_changing, web_user_t *who)
{
    if (!state_ready()) return reject(req, "500 Internal Server Error", "Out of memory");
    uint8_t key[16];
    char label[40];
    peer_key(req, key, label, sizeof(label));
    const int64_t now = esp_timer_get_time();
    web_user_t u;
    switch (authenticate(req, key, now, &u)) {
    case CRED_OK:
        break;
    case CRED_LOCKED:
        httpd_resp_set_hdr(req, "Connection", "close");
        return reject_locked(req, key, now);
    case CRED_BAD:
        ESP_LOGW(TAG, "Rejected a request with wrong credentials from %s", label);
        return reject_unauthorized(req);
    default:
        return reject_unauthorized(req);
    }
    if (!check_role(req, &u, min_role, state_changing, label)) return false;
    if (who) *who = u;
    return true;
}

bool web_auth_check_page(httpd_req_t *req)
{
    if (state_ready() && httpd_req_get_hdr_value_len(req, "Authorization") == 0) {
        web_user_t u;
        if (!from_session(req, esp_timer_get_time(), &u)) {
            // Not logged in: the login page (which also creates the first admin)
            web_auth_set_common_headers(req);
            httpd_resp_set_status(req, "302 Found");
            httpd_resp_set_hdr(req, "Location", "/login");
            httpd_resp_set_hdr(req, "Cache-Control", "no-store");
            httpd_resp_send(req, NULL, 0);
            return false;
        }
        return true;
    }
    return web_auth_check(req, USER_ROLE_LISTENER, false);
}

/** Constant-time check of a Basic header against user:pass (the OTA credentials of the serial menu) */
static bool basic_matches(httpd_req_t *req, const char *user, const char *pass)
{
    char header[AUTH_HEADER_BYTES];
    if (read_hdr(req, "Authorization", header, sizeof(header)) != HDR_OK) return false;
    static const char prefix[] = "Basic ";
    unsigned char given[AUTH_FIELD_BYTES] = {0};
    unsigned char expected[AUTH_FIELD_BYTES] = {0};
    size_t given_len = 0;
    bool ok = false;
    if (strncasecmp(header, prefix, sizeof(prefix) - 1) == 0) {
        const char *b64 = header + sizeof(prefix) - 1;
        if (mbedtls_base64_decode(given, sizeof(given), &given_len, (const unsigned char *)b64, strlen(b64)) == 0) {
            snprintf((char *)expected, sizeof(expected), "%s:%s", user, pass);
            ok = mbedtls_ct_memcmp(given, expected, sizeof(expected)) == 0;
        }
    }
    pw_hash_wipe(header, sizeof(header));
    pw_hash_wipe(given, sizeof(given));
    pw_hash_wipe(expected, sizeof(expected));
    return ok;
}

bool web_auth_ota_check(httpd_req_t *req)
{
    if (!state_ready()) return reject(req, "500 Internal Server Error", "Out of memory");
    app_config_t *cfg = heap_caps_malloc(sizeof(*cfg), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    bool ota = false;
    if (cfg) {
        app_config_get(cfg);
        uint8_t key[16];
        char label[40];
        peer_key(req, key, label, sizeof(label));
        const int64_t now = esp_timer_get_time();
        // The serial menu's OTA credentials, as before the accounts (scripts with curl -u ota:...)
        if (cfg->ota_pass[0] && auth_lock_remaining_s(&s_auth->login_lock, key, now) == 0 &&
            basic_matches(req, cfg->ota_user[0] ? cfg->ota_user : "ota", cfg->ota_pass)) {
            ota = true;
            auth_lock_ok(&s_auth->login_lock, key, now);
        }
        pw_hash_wipe(cfg, sizeof(*cfg));
        free(cfg);
    }
    if (ota) {
        const web_user_t u = {.role = USER_ROLE_ADMIN, .via = WEB_VIA_OTA};
        return check_role(req, &u, USER_ROLE_ADMIN, true, "OTA client");
    }
    return web_auth_check(req, USER_ROLE_ADMIN, true);
}

bool web_auth_ws_check(httpd_req_t *req, web_user_t *who)
{
    char query[16];
    if (!app_config_tx_enabled()) {
        return reject(req, "403 Forbidden", "Remote TX is disabled");
    }
    if (!request_origin_ok(req, true)) {
        ESP_LOGW(TAG, "TX WebSocket rejected: origin check");
        return reject(req, "403 Forbidden", "TX WebSocket origin refused");
    }
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK || strcmp(query, "csrf=ftx1") != 0) {
        ESP_LOGW(TAG, "TX WebSocket rejected: missing or invalid CSRF marker");
        return reject(req, "403 Forbidden", "TX WebSocket CSRF marker refused");
    }
    if (!web_auth_check_user(req, USER_ROLE_OPERATOR, false, who)) {
        ESP_LOGW(TAG, "TX WebSocket rejected: web login or role");
        return false;
    }
    if (!who->may_tx) {
        ESP_LOGW(TAG, "TX WebSocket rejected: user \"%s\" may not transmit", who->name);
        return reject_json(req, "403 Forbidden", "{\"error\":\"this user may not transmit\"}");
    }
    return true;
}

bool web_auth_user_may_tx(uint32_t id, uint32_t gen)
{
    user_info_t u;
    return user_store_get(id, &u) && u.gen == gen && user_info_may_tx(&u);
}

static bool tx_pass_check(httpd_req_t *req, const char *pass, bool need_tx)
{
    if (!state_ready()) return false;
    uint8_t key[16];
    char label[40];
    peer_key(req, key, label, sizeof(label));
    const int64_t now = esp_timer_get_time();
    if (auth_lock_remaining_s(&s_auth->tx_lock, key, now) > 0 || (need_tx && !app_config_tx_enabled())) {
        return false;
    }

    app_config_t cfg;
    app_config_get(&cfg);
    if (strlen(cfg.tx_pass) < APP_CONFIG_MIN_TX_SECRET_LEN) {   // none set (as app_config_tx_enabled): nothing matches
        pw_hash_wipe(&cfg, sizeof(cfg));
        return false;
    }
    unsigned char given[sizeof(cfg.tx_pass)] = {0};
    unsigned char expected[sizeof(cfg.tx_pass)] = {0};
    strlcpy((char *)given, pass, sizeof(given));
    strlcpy((char *)expected, cfg.tx_pass, sizeof(expected));
    const bool ok = mbedtls_ct_memcmp(given, expected, sizeof(given)) == 0;
    pw_hash_wipe(given, sizeof(given));
    pw_hash_wipe(expected, sizeof(expected));
    pw_hash_wipe(&cfg, sizeof(cfg));
    if (ok) {
        auth_lock_ok(&s_auth->tx_lock, key, now);
    } else {
        auth_lock_fail(&s_auth->tx_lock, key, now);
    }
    return ok;
}

bool web_auth_tx_check(httpd_req_t *req, const char *pass)
{
    return tx_pass_check(req, pass, true);
}

bool web_auth_tx_pass_check(httpd_req_t *req, const char *pass)
{
    return tx_pass_check(req, pass, false);
}

int web_auth_session_count(void)
{
    return s_auth ? auth_session_count(&s_auth->sessions, esp_timer_get_time()) : 0;
}

void web_auth_log_startup(void)
{
    const int n = user_store_count();
    if (n > 0) {
        ESP_LOGI(TAG, "The web UI needs a login (%d user account%s)", n, n == 1 ? "" : "s");
    } else if (user_store_web_setup_allowed()) {
        ESP_LOGW(TAG, "No user account yet: the first visitor of the web page creates the admin. "
                      "Create it now (web page, or serial menu 9).");
    } else {
        ESP_LOGW(TAG, "No user account: create the admin in the serial menu (9)");
    }
}

/* ---- Login, logout, the current user, user administration ------------------------------------------------ */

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
    return true;
}

static esp_err_t send_json(httpd_req_t *req, const char *status, const char *json)
{
    web_auth_set_common_headers(req);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    if (status) httpd_resp_set_status(req, status);
    return httpd_resp_sendstr(req, json);
}

static esp_err_t send_error(httpd_req_t *req, const char *status, const char *text)
{
    char json[160];
    snprintf(json, sizeof(json), "{\"ok\":false,\"error\":\"%s\"}", text);   // our own texts: no quotes in them
    return send_json(req, status, json);
}

static const char *status_of(user_err_t err)
{
    switch (err) {
    case USER_ERR_NOT_FOUND: return "404 Not Found";
    case USER_ERR_EXISTS: case USER_ERR_LAST_ADMIN: case USER_ERR_FULL: case USER_ERR_SETUP: return "409 Conflict";
    case USER_ERR_STORAGE: case USER_ERR_HASH: return "500 Internal Server Error";
    default: return "400 Bad Request";
    }
}

static void set_session_cookie(httpd_req_t *req, const char *value)
{
    if (value) {
        snprintf(s_auth->set_cookie, sizeof(s_auth->set_cookie),
                 SESSION_COOKIE "=%s; Path=/; HttpOnly; Secure; SameSite=Strict", value);
    } else {
        strlcpy(s_auth->set_cookie, SESSION_COOKIE "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict",
                sizeof(s_auth->set_cookie));
    }
    httpd_resp_set_hdr(req, "Set-Cookie", s_auth->set_cookie);
}

static int user_json(const user_info_t *u, char *out, size_t size)
{
    return snprintf(out, size, "{\"id\":%lu,\"name\":\"%s\",\"role\":\"%s\",\"tx\":%s,\"may_tx\":%s,\"token\":%s}",
                    (unsigned long)u->id, u->name, user_role_name(u->role), u->tx ? "true" : "false",
                    user_info_may_tx(u) ? "true" : "false", u->has_token ? "true" : "false");
}

/* Log in as the user, answer with who that is */
static esp_err_t start_session(httpd_req_t *req, const user_info_t *u)
{
    char cookie[AUTH_SESSION_COOKIE_LEN + 1];
    auth_session_create(&s_auth->sessions, rnd, u->id, u->gen, esp_timer_get_time(), cookie);
    set_session_cookie(req, cookie);
    pw_hash_wipe(cookie, sizeof(cookie));
    char user[160], json[200];
    user_json(u, user, sizeof(user));
    snprintf(json, sizeof(json), "{\"ok\":true,\"user\":%s}", user);
    return send_json(req, NULL, json);
}

static esp_err_t login_page_handler(httpd_req_t *req)
{
    web_auth_set_common_headers(req);
    web_auth_set_html_headers(req);
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    return httpd_resp_send(req, login_html_start, login_html_end - login_html_start - 1);
}

static esp_err_t login_post_handler(httpd_req_t *req)
{
    if (!state_ready()) return httpd_resp_send_500(req);
    uint8_t key[16];
    char label[40];
    peer_key(req, key, label, sizeof(label));
    const int64_t now = esp_timer_get_time();
    if (!csrf_ok(req)) {
        httpd_resp_set_hdr(req, "Connection", "close");
        return send_error(req, "403 Forbidden", "forbidden (cross-site request)");
    }
    if (auth_lock_remaining_s(&s_auth->login_lock, key, now) > 0) {
        reject_locked(req, key, now);
        return ESP_OK;
    }
    char *body = heap_caps_malloc(USER_API_BODY_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    user_api_req_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    char why[64];
    esp_err_t result;
    user_info_t u;
    if (!body || !r) {
        result = send_error(req, "500 Internal Server Error", "out of memory");
    } else if (!read_body(req, body, USER_API_BODY_MAX)) {
        httpd_resp_set_hdr(req, "Connection", "close");
        result = send_error(req, "400 Bad Request", "invalid request body");
    } else if (!user_api_parse(body, r, why, sizeof(why)) || !r->has_name || !r->has_pass || r->has_op) {
        result = send_error(req, "400 Bad Request", "user and pass required");
    } else if (r->has_setup && r->setup) {
        // First start: the first visitor creates the admin (only while there is no account at all)
        user_err_t err = !user_store_web_setup_allowed() ? USER_ERR_SETUP
                       : web_server_flash_busy() ? USER_ERR_STORAGE
                       : user_store_setup(r->name, r->pass, &u);
        if (err == USER_OK) {
            ESP_LOGW(TAG, "First admin \"%s\" created from %s", u.name, label);
            result = start_session(req, &u);
        } else {
            result = send_error(req, status_of(err), user_err_text(err));
        }
    } else if (user_store_login(r->name, r->pass, &u)) {
        auth_lock_ok(&s_auth->login_lock, key, now);
        ESP_LOGI(TAG, "\"%s\" (%s) logged in from %s", u.name, user_role_name(u.role), label);
        result = start_session(req, &u);
    } else {
        auth_lock_fail(&s_auth->login_lock, key, now);
        ESP_LOGW(TAG, "Failed login from %s", label);
        result = send_error(req, "401 Unauthorized", "wrong user name or password");
    }
    if (body) pw_hash_wipe(body, USER_API_BODY_MAX);
    if (r) pw_hash_wipe(r, sizeof(*r));
    free(body);
    free(r);
    return result;
}

static esp_err_t logout_handler(httpd_req_t *req)
{
    if (!state_ready()) return httpd_resp_send_500(req);
    if (!csrf_ok(req)) return send_error(req, "403 Forbidden", "forbidden (cross-site request)");
    char cookie[AUTH_SESSION_COOKIE_LEN + 1];
    if (session_cookie(req, cookie)) auth_session_remove(&s_auth->sessions, cookie);
    pw_hash_wipe(cookie, sizeof(cookie));
    set_session_cookie(req, NULL);
    return send_json(req, NULL, "{\"ok\":true}");
}

static const char *via_name(web_via_t via)
{
    switch (via) {
    case WEB_VIA_SESSION: return "session";
    case WEB_VIA_TOKEN: return "token";
    case WEB_VIA_BASIC: return "basic";
    default: return "ota";
    }
}

static esp_err_t me_handler(httpd_req_t *req)
{
    web_user_t who;
    if (!web_auth_check_user(req, USER_ROLE_LISTENER, false, &who)) return ESP_OK;
    user_info_t u;
    if (!user_store_get(who.id, &u)) return send_error(req, "404 Not Found", "no such user");
    char user[160], json[240];
    user_json(&u, user, sizeof(user));
    snprintf(json, sizeof(json), "{\"user\":%s,\"via\":\"%s\",\"tx_enabled\":%s}", user, via_name(who.via),
             app_config_tx_enabled() ? "true" : "false");
    return send_json(req, NULL, json);
}

static esp_err_t users_get_handler(httpd_req_t *req)
{
    if (!web_auth_check(req, USER_ROLE_ADMIN, false)) return ESP_OK;
    user_info_t *list = heap_caps_malloc(USER_DB_MAX * sizeof(*list), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    const size_t cap = 64 + USER_DB_MAX * 160;
    char *json = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    esp_err_t result;
    if (!list || !json) {
        result = send_error(req, "500 Internal Server Error", "out of memory");
    } else {
        const int n = user_store_list(list, USER_DB_MAX);
        size_t len = (size_t)snprintf(json, cap, "{\"max\":%d,\"sessions\":%d,\"users\":[", USER_DB_MAX,
                                      web_auth_session_count());
        for (int i = 0; i < n; i++) {
            if (i) json[len++] = ',';
            len += (size_t)user_json(&list[i], json + len, cap - len);
        }
        snprintf(json + len, cap - len, "]}");
        result = send_json(req, NULL, json);
    }
    free(list);
    free(json);
    return result;
}

static esp_err_t users_post(httpd_req_t *req, const web_user_t *who, const user_api_req_t *r)
{
    user_err_t err;
    char json[120];
    if (!r->has_op) return send_error(req, "400 Bad Request", "op required");
    if (!strcmp(r->op, "password")) {
        // Any user, their own password. The session goes on with a new cookie (the old one ends with the change).
        if (!r->has_old || !r->has_pass) return send_error(req, "400 Bad Request", "old and pass required");
        err = user_store_change_own(who->id, r->old, r->pass);
        if (err == USER_ERR_PASS && user_db_pass_valid(r->pass)) {
            return send_error(req, "403 Forbidden", "the old password is wrong");
        }
        if (err != USER_OK) return send_error(req, status_of(err), user_err_text(err));
        ESP_LOGI(TAG, "\"%s\" changed their password", who->name);
        auth_session_drop_user(&s_auth->sessions, who->id);
        user_info_t u;
        if (who->via == WEB_VIA_SESSION && user_store_get(who->id, &u)) return start_session(req, &u);
        return send_json(req, NULL, "{\"ok\":true}");
    }
    if (who->role < USER_ROLE_ADMIN) return send_error(req, "403 Forbidden", "admin only");
    if (!strcmp(r->op, "add")) {
        if (!r->has_name || !r->has_pass || !r->has_role) return send_error(req, "400 Bad Request", "name, pass and role required");
        user_info_t u;
        err = user_store_add(r->name, r->pass, user_role_parse(r->role), r->has_tx && r->tx, &u);
        if (err == USER_OK) {
            ESP_LOGI(TAG, "\"%s\" added user \"%s\" (%s%s)", who->name, u.name, user_role_name(u.role), u.tx ? ", TX" : "");
            snprintf(json, sizeof(json), "{\"ok\":true,\"id\":%lu}", (unsigned long)u.id);
            return send_json(req, NULL, json);
        }
    } else if (!r->has_id) {
        return send_error(req, "400 Bad Request", "id required");
    } else if (!strcmp(r->op, "edit")) {
        const user_role_t role = r->has_role ? user_role_parse(r->role) : USER_ROLE_NONE;
        if (r->has_role && role == USER_ROLE_NONE) err = USER_ERR_ROLE;
        else err = user_store_edit(r->id, role, r->has_tx ? r->tx : -1, r->has_pass ? r->pass : NULL);
        if (err == USER_OK) {
            ESP_LOGI(TAG, "\"%s\" changed user %lu", who->name, (unsigned long)r->id);
            if (r->has_pass) auth_session_drop_user(&s_auth->sessions, r->id);
        }
    } else if (!strcmp(r->op, "delete")) {
        err = user_store_delete(r->id);
        if (err == USER_OK) {
            ESP_LOGI(TAG, "\"%s\" deleted user %lu", who->name, (unsigned long)r->id);
            auth_session_drop_user(&s_auth->sessions, r->id);
        }
    } else if (!strcmp(r->op, "token")) {
        char token[USER_TOKEN_LEN + 1], body[USER_TOKEN_LEN + 32];
        err = user_store_new_token(r->id, token);
        if (err == USER_OK) {
            ESP_LOGI(TAG, "\"%s\" made a new API token for user %lu", who->name, (unsigned long)r->id);
            snprintf(body, sizeof(body), "{\"ok\":true,\"token\":\"%s\"}", token);
            pw_hash_wipe(token, sizeof(token));
            const esp_err_t sent = send_json(req, NULL, body);
            pw_hash_wipe(body, sizeof(body));
            return sent;
        }
    } else if (!strcmp(r->op, "untoken")) {
        err = user_store_clear_token(r->id);
    } else {
        return send_error(req, "400 Bad Request", "unknown op");
    }
    if (err != USER_OK) return send_error(req, status_of(err), user_err_text(err));
    return send_json(req, NULL, "{\"ok\":true}");
}

static esp_err_t users_post_handler(httpd_req_t *req)
{
    web_user_t who;
    if (!web_auth_check_user(req, USER_ROLE_LISTENER, true, &who)) return ESP_OK;
    if (who.via == WEB_VIA_OTA) return send_error(req, "403 Forbidden", "forbidden");
    if (web_server_flash_busy()) {
        httpd_resp_set_hdr(req, "Retry-After", "3");
        return send_error(req, "503 Service Unavailable", "transmitting: try again after the frame");
    }
    char *body = heap_caps_malloc(USER_API_BODY_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    user_api_req_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    char why[64];
    esp_err_t result;
    if (!body || !r) {
        result = send_error(req, "500 Internal Server Error", "out of memory");
    } else if (!read_body(req, body, USER_API_BODY_MAX)) {
        httpd_resp_set_hdr(req, "Connection", "close");
        result = send_error(req, "400 Bad Request", "invalid request body");
    } else if (!user_api_parse(body, r, why, sizeof(why))) {
        result = send_error(req, "400 Bad Request", "invalid request");
    } else {
        result = users_post(req, &who, r);
    }
    if (body) pw_hash_wipe(body, USER_API_BODY_MAX);
    if (r) pw_hash_wipe(r, sizeof(*r));
    free(body);
    free(r);
    return result;
}

esp_err_t web_auth_register(httpd_handle_t server)
{
    if (!state_ready()) return ESP_ERR_NO_MEM;
    static const httpd_uri_t uris[] = {
        {.uri = "/login",  .method = HTTP_GET,  .handler = login_page_handler},
        {.uri = "/login",  .method = HTTP_POST, .handler = login_post_handler},
        {.uri = "/logout", .method = HTTP_POST, .handler = logout_handler},
        {.uri = "/me",     .method = HTTP_GET,  .handler = me_handler},
        {.uri = "/users",  .method = HTTP_GET,  .handler = users_get_handler},
        {.uri = "/users",  .method = HTTP_POST, .handler = users_post_handler},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) {
        esp_err_t err = httpd_register_uri_handler(server, &uris[i]);
        if (err != ESP_OK) return err;
    }
    return ESP_OK;
}
