/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Wi-Fi station connection (see wifi_sta.c).
 */

#pragma once

#include <stdbool.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Connect to the Wi-Fi access point stored in NVS and wait for an IP address
 *
 * The host name for DHCP comes from app_config_t.hostname (default "trx-remote").
 *
 * NVS must be initialised before calling this function. After the first successful
 * connection the station keeps reconnecting automatically.
 *
 * @return ESP_OK once an IP address was obtained or the own access point is on, ESP_ERR_TIMEOUT otherwise
 */
esp_err_t wifi_sta_connect(void);

/**
 * True while the board's own WPA2 access point is on: no saved network was reachable at boot or for 60 s
 * (owner, 2026-12-07). It needs its password from the serial menu (v) and is never open; it goes off when a
 * saved network connects again, not while transmitting.
 */
bool wifi_sta_ap_active(void);

#ifdef __cplusplus
}
#endif
