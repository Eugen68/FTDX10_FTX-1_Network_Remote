/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * The network settings the page's Settings → Network tab can change (the owner's decision, 2026-12-04): NET
 * rigctl, Yaesu CAT, TCI (each with read-only and its allowed client ranges), the CAT console, Log4OM UDP and the ACC Scope page. A change carries
 * the TX password (checked by the caller) and takes effect after a restart. Wi-Fi, passwords, TX, the TX / SWR
 * limits, the host name and Yaesu CAT full access stay in the serial menu. No I/O here (test/host_net_cfg).
 */

#include <stdbool.h>
#include <stddef.h>
#include "app_config.h"

#define NET_CFG_JSON_BYTES 768   // largest accepted POST body, including the NUL
#define NET_CFG_OUT_BYTES  1280  // GET /netcfg answer

/** Parse {"pass":"...", "rigctl_on":true, "rigctl_port":4532, ...} into a copy of cfg (only the keys present
 *  change). pass receives the TX password. False, with why set, on anything malformed or out of range; then cfg
 *  is left as it was. */
bool net_cfg_apply_json(const char *json, app_config_t *cfg, char *pass, size_t pass_size,
                        char *why, size_t why_size);

/** The settings as GET /netcfg returns them, with the serial-menu-only ones for display. Length or -1. */
int net_cfg_format(const app_config_t *cfg, char *out, size_t size);
