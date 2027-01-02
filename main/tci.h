/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * TCI server (Expert Electronics TCI 2.1 over a plain WebSocket, port 40001 by default): the radio's frequency,
 * mode and split for WSJT-X / JTDX / MSHV with TCI and loggers, and its receive audio as TCI audio blocks, beside
 * the web page (rx_hub). Off by default; on, read-only and the port come from the serial menu (x), the allowed
 * client IPv4 is NET rigctl's. Transmit (x -> TX, off by default, the owner's decision of 2027-01-02) only with an
 * allowed IPv4 set, not read-only, remote TX on and its password set; one client keys through tx.c with all its
 * stops. Otherwise TX_ENABLE is false and TRX, TUNE and DRIVE never key. See tci_proto.h for the protocol.
 */

#include <stdbool.h>
#include "esp_err.h"

#define TCI_MAX_CLIENTS 2

typedef struct {
    bool enabled, listening, read_only;
    unsigned port;
    unsigned clients, audio_clients;
    unsigned ticks;                // 30 ms ticks run on the server's task (it is alive)
    unsigned tick_gap_max_ms;      // the longest time between two ticks (the server's task was held up)
    unsigned lag_max_ms;           // the most audio a client had waiting in the ring (its link was slow)
    unsigned opened, refused, commands, writes, blocks, dropped;
    unsigned skips, skipped_ms;    // audio a client lost (more than 0.5 s behind, or lapped in the ring)
    unsigned stalls, stall_max_ms; // a client's socket was full (slow link or program); the longest time
    bool tx_allowed;               // TCI transmit is on with all its conditions (at start; remote TX is checked live)
    bool tx_keyed;                 // a TCI client keys the radio now
    unsigned tx_starts, tx_refused, tx_blocks;   // transmissions, refusals, TX audio blocks received
    char tx_last[64];              // why the last one ended or was refused
} tci_stats_t;

/** Start the server if it is on (after rx_hub_start and the web server) */
esp_err_t tci_start(void);
tci_stats_t tci_stats(void);
