/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "usb_audio.h"

/*
 * The radio's receive audio for several readers (the web stream, TCI clients): one task reads the USB audio
 * all the time into a ring in PSRAM (rx_ring.c), and every reader keeps its own place in it. A slow reader
 * loses only its own audio. rx_hub_read() answers as usb_audio_read() did, so a reader works as before.
 */

#define RX_HUB_MAX_READERS 6

typedef struct {
    uint64_t pos;           // place in the ring
    uint32_t epoch;         // the hub's epoch when the reader started: another epoch means the device changed
    int slot;               // notification slot, -1 when not open
    bool bound;             // the hub had a device when it started (else it starts at the first audio)
    uint64_t lost_bytes;    // audio the writer overwrote before this reader took it
} rx_hub_reader_t;

esp_err_t rx_hub_start(void);

/** Start reading at the live audio; the calling task is woken when audio arrives. */
esp_err_t rx_hub_open(rx_hub_reader_t *rd);
/** The same for a reader that only polls (rx_hub_read with timeout 0): its task is never notified */
void rx_hub_open_poll(rx_hub_reader_t *rd);
void rx_hub_close(rx_hub_reader_t *rd);

/** Whole frames into buf, waiting up to `timeout` for some. ESP_OK, ESP_ERR_TIMEOUT (nothing yet),
 *  ESP_ERR_NOT_FINISHED (RX paused for USB TX), ESP_ERR_INVALID_STATE (no device, or it changed since open). */
esp_err_t rx_hub_read(rx_hub_reader_t *rd, uint8_t *buf, uint32_t size, uint32_t *bytes_read, TickType_t timeout);

/** Bytes waiting for the reader; skip to the newest `keep` bytes, returning the bytes skipped */
size_t rx_hub_avail(const rx_hub_reader_t *rd);
size_t rx_hub_skip(rx_hub_reader_t *rd, size_t keep);

/** The format of the audio in the ring (false while no device streams) */
bool rx_hub_format(usb_audio_format_t *fmt);
