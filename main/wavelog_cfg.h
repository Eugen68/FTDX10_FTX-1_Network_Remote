/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The Wavelog client's settings (Settings -> Wavelog, admin only; NVS namespace "wavelog"): the JSON the page posts
 * and the JSON it reads back. The API key is never sent back, only whether one is set and its last 4 characters.
 * No I/O here (test/host_wavelog).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "net_acl.h"
#include "wavelog_proto.h"

#define WL_QSY_DEFAULT_PORT 54321   // WaveLogGate's QSY port (here HTTPS, with the board's certificate)
#define WL_WS_DEFAULT_PORT  54322   // WaveLogGate's WebSocket port (plain ws)
#define WL_UDP_DEFAULT_PORT 2333    // WaveLogGate's UDP port for logged QSOs (ADIF, WSJT-X)
#define WL_CFG_JSON_BYTES   768     // largest accepted POST body, including the NUL
#define WL_CFG_OUT_BYTES    640     // the settings as JSON

typedef struct {
    bool enabled;       // uploads (QSOs, radio status) to Wavelog
    bool radio_push;    // the radio's frequency / mode to /api/radio
    bool qso_upload;    // logged QSOs to /api/qso
    bool verify_tls;    // check Wavelog's certificate (public CAs); off for a self-signed one
    char url[WL_URL_MAX + 1];
    char key[WL_KEY_MAX + 1];
    char station[WL_STATION_MAX + 1];
    char radio[WL_RADIO_MAX + 1];
    bool qsy_on;        // the QSY listener (Wavelog's CAT URL): HTTPS
    bool ws_on;         // the WebSocket radio status
    bool udp_on;        // logged QSOs from WSJT-X, JTDX, GridTracker ... over UDP
    uint16_t qsy_port, ws_port, udp_port;
    char allow[NET_ACL_TEXT_MAX + 1];   // clients allowed on the three listeners, "" = any
} wl_cfg_t;

void wl_cfg_defaults(wl_cfg_t *cfg);

/** Change cfg from the page's JSON; keys left out keep their value. "key":"" keeps the key, "key_clear":true
 *  removes it. On an error cfg is unchanged and why says what is wrong. */
bool wl_cfg_apply_json(const char *json, wl_cfg_t *cfg, char *why, size_t why_size);

/** The settings as JSON, without the key ("key_set", "key_hint" "…abcd", "key_v2"). Length, or -1. */
int wl_cfg_format(const wl_cfg_t *cfg, char *out, size_t size);
