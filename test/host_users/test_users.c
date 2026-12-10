/* SPDX-License-Identifier: GPL-3.0-only */
/* User accounts: password hashing (PBKDF2 against RFC 7914 / Python hashlib vectors), the user table and its
 * rules (last admin, tokens), the request parser, login sessions, the lock-out and the CIDR lists. */
#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "auth_session.h"
#include "net_acl.h"
#include "pw_hash.h"
#include "user_api.h"
#include "user_db.h"
#include "mbedtls/md.h"

static int failures;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #c); failures++; } } while (0)

static void hex(const uint8_t *p, size_t n, char *out)
{
    for (size_t i = 0; i < n; i++) sprintf(out + 2 * i, "%02x", p[i]);
}

static uint32_t rnd_state = 1;
static void rnd(void *buf, size_t n)
{
    uint8_t *b = buf;
    for (size_t i = 0; i < n; i++) {
        rnd_state = rnd_state * 1103515245u + 12345u;
        b[i] = (uint8_t)(rnd_state >> 16);
    }
}

static void test_hash(void)
{
    uint8_t out[64];
    char text[129];
    CHECK(pw_hash_pbkdf2("passwd", 6, (const uint8_t *)"salt", 4, 1, out, 64) == 0);
    hex(out, 64, text);
    CHECK(!strcmp(text, "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc"
                        "49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783"));
    CHECK(pw_hash_pbkdf2("Password", 8, (const uint8_t *)"NaCl", 4, 80000, out, 64) == 0);
    hex(out, 64, text);
    CHECK(!strcmp(text, "4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56"
                        "a1d425a1225833549adb841b51c9b3176a272bdebba1d078478f62b397f33c8d"));
    uint8_t salt[16];
    for (int i = 0; i < 16; i++) salt[i] = (uint8_t)i;
    md_shim_finishes = 0;
    CHECK(pw_hash_pbkdf2("secret1", 7, salt, 16, PW_HASH_ITERATIONS, out, 32) == 0);
    hex(out, 32, text);
    CHECK(!strcmp(text, "d132b1815f30926eb9675bee21dcdb14acccf5ae690c511d456fe0704b1cdd9b"));
    // Two hash finishes per HMAC, the padded key blocks hashed once: the cost the board pays per login
    CHECK(md_shim_finishes == 2u * PW_HASH_ITERATIONS);
    // A key longer than a block is hashed first
    char longkey[101];
    memset(longkey, 'k', 100);
    CHECK(pw_hash_pbkdf2(longkey, 100, (const uint8_t *)"salt", 4, 3, out, 32) == 0);
    hex(out, 32, text);
    CHECK(!strcmp(text, "219c68bb88f1010f4a763b7c8fd58639c2280baf6820814c6d404891fcd85c3d"));
    CHECK(pw_hash_sha256("abc", 3, out) == 0);
    hex(out, 32, text);
    CHECK(!strcmp(text, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    CHECK(pw_hash_pbkdf2("x", 1, salt, 16, 0, out, 32) == -1);
    CHECK(pw_hash_equal("abcd", "abcd", 4) && !pw_hash_equal("abcd", "abce", 4));
}

static void test_db(void)
{
    static user_db_t db;
    user_db_init(&db);
    int s = -1;
    CHECK(user_db_count(&db) == 0);
    CHECK(user_db_add(&db, rnd, "", "secret1", USER_ROLE_ADMIN, true, &s) == USER_ERR_NAME);
    CHECK(user_db_add(&db, rnd, "bad name", "secret1", USER_ROLE_ADMIN, true, &s) == USER_ERR_NAME);
    CHECK(user_db_add(&db, rnd, "a:b", "secret1", USER_ROLE_ADMIN, true, &s) == USER_ERR_NAME);
    CHECK(user_db_add(&db, rnd, "admin", "short", USER_ROLE_ADMIN, true, &s) == USER_ERR_PASS);
    CHECK(user_db_add(&db, rnd, "admin", "secret1", USER_ROLE_NONE, true, &s) == USER_ERR_ROLE);
    CHECK(user_db_add(&db, rnd, "admin", "secret1", USER_ROLE_ADMIN, true, &s) == USER_OK && s == 0);
    const uint32_t admin_id = db.u[0].id;
    CHECK(user_db_add(&db, rnd, "ADMIN", "secret2", USER_ROLE_LISTENER, false, &s) == USER_ERR_EXISTS);
    CHECK(user_db_add(&db, rnd, "yo9va", "listen1", USER_ROLE_LISTENER, false, &s) == USER_OK && s == 1);
    const uint32_t yo_id = db.u[1].id;
    CHECK(admin_id != yo_id);

    // Logins: right, wrong, unknown name, case-insensitive name
    CHECK(user_db_verify(&db, "admin", "secret1") == 0);
    CHECK(user_db_verify(&db, "Admin", "secret1") == 0);
    CHECK(user_db_verify(&db, "admin", "secret2") == -1);
    CHECK(user_db_verify(&db, "nobody", "secret1") == -1);
    CHECK(user_db_verify(&db, "yo9va", "listen1") == 1);
    // Same password, different salt: different hashes
    CHECK(user_db_add(&db, rnd, "op", "secret1", USER_ROLE_OPERATOR, true, &s) == USER_OK && s == 2);
    CHECK(memcmp(db.u[0].hash, db.u[2].hash, PW_HASH_BYTES) != 0);

    // The last admin can be neither demoted nor deleted
    CHECK(user_db_set_role(&db, 0, USER_ROLE_OPERATOR, true) == USER_ERR_LAST_ADMIN);
    CHECK(user_db_delete(&db, 0) == USER_ERR_LAST_ADMIN);
    CHECK(user_db_set_role(&db, 2, USER_ROLE_ADMIN, true) == USER_OK);
    CHECK(user_db_admins(&db) == 2);
    const uint32_t gen = db.u[0].gen;
    CHECK(user_db_set_role(&db, 0, USER_ROLE_OPERATOR, false) == USER_OK && db.u[0].gen == gen + 1);
    CHECK(user_db_set_role(&db, 0, USER_ROLE_OPERATOR, false) == USER_OK && db.u[0].gen == gen + 1);   // no change
    CHECK(user_db_delete(&db, 2) == USER_ERR_LAST_ADMIN);
    CHECK(user_db_set_role(&db, 0, USER_ROLE_ADMIN, true) == USER_OK);
    CHECK(user_db_delete(&db, 2) == USER_OK && user_db_count(&db) == 2);
    CHECK(user_db_set_role(&db, 7, USER_ROLE_ADMIN, true) == USER_ERR_NOT_FOUND);

    // Password change: old one refused, generation raised
    const uint32_t g1 = db.u[1].gen;
    CHECK(user_db_set_pass(&db, rnd, 1, "x") == USER_ERR_PASS);
    CHECK(user_db_set_pass(&db, rnd, 1, "listen2") == USER_OK && db.u[1].gen == g1 + 1);
    CHECK(user_db_verify(&db, "yo9va", "listen1") == -1 && user_db_verify(&db, "yo9va", "listen2") == 1);

    // Tokens: shown once, kept as a hash, replaced, cleared
    char tok[USER_TOKEN_LEN + 1], tok2[USER_TOKEN_LEN + 1];
    CHECK(user_db_token_lookup(&db, "") == -1);
    CHECK(user_db_new_token(&db, rnd, 1, tok) == USER_OK && strlen(tok) == USER_TOKEN_LEN);
    bool stored = false;   // the token text itself is nowhere in the table
    for (size_t i = 0; i + USER_TOKEN_LEN <= sizeof(db); i++) stored |= !memcmp((const char *)&db + i, tok, USER_TOKEN_LEN);
    CHECK(!stored);
    CHECK(user_db_token_lookup(&db, tok) == 1);
    CHECK(user_db_new_token(&db, rnd, 1, tok2) == USER_OK && strcmp(tok, tok2) != 0);
    CHECK(user_db_token_lookup(&db, tok) == -1 && user_db_token_lookup(&db, tok2) == 1);
    tok2[5] ^= 1;
    CHECK(user_db_token_lookup(&db, tok2) == -1);
    tok2[5] ^= 1;
    CHECK(user_db_clear_token(&db, 1) == USER_OK && user_db_token_lookup(&db, tok2) == -1);

    // Full table; an id is never reused
    for (int i = user_db_count(&db); i < USER_DB_MAX; i++) {
        char name[16];
        snprintf(name, sizeof(name), "u%d", i);
        CHECK(user_db_add(&db, rnd, name, "secret9", USER_ROLE_LISTENER, false, &s) == USER_OK);
    }
    CHECK(user_db_add(&db, rnd, "more", "secret9", USER_ROLE_LISTENER, false, &s) == USER_ERR_FULL);
    CHECK(user_db_delete(&db, 1) == USER_OK);
    CHECK(user_db_add(&db, rnd, "yo9va", "listen3", USER_ROLE_LISTENER, false, &s) == USER_OK && s == 1);
    CHECK(db.u[1].id != yo_id && user_db_find_id(&db, yo_id) == -1);

    // A table read back from flash is checked
    static user_db_t copy;
    copy = db;
    CHECK(user_db_check(&copy) && user_db_count(&copy) == USER_DB_MAX);
    copy.u[3].role = 9;
    CHECK(!user_db_check(&copy) && user_db_count(&copy) == 0);
    copy = db;
    memcpy(copy.u[4].name, copy.u[5].name, sizeof(copy.u[4].name));   // duplicate name
    CHECK(!user_db_check(&copy));
    copy = db;
    copy.version = 99;
    CHECK(!user_db_check(&copy));

    CHECK(user_role_parse("operator") == USER_ROLE_OPERATOR && user_role_parse("root") == USER_ROLE_NONE);
    CHECK(!strcmp(user_role_name(USER_ROLE_ADMIN), "admin"));
}

static void test_api(void)
{
    user_api_req_t r;
    char why[64];
    CHECK(user_api_parse("{\"user\":\"admin\",\"pass\":\"se\\\"c\\\\r\\u0041t\"}", &r, why, sizeof(why)));
    CHECK(r.has_name && !strcmp(r.name, "admin") && r.has_pass && !strcmp(r.pass, "se\"c\\rAt") && !r.has_setup);
    CHECK(user_api_parse(" { \"op\" : \"edit\" , \"id\" : 3, \"role\":\"listener\", \"tx\": false } ", &r, why, sizeof(why)));
    CHECK(!strcmp(r.op, "edit") && r.id == 3 && r.has_tx && !r.tx && !strcmp(r.role, "listener") && !r.has_pass);
    CHECK(user_api_parse("{}", &r, why, sizeof(why)) && !r.has_op);
    CHECK(!user_api_parse("{\"op\":\"x\",\"op\":\"y\"}", &r, why, sizeof(why)) && strstr(why, "Repeated"));
    CHECK(!user_api_parse("{\"evil\":1}", &r, why, sizeof(why)) && strstr(why, "Unknown"));
    CHECK(!user_api_parse("{\"id\":0}", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"id\":-1}", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"id\":1234567890}", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"pass\":\"\\u00e9\"}", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"pass\":\"a\nb\"}", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"pass\":\"abc", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"tx\":true} x", &r, why, sizeof(why)));
    CHECK(!user_api_parse("{\"tx\":true,}", &r, why, sizeof(why)));
    char longname[64];
    snprintf(longname, sizeof(longname), "{\"name\":\"%s\"}", "abcdefghijklmnopqrstuvwxyz");
    CHECK(!user_api_parse(longname, &r, why, sizeof(why)));
    char big[USER_API_BODY_MAX + 8];
    memset(big, ' ', sizeof(big));
    big[0] = '{';
    big[sizeof(big) - 2] = '}';
    big[sizeof(big) - 1] = '\0';
    CHECK(!user_api_parse(big, &r, why, sizeof(why)));
}

static void test_sessions(void)
{
    static auth_sessions_t t;
    memset(&t, 0, sizeof(t));
    char c1[AUTH_SESSION_COOKIE_LEN + 1], c2[AUTH_SESSION_COOKIE_LEN + 1];
    int64_t now = 1000000;
    auth_session_create(&t, rnd, 7, 1, now, c1);
    auth_session_create(&t, rnd, 8, 1, now, c2);
    CHECK(strlen(c1) == AUTH_SESSION_COOKIE_LEN && strcmp(c1, c2) != 0);
    auth_session_t *s = auth_session_find(&t, c1, now + 1);
    CHECK(s && s->user_id == 7 && s->user_gen == 1);
    CHECK(auth_session_find(&t, "garbage", now) == NULL);
    CHECK(auth_session_find(&t, "", now) == NULL);
    char bad[AUTH_SESSION_COOKIE_LEN + 1];
    strcpy(bad, c1);
    bad[0] = bad[0] == 'A' ? 'B' : 'A';
    CHECK(auth_session_find(&t, bad, now) == NULL);
    // Idle timeout, kept alive by requests
    now += AUTH_SESSION_IDLE_US - 1000;
    CHECK(auth_session_find(&t, c1, now) != NULL);
    now += AUTH_SESSION_IDLE_US - 1000;
    CHECK(auth_session_find(&t, c1, now) != NULL);
    CHECK(auth_session_find(&t, c2, now) == NULL);   // c2 stayed idle
    CHECK(auth_session_count(&t, now) == 1);
    // Absolute lifetime
    for (int64_t step = 0; step < AUTH_SESSION_MAX_US; step += AUTH_SESSION_IDLE_US / 2) {
        now += AUTH_SESSION_IDLE_US / 2;
        auth_session_find(&t, c1, now);
    }
    CHECK(auth_session_find(&t, c1, now) == NULL);
    // Logout and drop by user
    auth_session_create(&t, rnd, 7, 2, now, c1);
    auth_session_create(&t, rnd, 7, 2, now, c2);
    CHECK(auth_session_remove(&t, c1) && !auth_session_remove(&t, c1));
    CHECK(auth_session_find(&t, c1, now) == NULL && auth_session_find(&t, c2, now) != NULL);
    CHECK(auth_session_drop_user(&t, 7) == 1 && auth_session_find(&t, c2, now) == NULL);
    // A full table drops the least recently used session
    char first[AUTH_SESSION_COOKIE_LEN + 1], c[AUTH_SESSION_COOKIE_LEN + 1];
    auth_session_create(&t, rnd, 1, 1, now, first);
    for (int i = 1; i < AUTH_SESSION_MAX; i++) auth_session_create(&t, rnd, 2, 1, now + i, c);
    CHECK(auth_session_count(&t, now + 100) == AUTH_SESSION_MAX);
    auth_session_find(&t, first, now + 200);          // first is now the most recent
    auth_session_create(&t, rnd, 3, 1, now + 300, c);
    CHECK(auth_session_find(&t, first, now + 400) != NULL && auth_session_count(&t, now + 400) == AUTH_SESSION_MAX);

    // base64url round trip, one text per value
    uint8_t raw[5] = {0xfb, 0xff, 0x00, 0x10, 0x83}, back[5];
    char text[16];
    auth_b64url(raw, 5, text);
    CHECK(!strcmp(text, "-_8AEIM"));
    CHECK(auth_b64url_decode(text, back, 5) && !memcmp(raw, back, 5));
    CHECK(!auth_b64url_decode("-_8AEIN", back, 5));   // leftover bits set
}

static void test_lock(void)
{
    auth_lock_t l;
    auth_lock_init(&l, 5, 30LL * 1000000, 600LL * 1000000);
    uint8_t a[16] = {192, 168, 1, 10}, b[16] = {192, 168, 1, 11};
    int64_t now = 5000000;
    for (int i = 0; i < 4; i++) auth_lock_fail(&l, a, now + i);
    CHECK(auth_lock_remaining_s(&l, a, now + 10) == 0);
    auth_lock_fail(&l, a, now + 10);
    CHECK(auth_lock_remaining_s(&l, a, now + 10) == 30);
    CHECK(auth_lock_remaining_s(&l, b, now + 10) == 0);       // per address
    CHECK(auth_lock_remaining_s(&l, a, now + 10 + 29500000) == 1);
    CHECK(auth_lock_remaining_s(&l, a, now + 10 + 30000000) == 0);
    // After the lock-out one more failure locks again
    auth_lock_fail(&l, a, now + 31000000);
    CHECK(auth_lock_remaining_s(&l, a, now + 31000000) == 30);
    // A success clears the address
    auth_lock_ok(&l, a, now + 62000000);
    auth_lock_fail(&l, a, now + 62000001);
    CHECK(auth_lock_remaining_s(&l, a, now + 62000001) == 0);
    // Many addresses: a locked one is not evicted by newcomers
    auth_lock_init(&l, 5, 30LL * 1000000, 600LL * 1000000);
    for (int i = 0; i < 5; i++) auth_lock_fail(&l, a, now);
    for (int k = 0; k < 40; k++) {
        uint8_t x[16] = {10, 0, 0, (uint8_t)k};
        auth_lock_fail(&l, x, now + 1 + k);
    }
    CHECK(auth_lock_remaining_s(&l, a, now + 100) == 30);
}

static uint32_t ip(unsigned a, unsigned b, unsigned c, unsigned d)
{
    return a << 24 | b << 16 | c << 8 | d;
}

static void test_acl(void)
{
    net_acl_t acl;
    char text[NET_ACL_TEXT_MAX + 1];
    CHECK(net_acl_parse("", &acl) && acl.count == 0 && net_acl_allows(&acl, ip(8, 8, 8, 8)));
    CHECK(net_acl_parse("192.168.1.0/24, 10.8.0.0/16 ,192.168.178.20", &acl) && acl.count == 3);
    CHECK(net_acl_allows(&acl, ip(192, 168, 1, 0)) && net_acl_allows(&acl, ip(192, 168, 1, 255)));
    CHECK(!net_acl_allows(&acl, ip(192, 168, 2, 1)));
    CHECK(net_acl_allows(&acl, ip(10, 8, 200, 3)) && !net_acl_allows(&acl, ip(10, 9, 0, 1)));
    CHECK(net_acl_allows(&acl, ip(192, 168, 178, 20)) && !net_acl_allows(&acl, ip(192, 168, 178, 21)));
    CHECK(net_acl_format(&acl, text, sizeof(text)) > 0 && !strcmp(text, "192.168.1.0/24,10.8.0.0/16,192.168.178.20"));
    CHECK(net_acl_parse("0.0.0.0/0", &acl) && net_acl_allows(&acl, ip(1, 2, 3, 4)));
    CHECK(net_acl_format(&acl, text, sizeof(text)) > 0 && !strcmp(text, "0.0.0.0/0"));
    CHECK(net_acl_parse("10.0.0.1/32", &acl) && net_acl_allows(&acl, ip(10, 0, 0, 1)) && !net_acl_allows(&acl, ip(10, 0, 0, 2)));
    CHECK(net_acl_parse("172.16.0.0/12", &acl) && net_acl_allows(&acl, ip(172, 31, 255, 255)) && !net_acl_allows(&acl, ip(172, 32, 0, 0)));
    // Malformed: refused, and the result is the empty list (not a half-parsed one)
    const char *bad[] = {"192.168.1.5/24", "192.168.1", "192.168.1.256", "1.2.3.4/33", "1.2.3.4/", "a.b.c.d",
                         "1.2.3.4x", "1.2.3.4/24/1", "01234.1.1.1", "1..2.3", "1.2.3.4,1.2.3.4,1.2.3.4,1.2.3.4,1.2.3.4,1.2.3.4,1.2.3.4"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        acl.count = 3;
        CHECK(!net_acl_parse(bad[i], &acl) && acl.count == 0);
    }
    char too_long[NET_ACL_TEXT_MAX + 4];
    memset(too_long, ' ', sizeof(too_long));
    too_long[sizeof(too_long) - 1] = '\0';
    CHECK(!net_acl_parse(too_long, &acl));
    CHECK(net_acl_allows(NULL, ip(1, 1, 1, 1)));
}

int main(void)
{
    test_hash();
    test_db();
    test_api();
    test_sessions();
    test_lock();
    test_acl();
    if (failures) {
        fprintf(stderr, "%d check(s) failed\n", failures);
        return 1;
    }
    puts("host_users: all checks passed");
    return 0;
}
