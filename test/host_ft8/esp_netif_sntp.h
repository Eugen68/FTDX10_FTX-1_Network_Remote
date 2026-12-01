/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <sys/time.h>
#include "esp_err.h"
typedef struct { const char *server; void (*sync_cb)(struct timeval *); } esp_sntp_config_t;
#define ESP_NETIF_SNTP_DEFAULT_CONFIG(server_name) { .server = (server_name) }
static inline esp_err_t esp_netif_sntp_init(const esp_sntp_config_t *config)
{
    (void)config;
    return ESP_OK;
}
