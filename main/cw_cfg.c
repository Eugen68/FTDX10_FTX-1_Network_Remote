/* SPDX-License-Identifier: GPL-3.0-only */
#include "cw_cfg.h"
#include <stdio.h>
#include <string.h>

// Defaults after the owner's Android app (Yaesu-FTX1-CAT-Control), with {mycall} in place of a fixed call
static const char *const s_titles[CW_CFG_MACROS] = {"CQ", "RST", "73", "NAME", "RIG", "WX", "QSL", "TNX"};
static const char *const s_texts[CW_CFG_MACROS] = {
    "CQ CQ CQ DE {mycall} {mycall} K",
    "{call} DE {mycall} UR RST 599 599 = BTU {call} DE {mycall} K",
    "73 GL SK DE {mycall} SK",
    "NAME IS OP QTH IS HOME = BTU DE {mycall} K",
    "MY RIG IS YAESU {rig} = BTU DE {mycall} K",
    "WX HERE IS SUNNY TEMP 25C K",
    "PSE QSL ON LOTW = K",
    "TNX FOR QSO BI BI DE {mycall} SK",
};

// RTTY: the usual contest-free exchange, with the To call, My call, QTH and Name of the page
static const char *const s_rtty_titles[CW_CFG_MACROS] = {"CQ", "ANS", "RST", "73", "QRZ", "AGN", "TU", "KN"};
static const char *const s_rtty_texts[CW_CFG_MACROS] = {
    "CQ CQ CQ DE {mycall} {mycall} {mycall} PSE K",
    "{call} {call} DE {mycall} {mycall} {mycall} K",
    "{call} DE {mycall} UR RST 599 599 NAME {name} QTH {qth} BTU {call} DE {mycall} K",
    "{call} TNX FOR QSO 73 GL DE {mycall} SK",
    "QRZ? DE {mycall} K",
    "AGN PSE AGN DE {mycall} K",
    "{call} TU DE {mycall} QRZ?",
    "{call} DE {mycall} KN",
};

void cw_cfg_defaults(cw_cfg_t *cfg)
{
    *cfg = (cw_cfg_t){.wpm = 20, .mode = 'B', .delay_ms = 200, .pitch = 600, .vol = 50, .memory = 5, .rtty_shift = 2};
    for (int i = 0; i < CW_CFG_MACROS; i++) {
        snprintf(cfg->title[i], sizeof(cfg->title[i]), "%s", s_titles[i]);
        snprintf(cfg->text[i], sizeof(cfg->text[i]), "%s", s_texts[i]);
        snprintf(cfg->rtty_title[i], sizeof(cfg->rtty_title[i]), "%s", s_rtty_titles[i]);
        snprintf(cfg->rtty_text[i], sizeof(cfg->rtty_text[i]), "%s", s_rtty_texts[i]);
    }
}

static bool text_char(char c)
{
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
           (c != 0 && strchr(" .,?/=+-'():;@!&{}<>", c) != NULL);
}

static void skip_ws(const char **p)
{
    while (**p == ' ' || **p == '\t' || **p == '\n' || **p == '\r') ++*p;
}

static bool expect(const char **p, char c)
{
    skip_ws(p);
    if (**p != c) return false;
    ++*p;
    return true;
}

/** A string of text_char characters only (no escapes are needed or accepted), at most max long */
static bool parse_string(const char **p, char *out, size_t max)
{
    skip_ws(p);
    if (**p != '"') return false;
    ++*p;
    size_t n = 0;
    while (**p != '"') {
        if (!text_char(**p) || n == max) return false;
        out[n++] = *(*p)++;
    }
    ++*p;
    out[n] = '\0';
    return true;
}

static bool parse_uint(const char **p, unsigned min, unsigned max, unsigned *out)
{
    skip_ws(p);
    unsigned v = 0;
    int digits = 0;
    while (**p >= '0' && **p <= '9') {
        if (++digits > 5) return false;
        v = v * 10 + (unsigned)(*(*p)++ - '0');
    }
    if (!digits || v < min || v > max) return false;
    *out = v;
    return true;
}

static bool parse_bool(const char **p, bool *out)
{
    skip_ws(p);
    if (strncmp(*p, "true", 4) == 0) { *out = true; *p += 4; return true; }
    if (strncmp(*p, "false", 5) == 0) { *out = false; *p += 5; return true; }
    return false;
}

static bool parse_macros(const char **p, char (*title)[CW_CFG_TITLE_MAX + 1], char (*text)[CW_CFG_TEXT_MAX + 1])
{
    if (!expect(p, '[')) return false;
    for (int i = 0; i < CW_CFG_MACROS; i++) {
        if (i && !expect(p, ',')) return false;
        char key[4];
        if (!expect(p, '{') || !parse_string(p, key, 1) || strcmp(key, "t") || !expect(p, ':') ||
            !parse_string(p, title[i], CW_CFG_TITLE_MAX) || !expect(p, ',') ||
            !parse_string(p, key, 1) || strcmp(key, "x") || !expect(p, ':') ||
            !parse_string(p, text[i], CW_CFG_TEXT_MAX) || !expect(p, '}')) return false;
    }
    return expect(p, ']');
}

static bool parse_fields(const char *json, cw_cfg_t *cfg)
{
    const char *p = json;
    if (!expect(&p, '{')) return false;
    skip_ws(&p);
    if (*p == '}') {   // {}: all defaults
        ++p;
        skip_ws(&p);
        return *p == '\0';
    }
    for (unsigned seen = 0;;) {
        char key[8], word[8];
        unsigned v, bit;
        if (!parse_string(&p, key, sizeof(key) - 1) || !expect(&p, ':')) return false;
        if (!strcmp(key, "panel")) { bit = 1; if (!parse_bool(&p, &cfg->panel)) return false; }
        else if (!strcmp(key, "wpm")) { bit = 2; if (!parse_uint(&p, 10, 35, &v)) return false; cfg->wpm = (uint8_t)v; }
        else if (!strcmp(key, "mode")) {
            bit = 4;
            if (!parse_string(&p, word, 1) || !word[0] || !strchr("ABS", word[0])) return false;
            cfg->mode = word[0];
        } else if (!strcmp(key, "rev")) { bit = 8; if (!parse_bool(&p, &cfg->rev)) return false; }
        else if (!strcmp(key, "line")) {
            bit = 16;
            if (!parse_string(&p, word, 4)) return false;
            if (!strcmp(word, "auto")) cfg->line = 0;
            else if (!strcmp(word, "rts")) cfg->line = 1;
            else if (!strcmp(word, "dtr")) cfg->line = 2;
            else return false;
        } else if (!strcmp(key, "delay")) {
            bit = 32;
            if (!parse_uint(&p, 100, 450, &v) || v % 50) return false;
            cfg->delay_ms = (uint16_t)v;
        } else if (!strcmp(key, "pitch")) { bit = 64; if (!parse_uint(&p, 300, 1000, &v)) return false; cfg->pitch = (uint16_t)v; }
        else if (!strcmp(key, "vol")) { bit = 128; if (!parse_uint(&p, 0, 100, &v)) return false; cfg->vol = (uint8_t)v; }
        else if (!strcmp(key, "macros")) { bit = 256; if (!parse_macros(&p, cfg->title, cfg->text)) return false; }
        else if (!strcmp(key, "rpanel")) { bit = 2048; if (!parse_bool(&p, &cfg->rtty_panel)) return false; }
        else if (!strcmp(key, "rmacros")) {
            bit = 4096;
            if (!parse_macros(&p, cfg->rtty_title, cfg->rtty_text)) return false;
        }
        else if (!strcmp(key, "keyer")) {
            bit = 512;
            if (!parse_string(&p, word, 5)) return false;
            if (!strcmp(word, "page")) cfg->radio_keyer = false;
            else if (!strcmp(word, "radio")) cfg->radio_keyer = true;
            else return false;
        } else if (!strcmp(key, "mem")) { bit = 1024; if (!parse_uint(&p, 1, 5, &v)) return false; cfg->memory = (uint8_t)v; }
        else if (!strcmp(key, "rkey")) {
            bit = 8192;
            if (!parse_string(&p, word, 5)) return false;
            if (!strcmp(word, "radio")) cfg->rtty_fsk = false;
            else if (!strcmp(word, "fsk")) cfg->rtty_fsk = true;
            else return false;
        } else if (!strcmp(key, "rshift")) {
            bit = 16384;
            if (!parse_string(&p, word, 3)) return false;
            if (!strcmp(word, "rts")) cfg->rtty_shift = 1;
            else if (!strcmp(word, "dtr")) cfg->rtty_shift = 2;
            else return false;
        }
        else return false;
        if (seen & bit) return false;   // a key given twice
        seen |= bit;
        skip_ws(&p);
        if (*p == ',') { ++p; continue; }
        if (*p != '}') return false;
        ++p;
        skip_ws(&p);
        return *p == '\0';
    }
}

bool cw_cfg_parse(const char *json, cw_cfg_t *cfg)
{
    cw_cfg_defaults(cfg);
    if (parse_fields(json, cfg)) return true;
    cw_cfg_defaults(cfg);
    return false;
}

int cw_cfg_format(const cw_cfg_t *cfg, char *out, size_t size)
{
    static const char *const lines[] = {"auto", "rts", "dtr"};
    int n = snprintf(out, size, "{\"panel\":%s,\"wpm\":%u,\"mode\":\"%c\",\"rev\":%s,\"line\":\"%s\",\"delay\":%u,"
                     "\"pitch\":%u,\"vol\":%u,\"keyer\":\"%s\",\"mem\":%u,\"macros\":[",
                     cfg->panel ? "true" : "false", cfg->wpm, cfg->mode, cfg->rev ? "true" : "false",
                     lines[cfg->line > 2 ? 0 : cfg->line], cfg->delay_ms, cfg->pitch, cfg->vol,
                     cfg->radio_keyer ? "radio" : "page", cfg->memory);
    for (int i = 0; i < CW_CFG_MACROS && n >= 0 && (size_t)n < size; i++) {
        n += snprintf(out + n, size - n, "%s{\"t\":\"%s\",\"x\":\"%s\"}", i ? "," : "", cfg->title[i], cfg->text[i]);
    }
    if (n >= 0 && (size_t)n < size) {
        n += snprintf(out + n, size - n, "],\"rpanel\":%s,\"rmacros\":[", cfg->rtty_panel ? "true" : "false");
    }
    for (int i = 0; i < CW_CFG_MACROS && n >= 0 && (size_t)n < size; i++) {
        n += snprintf(out + n, size - n, "%s{\"t\":\"%s\",\"x\":\"%s\"}", i ? "," : "", cfg->rtty_title[i],
                      cfg->rtty_text[i]);
    }
    if (n >= 0 && (size_t)n < size) {
        n += snprintf(out + n, size - n, "],\"rkey\":\"%s\",\"rshift\":\"%s\"}", cfg->rtty_fsk ? "fsk" : "radio",
                      cfg->rtty_shift == 1 ? "rts" : "dtr");
    }
    return n >= 0 && (size_t)n < size ? n : -1;
}
