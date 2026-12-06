/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * The HTTPS server (see web_server.c): start it and register all URLs.
 */

#pragma once

#include <stdbool.h>
#include "esp_err.h"
#include "rx_ring.h"
#include "usb_audio.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Start the HTTP server that streams the USB audio input
 *
 * Endpoints:
 *  - GET /            Web player
 *  - GET /status      JSON stream status
 *  - GET /stream.pcm  Raw little-endian PCM (format in X-* response headers). ?rate=24000 or ?rate=16000
 *                     streams at a lower rate (low-pass filtered), for a weak Wi-Fi link
 *  - GET /stream.wav  WAV container with open-ended length
 *  - GET /catlog      The recent CAT traffic (?since=N), for the page's CAT LOG panel
 *  - GET /scope.bin   The FTDX10's ACC scope rows as a binary stream (?fps=1-25)
 *
 * Only one stream client is served at a time.
 */
esp_err_t web_server_start(void);

/** A flash write now would disturb a transmission (keyed, stopping, or an FT8 frame due within 2 s) */
bool web_server_flash_busy(void);

/*
 * The radio's receive audio for another server (TCI), as one more listener of the shared ring: join starts the
 * USB reader if no stream runs (only 16-bit mono or stereo audio; the format is returned), the ring is then read
 * with rx_ring_read() from rx_ring_head(), gone tells that the radio's audio stopped (leave, join again later).
 * One caller only (one tap). Returns NULL or the reason it failed.
 */
const char *web_rx_tap_join(usb_audio_format_t *fmt_out);
const rx_ring_t *web_rx_tap_ring(void);
bool web_rx_tap_gone(void);
void web_rx_tap_leave(void);

#ifdef __cplusplus
}
#endif
