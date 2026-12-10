/* SPDX-License-Identifier: GPL-3.0-only */
#include "wavelog_cfg.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void wl_cfg_defaults(wl_cfg_t *cfg)
{
    memset(cfg, 0, sizeof(*cfg));
    cfg->radio_push = true;
    cfg->qso_upload = true;
    cfg->verify_tls = true;
    snprintf(cfg->radio, sizeof(cfg->radio), "WLGate");   // WaveLogGate's default name
    cfg->qsy_port = WL_QSY_DEFAULT_PORT;
    cfg->ws_port = WL_WS_DEFAULT_PORT;
    cfg->udp_port = WL_UDP_DEFAULT_PORT;
}

static void skip(const char **p)
{
    while (**p == ' ' || **p == '\t' || **p == '\r' || **p == '\n') ++*p;
}

/* A string of printable ASCII without escapes; *too_long when it does not fit */
static bool read_string(const char **p, char *out, size_t size, bool *too_long)
{
    skip(p);
    if (**p != '"') return false;
    ++*p;
    size_t n = 0;
    *too_long = false;
    while (**p && **p != '"') {
        const unsigned char c = (unsigned char)**p;
        if (c < 0x20 || c > 0x7e || c == '\\') return false;
        if (n + 1 >= size) *too_long = true;
        else out[n++] = (char)c;
        ++*p;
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
    if (end - *p > 5 || v < 1 || v > 65535) return false;
    *p = end;
    *out = (uint16_t)v;
    return true;
}

static bool trimmed(char *s)
{
    size_t n = strlen(s);
    while (n > 0 && s[n - 1] == ' ') s[--n] = '\0';
    size_t i = 0;
    while (s[i] == ' ') ++i;
    memmove(s, s + i, n - i + 1);
    return true;
}

// Copies a checked value; false when it does not fit (also keeps GCC's -Wformat-truncation quiet)
static bool copy_fits(char *dst, size_t size, const char *src)
{
    const int n = snprintf(dst, size, "%s", src);
    return n >= 0 && (size_t)n < size;
}

bool wl_cfg_apply_json(const char *json, wl_cfg_t *cfg, char *why, size_t why_size)
{
    wl_cfg_t c = *cfg;
    const char *p = json;
    why[0] = '\0';
    skip(&p);
    if (*p++ != '{') { snprintf(why, why_size, "Invalid JSON"); return false; }
    skip(&p);
    bool first = true;
    while (*p != '}') {
        if (!first) {
            if (*p++ != ',') { snprintf(why, why_size, "Invalid JSON"); return false; }
        }
        first = false;
        char name[16];
        bool long_name;
        if (!read_string(&p, name, sizeof(name), &long_name) || long_name) { snprintf(why, why_size, "Invalid JSON"); return false; }
        skip(&p);
        if (*p++ != ':') { snprintf(why, why_size, "Invalid JSON"); return false; }
        bool ok = true, too_long = false, b;
        char text[WL_URL_MAX + 2];
        if (!strcmp(name, "enabled")) ok = read_bool(&p, &c.enabled);
        else if (!strcmp(name, "radio_push")) ok = read_bool(&p, &c.radio_push);
        else if (!strcmp(name, "qso_upload")) ok = read_bool(&p, &c.qso_upload);
        else if (!strcmp(name, "verify")) ok = read_bool(&p, &c.verify_tls);
        else if (!strcmp(name, "qsy_on")) ok = read_bool(&p, &c.qsy_on);
        else if (!strcmp(name, "ws_on")) ok = read_bool(&p, &c.ws_on);
        else if (!strcmp(name, "udp_on")) ok = read_bool(&p, &c.udp_on);
        else if (!strcmp(name, "qsy_port")) ok = read_port(&p, &c.qsy_port);
        else if (!strcmp(name, "ws_port")) ok = read_port(&p, &c.ws_port);
        else if (!strcmp(name, "udp_port")) ok = read_port(&p, &c.udp_port);
        else if (!strcmp(name, "key_clear")) {
            ok = read_bool(&p, &b);
            if (ok && b) c.key[0] = '\0';
        } else if (!strcmp(name, "url")) {
            ok = read_string(&p, text, sizeof(text), &too_long) && !too_long && trimmed(text);
            if (ok && text[0] && !wl_url_valid(text)) {
                snprintf(why, why_size, "The URL must start with http:// or https:// (e.g. https://log.example.com/index.php)");
                return false;
            }
            if (ok) {
                size_t n = strlen(text);
                while (n > 0 && text[n - 1] == '/') text[--n] = '\0';
                ok = copy_fits(c.url, sizeof(c.url), text);
            }
        } else if (!strcmp(name, "key")) {
            ok = read_string(&p, text, WL_KEY_MAX + 2, &too_long) && !too_long && trimmed(text);
            for (const char *k = text; ok && *k; ++k) {
                if (!isalnum((unsigned char)*k) && !strchr("-_.~", *k)) ok = false;
            }
            if (!ok) { snprintf(why, why_size, "Invalid API key"); return false; }
            if (text[0] && !copy_fits(c.key, sizeof(c.key), text)) { snprintf(why, why_size, "Invalid API key"); return false; }
        } else if (!strcmp(name, "station")) {
            ok = read_string(&p, text, WL_STATION_MAX + 2, &too_long) && !too_long && trimmed(text);
            for (const char *k = text; ok && *k; ++k) {
                if (!isdigit((unsigned char)*k)) ok = false;
            }
            if (!ok) { snprintf(why, why_size, "The station profile id is a number"); return false; }
            ok = copy_fits(c.station, sizeof(c.station), text);
        } else if (!strcmp(name, "radio")) {
            ok = read_string(&p, text, WL_RADIO_MAX + 2, &too_long) && !too_long && trimmed(text) && text[0];
            if (!ok) { snprintf(why, why_size, "Radio name: 1 to %d characters", WL_RADIO_MAX); return false; }
            ok = copy_fits(c.radio, sizeof(c.radio), text);
        } else if (!strcmp(name, "allow")) {
            net_acl_t acl;
            ok = read_string(&p, text, NET_ACL_TEXT_MAX + 2, &too_long) && !too_long && net_acl_parse(text, &acl) &&
                 net_acl_format(&acl, c.allow, sizeof(c.allow)) >= 0;
            if (!ok) { snprintf(why, why_size, "Allowed clients: IPv4 addresses or CIDR ranges, comma separated"); return false; }
        } else {
            snprintf(why, why_size, "Unknown setting %s", name);
            return false;
        }
        if (!ok) { snprintf(why, why_size, "Invalid value for %s", name); return false; }
        skip(&p);
    }
    ++p;
    skip(&p);
    if (*p) { snprintf(why, why_size, "Invalid JSON"); return false; }
    const uint16_t ports[3] = {c.qsy_port, c.ws_port, c.udp_port};
    for (int i = 0; i < 3; ++i) {
        if (ports[i] == 80 || ports[i] == 443) {
            snprintf(why, why_size, "Ports 80 and 443 are the web page's");
            return false;
        }
    }
    if (c.qsy_port == c.ws_port) {   // TCP; the UDP port may equal either
        snprintf(why, why_size, "The QSY and WebSocket ports must differ");
        return false;
    }
    if (c.enabled && (!c.url[0] || !c.key[0])) {
        snprintf(why, why_size, "Uploads need the Wavelog URL and an API key");
        return false;
    }
    // No station yet is allowed: its list comes from Wavelog once the URL and key are saved; QSOs wait until then
    *cfg = c;
    return true;
}

static int esc(char *out, size_t cap, const char *s)
{
    return wl_json_escape(out, cap, s);
}

int wl_cfg_format(const wl_cfg_t *cfg, char *out, size_t size)
{
    char url[WL_URL_MAX * 2 + 1], radio[WL_RADIO_MAX * 6 + 1], hint[8] = "";
    if (esc(url, sizeof(url), cfg->url) < 0 || esc(radio, sizeof(radio), cfg->radio) < 0) return -1;
    const size_t klen = strlen(cfg->key);
    if (klen > 4) snprintf(hint, sizeof(hint), "%s", cfg->key + klen - 4);
    const int n = snprintf(out, size,
        "{\"enabled\":%s,\"radio_push\":%s,\"qso_upload\":%s,\"verify\":%s,\"url\":\"%s\",\"key_set\":%s,"
        "\"key_hint\":\"%s\",\"key_v2\":%s,\"station\":\"%s\",\"radio\":\"%s\",\"qsy_on\":%s,\"qsy_port\":%u,"
        "\"ws_on\":%s,\"ws_port\":%u,\"udp_on\":%s,\"udp_port\":%u,\"allow\":\"%s\"}",
        cfg->enabled ? "true" : "false", cfg->radio_push ? "true" : "false", cfg->qso_upload ? "true" : "false",
        cfg->verify_tls ? "true" : "false", url, klen ? "true" : "false", hint,
        wl_key_is_v2(cfg->key) ? "true" : "false", cfg->station, radio, cfg->qsy_on ? "true" : "false",
        (unsigned)cfg->qsy_port, cfg->ws_on ? "true" : "false", (unsigned)cfg->ws_port,
        cfg->udp_on ? "true" : "false", (unsigned)cfg->udp_port, cfg->allow);
    return n < 0 || (size_t)n >= size ? -1 : n;
}
