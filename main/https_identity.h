/*
 * SPDX-License-Identifier: GPL-3.0-only
 */
#pragma once

#include <stdbool.h>

#include "esp_https_server.h"

// The serial menu runs before Wi-Fi. Replace the identity at HTTPS startup.
void https_identity_request_regeneration(void);

// Starts HTTPS with the stored identity, or with the embedded fallback when
// a device identity cannot be loaded or generated.
esp_err_t https_identity_start(httpd_handle_t *server, httpd_ssl_config_t *config);

// Another HTTPS server (the Wavelog QSY port) with the identity the main server uses. Call after
// https_identity_start(); ESP_ERR_INVALID_STATE while that runs on the embedded fallback.
esp_err_t https_identity_start_extra(httpd_handle_t *server, httpd_ssl_config_t *config);

// Compare the active SAN with the current IPv4 address, including DHCP changes.
bool https_identity_covers_ip(void);
/** True when the active certificate names this board's host name (<host name>.local, serial menu h). */
bool https_identity_covers_host(void);
// SHA-256 of the active certificate in colon-separated hex. Empty on parse failure.
const char *https_identity_fingerprint(void);
// "device" (this board's own identity), "embedded fallback" (the build's shared key) or "none".
const char *https_identity_source(void);
