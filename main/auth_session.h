/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * Web login sessions (a RAM table: a restart logs everyone out) and the per-address lock-out after failed logins.
 * Time is passed in (microseconds since boot), random bytes come from the caller. No locking and no I/O here: the
 * web server uses both from its one handler task (test/host_users).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define AUTH_SESSION_MAX        16
#define AUTH_SESSION_ID_BYTES   24                       // random bytes of a session id
#define AUTH_SESSION_COOKIE_LEN 32                       // its base64url text, the cookie value
#define AUTH_SESSION_IDLE_US    (30LL * 60 * 1000000)    // logged out after 30 min without a request
#define AUTH_SESSION_MAX_US     (24LL * 3600 * 1000000)  // and after 24 h in any case

typedef struct {
    bool used;
    uint8_t id[AUTH_SESSION_ID_BYTES];
    uint32_t user_id;    // the account (user_db id, never reused)
    uint32_t user_gen;   // the account's generation when logged in: a change to the account ends the session
    int64_t created_us;
    int64_t last_us;
} auth_session_t;

typedef struct {
    auth_session_t s[AUTH_SESSION_MAX];
} auth_sessions_t;

/** Fills buf with n random bytes */
typedef void (*auth_random_fn)(void *buf, size_t n);

/**
 * Start a session. When the table is full the least recently used session is dropped. cookie receives the id
 * as AUTH_SESSION_COOKIE_LEN base64url characters and a NUL. Returns the session.
 */
auth_session_t *auth_session_create(auth_sessions_t *t, auth_random_fn rnd, uint32_t user_id, uint32_t user_gen,
                                    int64_t now, char cookie[AUTH_SESSION_COOKIE_LEN + 1]);

/** The live session with this cookie value (its idle time restarts), or NULL. Expired sessions are dropped. */
auth_session_t *auth_session_find(auth_sessions_t *t, const char *cookie, int64_t now);

/** Log out: drop the session with this cookie value. True if there was one. */
bool auth_session_remove(auth_sessions_t *t, const char *cookie);

/** Drop every session of an account (deleted, password changed). Returns how many. */
int auth_session_drop_user(auth_sessions_t *t, uint32_t user_id);

/** Sessions in use (expired ones are dropped first) */
int auth_session_count(auth_sessions_t *t, int64_t now);

/** base64url without padding: (n * 4 + 2) / 3 characters and a NUL */
void auth_b64url(const uint8_t *in, size_t n, char *out);
/** Decode base64url without padding into exactly n bytes. False if the text is not that. */
bool auth_b64url_decode(const char *in, uint8_t *out, size_t n);

/* ---- Lock-out after failed attempts, per client address ---------------------------------------------------- */

#define AUTH_LOCK_SLOTS 8

typedef struct {
    bool used;
    uint8_t key[16];          // client address (IPv4 in the first 4 bytes)
    uint8_t fails;            // consecutive failures, saturates
    int64_t last_us;
    int64_t locked_until_us;
} auth_lock_entry_t;

typedef struct {
    uint8_t after_fails;      // lock after this many consecutive failures
    int64_t lock_us;          // for this long; each further failure locks again
    int64_t forget_us;        // an address quiet this long is forgotten
    auth_lock_entry_t e[AUTH_LOCK_SLOTS];
} auth_lock_t;

void auth_lock_init(auth_lock_t *l, uint8_t after_fails, int64_t lock_us, int64_t forget_us);
/** Seconds the address stays locked (rounded up), 0 if it is not */
int auth_lock_remaining_s(auth_lock_t *l, const uint8_t key[16], int64_t now);
void auth_lock_fail(auth_lock_t *l, const uint8_t key[16], int64_t now);
void auth_lock_ok(auth_lock_t *l, const uint8_t key[16], int64_t now);
