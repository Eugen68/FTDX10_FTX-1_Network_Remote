/* SPDX-License-Identifier: GPL-3.0-only */
#include "user_api.h"

#include <stdio.h>
#include <string.h>

static void skip(const char **p)
{
    while (**p == ' ' || **p == '\t' || **p == '\r' || **p == '\n') ++*p;
}

static bool take(const char **p, char c)
{
    skip(p);
    if (**p != c) return false;
    ++*p;
    return true;
}

static int hex(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* A JSON string of printable ASCII, escapes decoded (\uXXXX only below 0x80) */
static bool read_string(const char **p, char *out, size_t size)
{
    if (!take(p, '"')) return false;
    size_t n = 0;
    for (;;) {
        unsigned char c = (unsigned char)*(*p)++;
        if (c == '"') break;
        if (c < 0x20 || c > 0x7e) return false;
        if (c == '\\') {
            const char e = *(*p)++;
            switch (e) {
            case '"': case '\\': case '/': c = (unsigned char)e; break;
            case 'u': {
                int v = 0;
                for (int i = 0; i < 4; i++) {
                    const int h = hex(*(*p)++);
                    if (h < 0) return false;
                    v = v << 4 | h;
                }
                if (v < 0x20 || v > 0x7e) return false;
                c = (unsigned char)v;
                break;
            }
            default: return false;
            }
        }
        if (n + 1 >= size) return false;
        out[n++] = (char)c;
    }
    out[n] = '\0';
    return true;
}

static bool read_bool(const char **p, bool *out)
{
    skip(p);
    if (!strncmp(*p, "true", 4)) { *p += 4; *out = true; return true; }
    if (!strncmp(*p, "false", 5)) { *p += 5; *out = false; return true; }
    return false;
}

static bool read_id(const char **p, uint32_t *out)
{
    skip(p);
    uint32_t v = 0;
    int n = 0;
    while (**p >= '0' && **p <= '9') {
        if (++n > 9) return false;
        v = v * 10 + (uint32_t)(*(*p)++ - '0');
    }
    if (n == 0 || v == 0) return false;
    *out = v;
    return true;
}

bool user_api_parse(const char *json, user_api_req_t *out, char *why, size_t why_size)
{
    user_api_req_t r;
    memset(&r, 0, sizeof(r));
    memset(out, 0, sizeof(*out));
    const char *p = json;
    snprintf(why, why_size, "Invalid request");
    if (!json || strnlen(json, USER_API_BODY_MAX) >= USER_API_BODY_MAX || !take(&p, '{')) return false;
    bool ok = true;
    if (!take(&p, '}')) {
        do {
            char key[12];
            if (!read_string(&p, key, sizeof(key)) || !take(&p, ':')) { ok = false; break; }
            bool *seen;
            bool v;
            if (!strcmp(key, "op")) { seen = &r.has_op; v = read_string(&p, r.op, sizeof(r.op)); }
            else if (!strcmp(key, "name") || !strcmp(key, "user")) { seen = &r.has_name; v = read_string(&p, r.name, sizeof(r.name)); }
            else if (!strcmp(key, "pass")) { seen = &r.has_pass; v = read_string(&p, r.pass, sizeof(r.pass)); }
            else if (!strcmp(key, "old")) { seen = &r.has_old; v = read_string(&p, r.old, sizeof(r.old)); }
            else if (!strcmp(key, "role")) { seen = &r.has_role; v = read_string(&p, r.role, sizeof(r.role)); }
            else if (!strcmp(key, "id")) { seen = &r.has_id; v = read_id(&p, &r.id); }
            else if (!strcmp(key, "tx")) { seen = &r.has_tx; v = read_bool(&p, &r.tx); }
            else if (!strcmp(key, "setup")) { seen = &r.has_setup; v = read_bool(&p, &r.setup); }
            else {
                snprintf(why, why_size, "Unknown key: %s", key);
                ok = false;
                break;
            }
            if (*seen) {
                snprintf(why, why_size, "Repeated key: %s", key);
                ok = false;
                break;
            }
            if (!v) {
                snprintf(why, why_size, "Invalid value for %s", key);
                ok = false;
                break;
            }
            *seen = true;
        } while (take(&p, ','));
        if (ok && !take(&p, '}')) ok = false;
    }
    if (ok) {
        skip(&p);
        ok = *p == '\0';
    }
    if (ok) *out = r;
    memset(&r, 0, sizeof(r));   // it may hold passwords
    return ok;
}
