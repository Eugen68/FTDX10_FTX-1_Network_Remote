/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include "esp_err.h"
#include "ft8_wave.h"

typedef struct {
    bool armed;
    bool owned;
    bool preparing;
    bool stale;      // the frame on the air still carries the message before the last change
    const char *reason;
    const char *clock;
    int64_t age_ms;
    int64_t offset_ms;
    unsigned rtt_ms, lead_ms, prepare_ms;
    unsigned sent;   // frames keyed since the arming
} ft8_tx_status_t;

#define FT8_UTC_TEXT_SIZE 25

void ft8_format_utc(int64_t utc_us, char timestamp[FT8_UTC_TEXT_SIZE]);
esp_err_t ft8_tx_init(void);
void ft8_tx_start_clock(void);
const char *ft8_tx_arm(uint32_t owner, const char *message, unsigned hz, bool odd, int dbfs);
void ft8_tx_set_level(uint32_t owner, int dbfs);
void ft8_tx_halt(uint32_t owner, const char *reason);
void ft8_tx_heartbeat(uint32_t owner);
void ft8_tx_browser_clock(uint32_t owner, int64_t mono_to_utc_ms, unsigned rtt_ms);
ft8_tx_status_t ft8_tx_status(uint32_t owner);
/** True while an FT8 frame plays or is due within `within_us` (flash writes then would stall its USB audio). */
bool ft8_tx_frame_near(int64_t within_us);
void ft8_tx_copy(int16_t *pcm, unsigned offset, unsigned count, unsigned channels, int *gain);
