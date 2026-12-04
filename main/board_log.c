/* SPDX-License-Identifier: GPL-3.0-only */
#include "board_log.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "app_config.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#define RING_BYTES (32 * 1024)
#define LINE_BYTES 256

static char *s_ring;              // PSRAM
static char *s_line;              // PSRAM: one formatted line, used under s_lock
static uint32_t s_end;            // bytes written since boot; the ring holds the last RING_BYTES of them
static SemaphoreHandle_t s_lock;
static vprintf_like_t s_prev;     // the serial port's own output
static bool s_quiet;              // the COM port answers CAT (serial menu o): the log goes only to the ring

static void rom_quiet(char c)
{
    (void)c;
}

static int capture(const char *fmt, va_list args)
{
    va_list copy;
    va_copy(copy, args);
    // Never wait here (a log line can come from anywhere): a line that finds the ring busy is only printed
    if (xSemaphoreTake(s_lock, 0) == pdTRUE) {
        const int n = vsnprintf(s_line, LINE_BYTES, fmt, copy);
        const size_t len = n < 0 ? 0 : (size_t)n < LINE_BYTES ? (size_t)n : LINE_BYTES - 1;
        for (size_t i = 0; i < len; ++i) {
            // Without the colour codes of the serial terminal
            const char c = s_line[i];
            if (c == '\033') {
                while (i < len && s_line[i] != 'm') ++i;
                continue;
            }
            s_ring[s_end++ % RING_BYTES] = c;
        }
        xSemaphoreGive(s_lock);
    }
    va_end(copy);
    return s_prev && !s_quiet ? s_prev(fmt, args) : 0;
}

esp_err_t board_log_init(void)
{
    app_config_t cfg;
    app_config_get(&cfg);
    // The COM port used for CAT has no room for the log: then it is kept here, whatever b says
    if (!cfg.board_log && !cfg.com_cat) return ESP_OK;
    s_quiet = cfg.com_cat;
    s_ring = heap_caps_malloc(RING_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_line = heap_caps_malloc(LINE_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_lock = xSemaphoreCreateMutex();
    if (!s_ring || !s_line || !s_lock) return ESP_ERR_NO_MEM;
    s_prev = esp_log_set_vprintf(capture);
    if (s_quiet) {
        // The last line on the COM port before it turns to CAT (s_prev prints it, the hook is quiet already)
        printf("\r\nCOM port: Yaesu CAT at %lu baud from now on; the log is in the page (BOARD LOG)\r\n",
               (unsigned long)cfg.com_cat_baud);
        fflush(stdout);
        // Nothing else may reach the CAT port: printf from components (the USB audio driver prints the radio's
        // descriptors on every connection) and the ROM / early log lines (esp_rom_printf, e.g. "USBH: ... STALL")
        freopen("/dev/null", "w", stdout);
        freopen("/dev/null", "w", stderr);
        esp_rom_install_channel_putc(1, rom_quiet);
    }
    ESP_LOGI("board_log", "Board log kept for the page (BOARD LOG)%s", s_quiet ? ", not on the COM port" : "");
    return ESP_OK;
}

bool board_log_enabled(void)
{
    return s_ring != NULL;
}

size_t board_log_read(uint32_t since, char *out, size_t size, uint32_t *next)
{
    *next = 0;
    if (!s_ring || !size) return 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const uint32_t end = s_end, oldest = end > RING_BYTES ? end - RING_BYTES : 0;
    uint32_t from = since < oldest || since > end ? oldest : since;
    size_t n = 0;
    while (from < end && n < size) out[n++] = s_ring[from++ % RING_BYTES];
    xSemaphoreGive(s_lock);
    *next = from;
    return n;
}
