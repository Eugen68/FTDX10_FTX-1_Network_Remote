/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The user accounts: up to USER_DB_MAX users, each with a role (listener, operator, admin), a TX flag, a salted
 * PBKDF2-SHA256 password hash and an optional API token kept only as its SHA-256. The table is plain data, saved
 * as one NVS blob by user_store.c. No I/O and no locking here (test/host_users).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "pw_hash.h"

#define USER_DB_MAX        8
#define USER_DB_VERSION    1
#define USER_NAME_MAX      24       // characters, without the NUL
#define USER_PASS_MIN      6        // as the web password before (owner's choice: LAN / VPN only, lock-out)
#define USER_PASS_MAX      64
#define USER_TOKEN_BYTES   32
#define USER_TOKEN_LEN     43       // base64url text of the token

typedef enum {
    USER_ROLE_NONE = 0,
    USER_ROLE_LISTENER = 1,   // receive audio, status, scope
    USER_ROLE_OPERATOR = 2,   // and CAT control (frequency, mode, filters ...)
    USER_ROLE_ADMIN = 3,      // and settings, users, OTA, reboot
} user_role_t;

typedef struct {
    uint32_t id;              // 0: free slot. Never reused, so a deleted user's sessions cannot come back
    uint32_t gen;             // raised on every change: sessions opened before it end
    char name[USER_NAME_MAX + 1];
    uint8_t role;             // user_role_t
    uint8_t tx;               // may transmit (PTT, TX audio, FT8, TUNE), still behind the TX password
    uint8_t has_token;
    uint8_t reserved;
    uint32_t iterations;
    uint8_t salt[PW_HASH_SALT_BYTES];
    uint8_t hash[PW_HASH_BYTES];
    uint8_t token_hash[PW_HASH_BYTES];
} user_rec_t;

typedef struct {
    uint32_t version;
    uint32_t next_id;
    user_rec_t u[USER_DB_MAX];
} user_db_t;

typedef enum {
    USER_OK = 0,
    USER_ERR_NAME,            // invalid user name
    USER_ERR_PASS,            // password too short / long / not printable
    USER_ERR_ROLE,
    USER_ERR_EXISTS,
    USER_ERR_FULL,
    USER_ERR_NOT_FOUND,
    USER_ERR_LAST_ADMIN,      // the last admin cannot be deleted or demoted
    USER_ERR_HASH,
    USER_ERR_STORAGE,         // not saved (flash), nothing changed
    USER_ERR_SETUP,           // the first admin exists already
} user_err_t;

typedef void (*user_random_fn)(void *buf, size_t n);

void user_db_init(user_db_t *db);
/** Check a table read from flash. False (and the table emptied) if it is not a valid one. */
bool user_db_check(user_db_t *db);

int user_db_count(const user_db_t *db);
int user_db_admins(const user_db_t *db);
/** Slot of the user with this id / name (names compare case-insensitively), or -1 */
int user_db_find_id(const user_db_t *db, uint32_t id);
int user_db_find_name(const user_db_t *db, const char *name);

/** 1..USER_NAME_MAX of a-z A-Z 0-9 . _ - @ */
bool user_db_name_valid(const char *name);
/** USER_PASS_MIN..USER_PASS_MAX printable ASCII characters */
bool user_db_pass_valid(const char *pass);
const char *user_role_name(uint8_t role);
/** "listener" / "operator" / "admin" to the role, USER_ROLE_NONE if none of those */
user_role_t user_role_parse(const char *name);
const char *user_err_text(user_err_t err);

/** Add a user (password hashed with a new salt). *slot receives its slot. */
user_err_t user_db_add(user_db_t *db, user_random_fn rnd, const char *name, const char *pass, user_role_t role,
                       bool tx, int *slot);
/** Change role and TX flag. The last admin cannot be demoted. */
user_err_t user_db_set_role(user_db_t *db, int slot, user_role_t role, bool tx);
user_err_t user_db_set_pass(user_db_t *db, user_random_fn rnd, int slot, const char *pass);
/** The last admin cannot be deleted. */
user_err_t user_db_delete(user_db_t *db, int slot);
/** A new API token for the user, replacing the old one. token receives USER_TOKEN_LEN characters and a NUL:
 *  it is shown once, only its hash is kept. */
user_err_t user_db_new_token(user_db_t *db, user_random_fn rnd, int slot, char token[USER_TOKEN_LEN + 1]);
user_err_t user_db_clear_token(user_db_t *db, int slot);

/** Check a login: the slot of the user, or -1. An unknown name costs the same hashing time as a wrong password. */
int user_db_verify(const user_db_t *db, const char *name, const char *pass);
/** The slot of the user whose API token this is, or -1 */
int user_db_token_lookup(const user_db_t *db, const char *token);
