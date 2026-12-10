/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * Why the board restarted. esp_reset_reason() tells power-on / EN pin, crash, watchdog, brownout and so on; after a
 * crash, the panic handler (wrapped, see CMakeLists.txt) keeps its reason, address and a short backtrace in RTC
 * memory, which a restart keeps, so the next boot can show them in the BOARD LOG and on the About tab. The COM port
 * may speak Yaesu CAT (serial menu o), and the panic text on it is then lost: this is the only trace of a crash.
 */
#include "reset_info.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_cpu_utils.h"
#include "esp_debug_helpers.h"
#include "esp_log.h"
#include "esp_memory_utils.h"
#include "esp_private/panic_internal.h"
#include "esp_system.h"
#include "xtensa_context.h"

#define PANIC_MAGIC  0x50414e43u   // "PANC": a panic record was written before this restart
#define COUNT_MAGIC  0x52535443u   // "RSTC": the restart counter is valid (not power-on garbage)
#define BT_DEPTH     8

typedef struct {
    uint32_t count_magic;
    uint32_t restarts;      // since power-on
    uint32_t panic_magic;
    char reason[40];        // the panic's reason ("LoadProhibited", "abort() was called …")
    uint32_t addr;          // the instruction that raised it
    uint32_t bt[BT_DEPTH];  // backtrace PCs
    uint8_t depth;
} rtc_record_t;

static RTC_NOINIT_ATTR rtc_record_t s_rtc;

static esp_reset_reason_t s_reason;
static uint32_t s_restarts;
static bool s_has_panic;
static char s_panic[40];
static uint32_t s_addr, s_bt[BT_DEPTH];
static uint8_t s_depth;

static const char *TAG = "reset";

void __real_esp_panic_handler(panic_info_t *info);

/* Runs in the panic handler: plain copies only, then the usual handler (print, restart). */
void __wrap_esp_panic_handler(panic_info_t *info)
{
    const char *reason = g_panic_abort && g_panic_abort_details ? g_panic_abort_details : info->reason;
    size_t n = 0;
    for (; reason && reason[n] && n < sizeof(s_rtc.reason) - 1; ++n) {
        const char c = reason[n];
        s_rtc.reason[n] = c >= 0x20 && c < 0x7f && c != '"' && c != '\\' ? c : ' ';
    }
    s_rtc.reason[n] = '\0';
    s_rtc.addr = (uint32_t)info->addr;
    s_rtc.depth = 0;
    const XtExcFrame *xt = info->frame;
    if (xt) {
        // As esp_backtrace_print_from_frame(): stop at the first frame that does not look sane
        esp_backtrace_frame_t f = {.pc = xt->pc, .sp = xt->a1, .next_pc = xt->a0, .exc_frame = (void *)xt};
        s_rtc.bt[s_rtc.depth++] = esp_cpu_process_stack_pc(f.pc);
        while (s_rtc.depth < BT_DEPTH && f.next_pc && esp_stack_ptr_is_sane(f.sp) && esp_backtrace_get_next_frame(&f)) {
            s_rtc.bt[s_rtc.depth++] = esp_cpu_process_stack_pc(f.pc);
        }
    }
    s_rtc.panic_magic = PANIC_MAGIC;
    __real_esp_panic_handler(info);
}

static const char *reason_text(esp_reset_reason_t r)
{
    switch (r) {
    case ESP_RST_POWERON: return "power-on or EN pin (USB-serial DTR / RTS)";
    case ESP_RST_EXT: return "external pin";
    case ESP_RST_SW: return "software restart";
    case ESP_RST_PANIC: return "crash (panic)";
    case ESP_RST_INT_WDT: return "interrupt watchdog";
    case ESP_RST_TASK_WDT: return "task watchdog";
    case ESP_RST_WDT: return "watchdog";
    case ESP_RST_DEEPSLEEP: return "deep sleep";
    case ESP_RST_BROWNOUT: return "brownout (supply voltage dropped)";
    case ESP_RST_SDIO: return "SDIO";
    case ESP_RST_USB: return "USB";
    case ESP_RST_JTAG: return "JTAG";
    case ESP_RST_EFUSE: return "eFuse error";
    case ESP_RST_PWR_GLITCH: return "power glitch";
    case ESP_RST_CPU_LOCKUP: return "CPU lock-up";
    default: return "unknown";
    }
}

void reset_info_init(void)
{
    s_reason = esp_reset_reason();
    if (s_reason == ESP_RST_POWERON || s_rtc.count_magic != COUNT_MAGIC) {
        // Power-on (or the EN pin): RTC memory holds garbage
        memset(&s_rtc, 0, sizeof(s_rtc));
        s_rtc.count_magic = COUNT_MAGIC;
    } else {
        ++s_rtc.restarts;
    }
    s_restarts = s_rtc.restarts;
    if (s_rtc.panic_magic == PANIC_MAGIC && s_reason != ESP_RST_POWERON) {
        s_has_panic = true;
        memcpy(s_panic, s_rtc.reason, sizeof(s_panic));
        s_panic[sizeof(s_panic) - 1] = '\0';
        s_addr = s_rtc.addr;
        s_depth = s_rtc.depth > BT_DEPTH ? BT_DEPTH : s_rtc.depth;
        memcpy(s_bt, s_rtc.bt, sizeof(s_bt));
    }
    s_rtc.panic_magic = 0;

    if (!s_has_panic) {
        ESP_LOGW(TAG, "Last restart: %s (restarts since power-on: %" PRIu32 ")", reason_text(s_reason), s_restarts);
        return;
    }
    char bt[BT_DEPTH * 11 + 1] = "";
    size_t used = 0;
    for (unsigned i = 0; i < s_depth; ++i) used += snprintf(bt + used, sizeof(bt) - used, " 0x%08" PRIx32, s_bt[i]);
    ESP_LOGE(TAG, "Last restart: %s, %s at 0x%08" PRIx32 ", backtrace:%s (restarts since power-on: %" PRIu32 ")",
             reason_text(s_reason), s_panic, s_addr, bt, s_restarts);
}

int reset_info_json(char *out, size_t size)
{
    int n = snprintf(out, size, "{\"reason\":\"%s\",\"restarts\":%" PRIu32, reason_text(s_reason), s_restarts);
    if (n < 0 || (size_t)n >= size) return -1;
    if (s_has_panic) {
        n += snprintf(out + n, size - n, ",\"panic\":\"%s\",\"addr\":\"0x%08" PRIx32 "\",\"bt\":\"", s_panic, s_addr);
        for (unsigned i = 0; i < s_depth && n > 0 && (size_t)n < size; ++i) {
            n += snprintf(out + n, size - n, "%s0x%08" PRIx32, i ? " " : "", s_bt[i]);
        }
        if (n > 0 && (size_t)n < size) n += snprintf(out + n, size - n, "\"");
    }
    if (n > 0 && (size_t)n < size) n += snprintf(out + n, size - n, "}");
    return n > 0 && (size_t)n < size ? n : -1;
}
