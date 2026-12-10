/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The user accounts on the board: the table of user_db.c in PSRAM, saved in NVS (namespace "users"), behind a
 * mutex (the web server and the serial menu both change it). Every change is saved at once; if the save fails the
 * change is undone.
 */

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "user_db.h"

typedef struct {
    uint32_t id;
    uint32_t gen;
    uint8_t role;        // user_role_t
    bool tx;             // the TX flag as stored
    bool has_token;
    char name[USER_NAME_MAX + 1];
} user_info_t;

/** The user may transmit: the TX flag and at least the operator role */
static inline bool user_info_may_tx(const user_info_t *u)
{
    return u->tx && u->role >= USER_ROLE_OPERATOR;
}

/**
 * Load the accounts. On the first start of this firmware on a board that had the single web password, that
 * user and password become the first admin (with the TX flag), and the old password is removed from the settings.
 */
esp_err_t user_store_init(void);

int user_store_count(void);
/** The web page may create the first admin: no account, and none was lost to an unreadable table */
bool user_store_web_setup_allowed(void);
/** Check a login (about 0.3 s of hashing). */
bool user_store_login(const char *name, const char *pass, user_info_t *out);
bool user_store_token(const char *token, user_info_t *out);
/** The current state of the account with this id; false if it is gone */
bool user_store_get(uint32_t id, user_info_t *out);
/** Up to max accounts, in table order. Returns how many. */
int user_store_list(user_info_t *out, int max);

user_err_t user_store_add(const char *name, const char *pass, user_role_t role, bool tx, user_info_t *out);
/** The first admin, only while there is no account at all (web first start, serial menu) */
user_err_t user_store_setup(const char *name, const char *pass, user_info_t *out);
/** Change role / TX flag (role USER_ROLE_NONE keeps the role, tx < 0 keeps the flag) and the password (NULL keeps it) */
user_err_t user_store_edit(uint32_t id, user_role_t role, int tx, const char *pass);
user_err_t user_store_delete(uint32_t id);
user_err_t user_store_new_token(uint32_t id, char token[USER_TOKEN_LEN + 1]);
user_err_t user_store_clear_token(uint32_t id);
/** A user's own password change: the old password must be right */
user_err_t user_store_change_own(uint32_t id, const char *old_pass, const char *new_pass);
/**
 * Recovery from the serial menu: set the password of an admin (name NULL or "": the first admin; a name that is
 * no admin is refused). With no account at all an admin "admin" is created. name_out receives the admin's name.
 */
user_err_t user_store_reset_admin(const char *name, const char *pass, char name_out[USER_NAME_MAX + 1]);
