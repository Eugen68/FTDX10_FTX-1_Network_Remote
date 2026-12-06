/* SPDX-License-Identifier: GPL-3.0-only */
#include "user_db.h"

#include <string.h>
#include <strings.h>
#include "auth_session.h"

void user_db_init(user_db_t *db)
{
    memset(db, 0, sizeof(*db));
    db->version = USER_DB_VERSION;
    db->next_id = 1;
}

bool user_db_check(user_db_t *db)
{
    bool ok = db->version == USER_DB_VERSION && db->next_id != 0;
    for (int i = 0; ok && i < USER_DB_MAX; i++) {
        const user_rec_t *u = &db->u[i];
        if (!u->id) continue;
        ok = memchr(u->name, 0, sizeof(u->name)) && user_db_name_valid(u->name) && u->role >= USER_ROLE_LISTENER &&
             u->role <= USER_ROLE_ADMIN && u->iterations >= 1000 && u->iterations <= 1000000 && u->id < db->next_id;
        for (int j = 0; ok && j < i; j++) {
            ok = db->u[j].id != u->id && (!db->u[j].id || strcasecmp(db->u[j].name, u->name) != 0);
        }
    }
    if (!ok) user_db_init(db);
    return ok;
}

int user_db_count(const user_db_t *db)
{
    int n = 0;
    for (int i = 0; i < USER_DB_MAX; i++) n += db->u[i].id != 0;
    return n;
}

int user_db_admins(const user_db_t *db)
{
    int n = 0;
    for (int i = 0; i < USER_DB_MAX; i++) n += db->u[i].id != 0 && db->u[i].role == USER_ROLE_ADMIN;
    return n;
}

int user_db_find_id(const user_db_t *db, uint32_t id)
{
    for (int i = 0; id && i < USER_DB_MAX; i++) {
        if (db->u[i].id == id) return i;
    }
    return -1;
}

int user_db_find_name(const user_db_t *db, const char *name)
{
    for (int i = 0; name && i < USER_DB_MAX; i++) {
        if (db->u[i].id && strcasecmp(db->u[i].name, name) == 0) return i;
    }
    return -1;
}

bool user_db_name_valid(const char *name)
{
    if (!name) return false;
    const size_t n = strnlen(name, USER_NAME_MAX + 1);
    if (n == 0 || n > USER_NAME_MAX) return false;
    for (size_t i = 0; i < n; i++) {
        const char c = name[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' ||
              c == '-' || c == '@')) {
            return false;
        }
    }
    return true;
}

bool user_db_pass_valid(const char *pass)
{
    if (!pass) return false;
    const size_t n = strnlen(pass, USER_PASS_MAX + 1);
    if (n < USER_PASS_MIN || n > USER_PASS_MAX) return false;
    for (size_t i = 0; i < n; i++) {
        if ((unsigned char)pass[i] < 0x20 || (unsigned char)pass[i] > 0x7e) return false;
    }
    return true;
}

const char *user_role_name(uint8_t role)
{
    switch (role) {
    case USER_ROLE_LISTENER: return "listener";
    case USER_ROLE_OPERATOR: return "operator";
    case USER_ROLE_ADMIN: return "admin";
    default: return "none";
    }
}

user_role_t user_role_parse(const char *name)
{
    for (int r = USER_ROLE_LISTENER; name && r <= USER_ROLE_ADMIN; r++) {
        if (strcmp(name, user_role_name((uint8_t)r)) == 0) return (user_role_t)r;
    }
    return USER_ROLE_NONE;
}

const char *user_err_text(user_err_t err)
{
    switch (err) {
    case USER_OK: return "ok";
    case USER_ERR_NAME: return "User name: 1 to 24 of a-z A-Z 0-9 . _ - @";
    case USER_ERR_PASS: return "Password: 6 to 64 printable characters";
    case USER_ERR_ROLE: return "Role: listener, operator or admin";
    case USER_ERR_EXISTS: return "A user with this name exists";
    case USER_ERR_FULL: return "No room for another user (8 at most)";
    case USER_ERR_NOT_FOUND: return "No such user";
    case USER_ERR_LAST_ADMIN: return "The last admin cannot be deleted or demoted";
    case USER_ERR_STORAGE: return "Not saved (flash error)";
    case USER_ERR_SETUP: return "The admin account exists already: log in";
    default: return "Password hashing failed";
    }
}

static bool slot_ok(const user_db_t *db, int slot)
{
    return slot >= 0 && slot < USER_DB_MAX && db->u[slot].id != 0;
}

static user_err_t hash_into(user_rec_t *u, user_random_fn rnd, const char *pass)
{
    uint8_t salt[PW_HASH_SALT_BYTES], hash[PW_HASH_BYTES];
    rnd(salt, sizeof(salt));
    if (pw_hash_pbkdf2(pass, strlen(pass), salt, sizeof(salt), PW_HASH_ITERATIONS, hash, sizeof(hash))) {
        return USER_ERR_HASH;
    }
    memcpy(u->salt, salt, sizeof(salt));
    memcpy(u->hash, hash, sizeof(hash));
    u->iterations = PW_HASH_ITERATIONS;
    pw_hash_wipe(hash, sizeof(hash));
    return USER_OK;
}

user_err_t user_db_add(user_db_t *db, user_random_fn rnd, const char *name, const char *pass, user_role_t role,
                       bool tx, int *slot)
{
    if (!user_db_name_valid(name)) return USER_ERR_NAME;
    if (!user_db_pass_valid(pass)) return USER_ERR_PASS;
    if (role < USER_ROLE_LISTENER || role > USER_ROLE_ADMIN) return USER_ERR_ROLE;
    if (user_db_find_name(db, name) >= 0) return USER_ERR_EXISTS;
    int free_slot = -1;
    for (int i = 0; i < USER_DB_MAX && free_slot < 0; i++) {
        if (!db->u[i].id) free_slot = i;
    }
    if (free_slot < 0) return USER_ERR_FULL;
    user_rec_t u = {0};
    strncpy(u.name, name, USER_NAME_MAX);
    u.role = (uint8_t)role;
    u.tx = tx;
    const user_err_t err = hash_into(&u, rnd, pass);
    if (err != USER_OK) return err;
    u.id = db->next_id++;
    u.gen = 1;
    db->u[free_slot] = u;
    pw_hash_wipe(&u, sizeof(u));
    if (slot) *slot = free_slot;
    return USER_OK;
}

user_err_t user_db_set_role(user_db_t *db, int slot, user_role_t role, bool tx)
{
    if (!slot_ok(db, slot)) return USER_ERR_NOT_FOUND;
    if (role < USER_ROLE_LISTENER || role > USER_ROLE_ADMIN) return USER_ERR_ROLE;
    user_rec_t *u = &db->u[slot];
    if (u->role == USER_ROLE_ADMIN && role != USER_ROLE_ADMIN && user_db_admins(db) <= 1) return USER_ERR_LAST_ADMIN;
    if (u->role != role || u->tx != tx) {
        u->role = (uint8_t)role;
        u->tx = tx;
        u->gen++;
    }
    return USER_OK;
}

user_err_t user_db_set_pass(user_db_t *db, user_random_fn rnd, int slot, const char *pass)
{
    if (!slot_ok(db, slot)) return USER_ERR_NOT_FOUND;
    if (!user_db_pass_valid(pass)) return USER_ERR_PASS;
    const user_err_t err = hash_into(&db->u[slot], rnd, pass);
    if (err == USER_OK) db->u[slot].gen++;
    return err;
}

user_err_t user_db_delete(user_db_t *db, int slot)
{
    if (!slot_ok(db, slot)) return USER_ERR_NOT_FOUND;
    if (db->u[slot].role == USER_ROLE_ADMIN && user_db_admins(db) <= 1) return USER_ERR_LAST_ADMIN;
    pw_hash_wipe(&db->u[slot], sizeof(db->u[slot]));
    return USER_OK;
}

user_err_t user_db_new_token(user_db_t *db, user_random_fn rnd, int slot, char token[USER_TOKEN_LEN + 1])
{
    if (!slot_ok(db, slot)) return USER_ERR_NOT_FOUND;
    uint8_t raw[USER_TOKEN_BYTES], hash[PW_HASH_BYTES];
    rnd(raw, sizeof(raw));
    auth_b64url(raw, sizeof(raw), token);
    // The hash is of the text the client sends, so a lookup needs no decoding
    const int ret = pw_hash_sha256(token, USER_TOKEN_LEN, hash);
    pw_hash_wipe(raw, sizeof(raw));
    if (ret) {
        pw_hash_wipe(token, USER_TOKEN_LEN + 1);
        return USER_ERR_HASH;
    }
    memcpy(db->u[slot].token_hash, hash, sizeof(hash));
    db->u[slot].has_token = 1;
    return USER_OK;
}

user_err_t user_db_clear_token(user_db_t *db, int slot)
{
    if (!slot_ok(db, slot)) return USER_ERR_NOT_FOUND;
    memset(db->u[slot].token_hash, 0, sizeof(db->u[slot].token_hash));
    db->u[slot].has_token = 0;
    return USER_OK;
}

int user_db_verify(const user_db_t *db, const char *name, const char *pass)
{
    if (!name || !pass || strnlen(pass, USER_PASS_MAX + 1) > USER_PASS_MAX) return -1;
    const int slot = user_db_find_name(db, name);
    static const uint8_t dummy_salt[PW_HASH_SALT_BYTES] = {0};
    const user_rec_t *u = slot >= 0 ? &db->u[slot] : NULL;
    uint8_t hash[PW_HASH_BYTES];
    // An unknown name still costs one full hash, so the time does not tell which names exist
    const int ret = pw_hash_pbkdf2(pass, strlen(pass), u ? u->salt : dummy_salt, PW_HASH_SALT_BYTES,
                                   u ? u->iterations : PW_HASH_ITERATIONS, hash, sizeof(hash));
    const bool ok = ret == 0 && u && pw_hash_equal(hash, u->hash, sizeof(hash));
    pw_hash_wipe(hash, sizeof(hash));
    return ok ? slot : -1;
}

int user_db_token_lookup(const user_db_t *db, const char *token)
{
    if (!token || strnlen(token, USER_TOKEN_LEN + 1) != USER_TOKEN_LEN) return -1;
    uint8_t hash[PW_HASH_BYTES];
    if (pw_hash_sha256(token, USER_TOKEN_LEN, hash)) return -1;
    int found = -1;
    for (int i = 0; i < USER_DB_MAX; i++) {
        const user_rec_t *u = &db->u[i];
        if (u->id && u->has_token && pw_hash_equal(hash, u->token_hash, sizeof(hash))) found = i;
    }
    pw_hash_wipe(hash, sizeof(hash));
    return found;
}
