/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// Buffers that need not be in internal RAM: in PSRAM when the board has it, else in internal RAM, so a board
// without PSRAM still runs. Static arrays would always take internal RAM (moving .bss to PSRAM would make
// PSRAM mandatory).
#include <stdlib.h>
#if __has_include("sdkconfig.h")
#include "sdkconfig.h"
#endif
#if CONFIG_SPIRAM
#include "esp_heap_caps.h"
#endif

static inline void *psram_calloc(size_t n, size_t size)
{
#if CONFIG_SPIRAM
    void *p = heap_caps_calloc(n, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (p) return p;
#endif
    return calloc(n, size);
}
