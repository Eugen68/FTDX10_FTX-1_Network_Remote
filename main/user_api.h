/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The request bodies of POST /login and POST /users: one flat JSON object of known keys. Strings may carry the
 * JSON escapes (a password may hold '"' or '\'), only ASCII. No I/O here (test/host_users).
 *
 *   POST /login  {"user":"name","pass":"..."}            log in
 *                {"user":"name","pass":"...","setup":true} create the first admin (only while there is no user)
 *   POST /users  {"op":"add","name":"x","pass":"...","role":"operator","tx":false}
 *                {"op":"edit","id":3,"role":"listener","tx":false,"pass":"..."}   (role / tx / pass optional)
 *                {"op":"delete","id":3}   {"op":"token","id":3}   {"op":"untoken","id":3}
 *                {"op":"password","old":"...","pass":"..."}   the logged-in user's own password
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "user_db.h"

#define USER_API_BODY_MAX 512   // largest accepted body, including the NUL

typedef struct {
    char op[12];
    char name[USER_NAME_MAX + 1];
    char pass[USER_PASS_MAX + 1];
    char old[USER_PASS_MAX + 1];
    char role[12];
    uint32_t id;
    bool tx, setup;
    bool has_op, has_name, has_pass, has_old, has_role, has_id, has_tx, has_setup;
} user_api_req_t;

/** Parse a body. False, with why set, on anything malformed, unknown, repeated or too long. */
bool user_api_parse(const char *json, user_api_req_t *out, char *why, size_t why_size);
