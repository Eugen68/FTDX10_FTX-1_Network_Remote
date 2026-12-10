/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Choice among the saved Wi-Fi networks (see wifi_select.c). Plain C, no ESP-IDF headers, for the host test.
 */

#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define WIFI_SELECT_SSID_MAX   32
/** Failed joins in a row after which a network is passed over while another known one is in range */
#define WIFI_SELECT_MAX_FAILS  3
#define WIFI_SELECT_PRIO_MIN   1
#define WIFI_SELECT_PRIO_MAX   9
#define WIFI_SELECT_PRIO_DEFAULT 5

typedef struct {
    char ssid[WIFI_SELECT_SSID_MAX + 1];   /* "" = unused slot */
    uint8_t prio;                          /* 1..9, higher is preferred */
    uint8_t fails;                         /* joins that failed in a row */
} wifi_select_net_t;

typedef struct {
    char ssid[WIFI_SELECT_SSID_MAX + 1];
    int8_t rssi;
} wifi_select_seen_t;

/**
 * Pick the network to join from a scan: the known network in range with the highest priority; among equal
 * priorities the strongest signal. A network that failed WIFI_SELECT_MAX_FAILS times in a row is passed over
 * while another known one is in range; when all in range have failed, their counters are reset and the choice
 * starts again (a wrong password must not lock the board out of the others, nor out of the only one in range).
 *
 * @return the index in nets, or -1 when no known network is in range; *rssi gets its best signal
 */
int wifi_select_pick(wifi_select_net_t *nets, int n_nets, const wifi_select_seen_t *seen, int n_seen, int *rssi);

/** The board's own access point (no saved network in range): "YaesuBridge-" and the last 2 MAC bytes in hex */
#define WIFI_SELECT_AP_SSID_LEN 17
void wifi_select_ap_ssid(const uint8_t mac[6], char out[WIFI_SELECT_AP_SSID_LEN]);

/** A WPA2 passphrase the access point accepts: 8 to 63 printable ASCII characters (never an open AP) */
bool wifi_select_ap_pass_ok(const char *pass);

/** Next saved network to try by name when none is in range (a hidden SSID), round-robin from *cursor; -1 if none */
int wifi_select_next_hidden(const wifi_select_net_t *nets, int n_nets, int *cursor);

#ifdef __cplusplus
}
#endif
