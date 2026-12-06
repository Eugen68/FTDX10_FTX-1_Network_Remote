/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * Password and token hashing for the user accounts: PBKDF2-HMAC-SHA256 (RFC 8018) over mbedtls' SHA-256,
 * SHA-256 of an API token, and a constant-time compare. No I/O here (test/host_users).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define PW_HASH_BYTES       32      // SHA-256 output, also the stored password hash length
#define PW_HASH_SALT_BYTES  16
/* About 0.3 s on the ESP32-S3 at 240 MHz (logged at each login). Stored per user, so it can be raised later. */
#define PW_HASH_ITERATIONS  10000

/** PBKDF2-HMAC-SHA256. Returns 0, or -1 on bad arguments or a hash error (out is then zeroed). */
int pw_hash_pbkdf2(const void *pass, size_t pass_len, const uint8_t *salt, size_t salt_len,
                   uint32_t iterations, uint8_t *out, size_t out_len);

/** SHA-256 of data. Returns 0 or -1. */
int pw_hash_sha256(const void *data, size_t len, uint8_t out[PW_HASH_BYTES]);

/** Compare n bytes in a time that does not depend on where they differ */
bool pw_hash_equal(const void *a, const void *b, size_t n);

/** Zero memory the compiler may not optimise away */
void pw_hash_wipe(void *p, size_t n);
