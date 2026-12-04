/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The ACC Scope page on its own port (serial menu a, off by default): the FTDX10's scope, waterfall and audio
 * scope as the Yaesu ACC Spectrum project shows them, over plain HTTP without a password. View only: it serves
 * the page, a one-line /status and the radio's frames on a WebSocket at /ws, and takes no commands.
 */

#include "esp_err.h"

/** Start the server when it is enabled in the serial menu (call after Wi-Fi is up). */
esp_err_t acc_web_start(void);
