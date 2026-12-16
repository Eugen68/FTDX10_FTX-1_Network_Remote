/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The ACC Scope page on its own port (serial menu a, off by default): the FTDX10's scope, waterfall and audio
 * scope as the Yaesu ACC Spectrum project shows them, over plain HTTP without a password. View only: it serves
 * the page, a one-line /status and the radio's frames on a WebSocket at /ws, and takes no commands.
 */

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"

/** Start the server when it is enabled in the serial menu (call after Wi-Fi is up). */
esp_err_t acc_web_start(void);

/** The ACC Scope page's viewers (its WebSockets) as entries of the page's Clients list, comma-separated:
 *  {"acc":<fd>,"kind":"accpage","ip":"a.b.c.d"}. Returns the length ("" and 0 when the server is off). */
size_t acc_web_clients_json(char *out, size_t size);
/** Closes that viewer's connection; false if no viewer has that socket. */
bool acc_web_kick(int fd);
