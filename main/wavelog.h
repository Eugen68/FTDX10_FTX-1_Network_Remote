/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * Wavelog client, in place of a WaveLogGate on a PC (see README, "Wavelog"):
 * - the radio's frequency / mode / power to Wavelog's /api/radio, on each change and every 5 minutes;
 * - logged QSOs to /api/qso: the page's FT8 log, the page's ADIF box and, when on, UDP (WSJT-X, JTDX, GridTracker,
 *   JTAlert: ADIF or WSJT-X "Logged ADIF"). A QSO that could not be sent waits in a queue in RAM (PSRAM) and is
 *   retried; the queue is never written to flash, so a reboot loses it;
 * - optional listeners, off by default, for the allowed client addresses only: QSY (Wavelog's CAT URL, HTTPS on
 *   54321: GET /{Hz}/{mode} sets the radio's MAIN frequency and mode, never transmits), the radio status over a
 *   WebSocket (54322) and the UDP port (2333). They start at boot: a change applies at the next restart.
 * Settings are the admin's (Settings -> Wavelog); the key is never sent back to a browser.
 */

#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"
#include "esp_http_server.h"

/** Load the settings, start the worker task and the listeners that are on. After the web server (and its certificate). */
esp_err_t wavelog_start(void);

/** GET /wavelog (status; settings for an admin), POST /wavelog (admin), POST /wavelog/test (admin),
 *  POST /wavelog/qso (operator: ADIF records). Uses 4 URI handlers. */
esp_err_t wavelog_register(httpd_handle_t server);

/** Queue one logged QSO (an ADIF record) for upload, when uploads are on. False if it was not queued. */
bool wavelog_submit(const char *adif, size_t len);
