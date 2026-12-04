/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The board's own log in the page (serial menu b, off by default): every ESP_LOG line is also kept in a 32 KB
 * ring in PSRAM, read by the page's BOARD LOG panel through GET /syslog. The serial port keeps getting it as well
 * (until the COM port is used for CAT).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

/** Start keeping the log when it is enabled in the serial menu. */
esp_err_t board_log_init(void);

/** True while the log is kept. */
bool board_log_enabled(void);

/** Copy the log from byte position `since` (0 = the oldest kept) into out; returns the bytes copied and sets
 *  *next to the position to ask for next time. Text lost to the ring wrapping is skipped. */
size_t board_log_read(uint32_t since, char *out, size_t size, uint32_t *next);
