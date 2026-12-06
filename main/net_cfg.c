/* SPDX-License-Identifier: GPL-3.0-only */
#include "net_cfg.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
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

/* A string of printable ASCII without escapes (an IPv4 address, a password) */
static bool read_string(const char **p, char *out, size_t size)
{
    if (!take(p, '"')) return false;
    size_t n = 0;
    while (**p && **p != '"') {
        const unsigned char c = (unsigned char)**p;
        if (c < 0x20 || c > 0x7e || c == '\\' || n + 1 >= size) return false;
        out[n++] = *(*p)++;
    }
    if (**p != '"') return false;
    ++*p;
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

static bool read_port(const char **p, uint16_t *out)
{
    skip(p);
    if (!isdigit((unsigned char)**p)) return false;
    char *end;
    const long v = strtol(*p, &end, 10);
    if (end - *p > 5 || v < 1 || v > 65535 || v == 80 || v == 443) return false;
    *p = end;
    *out = (uint16_t)v;
    return true;
}

/* A CIDR list (net_acl.c), stored in its canonical form */
static bool read_acl(const char **p, char *out, size_t size)
{
    char text[NET_ACL_TEXT_MAX + 1];
    net_acl_t acl;
    return read_string(p, text, sizeof(text)) && net_acl_parse(text, &acl) && net_acl_format(&acl, out, size) >= 0;
}

/* "" or a dotted IPv4 address */
static bool ipv4_ok(const char *s)
{
    if (!*s) return true;
    int parts = 0;
    while (*s) {
        if (!isdigit((unsigned char)*s)) return false;
        int v = 0, digits = 0;
        while (isdigit((unsigned char)*s)) {
            v = v * 10 + (*s++ - '0');
            if (++digits > 3) return false;
        }
        if (v > 255 || ++parts > 4) return false;
        if (*s == '.') {
            ++s;
            if (!*s) return false;
        } else if (*s) {
            return false;
        }
    }
    return parts == 4;
}

bool net_cfg_apply_json(const char *json, app_config_t *cfg, char *pass, size_t pass_size,
                        char *why, size_t why_size)
{
    app_config_t next = *cfg;
    const char *p = json;
    pass[0] = '\0';
    snprintf(why, why_size, "Invalid request");
    if (strlen(json) >= NET_CFG_JSON_BYTES || !take(&p, '{')) return false;
    unsigned seen = 0;
    if (!take(&p, '}')) {
        do {
            char key[20];
            if (!read_string(&p, key, sizeof(key)) || !take(&p, ':')) return false;
            static const char *const keys[] = {
                "pass", "rigctl_on", "rigctl_port", "rigctl_trace", "rigctl_allow", "yaesu_on", "yaesu_port",
                "yaesu_trace", "cat_console", "log_udp_ip", "log_udp_port", "acc_web_on", "acc_web_port",
                "yaesu_allow", "rigctl_ro", "yaesu_ro", "tci_on", "tci_port", "tci_ro", "tci_allow"};
            unsigned k = 0;
            while (k < sizeof(keys) / sizeof(keys[0]) && strcmp(key, keys[k])) ++k;
            if (k == sizeof(keys) / sizeof(keys[0]) || (seen & (1u << k))) {
                snprintf(why, why_size, "Unknown or repeated setting: %s", key);
                return false;
            }
            seen |= 1u << k;
            bool ok;
            char text[sizeof(next.log_udp_ip)];
            switch (k) {
            case 0:  ok = read_string(&p, pass, pass_size); break;
            case 1:  ok = read_bool(&p, &next.rigctl_enabled); break;
            case 2:  ok = read_port(&p, &next.rigctl_port); break;
            case 3:  ok = read_bool(&p, &next.rigctl_debug); break;
            case 4:  ok = read_acl(&p, next.rigctl_allow, sizeof(next.rigctl_allow)); break;
            case 5:  ok = read_bool(&p, &next.yaesu_enabled); break;
            case 6:  ok = read_port(&p, &next.yaesu_port); break;
            case 7:  ok = read_bool(&p, &next.yaesu_debug); break;
            case 8:  ok = read_bool(&p, &next.cat_console); break;
            case 9:  ok = read_string(&p, text, sizeof(text)) && ipv4_ok(text);
                     if (ok) strcpy(next.log_udp_ip, text);
                     break;
            case 10: ok = read_port(&p, &next.log_udp_port); break;
            case 11: ok = read_bool(&p, &next.acc_web_enabled); break;
            case 12: ok = read_port(&p, &next.acc_web_port); break;
            case 13: ok = read_acl(&p, next.yaesu_allow, sizeof(next.yaesu_allow)); break;
            case 14: ok = read_bool(&p, &next.rigctl_ro); break;
            case 15: ok = read_bool(&p, &next.yaesu_ro); break;
            case 16: ok = read_bool(&p, &next.tci_enabled); break;
            case 17: ok = read_port(&p, &next.tci_port); break;
            case 18: ok = read_bool(&p, &next.tci_ro); break;
            default: ok = read_acl(&p, next.tci_allow, sizeof(next.tci_allow)); break;
            }
            if (!ok) {
                snprintf(why, why_size, "Invalid value for %s", key);
                return false;
            }
        } while (take(&p, ','));
        if (!take(&p, '}')) return false;
    }
    skip(&p);
    if (*p) return false;
    if (!pass[0]) {
        snprintf(why, why_size, "TX password required");
        return false;
    }
    // The listening ports must differ (Log4OM UDP is a destination on the PC, not a port of the board)
    if (next.rigctl_port == next.yaesu_port || next.rigctl_port == next.acc_web_port ||
        next.yaesu_port == next.acc_web_port || next.tci_port == next.rigctl_port ||
        next.tci_port == next.yaesu_port || next.tci_port == next.acc_web_port) {
        snprintf(why, why_size, "NET rigctl, Yaesu CAT, TCI and the ACC Scope page need different ports");
        return false;
    }
    *cfg = next;
    return true;
}

int net_cfg_format(const app_config_t *cfg, char *out, size_t size)
{
    const int n = snprintf(out, size,
        "{\"rigctl_on\":%s,\"rigctl_port\":%u,\"rigctl_trace\":%s,\"rigctl_ro\":%s,\"rigctl_allow\":\"%s\","
        "\"yaesu_on\":%s,\"yaesu_port\":%u,\"yaesu_trace\":%s,\"yaesu_ro\":%s,\"yaesu_allow\":\"%s\",\"cat_console\":%s,"
        "\"log_udp_ip\":\"%s\",\"log_udp_port\":%u,\"acc_web_on\":%s,\"acc_web_port\":%u,"
        "\"tci_on\":%s,\"tci_port\":%u,\"tci_ro\":%s,\"tci_allow\":\"%s\","
        "\"serial_only\":{\"hostname\":\"%s\",\"tx_enabled\":%s,\"tx_max_seconds\":%u,\"swr_max_x10\":%u,"
        "\"yaesu_full\":%s,\"tci_tx\":%s,\"tx_pass_set\":%s}}",
        cfg->rigctl_enabled ? "true" : "false", cfg->rigctl_port, cfg->rigctl_debug ? "true" : "false",
        cfg->rigctl_ro ? "true" : "false", cfg->rigctl_allow,
        cfg->yaesu_enabled ? "true" : "false", cfg->yaesu_port, cfg->yaesu_debug ? "true" : "false",
        cfg->yaesu_ro ? "true" : "false", cfg->yaesu_allow,
        cfg->cat_console ? "true" : "false", cfg->log_udp_ip, cfg->log_udp_port,
        cfg->acc_web_enabled ? "true" : "false", cfg->acc_web_port,
        cfg->tci_enabled ? "true" : "false", cfg->tci_port, cfg->tci_ro ? "true" : "false", cfg->tci_allow, cfg->hostname,
        cfg->tx_enabled ? "true" : "false", cfg->tx_max_seconds, cfg->swr_max, cfg->yaesu_full ? "true" : "false",
        cfg->tci_tx ? "true" : "false", strlen(cfg->tx_pass) >= APP_CONFIG_MIN_TX_SECRET_LEN ? "true" : "false");
    return n > 0 && (size_t)n < size ? n : -1;
}
