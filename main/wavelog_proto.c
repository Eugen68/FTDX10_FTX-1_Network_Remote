/* SPDX-License-Identifier: GPL-3.0-only */
#include "wavelog_proto.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

bool wl_key_is_v2(const char *key)
{
    return strncmp(key, "wl2_", 4) == 0;
}

bool wl_url_valid(const char *url)
{
    const char *host;
    if (!strncmp(url, "https://", 8)) host = url + 8;
    else if (!strncmp(url, "http://", 7)) host = url + 7;
    else return false;
    if (!*host || *host == '/' || *host == ':') return false;
    if (strlen(url) > WL_URL_MAX) return false;
    for (const char *p = url; *p; ++p) {
        const unsigned char c = (unsigned char)*p;
        if (c <= 0x20 || c > 0x7e || c == '"' || c == '\\' || c == '<' || c == '>') return false;
    }
    return true;
}

int wl_build_url(char *out, size_t cap, const char *base, const char *key, wl_endpoint_t ep)
{
    size_t n = strlen(base);
    while (n > 0 && base[n - 1] == '/') --n;
    const bool v2 = wl_key_is_v2(key);
    const char *path;
    switch (ep) {
    case WL_EP_QSO: path = v2 ? "/api/v2/qso" : "/api/qso"; break;
    case WL_EP_QSO_DRYRUN: path = v2 ? "/api/v2/qso" : "/api/qso/true"; break;
    case WL_EP_RADIO: path = v2 ? "/api/v2/radio" : "/api/radio"; break;
    case WL_EP_STATIONS: path = v2 ? "/api/v2/station" : "/api/station_info/"; break;
    case WL_EP_TOKEN: if (!v2) return -1; path = "/api/v2/token"; break;
    case WL_EP_VERSION: if (v2) return -1; path = "/api/version"; break;   // v2: only for admin tokens
    default: return -1;
    }
    // The v1 key goes into a path: only URL-safe characters
    const char *tail = ep == WL_EP_STATIONS && !v2 ? key : "";
    for (const char *p = tail; *p; ++p) {
        if (!isalnum((unsigned char)*p) && !strchr("-_.~", *p)) return -1;
    }
    const int len = snprintf(out, cap, "%.*s%s%s", (int)n, base, path, tail);
    return len < 0 || (size_t)len >= cap ? -1 : len;
}

int wl_json_escape(char *out, size_t cap, const char *s)
{
    size_t n = 0;
    for (; *s; ++s) {
        const unsigned char c = (unsigned char)*s;
        char esc[8];
        size_t k;
        if (c == '"' || c == '\\') { esc[0] = '\\'; esc[1] = (char)c; k = 2; }
        else if (c == '\n') { memcpy(esc, "\\n", 2); k = 2; }
        else if (c == '\r') { memcpy(esc, "\\r", 2); k = 2; }
        else if (c == '\t') { memcpy(esc, "\\t", 2); k = 2; }
        else if (c < 0x20 || c == 0x7f) { snprintf(esc, sizeof(esc), "\\u%04x", c); k = 6; }
        else { esc[0] = (char)c; k = 1; }
        if (n + k >= cap) return -1;
        memcpy(out + n, esc, k);
        n += k;
    }
    if (cap == 0) return -1;
    out[n] = '\0';
    return (int)n;
}

/* Appends to a JSON buffer; *n becomes -1 (and stays) once it overflows */
static void put(char *out, size_t cap, int *n, const char *s)
{
    if (*n < 0) return;
    const size_t len = strlen(s);
    if ((size_t)*n + len >= cap) { *n = -1; return; }
    memcpy(out + *n, s, len + 1);
    *n += (int)len;
}

static void put_str(char *out, size_t cap, int *n, const char *s)
{
    if (*n < 0) return;
    put(out, cap, n, "\"");
    if (*n < 0) return;
    const int k = wl_json_escape(out + *n, cap - (size_t)*n, s);
    if (k < 0) { *n = -1; return; }
    *n += k;
    put(out, cap, n, "\"");
}

static void put_num(char *out, size_t cap, int *n, long long v)
{
    char num[24];
    snprintf(num, sizeof(num), "%lld", v);
    put(out, cap, n, num);
}

int wl_json_qso(char *out, size_t cap, const char *key, const char *station_id, const char *adif, bool dryrun)
{
    int n = 0;
    if (cap) out[0] = '\0';
    if (wl_key_is_v2(key)) {
        // v2 wants the id as a number (the v1 reference shows a string)
        put(out, cap, &n, "{\"station_profile_id\":");
        if (!station_id[0] || strspn(station_id, "0123456789") != strlen(station_id)) return -1;
        put(out, cap, &n, station_id);
        put(out, cap, &n, ",\"import_type\":\"adif\",\"adif\":");
        put_str(out, cap, &n, adif);
        if (dryrun) put(out, cap, &n, ",\"dryrun\":true");
    } else {
        put(out, cap, &n, "{\"key\":");
        put_str(out, cap, &n, key);
        put(out, cap, &n, ",\"station_profile_id\":");
        put_str(out, cap, &n, station_id);
        put(out, cap, &n, ",\"type\":\"adif\",\"string\":");
        put_str(out, cap, &n, adif);
    }
    put(out, cap, &n, "}");
    return n;
}

static void put_radio_fields(char *out, size_t cap, int *n, const wl_radio_t *r)
{
    put(out, cap, n, ",\"frequency\":");
    put_num(out, cap, n, r->freq_hz);
    put(out, cap, n, ",\"mode\":");
    put_str(out, cap, n, r->mode);
    if (r->power_w > 0) {
        put(out, cap, n, ",\"power\":");
        put_num(out, cap, n, r->power_w);
    }
    if (r->freq_rx_hz > 0) {
        put(out, cap, n, ",\"frequency_rx\":");
        put_num(out, cap, n, r->freq_rx_hz);
        if (r->mode_rx[0]) {
            put(out, cap, n, ",\"mode_rx\":");
            put_str(out, cap, n, r->mode_rx);
        }
    }
}

int wl_json_radio(char *out, size_t cap, const char *key, const char *radio, const wl_radio_t *r, const char *cat_url)
{
    int n = 0;
    if (cap) out[0] = '\0';
    put(out, cap, &n, "{\"radio\":");
    put_str(out, cap, &n, radio);
    if (!wl_key_is_v2(key)) {
        put(out, cap, &n, ",\"key\":");
        put_str(out, cap, &n, key);
        // Where Wavelog's page sends a click-to-QSY (v1 only, Wavelog 2.1.1+; v2 cannot set it)
        if (cat_url && cat_url[0]) {
            put(out, cap, &n, ",\"cat_url\":");
            put_str(out, cap, &n, cat_url);
        }
    }
    put_radio_fields(out, cap, &n, r);
    put(out, cap, &n, "}");
    return n;
}

int wl_json_key(char *out, size_t cap, const char *key)
{
    int n = 0;
    if (cap) out[0] = '\0';
    put(out, cap, &n, "{\"key\":");
    put_str(out, cap, &n, key);
    put(out, cap, &n, "}");
    return n;
}

bool wl_version_parse(const char *body, char *out, size_t cap)
{
    char st[16];
    out[0] = '\0';
    const size_t len = strlen(body);
    if (!wl_json_get(body, len, "status", st, sizeof(st)) || strcmp(st, "ok") != 0) return false;
    return wl_json_get(body, len, "version", out, cap) && out[0];
}

int wl_json_ws_status(char *out, size_t cap, const char *radio, const wl_radio_t *r, int64_t timestamp_ms)
{
    int n = 0;
    if (cap) out[0] = '\0';
    put(out, cap, &n, "{\"type\":\"radio_status\",\"radio\":");
    put_str(out, cap, &n, radio);
    put_radio_fields(out, cap, &n, r);
    put(out, cap, &n, ",\"timestamp\":");
    put_num(out, cap, &n, timestamp_ms);
    put(out, cap, &n, "}");
    return n;
}

const char *wl_mode_name(char code)
{
    switch (code) {
    case '1': return "LSB";
    case '2': return "USB";
    case '3': return "CW";
    case '7': return "CWR";
    case '4': case 'B': case 'H': case 'I': return "FM";
    case '5': case 'D': return "AM";
    case '6': return "RTTY";
    case '9': return "RTTYR";
    case '8': return "PKTLSB";
    case 'C': return "PKTUSB";
    case 'A': case 'F': return "PKTFM";
    case 'E': return "PSK";
    default: return "";
    }
}

void wl_radio_from_cat(wl_radio_t *r, uint32_t freq_main, char mode_main, uint32_t freq_sub, char mode_sub,
                       bool split_tx_sub, int power_w)
{
    memset(r, 0, sizeof(*r));
    r->power_w = power_w > 0 ? (unsigned)power_w : 0;
    // Split: Wavelog's "frequency" is the TX one and "frequency_rx" the receiver's, as WaveLogGate swaps them
    if (split_tx_sub && freq_sub && freq_sub != freq_main) {
        r->freq_hz = freq_sub;
        snprintf(r->mode, sizeof(r->mode), "%s", wl_mode_name(mode_sub));
        r->freq_rx_hz = freq_main;
        snprintf(r->mode_rx, sizeof(r->mode_rx), "%s", wl_mode_name(mode_main));
    } else {
        r->freq_hz = freq_main;
        snprintf(r->mode, sizeof(r->mode), "%s", wl_mode_name(mode_main));
    }
}

// ---- JSON reading (answers of Wavelog) ---------------------------------------------------------------------

static const char *find_key(const char *json, size_t len, const char *key, const char **end)
{
    const size_t klen = strlen(key);
    const char *stop = json + len;
    for (const char *p = json; p + klen + 2 <= stop; ++p) {
        if (*p != '"' || memcmp(p + 1, key, klen) != 0 || p[klen + 1] != '"') continue;
        const char *v = p + klen + 2;
        while (v < stop && isspace((unsigned char)*v)) ++v;
        if (v >= stop || *v != ':') continue;
        ++v;
        while (v < stop && isspace((unsigned char)*v)) ++v;
        if (v >= stop) return NULL;
        *end = stop;
        return v;
    }
    return NULL;
}

bool wl_json_get(const char *json, size_t len, const char *key, char *out, size_t cap)
{
    const char *stop;
    const char *v = find_key(json, len, key, &stop);
    if (!v || cap == 0) return false;
    size_t n = 0;
    if (*v == '"') {
        for (++v; v < stop && *v != '"'; ++v) {
            char c = *v;
            if (c == '\\' && v + 1 < stop) {
                c = *++v;
                if (c == 'n') c = ' ';
                else if (c == 't') c = ' ';
                else if (c == 'u') { c = '?'; v += v + 4 < stop ? 4 : 0; }
            }
            if ((unsigned char)c < 0x20) c = ' ';
            if (n + 1 < cap) out[n++] = c;
        }
        out[n] = '\0';
        return v < stop;
    }
    while (v < stop && (isalnum((unsigned char)*v) || *v == '-' || *v == '.' || *v == '+')) {
        if (n + 1 < cap) out[n++] = *v;
        ++v;
    }
    out[n] = '\0';
    return n > 0;
}

static bool looks_html(const char *body)
{
    for (const char *p = body; *p; ++p) {
        if (*p == '<' && (!strncasecmp(p, "<html", 5) || !strncasecmp(p, "<!doctype", 9))) return true;
    }
    return false;
}

static wl_result_t transport(int status, char *why, size_t why_size)
{
    if (status <= 0) {
        snprintf(why, why_size, "no connection to Wavelog");
        return WL_RETRY;
    }
    if (status == 429) {
        snprintf(why, why_size, "rate limited (HTTP 429)");
        return WL_RETRY;
    }
    if (status >= 500) {
        snprintf(why, why_size, "server error (HTTP %d)", status);
        return WL_RETRY;
    }
    return WL_OK;
}

/* A v2 answer's error: {"error":{"code":..,"message":..}} or "error":null */
static bool v2_error(const char *body, char *why, size_t why_size)
{
    const char *stop;
    const char *v = find_key(body, strlen(body), "error", &stop);
    if (!v || !strncmp(v, "null", 4)) return false;
    char msg[96];
    if (wl_json_get(v, (size_t)(stop - v), "message", msg, sizeof(msg)) && msg[0]) {
        snprintf(why, why_size, "%s", msg);
    } else if (wl_json_get(v, (size_t)(stop - v), "code", msg, sizeof(msg)) && msg[0]) {
        snprintf(why, why_size, "%s", msg);
    } else {
        snprintf(why, why_size, "refused");
    }
    return true;
}

wl_result_t wl_classify_other(int status, const char *body, bool v2, char *why, size_t why_size)
{
    why[0] = '\0';
    const wl_result_t t = transport(status, why, why_size);
    if (t != WL_OK) return t;
    if (looks_html(body)) {
        snprintf(why, why_size, "wrong URL (an HTML page answered; the URL usually ends in /index.php)");
        return WL_FAIL;
    }
    if (v2 && v2_error(body, why, why_size)) return WL_FAIL;
    if (status >= 300) {
        char reason[96];
        if (wl_json_get(body, strlen(body), "reason", reason, sizeof(reason)) && reason[0]) {
            snprintf(why, why_size, "HTTP %d: %s", status, reason);
        } else if (wl_json_get(body, strlen(body), "message", reason, sizeof(reason)) && reason[0]) {
            snprintf(why, why_size, "HTTP %d: %s", status, reason);
        } else {
            snprintf(why, why_size, "HTTP %d", status);
        }
        return WL_FAIL;
    }
    return WL_OK;
}

wl_result_t wl_classify_qso(int status, const char *body, bool v2, char *why, size_t why_size)
{
    const wl_result_t r = wl_classify_other(status, body, v2, why, why_size);
    if (r != WL_OK) return r;
    if (v2) {
        const char *stop;
        const char *data = find_key(body, strlen(body), "data", &stop);
        if (!data || !strncmp(data, "null", 4)) {
            snprintf(why, why_size, "invalid response");
            return WL_FAIL;
        }
        // An ADIF import answers 201 {"data":{"parsed","imported","skipped","messages"}}: 0 imported is a refusal
        char num[12];
        const size_t dlen = (size_t)(stop - data);
        if (wl_json_get(data, dlen, "dryrun", num, sizeof(num)) && !strcmp(num, "true")) return WL_OK;
        if (!wl_json_get(data, dlen, "imported", num, sizeof(num)) || atoi(num) > 0) return WL_OK;
        const char *ms;
        const char *m = find_key(data, dlen, "messages", &ms);
        char msg[96] = "";
        if (m) {
            while (m < ms && *m != '"' && *m != ']') ++m;
            if (m < ms && *m == '"') {
                // The first message: wl_json_get wants a key, so read the string by hand
                size_t k = 0;
                for (++m; m < ms && *m != '"' && k + 1 < sizeof(msg); ++m) {
                    if (*m == '\\' && m + 1 < ms) ++m;
                    msg[k++] = (unsigned char)*m < 0x20 ? ' ' : *m;
                }
                msg[k] = '\0';
            }
        }
        snprintf(why, why_size, "%s", msg[0] ? msg : "not imported (a duplicate?)");
        return WL_FAIL;
    }
    char s[48] = "";
    if (wl_json_get(body, strlen(body), "status", s, sizeof(s)) && !strcmp(s, "created")) return WL_OK;
    char reason[96] = "";
    if (!wl_json_get(body, strlen(body), "reason", reason, sizeof(reason)) || !reason[0]) {
        snprintf(reason, sizeof(reason), "%s", s[0] && strcmp(s, "created") ? s : "invalid response");
    }
    // Wavelog repeats the reason in "messages"; the first one is enough
    snprintf(why, why_size, "%s", reason);
    return WL_FAIL;
}

/* Each top-level object of the answer's array (v1: the array itself, v2: "data") */
static const char *next_object(const char *p, const char *stop, const char **obj_end)
{
    while (p < stop && *p != '{') ++p;
    if (p >= stop) return NULL;
    int depth = 0;
    bool str = false;
    for (const char *q = p; q < stop; ++q) {
        if (str) {
            if (*q == '\\') ++q;
            else if (*q == '"') str = false;
            continue;
        }
        if (*q == '"') str = true;
        else if (*q == '{') ++depth;
        else if (*q == '}' && --depth == 0) { *obj_end = q + 1; return p; }
    }
    return NULL;
}

/* Calls fn for each station profile of a station list answer; the number found, -1 if the answer has no list */
static int each_station(const char *body, bool v2,
                        void (*fn)(void *, const char *, const char *, const char *, bool), void *arg)
{
    const char *stop = body + strlen(body);
    const char *p = body;
    if (v2) {
        const char *s;
        p = find_key(body, strlen(body), "data", &s);
        if (!p) return -1;
    }
    while (p < stop && *p != '[') ++p;
    if (p >= stop) return -1;
    ++p;
    int count = 0;
    const char *end;
    for (const char *o; (o = next_object(p, stop, &end)) != NULL; p = end) {
        char id[16], call[24], name[64];
        const size_t olen = (size_t)(end - o);
        if (!wl_json_get(o, olen, v2 ? "id" : "station_id", id, sizeof(id)) || !id[0]) continue;
        bool digits = true;
        for (const char *d = id; *d; ++d) digits &= *d >= '0' && *d <= '9';
        if (!digits) continue;
        if (!wl_json_get(o, olen, v2 ? "callsign" : "station_callsign", call, sizeof(call))) call[0] = '\0';
        if (!wl_json_get(o, olen, v2 ? "name" : "station_profile_name", name, sizeof(name))) name[0] = '\0';
        char act[8];
        const bool active = wl_json_get(o, olen, v2 ? "active" : "station_active", act, sizeof(act)) &&
                            (!strcmp(act, "1") || !strcmp(act, "true"));
        fn(arg, id, call, name, active);
        ++count;
    }
    return count;
}

typedef struct {
    char *out;
    size_t cap, n;
    int count;
    bool full;
} st_out_t;

static void st_text(void *arg, const char *id, const char *call, const char *name, bool active)
{
    st_out_t *o = arg;
    if (o->full) return;
    const int k = snprintf(o->out + o->n, o->cap - o->n, "%s%s %s (%s)%s", o->count ? "; " : "", id, call, name,
                           active ? " active" : "");
    if (k < 0 || o->n + (size_t)k >= o->cap) { o->out[o->n] = '\0'; o->full = true; return; }
    o->n += (size_t)k;
    ++o->count;
}

int wl_format_stations(const char *body, bool v2, char *out, size_t cap)
{
    st_out_t o = {.out = out, .cap = cap};
    out[0] = '\0';
    const int n = each_station(body, v2, st_text, &o);
    return n > 0 && o.count > 0 ? o.count : -1;
}

static void st_json(void *arg, const char *id, const char *call, const char *name, bool active)
{
    st_out_t *o = arg;
    if (o->full) return;
    char c[24 * 6 + 1], m[64 * 6 + 1];
    if (wl_json_escape(c, sizeof(c), call) < 0 || wl_json_escape(m, sizeof(m), name) < 0) return;
    const int k = snprintf(o->out + o->n, o->cap - o->n,
                           "%s{\"id\":\"%s\",\"call\":\"%s\",\"name\":\"%s\",\"active\":%s}",
                           o->count ? "," : "", id, c, m, active ? "true" : "false");
    // Keep room for the closing ']'
    if (k < 0 || o->n + (size_t)k + 2 > o->cap) { o->full = true; return; }
    o->n += (size_t)k;
    ++o->count;
}

int wl_stations_json(const char *body, bool v2, char *out, size_t cap)
{
    if (cap < 3) return -1;
    st_out_t o = {.out = out, .cap = cap, .n = 1};
    out[0] = '[';
    out[1] = '\0';
    if (each_station(body, v2, st_json, &o) < 0) {
        out[0] = '\0';
        return -1;
    }
    out[o.n++] = ']';
    out[o.n] = '\0';
    return o.count;
}

void wl_token_missing_scopes(const char *body, char *out, size_t cap)
{
    static const char *const need[] = {"station:read", "qso:write", "radio:write"};
    size_t n = 0;
    out[0] = '\0';
    for (size_t i = 0; i < sizeof(need) / sizeof(need[0]); ++i) {
        char quoted[24];
        snprintf(quoted, sizeof(quoted), "\"%s\"", need[i]);
        if (strstr(body, quoted)) continue;
        const int k = snprintf(out + n, cap - n, "%s%s", n ? ", " : "", need[i]);
        if (k < 0 || n + (size_t)k >= cap) break;
        n += (size_t)k;
    }
}

// ---- ADIF --------------------------------------------------------------------------------------------------

static const struct { const char *name; double lo, hi; } s_bands[] = {
    {"2190m", 0.1357, 0.1378}, {"630m", 0.472, 0.479}, {"560m", 0.501, 0.504}, {"160m", 1.8, 2.0},
    {"80m", 3.5, 4.0}, {"60m", 5.06, 5.45}, {"40m", 7.0, 7.3}, {"30m", 10.1, 10.15}, {"20m", 14.0, 14.35},
    {"17m", 18.068, 18.168}, {"15m", 21.0, 21.45}, {"12m", 24.89, 24.99}, {"10m", 28.0, 29.7},
    {"6m", 50.0, 54.0}, {"4m", 70.0, 71.0}, {"2m", 144.0, 148.0}, {"1.25m", 222.0, 225.0},
    {"70cm", 420.0, 450.0}, {"33cm", 902.0, 928.0}, {"23cm", 1240.0, 1300.0}, {"13cm", 2300.0, 2450.0},
    {"9cm", 3300.0, 3500.0}, {"6cm", 5650.0, 5925.0}, {"3cm", 10000.0, 10500.0},
};

const char *wl_band_of_mhz(double mhz)
{
    for (size_t i = 0; i < sizeof(s_bands) / sizeof(s_bands[0]); ++i) {
        if (mhz >= s_bands[i].lo && mhz <= s_bands[i].hi) return s_bands[i].name;
    }
    return "";
}

/* One field "<NAME:LEN[:TYPE]>": its name (upper case) and length; p moves past the '>' */
static bool adif_tag(const char **p, const char *stop, char *name, size_t name_cap, size_t *len, bool *has_len)
{
    const char *q = *p + 1;
    size_t n = 0;
    while (q < stop && (isalnum((unsigned char)*q) || *q == '_')) {
        if (n + 1 >= name_cap) return false;
        name[n++] = (char)toupper((unsigned char)*q++);
    }
    name[n] = '\0';
    if (n == 0 || q >= stop) return false;
    *has_len = false;
    *len = 0;
    if (*q == ':') {
        ++q;
        size_t digits = 0;
        while (q < stop && isdigit((unsigned char)*q)) {
            *len = *len * 10 + (size_t)(*q++ - '0');
            if (++digits > 5) return false;
        }
        if (digits == 0) return false;
        *has_len = true;
        if (q < stop && *q == ':') {   // a data type indicator
            ++q;
            while (q < stop && isalpha((unsigned char)*q)) ++q;
        }
    }
    if (q >= stop || *q != '>') return false;
    *p = q + 1;
    return true;
}

static bool append_field(char *out, size_t cap, size_t *n, const char *name, const char *val, size_t len)
{
    char tag[48];
    const int k = snprintf(tag, sizeof(tag), "<%s:%u>", name, (unsigned)len);
    if (k < 0 || *n + (size_t)k + len + 2 >= cap) return false;
    memcpy(out + *n, tag, (size_t)k);
    *n += (size_t)k;
    memcpy(out + *n, val, len);
    *n += len;
    out[(*n)++] = ' ';
    out[*n] = '\0';
    return true;
}

static void copy_field(char *dst, size_t cap, const char *val, size_t len)
{
    size_t n = 0;
    for (size_t i = 0; i < len && n + 1 < cap; ++i) {
        if (!isspace((unsigned char)val[i])) dst[n++] = (char)toupper((unsigned char)val[i]);
    }
    dst[n] = '\0';
}

/* TX_PWR "100", "0.5 kW", "500mW", "5 W" in watts; false if no number */
static bool tx_pwr_watts(const char *val, size_t len, char *out, size_t cap)
{
    char buf[24];
    if (len >= sizeof(buf)) return false;
    memcpy(buf, val, len);
    buf[len] = '\0';
    char *end;
    double w = strtod(buf, &end);
    if (end == buf || !isfinite(w) || w < 0) return false;
    while (*end == ' ') ++end;
    if (!strncasecmp(end, "kw", 2)) w *= 1000.0;
    else if (!strncasecmp(end, "mw", 2)) w *= 0.001;
    if (w == floor(w) && w < 1e7) snprintf(out, cap, "%.0f", w);
    else snprintf(out, cap, "%g", w);
    return true;
}

int wl_adif_clean(const char *in, size_t len, char *out, size_t cap, wl_qso_id_t *id)
{
    memset(id, 0, sizeof(*id));
    if (cap < 8) return -1;
    const char *stop = in + len;
    const char *p = in;
    // A header ends with <EOH>; without one the text starts with a field (a header starts with free text)
    for (const char *q = in; q + 5 <= stop; ++q) {
        if (*q == '<' && !strncasecmp(q, "<EOH>", 5)) { p = q + 5; break; }
    }
    size_t n = 0;
    out[0] = '\0';
    bool have_band = false, eor = false;
    char freq[24] = "";
    while (p < stop && !eor) {
        if (*p != '<') { ++p; continue; }
        char name[33];
        size_t vlen;
        bool has_len;
        const char *tag = p;
        if (!adif_tag(&p, stop, name, sizeof(name), &vlen, &has_len)) { p = tag + 1; continue; }
        if (!has_len) {
            if (!strcmp(name, "EOR")) eor = true;
            continue;
        }
        if (vlen > (size_t)(stop - p)) vlen = (size_t)(stop - p);
        const char *val = p;
        p += vlen;
        if (!strcmp(name, "ADIF_VER") || !strcmp(name, "PROGRAMID") || !strcmp(name, "PROGRAMVERSION") ||
            !strcmp(name, "CREATED_TIMESTAMP") || !strcmp(name, "EOH")) continue;
        char fixed[24];
        if (!strcmp(name, "TX_PWR")) {
            if (!tx_pwr_watts(val, vlen, fixed, sizeof(fixed))) continue;
            val = fixed;
            vlen = strlen(fixed);
        } else if (!strcmp(name, "K_INDEX")) {
            char buf[16];
            if (vlen == 0 || vlen >= sizeof(buf)) continue;
            memcpy(buf, val, vlen);
            buf[vlen] = '\0';
            char *end;
            const double k = strtod(buf, &end);
            if (end == buf || !isfinite(k)) continue;
            long r = lround(k);
            r = r < 0 ? 0 : r > 9 ? 9 : r;
            snprintf(fixed, sizeof(fixed), "%ld", r);
            val = fixed;
            vlen = strlen(fixed);
        }
        if (vlen == 0) continue;
        if (!append_field(out, cap, &n, name, val, vlen)) return -1;
        if (!strcmp(name, "CALL")) copy_field(id->call, sizeof(id->call), val, vlen);
        else if (!strcmp(name, "BAND")) { copy_field(id->band, sizeof(id->band), val, vlen); have_band = true; }
        else if (!strcmp(name, "MODE") && !id->mode[0]) copy_field(id->mode, sizeof(id->mode), val, vlen);
        else if (!strcmp(name, "SUBMODE")) copy_field(id->mode, sizeof(id->mode), val, vlen);
        else if (!strcmp(name, "QSO_DATE")) copy_field(id->date, sizeof(id->date), val, vlen);
        else if (!strcmp(name, "TIME_ON")) copy_field(id->time, sizeof(id->time), val, vlen);
        else if (!strcmp(name, "FREQ")) copy_field(freq, sizeof(freq), val, vlen);
    }
    if (!id->call[0]) return -1;
    if (!have_band && freq[0]) {
        const char *band = wl_band_of_mhz(strtod(freq, NULL));
        if (band[0]) {
            if (!append_field(out, cap, &n, "BAND", band, strlen(band))) return -1;
            copy_field(id->band, sizeof(id->band), band, strlen(band));
        }
    }
    if (n + 6 > cap) return -1;
    memcpy(out + n, "<EOR>", 6);
    return (int)(n + 5);
}

// ---- UDP ---------------------------------------------------------------------------------------------------

static uint32_t be32(const uint8_t *p)
{
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

wl_udp_kind_t wl_udp_payload(const uint8_t *data, size_t len, const char **adif, size_t *adif_len)
{
    *adif = NULL;
    *adif_len = 0;
    if (len >= 4 && be32(data) == 0xadbccbdau) {
        if (len < 12) return WL_UDP_BAD;
        const uint32_t schema = be32(data + 4), type = be32(data + 8);
        if (type != 12) return WL_UDP_IGNORE;
        if (schema < 2 || schema > 3) return WL_UDP_BAD;
        size_t off = 12;
        if (off + 4 > len) return WL_UDP_BAD;
        uint32_t idlen = be32(data + off);
        off += 4;
        if (idlen != 0xffffffffu) {
            if (idlen > len - off) return WL_UDP_BAD;
            off += idlen;
        }
        if (off + 4 > len) return WL_UDP_BAD;
        const uint32_t alen = be32(data + off);
        off += 4;
        if (alen == 0xffffffffu || alen == 0 || alen > len - off) return WL_UDP_BAD;
        *adif = (const char *)data + off;
        *adif_len = alen;
        return WL_UDP_ADIF;
    }
    // Plain ADIF text (WSJT-X "secondary UDP server", JTAlert, GridTracker, the board's own FT8 log)
    for (size_t i = 0; i < len; ++i) {
        if (data[i] == '<') {
            *adif = (const char *)data;
            *adif_len = len;
            return WL_UDP_ADIF;
        }
    }
    return WL_UDP_IGNORE;
}

// ---- QSY ---------------------------------------------------------------------------------------------------

bool wl_qsy_parse(const char *path, uint32_t *hz, char *mode_code)
{
    *hz = 0;
    *mode_code = 0;
    if (*path != '/') return false;
    ++path;
    uint64_t f = 0;
    int digits = 0;
    while (isdigit((unsigned char)*path)) {
        f = f * 10 + (uint64_t)(*path++ - '0');
        if (++digits > 10) return false;
    }
    if (digits == 0 || f == 0 || f > 0xffffffffull) return false;
    *hz = (uint32_t)f;
    if (*path == '\0' || *path == '?' || (*path == '/' && (path[1] == '\0' || path[1] == '?'))) return true;
    if (*path != '/') return false;
    ++path;
    char mode[12];
    size_t n = 0;
    while (*path && *path != '?' && *path != '/') {
        if (n + 1 >= sizeof(mode) || !isalnum((unsigned char)*path)) return false;
        mode[n++] = (char)tolower((unsigned char)*path++);
    }
    mode[n] = '\0';
    if (*path == '/') ++path;
    if (*path && *path != '?') return false;
    static const struct { const char *name; char code; } map[] = {
        {"lsb", '1'}, {"usb", '2'}, {"cw", '3'}, {"cwr", '7'}, {"fm", '4'}, {"fmn", 'B'}, {"am", '5'}, {"amn", 'D'},
        {"rtty", '6'}, {"rttyr", '9'}, {"pktlsb", '8'}, {"pktusb", 'C'}, {"pktfm", 'A'}, {"pkt", 'C'}, {"dig", 'C'},
        {"data", 'C'}, {"psk", 'E'},
    };
    if (!strcmp(mode, "ssb")) {
        *mode_code = *hz < 10000000u ? '1' : '2';
        return true;
    }
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); ++i) {
        if (!strcmp(map[i].name, mode)) { *mode_code = map[i].code; return true; }
    }
    return true;   // an unknown mode: the frequency only
}

// ---- Duplicates and the queue ------------------------------------------------------------------------------

static uint32_t fnv(uint32_t h, const char *s)
{
    for (; *s; ++s) h = (h ^ (uint8_t)*s) * 16777619u;
    return (h ^ '|') * 16777619u;
}

bool wl_dedupe_seen(wl_dedupe_t *d, const wl_qso_id_t *id, int64_t now_ms)
{
    uint32_t h = 2166136261u;
    h = fnv(h, id->call);
    h = fnv(h, id->band);
    h = fnv(h, id->mode);
    h = fnv(h, id->date);
    char hhmm[5];
    snprintf(hhmm, sizeof(hhmm), "%.4s", id->time);   // ADIF times may or may not carry seconds
    h = fnv(h, hhmm);
    if (h == 0) h = 1;
    for (unsigned i = 0; i < 8; ++i) {
        if (d->hash[i] == h && now_ms - d->at_ms[i] <= 10000) {
            d->at_ms[i] = now_ms;
            return true;
        }
    }
    d->hash[d->next] = h;
    d->at_ms[d->next] = now_ms;
    d->next = (d->next + 1) % 8;
    return false;
}

static void entry_free(wl_queue_t *q, wl_queue_entry_t *e)
{
    if (e->adif) q->release(e->adif);
    memset(e, 0, sizeof(*e));
}

bool wl_queue_push(wl_queue_t *q, const char *adif, const char *call, int64_t now_ms)
{
    const size_t len = strlen(adif);
    char *copy = q->alloc(len + 1);
    if (!copy) return false;
    memcpy(copy, adif, len + 1);
    if (q->count == WL_QUEUE_MAX) {
        entry_free(q, &q->e[q->head]);
        q->head = (q->head + 1) % WL_QUEUE_MAX;
        --q->count;
        ++q->dropped;
    }
    wl_queue_entry_t *e = &q->e[(q->head + q->count) % WL_QUEUE_MAX];
    e->adif = copy;
    snprintf(e->call, sizeof(e->call), "%s", call);
    e->tries = 0;
    e->due_ms = now_ms;
    ++q->count;
    return true;
}

wl_queue_entry_t *wl_queue_due(wl_queue_t *q, int64_t now_ms)
{
    if (q->count == 0) return NULL;
    wl_queue_entry_t *e = &q->e[q->head];
    return e->due_ms <= now_ms ? e : NULL;
}

void wl_queue_after(wl_queue_t *q, bool done, int64_t now_ms)
{
    if (q->count == 0) return;
    wl_queue_entry_t *e = &q->e[q->head];
    if (done) {
        entry_free(q, e);
        q->head = (q->head + 1) % WL_QUEUE_MAX;
        --q->count;
        return;
    }
    if (e->tries < 255) ++e->tries;
    int64_t wait = 30000;
    for (unsigned i = 1; i < e->tries && wait < 600000; ++i) wait *= 2;
    e->due_ms = now_ms + (wait > 600000 ? 600000 : wait);
}

void wl_queue_clear(wl_queue_t *q)
{
    while (q->count) {
        entry_free(q, &q->e[q->head]);
        q->head = (q->head + 1) % WL_QUEUE_MAX;
        --q->count;
    }
    q->head = 0;
}
