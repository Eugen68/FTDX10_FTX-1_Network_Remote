/* SPDX-License-Identifier: GPL-3.0-only */
#include "auth_session.h"

#include <string.h>

static const char B64URL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

_Static_assert((AUTH_SESSION_ID_BYTES * 4 + 2) / 3 == AUTH_SESSION_COOKIE_LEN, "cookie length");

void auth_b64url(const uint8_t *in, size_t n, char *out)
{
    size_t o = 0;
    for (size_t i = 0; i < n; i += 3) {
        const uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < n ? (uint32_t)in[i + 1] << 8 : 0) |
                           (i + 2 < n ? in[i + 2] : 0);
        out[o++] = B64URL[v >> 18 & 63];
        out[o++] = B64URL[v >> 12 & 63];
        if (i + 1 < n) out[o++] = B64URL[v >> 6 & 63];
        if (i + 2 < n) out[o++] = B64URL[v & 63];
    }
    out[o] = '\0';
}

static int b64_value(char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

bool auth_b64url_decode(const char *in, uint8_t *out, size_t n)
{
    const size_t chars = (n * 4 + 2) / 3;
    if (strnlen(in, chars + 1) != chars) return false;
    uint32_t acc = 0;
    int bits = 0;
    size_t o = 0;
    for (size_t i = 0; i < chars; i++) {
        const int v = b64_value(in[i]);
        if (v < 0) return false;
        acc = acc << 6 | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (o < n) out[o++] = (uint8_t)(acc >> bits);
        }
    }
    // The bits left over must be zero, so each id has exactly one text
    return o == n && (acc & ((1u << bits) - 1)) == 0;
}

static bool equal(const uint8_t *a, const uint8_t *b, size_t n)
{
    uint8_t d = 0;
    for (size_t i = 0; i < n; i++) d |= a[i] ^ b[i];
    return d == 0;
}

static bool expired(const auth_session_t *s, int64_t now)
{
    return now - s->last_us > AUTH_SESSION_IDLE_US || now - s->created_us > AUTH_SESSION_MAX_US || now < s->created_us;
}

static void drop(auth_session_t *s)
{
    memset(s, 0, sizeof(*s));
}

auth_session_t *auth_session_create(auth_sessions_t *t, auth_random_fn rnd, uint32_t user_id, uint32_t user_gen,
                                    int64_t now, char cookie[AUTH_SESSION_COOKIE_LEN + 1])
{
    auth_session_t *slot = NULL;
    for (int i = 0; i < AUTH_SESSION_MAX; i++) {
        if (t->s[i].used && expired(&t->s[i], now)) drop(&t->s[i]);
        if (!t->s[i].used && !slot) slot = &t->s[i];
    }
    if (!slot) {
        slot = &t->s[0];
        for (int i = 1; i < AUTH_SESSION_MAX; i++) {
            if (t->s[i].last_us < slot->last_us) slot = &t->s[i];
        }
    }
    drop(slot);
    slot->used = true;
    rnd(slot->id, sizeof(slot->id));
    slot->user_id = user_id;
    slot->user_gen = user_gen;
    slot->created_us = slot->last_us = now;
    auth_b64url(slot->id, sizeof(slot->id), cookie);
    return slot;
}

auth_session_t *auth_session_find(auth_sessions_t *t, const char *cookie, int64_t now)
{
    uint8_t id[AUTH_SESSION_ID_BYTES];
    if (!cookie || !auth_b64url_decode(cookie, id, sizeof(id))) return NULL;
    auth_session_t *found = NULL;
    // Every slot is compared, so the time taken does not tell which one matched
    for (int i = 0; i < AUTH_SESSION_MAX; i++) {
        auth_session_t *s = &t->s[i];
        if (!s->used) continue;
        if (expired(s, now)) {
            drop(s);
            continue;
        }
        if (equal(s->id, id, sizeof(id))) found = s;
    }
    if (found) found->last_us = now;
    memset(id, 0, sizeof(id));
    return found;
}

bool auth_session_remove(auth_sessions_t *t, const char *cookie)
{
    uint8_t id[AUTH_SESSION_ID_BYTES];
    if (!cookie || !auth_b64url_decode(cookie, id, sizeof(id))) return false;
    bool removed = false;
    for (int i = 0; i < AUTH_SESSION_MAX; i++) {
        if (t->s[i].used && equal(t->s[i].id, id, sizeof(id))) {
            drop(&t->s[i]);
            removed = true;
        }
    }
    return removed;
}

int auth_session_drop_user(auth_sessions_t *t, uint32_t user_id)
{
    int n = 0;
    for (int i = 0; i < AUTH_SESSION_MAX; i++) {
        if (t->s[i].used && t->s[i].user_id == user_id) {
            drop(&t->s[i]);
            n++;
        }
    }
    return n;
}

int auth_session_count(auth_sessions_t *t, int64_t now)
{
    int n = 0;
    for (int i = 0; i < AUTH_SESSION_MAX; i++) {
        if (t->s[i].used && expired(&t->s[i], now)) drop(&t->s[i]);
        n += t->s[i].used;
    }
    return n;
}

/* ---- Lock-out ---------------------------------------------------------------------------------------------- */

void auth_lock_init(auth_lock_t *l, uint8_t after_fails, int64_t lock_us, int64_t forget_us)
{
    memset(l, 0, sizeof(*l));
    l->after_fails = after_fails;
    l->lock_us = lock_us;
    l->forget_us = forget_us;
}

static auth_lock_entry_t *find_lock(auth_lock_t *l, const uint8_t key[16], int64_t now)
{
    for (int i = 0; i < AUTH_LOCK_SLOTS; i++) {
        auth_lock_entry_t *e = &l->e[i];
        if (!e->used) continue;
        if (now >= e->locked_until_us && now - e->last_us > l->forget_us) {
            e->used = false;   // quiet for long enough: forget it
            continue;
        }
        if (memcmp(e->key, key, 16) == 0) return e;
    }
    return NULL;
}

int auth_lock_remaining_s(auth_lock_t *l, const uint8_t key[16], int64_t now)
{
    const auth_lock_entry_t *e = find_lock(l, key, now);
    if (!e || now >= e->locked_until_us) return 0;
    return (int)((e->locked_until_us - now + 999999) / 1000000);
}

void auth_lock_fail(auth_lock_t *l, const uint8_t key[16], int64_t now)
{
    auth_lock_entry_t *e = find_lock(l, key, now);
    if (!e) {
        // A free slot; otherwise the quietest entry that is not locked, otherwise the quietest of all
        for (int i = 0; i < AUTH_LOCK_SLOTS && !e; i++) {
            if (!l->e[i].used) e = &l->e[i];
        }
        for (int i = 0; i < AUTH_LOCK_SLOTS && !e; i++) {
            auth_lock_entry_t *c = &l->e[i];
            if (now >= c->locked_until_us && (!e || c->last_us < e->last_us)) e = c;
        }
        if (!e) {
            e = &l->e[0];
            for (int i = 1; i < AUTH_LOCK_SLOTS; i++) {
                if (l->e[i].last_us < e->last_us) e = &l->e[i];
            }
        }
        memset(e, 0, sizeof(*e));
        e->used = true;
        memcpy(e->key, key, 16);
    }
    if (e->fails < UINT8_MAX) e->fails++;
    e->last_us = now;
    // After the first lock-out every further failure locks again: one guess per lock period
    if (e->fails >= l->after_fails) e->locked_until_us = now + l->lock_us;
}

void auth_lock_ok(auth_lock_t *l, const uint8_t key[16], int64_t now)
{
    auth_lock_entry_t *e = find_lock(l, key, now);
    if (e) e->used = false;
}
