/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
/*
 * The web CW keyer's settings (Settings → TX / CW), kept on the board so a phone and a PC share them:
 * the panel shown, speed, keyer mode, paddles reversed, keying line, playout delay, sidetone, macros M1–M8,
 * and how macros and free text go out: the page's keyer (DTR / RTS) or the FTDX10's own keyer (CAT, a memory 1-5);
 * also the RTTY keyer panel and its macros M1-M8 (sent by the FTDX10's RTTY encoder, EM / EN, the same memory,
 * or keyed by the board as FSK on the DTR / RTS lines: shift on one, PTT on the other).
 * GET / POST /cwcfg; its own NVS entry (the 1 KB UI preferences have no room). No I/O here (test/host_cw_keyer).
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CW_CFG_JSON_BYTES   3000   // largest stored or accepted JSON, including the NUL
#define CW_CFG_MACROS       8
#define CW_CFG_TITLE_MAX    8
#define CW_CFG_TEXT_MAX     120

typedef struct {
    bool panel;           // the keyer panel under the decoders (Settings → TX / mic)
    uint8_t wpm;          // 10..35
    char mode;            // 'A' iambic A, 'B' iambic B, 'S' straight key
    bool rev;             // paddles swapped
    uint8_t line;         // 0 Auto (the radio's PC KEYING), 1 RTS, 2 DTR
    uint16_t delay_ms;    // playout delay 100..450, steps of 50
    uint16_t pitch;       // sidetone Hz, 300..1000
    uint8_t vol;          // sidetone volume 0..100
    bool radio_keyer;     // macros and free text played by the FTDX10's keyer (KM / KY), not on DTR / RTS
    uint8_t memory;       // the radio's keyer memory used for it, 1..5
    char title[CW_CFG_MACROS][CW_CFG_TITLE_MAX + 1];
    char text[CW_CFG_MACROS][CW_CFG_TEXT_MAX + 1];
    bool rtty_panel;      // the RTTY keyer panel under the decoders (FTDX10)
    bool rtty_fsk;        // RTTY keyed by the board on the Standard COM Port (FSK), not the radio's encoder (EM / EN)
    uint8_t rtty_shift;   // FSK shift line (the radio's RTTY SHIFT PORT): 1 RTS, 2 DTR; PTT on the other line
    char rtty_title[CW_CFG_MACROS][CW_CFG_TITLE_MAX + 1];
    char rtty_text[CW_CFG_MACROS][CW_CFG_TEXT_MAX + 1];
} cw_cfg_t;

void cw_cfg_defaults(cw_cfg_t *cfg);
/** Parse a whole settings object; keys left out keep their default. False on anything malformed, unknown or out
 *  of range (then cfg holds the defaults). Macro text: letters, digits, space and . , ? / = + - ' ( ) : ; @ ! &
 *  { } (for {call}, {mycall}, {qth}, {rig}) and < > (prosigns: <AR>, <SK>, <BT>, <KN>). */
bool cw_cfg_parse(const char *json, cw_cfg_t *cfg);
/** The settings as JSON. Length, or -1 when it does not fit. */
int cw_cfg_format(const cw_cfg_t *cfg, char *out, size_t size);
