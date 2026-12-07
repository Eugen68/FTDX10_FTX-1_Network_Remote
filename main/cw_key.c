/* SPDX-License-Identifier: GPL-3.0-only */
#include "cw_key.h"
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "cw_sched.h"
#include "tx.h"

_Static_assert(CW_LINE_AUTO == CAT_CW_LINE_AUTO && CW_LINE_RTS == CAT_CW_LINE_RTS && CW_LINE_DTR == CAT_CW_LINE_DTR,
               "the frame's line codes are cat_cw_line_t");

#define TAG "cw_key"
#define CW_IDLE_END_US  1000000LL   // the session (one over) ends 1 s after its last element
#define CW_REOPEN_WAIT_MS 1500      // a new burst waits this long for the previous over's TX0 confirmation

// Lock order: the TX lock, then s_mutex, then the CAT keying-port lock. Nothing here calls tx.c with s_mutex held.
static SemaphoreHandle_t s_mutex;
static TaskHandle_t s_task;
static cw_queue_t *s_q;                 // ~8 KB, PSRAM
static cw_elem_t s_elems[CW_FRAME_MAX_ELEMS];
static bool s_open, s_down;
static uint32_t s_owner;
static cat_cw_line_t s_line;
static int64_t s_deadline, s_opened_at;
static unsigned s_delay_ms;

static void set_line(bool down, uint32_t *release, const char **reason)
{
    if (down == s_down) return;
    const esp_err_t err = cat_cw_key(down, s_line);
    s_down = down;
    if (err != ESP_OK && !*release) {
        *release = s_owner;
        *reason = "CW keying line write failed";
        ESP_LOGW(TAG, "key %s: %s", down ? "down" : "up", esp_err_to_name(err));
    }
}

static void cw_task(void *arg)
{
    for (;;) {
        TickType_t wait = portMAX_DELAY;
        uint32_t release = 0;
        const char *reason = NULL;
        xSemaphoreTake(s_mutex, portMAX_DELAY);
        if (s_open) {
            const int64_t now = esp_timer_get_time();
            int64_t next;
            set_line(cw_queue_line(s_q, now, &next), &release, &reason);
            if (!s_q->count) {
                const int64_t idle_from = s_q->last_up_us > s_opened_at ? s_q->last_up_us : s_opened_at;
                if (now - idle_from >= CW_IDLE_END_US) {
                    if (!release) {
                        release = s_owner;
                        reason = "CW sent";
                    }
                } else {
                    next = idle_from + CW_IDLE_END_US;
                }
            }
            if (!release) {
                const int64_t ms = (next - now + 999) / 1000;
                wait = pdMS_TO_TICKS(ms < 1 ? 1 : ms > 1000 ? 1000 : ms);
            }
        }
        xSemaphoreGive(s_mutex);
        if (release) {
            tx_release(release, reason);   // stops the session: cw_key_abort() raises the line
            continue;
        }
        ulTaskNotifyTake(pdTRUE, wait);
    }
}

esp_err_t cw_key_init(void)
{
    s_mutex = xSemaphoreCreateMutex();
    s_q = heap_caps_calloc(1, sizeof(*s_q), MALLOC_CAP_SPIRAM);
    if (!s_mutex || !s_q) return ESP_ERR_NO_MEM;
    cw_queue_init(s_q);
    return ESP_OK;
}

void cw_key_open(uint32_t owner, cat_cw_line_t line, int64_t deadline_us)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    cw_queue_clear(s_q);
    s_q->late = 0;
    s_q->last_up_us = 0;
    s_open = true;
    s_owner = owner;
    s_line = line;
    s_deadline = deadline_us;
    s_opened_at = esp_timer_get_time();
    xSemaphoreGive(s_mutex);
}

void cw_key_abort(void)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    cw_queue_clear(s_q);
    s_open = false;
    s_down = false;
    cat_cw_key(false, s_line);   // always written: the line may be down whatever s_down says
    xSemaphoreGive(s_mutex);
    if (s_task) xTaskNotifyGive(s_task);
}

static bool session_is(uint32_t owner)
{
    return s_open && s_owner == owner;
}

static const char *open_session(uint32_t owner, cat_cw_line_t line)
{
    // The previous over may still be stopping (TX0 and its RX confirmation): wait for it, briefly
    for (int waited = 0;; waited += 10) {
        const tx_state_t st = tx_get_state();
        if (st.phase == TX_IDLE) break;
        if (st.owner != owner || waited >= CW_REOPEN_WAIT_MS) return "TX busy or unavailable";
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    if (!tx_acquire(owner)) return "TX busy or unavailable";
    if (!tx_key_cw(owner, line)) {
        const tx_state_t refused = tx_get_state();
        return refused.reason[0] ? refused.reason : "CW keying unavailable";
    }
    return NULL;
}

const char *cw_key_submit(uint32_t owner, const uint8_t *buf, size_t len)
{
    if (!s_mutex || !owner) return "CW keyer unavailable";
    if (!s_task && xTaskCreatePinnedToCore(cw_task, "cw_key", 3072, NULL, 10, &s_task, 1) != pdPASS) {
        s_task = NULL;
        return "CW keyer unavailable";
    }
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    cw_frame_t f;
    if (cw_frame_parse(buf, len, &f, s_elems) != CW_OK) {
        xSemaphoreGive(s_mutex);
        tx_release(owner, "Invalid CW frame");
        return "Invalid CW frame";
    }
    if (f.flags & CW_FLAG_STOP) {
        if (session_is(owner)) {
            cw_queue_clear(s_q);
            uint32_t release = 0;
            const char *reason = NULL;
            set_line(false, &release, &reason);
        }
        xSemaphoreGive(s_mutex);
        xTaskNotifyGive(s_task);
        return NULL;
    }
    if (!session_is(owner)) {
        xSemaphoreGive(s_mutex);
        if (!(f.flags & CW_FLAG_FIRST)) return "CW burst not open";
        const cat_cw_line_t line = (cat_cw_line_t)f.line;   // CW_LINE_* matches cat_cw_line_t
        const char *refusal = open_session(owner, line);
        if (refusal) return refusal;
        xSemaphoreTake(s_mutex, portMAX_DELAY);
        // s_elems still holds this frame: only the httpd task submits frames
        if (!session_is(owner)) {
            xSemaphoreGive(s_mutex);
            return "CW session stopped";
        }
    }
    const char *error = NULL;
    const cw_result_t r = cw_queue_add(s_q, &f, s_elems, esp_timer_get_time(), (int64_t)f.delay_ms * 1000);
    if (r == CW_ERR_FULL) error = "CW queue full";
    else if (r == CW_ERR_BURST) error = "CW burst not open";
    else if (r != CW_OK) error = "Invalid CW frame";
    else if (s_q->last_up_us > s_deadline) error = "CW longer than the TX time left";
    if (error) {
        cw_queue_clear(s_q);
    } else if (f.flags & CW_FLAG_FIRST) {
        s_delay_ms = f.delay_ms;
    }
    xSemaphoreGive(s_mutex);
    if (error) {
        tx_release(owner, error);
        return error;
    }
    tx_heartbeat(owner);   // a keyer frame proves the page is alive, like "hb"
    xTaskNotifyGive(s_task);
    return NULL;
}

cw_key_status_t cw_key_status(uint32_t owner)
{
    cw_key_status_t st = {.line = ""};
    if (!s_mutex) return st;
    cat_state_t radio;
    cat_get_state(&radio);
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    st.open = session_is(owner);
    if (st.open) {
        const bool rts = s_line == CAT_CW_LINE_AUTO ? radio.cw_line == 1 : s_line == CAT_CW_LINE_RTS;
        st.line = rts ? "RTS" : "DTR";
        st.delay_ms = s_delay_ms;
        st.late = s_q->late;
        st.queued = s_q->count;
    }
    xSemaphoreGive(s_mutex);
    return st;
}
