/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The Wavelog client's pure logic, without I/O (test/host_wavelog): the API URLs and JSON bodies (v1 keys and v2
 * "wl2_" tokens, as WaveLogGate sends them), the classification of Wavelog's answers, one ADIF record cleaned for
 * upload, WSJT-X "Logged ADIF" datagrams, the QSY path /{Hz}/{mode}, the duplicate filter and the upload queue
 * kept in RAM only (never in flash: the owner does not want the flash worn by logs; a reboot loses it).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define WL_URL_MAX      160   // the Wavelog URL, e.g. https://log.example.com/index.php
#define WL_KEY_MAX      96    // API key (v1) or token (v2, "wl2_...")
#define WL_STATION_MAX  10    // station profile id (digits)
#define WL_RADIO_MAX    32    // radio name shown in Wavelog
#define WL_ADIF_MAX     2048  // one ADIF record, cleaned
#define WL_QUEUE_MAX    50    // QSOs waiting for an upload

bool wl_key_is_v2(const char *key);

/** "http://..." or "https://..." with a host, printable ASCII, no spaces / quotes; a trailing '/' is allowed */
bool wl_url_valid(const char *url);

typedef enum { WL_EP_QSO, WL_EP_QSO_DRYRUN, WL_EP_RADIO, WL_EP_STATIONS, WL_EP_TOKEN, WL_EP_VERSION } wl_endpoint_t;

/** The endpoint's URL (base without its trailing '/'). The v1 station list carries the key in the path.
 *  Length, or -1 if it does not fit. WL_EP_TOKEN exists only for v2 tokens, WL_EP_VERSION
 *  (POST /api/version) only for v1 keys (else -1). */
int wl_build_url(char *out, size_t cap, const char *base, const char *key, wl_endpoint_t ep);

/** POST body of a QSO upload: v1 {"key","station_profile_id","type":"adif","string"}, v2 {"station_profile_id",
 *  "import_type":"adif","adif"[,"dryrun":true]} (v2: the id as a number, Authorization: Bearer). -1 if too long. */
int wl_json_qso(char *out, size_t cap, const char *key, const char *station_id, const char *adif, bool dryrun);

typedef struct {
    uint32_t freq_hz;      // the TX frequency
    char mode[10];         // Wavelog / Hamlib name ("USB", "PKTUSB", "CW" ...)
    unsigned power_w;      // 0: not sent
    uint32_t freq_rx_hz;   // split only, else 0
    char mode_rx[10];
} wl_radio_t;

/** POST body of /api/radio (v1 with the key and cat_url when given, v2 without either). -1 if too long. */
int wl_json_radio(char *out, size_t cap, const char *key, const char *radio, const wl_radio_t *r, const char *cat_url);
/** {"key":"..."}: the body of v1 POST /api/version */
int wl_json_key(char *out, size_t cap, const char *key);
/** The version of a /api/version answer {"status":"ok","version":"2.0"}; false if none */
bool wl_version_parse(const char *body, char *out, size_t cap);
/** The WebSocket status message, as WaveLogGate's hub sends it ({"type":"radio_status",...}) */
int wl_json_ws_status(char *out, size_t cap, const char *radio, const wl_radio_t *r, int64_t timestamp_ms);

/** The radio status from the CAT state: MAIN; in split (TX on SUB / VFO-B) the SUB as TX and MAIN as RX */
void wl_radio_from_cat(wl_radio_t *r, uint32_t freq_main, char mode_main, uint32_t freq_sub, char mode_sub,
                       bool split_tx_sub, int power_w);

/** Wavelog's name for a Yaesu mode code ('1'..'I'), "" if none */
const char *wl_mode_name(char code);

typedef enum { WL_OK, WL_RETRY, WL_FAIL } wl_result_t;

/** A QSO upload's answer. status 0: no connection. WL_RETRY: try later (no connection, 5xx, 429). why: the reason. */
wl_result_t wl_classify_qso(int status, const char *body, bool v2, char *why, size_t why_size);
/** A radio status / station list / token answer: 2xx and no error (an HTML answer means a wrong URL) */
wl_result_t wl_classify_other(int status, const char *body, bool v2, char *why, size_t why_size);

/** The station profiles of a station list answer as "id call (name); ..." Count, or -1 if none parse. */
int wl_format_stations(const char *body, bool v2, char *out, size_t cap);
/** The station profiles as a JSON array [{"id","call","name","active"},...] (as many as fit). Count, -1 if no list. */
int wl_stations_json(const char *body, bool v2, char *out, size_t cap);
/** The scopes a v2 token lacks of station:read, qso:write and radio:write, comma separated ("" = none) */
void wl_token_missing_scopes(const char *body, char *out, size_t cap);

typedef struct {
    char call[16];
    char band[8];
    char mode[16];
    char date[9];    // QSO_DATE
    char time[7];    // TIME_ON
} wl_qso_id_t;

/**
 * Clean the first ADIF record of in (a header up to <EOH> is skipped): field by field, without ADIF_VER /
 * PROGRAMID / PROGRAMVERSION / CREATED_TIMESTAMP, TX_PWR in watts (kW / mW converted), K_INDEX rounded to 0..9,
 * BAND added from FREQ when missing; ends with "<EOR>". CALL is required. Length, or -1.
 */
int wl_adif_clean(const char *in, size_t len, char *out, size_t cap, wl_qso_id_t *id);

/** The band of a frequency in MHz ("20m"), "" outside the amateur bands */
const char *wl_band_of_mhz(double mhz);

typedef enum { WL_UDP_IGNORE, WL_UDP_ADIF, WL_UDP_BAD } wl_udp_kind_t;

/** A UDP datagram: plain ADIF text, or a WSJT-X / JTDX message (magic 0xadbccbda) of type 12 "Logged ADIF"
 *  (type 5 "QSO Logged" is ignored: the same programs send type 12 with it). adif points into data. */
wl_udp_kind_t wl_udp_payload(const uint8_t *data, size_t len, const char **adif, size_t *adif_len);

/** QSY path "/{Hz}" or "/{Hz}/{mode}" (query ignored). mode_code: the Yaesu mode, 0 to keep it. */
bool wl_qsy_parse(const char *path, uint32_t *hz, char *mode_code);

/** Duplicate filter: the same CALL / band / mode / date / time within 10 s (a program that sends a QSO both as
 *  ADIF and as a WSJT-X message) */
typedef struct {
    uint32_t hash[8];
    int64_t at_ms[8];
    unsigned next;
} wl_dedupe_t;

bool wl_dedupe_seen(wl_dedupe_t *d, const wl_qso_id_t *id, int64_t now_ms);

/** Upload queue in RAM. Each entry is allocated with alloc (PSRAM on the board). */
typedef struct {
    char *adif;
    char call[16];
    uint8_t tries;
    int64_t due_ms;
} wl_queue_entry_t;

typedef struct {
    wl_queue_entry_t e[WL_QUEUE_MAX];
    unsigned head, count;
    unsigned dropped;           // full queue: the oldest QSO was lost
    void *(*alloc)(size_t);
    void (*release)(void *);
} wl_queue_t;

/** Append a QSO, due at now_ms. A full queue drops its oldest entry. False if out of memory. */
bool wl_queue_push(wl_queue_t *q, const char *adif, const char *call, int64_t now_ms);
/** The oldest entry when it is due, else NULL */
wl_queue_entry_t *wl_queue_due(wl_queue_t *q, int64_t now_ms);
/** After an attempt on the head: done (OK or a permanent failure) removes it, else it waits (30 s, doubling up to
 *  10 min) */
void wl_queue_after(wl_queue_t *q, bool done, int64_t now_ms);
void wl_queue_clear(wl_queue_t *q);

/** JSON string contents with escapes (\" \\ control characters); UTF-8 passes. -1 if it does not fit. */
int wl_json_escape(char *out, size_t cap, const char *s);
/** The string or number value of the first "key" in a JSON text (no structure is checked); false if absent */
bool wl_json_get(const char *json, size_t len, const char *key, char *out, size_t cap);
