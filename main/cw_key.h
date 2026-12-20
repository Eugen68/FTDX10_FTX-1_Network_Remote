/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// CW keyer playout (docs/cw-keyer-plan.md): elements from the page's paddles and macros, keyed on the DTR or RTS
// line of the radio's Standard COM Port, inside a TX session with every TX stop (time limit, heartbeat, SWR, CAT).
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cat.h"

typedef struct {
    bool open;            // this owner's CW session is on
    const char *line;     // "RTS", "DTR", "RADIO" (the radio's own keyer) or ""
    unsigned delay_ms;    // playout delay of the current burst
    unsigned late;        // elements that came after their time, this session
    unsigned queued;      // elements waiting
} cw_key_status_t;

esp_err_t cw_key_init(void);
/** One binary type-5 frame from the authenticated TX WebSocket. NULL when accepted, else the refusal (the session
 *  is stopped). The first frame without a session opens one (tx_acquire + tx_key_cw). */
const char *cw_key_submit(uint32_t owner, const uint8_t *buf, size_t len);
/** One binary type-6 frame (radio keyer text, FTDX10): the first opens a session played by the radio's own keyer
 *  (KM / KY through the CAT task), the next ones queue more text; STOP ends the session (TX0 stops the radio). */
const char *cw_key_submit_text(uint32_t owner, const uint8_t *buf, size_t len);
cw_key_status_t cw_key_status(uint32_t owner);

/* Called by tx.c with its lock held (lock order: TX, then the keyer) */
void cw_key_open(uint32_t owner, cat_cw_line_t line, int64_t deadline_us);
/** Empty the queue, raise the line, end the session: first step of every TX stop */
void cw_key_abort(void);
