/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Optional wired network through a W5500 SPI Ethernet chip (see net_eth.c, menuconfig "W5500 Ethernet").
 */

#pragma once

#include <stdbool.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Start the W5500 Ethernet interface, when built in (CONFIG_NET_ETH_W5500). It gets its address by DHCP and the
 * same host name; while it has one it carries the board's traffic (default route), Wi-Fi stays up as the fallback.
 * Call after esp_netif_init() and the default event loop exist (after wifi_sta_connect()).
 *
 * @return ESP_OK, ESP_ERR_NOT_SUPPORTED when not built in, or the driver's error (the board continues on Wi-Fi)
 */
esp_err_t net_eth_start(void);

/** True while the Ethernet cable is in and the interface has an IPv4 address */
bool net_eth_up(void);

/** Wait up to timeout_ms for the Ethernet address; false when it did not come (or Ethernet is not built in) */
bool net_eth_wait_up(unsigned timeout_ms);

#ifdef __cplusplus
}
#endif
