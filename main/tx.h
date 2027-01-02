/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "tx_tone.h"
#include "cat.h"

#define TX_FT8_SLOT_MISSED "FT8 slot missed"

typedef enum { TX_IDLE, TX_ARMED, TX_KEYED } tx_phase_t;

typedef struct {
    tx_phase_t phase;
    uint32_t owner;
    unsigned left_s;
    const char *reason;
    bool on_air;
    bool stopping;
    bool rx_confirmed;
    unsigned off_attempts;
    esp_err_t off_error;
    unsigned swr, swr_raw, po_raw, stop_swr, alc_raw;
    bool swr_valid, po_valid, alc_valid;
} tx_state_t;

/* The last transmissions that the board stopped, or that ended without the operator (newest first): what stopped
 * them, for Settings -> About and /status. A normal end (PTT released, CW sent, FT8 frame complete or halted) is
 * not kept, so these stay in view. */
#define TX_STOP_HISTORY 5
#define TX_STOP_REASON_LEN 48
typedef struct {
    int64_t at_us;        // esp_timer time of the stop
    uint32_t on_ms;       // how long the radio had been keyed
    unsigned swr;         // SWR x100 at an SWR stop, else 0
    char kind;            // 'v' voice, 't' tone or PTT only, 'c' CW, 'f' FT8
    char reason[TX_STOP_REASON_LEN];
} tx_stop_t;
/** Copies the history into out (newest first); returns how many there are. */
size_t tx_stop_history(tx_stop_t out[TX_STOP_HISTORY]);

esp_err_t tx_init(void);
bool tx_acquire(uint32_t owner);
bool tx_key(uint32_t owner);
bool tx_key_ft8(uint32_t owner, int64_t feed_at, int64_t utc_offset);
/** Restart the FT8 audio of the frame this owner has keyed (its message changed): the radio stays keyed, the new
 *  frame's audio is fed from feed_at. Only while keyed for FT8 and not stopping; every TX stop still applies. */
bool tx_ft8_restart(uint32_t owner, int64_t feed_at, int64_t utc_offset);
int64_t tx_ft8_feed_time(int64_t *utc_offset);
bool tx_key_tone(uint32_t owner, tx_tone_t tone, int dbfs);
/** Key for audio from a TCI client (tx_submit_voice): as the voice path, but DATA-USB / DATA-LSB are allowed too */
bool tx_key_tci_audio(uint32_t owner);
/** Open a CW keyer session (main/cw_key.c): no TX1, the radio's BK-IN keys on the DTR / RTS line. Every TX stop
 *  applies (time limit, heartbeat, SWR, CAT loss) and starts by raising the line. */
bool tx_key_cw(uint32_t owner, cat_cw_line_t line);
bool tx_submit_voice(uint32_t owner, const uint8_t *frame, size_t length);
void tx_heartbeat(uint32_t owner);
void tx_release(uint32_t owner, const char *reason);
void tx_unkey(const char *reason);
tx_state_t tx_get_state(void);
bool tx_begin_usb_recovery(void);
bool tx_quiesce(const char *reason);
void tx_resume(void);
