/* SPDX-License-Identifier: GPL-3.0-only */
#include "net_acl.h"

#include <stdio.h>
#include <string.h>

static bool is_sep(char c)
{
    return c == ',' || c == ' ' || c == '\t' || c == ';';
}

/* A decimal number of 1..max_digits digits, at most max */
static bool number(const char **p, unsigned max, int max_digits, unsigned *out)
{
    unsigned v = 0;
    int n = 0;
    while (**p >= '0' && **p <= '9') {
        if (++n > max_digits) return false;
        v = v * 10 + (unsigned)(*(*p)++ - '0');
    }
    if (n == 0 || v > max) return false;
    *out = v;
    return true;
}

static bool parse_range(const char **p, net_acl_range_t *r)
{
    uint32_t ip = 0;
    for (int i = 0; i < 4; i++) {
        unsigned octet;
        if (!number(p, 255, 3, &octet)) return false;
        ip = ip << 8 | octet;
        if (i < 3 && *(*p)++ != '.') return false;
    }
    unsigned prefix = 32;
    if (**p == '/') {
        ++*p;
        if (!number(p, 32, 2, &prefix)) return false;
    }
    if (**p && !is_sep(**p)) return false;
    const uint32_t mask = prefix ? 0xffffffffu << (32 - prefix) : 0;
    if (ip & ~mask) return false;   // host bits set: 192.168.1.5/24 is refused
    r->net = ip;
    r->mask = mask;
    return true;
}

bool net_acl_parse(const char *text, net_acl_t *out)
{
    memset(out, 0, sizeof(*out));
    if (!text || strlen(text) > NET_ACL_TEXT_MAX) return false;
    const char *p = text;
    net_acl_t acl = {0};
    for (;;) {
        while (is_sep(*p)) p++;
        if (!*p) break;
        if (acl.count == NET_ACL_MAX || !parse_range(&p, &acl.range[acl.count])) return false;
        acl.count++;
    }
    *out = acl;
    return true;
}

bool net_acl_allows(const net_acl_t *acl, uint32_t ip)
{
    if (!acl || acl->count == 0) return true;
    for (unsigned i = 0; i < acl->count && i < NET_ACL_MAX; i++) {
        if ((ip & acl->range[i].mask) == acl->range[i].net) return true;
    }
    return false;
}

int net_acl_format(const net_acl_t *acl, char *out, size_t size)
{
    if (!size) return -1;
    size_t n = 0;
    out[0] = '\0';
    for (unsigned i = 0; i < acl->count && i < NET_ACL_MAX; i++) {
        const uint32_t a = acl->range[i].net, m = acl->range[i].mask;
        int prefix = 0;
        while (prefix < 32 && (m & (0x80000000u >> prefix))) prefix++;
        char one[24];
        if (prefix == 32) {
            snprintf(one, sizeof(one), "%s%u.%u.%u.%u", i ? "," : "", (unsigned)(a >> 24), (unsigned)(a >> 16 & 255),
                     (unsigned)(a >> 8 & 255), (unsigned)(a & 255));
        } else {
            snprintf(one, sizeof(one), "%s%u.%u.%u.%u/%d", i ? "," : "", (unsigned)(a >> 24), (unsigned)(a >> 16 & 255),
                     (unsigned)(a >> 8 & 255), (unsigned)(a & 255), prefix);
        }
        const size_t len = strlen(one);
        if (n + len >= size) return -1;
        memcpy(out + n, one, len + 1);
        n += len;
    }
    return (int)n;
}
