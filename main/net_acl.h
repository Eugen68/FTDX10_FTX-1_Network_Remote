/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * Access policy of a network CAT service (NET rigctl, Yaesu CAT, later TCI): on / off, read-only, and the client
 * addresses allowed, as a list of IPv4 CIDR ranges ("192.168.1.0/24,10.8.0.0/16,192.168.1.5"). No I/O here
 * (test/host_users).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define NET_ACL_MAX       6     // ranges in one list
#define NET_ACL_TEXT_MAX  111   // longest list text, without the NUL

typedef struct {
    uint32_t net;    // host byte order, already masked
    uint32_t mask;   // host byte order
} net_acl_range_t;

typedef struct {
    uint8_t count;   // 0: every address is allowed
    net_acl_range_t range[NET_ACL_MAX];
} net_acl_t;

/** A network service's settings, the same for every CAT server */
typedef struct {
    bool enabled;
    bool read_only;   // reads answered, every write refused
    uint16_t port;
    net_acl_t allow;
} net_service_t;

/**
 * Parse a list: ranges separated by ',' or spaces, each "a.b.c.d" (one address) or "a.b.c.d/n" (n 0..32).
 * Host bits set below the prefix are refused, so a typo cannot widen a range unnoticed. "" is the empty list
 * (any address). Returns false on anything malformed (out is then the empty list).
 */
bool net_acl_parse(const char *text, net_acl_t *out);

/** True when ip (host byte order) is in one of the ranges, or the list is empty */
bool net_acl_allows(const net_acl_t *acl, uint32_t ip);

/** The list in canonical form ("192.168.1.0/24,10.0.0.5"), "" for any. Length, or -1 if it does not fit. */
int net_acl_format(const net_acl_t *acl, char *out, size_t size);
