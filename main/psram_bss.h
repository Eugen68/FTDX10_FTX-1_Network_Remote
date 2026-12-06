/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

// Zero-initialised static buffers in PSRAM instead of internal RAM (CONFIG_SPIRAM_ALLOW_BSS_SEG_EXTERNAL_MEMORY).
// Only for buffers that no interrupt handler and no DMA touches; empty on the host tests.
#ifdef ESP_PLATFORM
#include "esp_attr.h"
#define PSRAM_BSS EXT_RAM_BSS_ATTR
#else
#define PSRAM_BSS
#endif
