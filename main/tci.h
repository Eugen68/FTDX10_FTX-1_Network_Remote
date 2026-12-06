/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * TCI server (Expert Electronics TCI 2.1 over a plain WebSocket, port 40001 by default): the radio's frequency,
 * mode and split for loggers and digital-mode programs (WSJT-X / JTDX / MSHV with TCI, Log4OM, ...), and its
 * receive audio as TCI audio blocks. Off by default; on, read-only, port and the allowed client addresses come
 * from the serial menu (x) or Settings → Network, applied at the next start. It never keys the radio: TRX, TUNE,
 * DRIVE and TX audio are not served (TX_ENABLE:0,false). See tci_proto.h for the protocol.
 */

#include <stdbool.h>
#include "esp_err.h"

#define TCI_MAX_CLIENTS 4

typedef struct {
    bool enabled, listening, read_only;
    unsigned port;
    unsigned clients, audio_clients;
    unsigned opened, refused, commands, writes, blocks, dropped;
    char last_error[64];
} tci_stats_t;

/** Start the server if it is on (call after the web server: the audio comes from its receive ring) */
esp_err_t tci_start(void);
tci_stats_t tci_stats(void);
