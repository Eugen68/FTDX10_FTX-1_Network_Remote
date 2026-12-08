/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stddef.h>

/** Read why the board last restarted (and, after a crash, where), log it, count restarts since power-on. */
void reset_info_init(void);

/** The restart as JSON for /status: {"reason":"…","restarts":n[,"panic":"…","addr":"0x…","bt":"0x… 0x…"]} */
int reset_info_json(char *out, size_t size);
