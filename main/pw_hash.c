/* SPDX-License-Identifier: GPL-3.0-only */
#include "pw_hash.h"

#include <string.h>
#include "mbedtls/md.h"

#define BLOCK 64   // SHA-256 block size

void pw_hash_wipe(void *p, size_t n)
{
    volatile unsigned char *v = (volatile unsigned char *)p;
    while (n--) *v++ = 0;
}

bool pw_hash_equal(const void *a, const void *b, size_t n)
{
    const unsigned char *x = a, *y = b;
    unsigned char d = 0;
    for (size_t i = 0; i < n; i++) d |= x[i] ^ y[i];
    return d == 0;
}

int pw_hash_sha256(const void *data, size_t len, uint8_t out[PW_HASH_BYTES])
{
    const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    return info && mbedtls_md(info, data, len, out) == 0 ? 0 : -1;
}

/* An HMAC key schedule: the hash states after the inner and the outer padded key. Each HMAC then costs two
 * compressions instead of four (the padded key blocks are hashed once per password, not per iteration). */
typedef struct {
    mbedtls_md_context_t inner, outer, work;
} hmac_t;

static int hmac_setup(hmac_t *h, const void *key, size_t key_len)
{
    const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    uint8_t k[BLOCK] = {0}, pad[BLOCK];
    int ret = -1;
    mbedtls_md_init(&h->inner);
    mbedtls_md_init(&h->outer);
    mbedtls_md_init(&h->work);
    if (!info || mbedtls_md_setup(&h->inner, info, 0) || mbedtls_md_setup(&h->outer, info, 0) ||
        mbedtls_md_setup(&h->work, info, 0)) {
        goto done;
    }
    if (key_len > BLOCK) {
        if (mbedtls_md(info, key, key_len, k)) goto done;
    } else if (key_len) {
        memcpy(k, key, key_len);
    }
    for (int i = 0; i < BLOCK; i++) pad[i] = k[i] ^ 0x36;
    if (mbedtls_md_starts(&h->inner) || mbedtls_md_update(&h->inner, pad, BLOCK)) goto done;
    for (int i = 0; i < BLOCK; i++) pad[i] = k[i] ^ 0x5c;
    if (mbedtls_md_starts(&h->outer) || mbedtls_md_update(&h->outer, pad, BLOCK)) goto done;
    ret = 0;
done:
    pw_hash_wipe(k, sizeof(k));
    pw_hash_wipe(pad, sizeof(pad));
    return ret;
}

/* out = HMAC(key, a || b) */
static int hmac(hmac_t *h, const uint8_t *a, size_t a_len, const uint8_t *b, size_t b_len, uint8_t out[PW_HASH_BYTES])
{
    uint8_t inner[PW_HASH_BYTES];
    int ret = mbedtls_md_clone(&h->work, &h->inner) || mbedtls_md_update(&h->work, a, a_len) ||
              (b_len && mbedtls_md_update(&h->work, b, b_len)) || mbedtls_md_finish(&h->work, inner) ||
              mbedtls_md_clone(&h->work, &h->outer) || mbedtls_md_update(&h->work, inner, sizeof(inner)) ||
              mbedtls_md_finish(&h->work, out);
    pw_hash_wipe(inner, sizeof(inner));
    return ret ? -1 : 0;
}

static void hmac_free(hmac_t *h)
{
    mbedtls_md_free(&h->inner);
    mbedtls_md_free(&h->outer);
    mbedtls_md_free(&h->work);
}

int pw_hash_pbkdf2(const void *pass, size_t pass_len, const uint8_t *salt, size_t salt_len,
                   uint32_t iterations, uint8_t *out, size_t out_len)
{
    if ((!pass && pass_len) || (!salt && salt_len) || !out || !out_len || !iterations) return -1;
    uint8_t *const start = out;
    const size_t total = out_len;
    hmac_t h;
    int ret = hmac_setup(&h, pass, pass_len);
    uint8_t u[PW_HASH_BYTES], t[PW_HASH_BYTES];
    for (uint32_t block = 1; ret == 0 && out_len; block++) {
        const uint8_t be[4] = {(uint8_t)(block >> 24), (uint8_t)(block >> 16), (uint8_t)(block >> 8), (uint8_t)block};
        ret = hmac(&h, salt, salt_len, be, sizeof(be), u);
        memcpy(t, u, sizeof(t));
        for (uint32_t i = 1; ret == 0 && i < iterations; i++) {
            ret = hmac(&h, u, sizeof(u), NULL, 0, u);
            for (int j = 0; j < PW_HASH_BYTES; j++) t[j] ^= u[j];
        }
        const size_t n = out_len < sizeof(t) ? out_len : sizeof(t);
        memcpy(out, t, n);
        out += n;
        out_len -= n;
    }
    hmac_free(&h);
    pw_hash_wipe(u, sizeof(u));
    pw_hash_wipe(t, sizeof(t));
    if (ret) pw_hash_wipe(start, total);
    return ret ? -1 : 0;
}
