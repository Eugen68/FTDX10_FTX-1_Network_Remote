/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * The saved Wi-Fi networks (see wifi_nets.c). Network 1 is the SSID and password of serial menu options 1 and 2
 * (app_config); networks 2..5 and the priorities are kept here. Changed from the serial menu only.
 */

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "app_config.h"

#ifdef __cplusplus
extern "C" {
#endif

#define WIFI_NETS_MAX 5

typedef struct {
    char ssid[APP_CONFIG_SSID_MAX_LEN + 1];   /* "" = unused */
    char pass[APP_CONFIG_PASS_MAX_LEN + 1];   /* "" = open network */
    uint8_t prio;                             /* 1..9, higher is preferred */
} wifi_net_t;

/** Network n (1..WIFI_NETS_MAX). Network 1 takes its SSID and password from cfg. False if the slot is unused. */
bool wifi_nets_get(const app_config_t *cfg, int n, wifi_net_t *out);

/** Save network n (2..WIFI_NETS_MAX; an empty SSID clears the slot) at once. For n == 1 only the priority is kept. */
esp_err_t wifi_nets_set(int n, const wifi_net_t *net);

/** Number of networks in use, network 1 included */
int wifi_nets_count(const app_config_t *cfg);

/** The password of the board's own access point ("" = none: the access point stays off) */
void wifi_nets_ap_pass(char *out, size_t size);

/** Save the access point password at once ("" turns the access point off) */
esp_err_t wifi_nets_set_ap_pass(const char *pass);

/** Erase networks 2..5, the priorities and the access point password (serial menu 8) */
esp_err_t wifi_nets_erase(void);

#ifdef __cplusplus
}
#endif
