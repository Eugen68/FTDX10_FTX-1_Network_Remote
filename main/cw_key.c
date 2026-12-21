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
#define CW_TEXT_PIECES   16         // radio keyer: text pieces waiting (50 characters each)
#define CW_TEXT_TAIL_US  300000LL   // after a piece's computed length: the CAT write and the radio's own start
#define CW_TEXT_SEND_US  2000000LL  // a piece the CAT task has not sent by then stops the session
#define FSK_LEAD_US      300000LL   // RTTY FSK: mark after the PTT line, before the first start bit
#define FSK_NEXT_US      20000LL    // a later piece, when the one before has played out
#define FSK_TAIL_US      150000LL   // planning margin per piece: the gap between pieces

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

// Radio keyer (s_line == CAT_CW_LINE_RADIO, or CAT_CW_LINE_RTTY for the RTTY encoder): text pieces played one
// after another by the FTDX10 itself
typedef struct {
    char text[CW_TEXT_MAX + 1];
    uint32_t ms;
} cw_piece_t;
static cw_piece_t *s_pieces;            // CW_TEXT_PIECES, PSRAM
static unsigned s_piece_head, s_piece_count;
static uint8_t s_memory, s_wpm;
static bool s_handed;                   // a piece is with the CAT task, not sent yet

static bool radio_line(cat_cw_line_t line)
{
    return line == CAT_CW_LINE_RADIO || line == CAT_CW_LINE_RTTY;
}

// A text session (radio keyer or RTTY FSK): the paddles stay off, its pieces are in s_pieces
static bool text_line(cat_cw_line_t line)
{
    return radio_line(line) || line == CAT_CW_LINE_FSK;
}

// RTTY FSK (owner 2026-12-21): the board keys the pieces itself, 45.45 baud, through the element queue
static cw_elem_t *s_fsk_elems;          // RTTY_FSK_ELEMS_MAX, PSRAM
static rtty_fsk_state_t s_fsk_state;
static bool s_fsk_first;                // the session's first piece: LTRS CR LF before it
static uint16_t s_fsk_burst;
static int64_t s_handed_at, s_play_until, s_planned_end;
static uint32_t s_handed_ms;

/** Radio keyer: hand the next piece to the CAT task once the one before has played. Caller holds s_mutex. */
static void radio_step(int64_t now, int64_t *next, uint32_t *release, const char **reason)
{
    if (s_handed) {
        const int64_t sent = cat_keyer_sent();
        if (sent < 0) {
            *release = s_owner;
            *reason = cat_keyer_unread() ? "Radio keyer: the memory could not be read, nothing sent"
                                         : "Radio keyer: CAT write failed";
        } else if (sent > 0) {
            s_handed = false;
            s_play_until = sent + (int64_t)s_handed_ms * 1000 + CW_TEXT_TAIL_US;
            *next = s_play_until;
        } else if (now - s_handed_at > CW_TEXT_SEND_US) {
            *release = s_owner;
            *reason = "Radio keyer: CAT did not send the text";
        } else {
            *next = now + 10000;
        }
        return;
    }
    if (now < s_play_until) {
        *next = s_play_until;
        return;
    }
    if (s_piece_count) {
        const cw_piece_t *p = &s_pieces[s_piece_head];
        if (cat_keyer_play(s_memory, s_wpm, s_line == CAT_CW_LINE_RTTY, p->text) == ESP_OK) {
            s_handed = true;
            s_handed_at = now;
            s_handed_ms = p->ms;
            s_piece_head = (s_piece_head + 1) % CW_TEXT_PIECES;
            --s_piece_count;
        }
        *next = now + 10000;
        return;
    }
    const int64_t idle_from = s_play_until > s_opened_at ? s_play_until : s_opened_at;
    if (now - idle_from >= CW_IDLE_END_US) {
        *release = s_owner;
        *reason = s_line == CAT_CW_LINE_RTTY ? "RTTY sent" : "CW sent";
    } else {
        *next = idle_from + CW_IDLE_END_US;
    }
}

static void set_line(bool down, uint32_t *release, const char **reason)
{
    if (down == s_down) return;
    // FSK: down is space, on the shift line; its PTT line stays asserted
    const esp_err_t err = s_line == CAT_CW_LINE_FSK ? cat_fsk_key(down) : cat_cw_key(down, s_line);
    s_down = down;
    if (err != ESP_OK && !*release) {
        *release = s_owner;
        *reason = "CW keying line write failed";
        ESP_LOGW(TAG, "key %s: %s", down ? "down" : "up", esp_err_to_name(err));
    }
}

/** RTTY FSK: the next piece into the element queue once there is room for it. Caller holds s_mutex. */
static void fsk_feed(int64_t now, uint32_t *release, const char **reason)
{
    if (!s_piece_count || s_q->count + RTTY_FSK_ELEMS_MAX > CW_QUEUE_MAX) return;
    const cw_piece_t *p = &s_pieces[s_piece_head];
    uint32_t end_ms = 0;
    const unsigned n = rtty_fsk_elems(p->text, s_fsk_first, &s_fsk_state, 0, s_fsk_elems, RTTY_FSK_ELEMS_MAX, &end_ms);
    const bool first = s_fsk_first;
    s_fsk_first = false;
    s_piece_head = (s_piece_head + 1) % CW_TEXT_PIECES;
    --s_piece_count;
    if (!n) return;   // nothing to key (cannot happen with a parsed piece)
    // One burst per piece, in frames of at most CW_FRAME_MAX_ELEMS; after the queued one, never over it
    const int64_t delay = first ? FSK_LEAD_US : FSK_NEXT_US;
    ++s_fsk_burst;
    for (unsigned i = 0; i < n; i += CW_FRAME_MAX_ELEMS) {
        const unsigned count = n - i < CW_FRAME_MAX_ELEMS ? n - i : CW_FRAME_MAX_ELEMS;
        const cw_frame_t f = {.flags = (uint8_t)((i == 0 ? CW_FLAG_FIRST : 0) | (i + count == n ? CW_FLAG_LAST : 0)),
                              .burst = s_fsk_burst, .count = (uint8_t)count};
        if (cw_queue_add(s_q, &f, s_fsk_elems + i, now, delay) != CW_OK) {
            *release = s_owner;
            *reason = "RTTY FSK queue full";
            return;
        }
    }
    // The last stop bit ends after the last space run: the idle end counts from there
    s_q->last_up_us += (int64_t)(end_ms - (s_fsk_elems[n - 1].start_ms + s_fsk_elems[n - 1].down_ms)) * 1000;
    if (s_q->last_up_us > s_deadline && !*release) {
        *release = s_owner;
        *reason = "RTTY longer than the TX time left";
    }
}

static void cw_task(void *arg)
{
    for (;;) {
        TickType_t wait = portMAX_DELAY;
        uint32_t release = 0;
        const char *reason = NULL;
        xSemaphoreTake(s_mutex, portMAX_DELAY);
        if (s_open && radio_line(s_line)) {
            const int64_t now = esp_timer_get_time();
            int64_t next = now + 1000000;
            radio_step(now, &next, &release, &reason);
            if (!release) {
                const int64_t ms = (next - now + 999) / 1000;
                wait = pdMS_TO_TICKS(ms < 1 ? 1 : ms > 1000 ? 1000 : ms);
            }
        } else if (s_open) {
            const int64_t now = esp_timer_get_time();
            int64_t next;
            const bool fsk = s_line == CAT_CW_LINE_FSK;
            if (fsk) fsk_feed(now, &release, &reason);
            set_line(cw_queue_line(s_q, now, &next), &release, &reason);
            if (fsk && s_piece_count) {
                const int64_t retry = now + 20000;   // room in the queue soon
                if (retry < next) next = retry;
            }
            if (!s_q->count && !(fsk && s_piece_count)) {
                const int64_t idle_from = s_q->last_up_us > s_opened_at ? s_q->last_up_us : s_opened_at;
                if (now - idle_from >= CW_IDLE_END_US) {
                    if (!release) {
                        release = s_owner;
                        reason = fsk ? "RTTY sent" : "CW sent";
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
    s_pieces = heap_caps_calloc(CW_TEXT_PIECES, sizeof(*s_pieces), MALLOC_CAP_SPIRAM);
    s_fsk_elems = heap_caps_calloc(RTTY_FSK_ELEMS_MAX, sizeof(*s_fsk_elems), MALLOC_CAP_SPIRAM);
    if (!s_mutex || !s_q || !s_pieces || !s_fsk_elems) return ESP_ERR_NO_MEM;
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
    s_piece_head = s_piece_count = 0;
    s_handed = false;
    s_play_until = s_planned_end = 0;
    s_fsk_state = (rtty_fsk_state_t){-1};
    s_fsk_first = true;
    xSemaphoreGive(s_mutex);
}

void cw_key_abort(void)
{
    if (!s_mutex) return;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    cw_queue_clear(s_q);
    s_piece_count = 0;
    s_handed = false;
    cat_keyer_cancel();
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
    if (session_is(owner) && text_line(s_line)) {
        xSemaphoreGive(s_mutex);
        return s_line == CAT_CW_LINE_FSK ? "The RTTY keyer is sending"
                                         : "The radio keyer is sending";   // paddles stay off until its over ends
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
        st.line = s_line == CAT_CW_LINE_RTTY ? "RTTY" : s_line == CAT_CW_LINE_FSK ? "FSK" :
                  s_line == CAT_CW_LINE_RADIO ? "RADIO" : rts ? "RTS" : "DTR";
        st.delay_ms = s_delay_ms;
        st.late = s_q->late;
        st.queued = radio_line(s_line) ? s_piece_count + (s_handed ? 1 : 0) :
                    s_line == CAT_CW_LINE_FSK ? s_piece_count + s_q->count : s_q->count;
    }
    xSemaphoreGive(s_mutex);
    return st;
}

const char *cw_key_submit_text(uint32_t owner, const uint8_t *buf, size_t len)
{
    if (!s_mutex || !owner) return "CW keyer unavailable";
    if (!s_task && xTaskCreatePinnedToCore(cw_task, "cw_key", 3072, NULL, 10, &s_task, 1) != pdPASS) {
        s_task = NULL;
        return "CW keyer unavailable";
    }
    cw_text_frame_t f;
    if (cw_text_parse(buf, len, &f) != CW_OK) {
        tx_release(owner, "Invalid radio keyer frame");
        return "Invalid radio keyer frame";
    }
    const bool rtty = f.flags & CW_FLAG_RTTY;
    const bool fsk = f.flags & CW_FLAG_FSK;
    const cat_cw_line_t line = fsk ? CAT_CW_LINE_FSK : rtty ? CAT_CW_LINE_RTTY : CAT_CW_LINE_RADIO;
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    const bool radio = session_is(owner) && text_line(s_line);
    const bool mine = radio && s_line == line;
    xSemaphoreGive(s_mutex);
    if (f.flags & CW_FLAG_STOP) {
        // The radio plays a piece on its own: only TX0 stops it, so STOP ends the session (CW or RTTY);
        // RTTY FSK stops the same way, its lines low first
        if (radio) tx_release(owner, rtty ? "RTTY stopped" : "CW stopped");
        return NULL;
    }
    if (radio && !mine) return rtty ? "The CW radio keyer is sending" : "The RTTY keyer is sending";
    if (!mine) {
        if (!(f.flags & CW_FLAG_FIRST)) return "CW burst not open";
        if (fsk) {
            // [2] is the lines (cw_text_parse checked them): shift bits 0-1, PTT bits 2-3, CW_LINE_* = cat_cw_line_t
            cat_fsk_lines((cat_cw_line_t)(f.memory & 3), (cat_cw_line_t)((f.memory >> 2) & 3));
        }
        const char *refusal = open_session(owner, line);
        if (refusal) return refusal;
        if (fsk) {
            // The PTT line on, the shift line on mark: the radio transmits from here
            xSemaphoreTake(s_mutex, portMAX_DELAY);
            const esp_err_t err = session_is(owner) ? cat_fsk_key(false) : ESP_ERR_INVALID_STATE;
            s_down = false;
            xSemaphoreGive(s_mutex);
            if (err != ESP_OK) {
                tx_release(owner, "RTTY FSK line write failed");
                return "RTTY FSK line write failed";
            }
        }
    }
    xSemaphoreTake(s_mutex, portMAX_DELAY);
    const char *error = NULL;
    if (!session_is(owner) || s_line != line) {
        error = rtty ? "RTTY session stopped" : "CW session stopped";
    } else if (s_piece_count >= CW_TEXT_PIECES) {
        error = rtty ? "RTTY queue full" : "CW queue full";
    } else {
        if (!mine) {                        // the session's memory and speed come from its first piece
            s_memory = f.memory;
            s_wpm = f.wpm;
        }
        const int64_t now = esp_timer_get_time();
        // FSK: its shifts as from an unknown state (the longer case), after the lead or the gap between pieces
        const uint32_t ms = fsk ? rtty_fsk_ms(f.text, !mine, (rtty_fsk_state_t){-1}) :
                            rtty ? rtty_text_ms(f.text) : cw_text_ms(f.text, s_wpm);
        const int64_t from = s_planned_end > now ? s_planned_end : now + (fsk && !mine ? FSK_LEAD_US : 0);
        s_planned_end = from + (int64_t)ms * 1000 + (fsk ? FSK_TAIL_US : CW_TEXT_TAIL_US);
        if (s_planned_end > s_deadline) {
            error = rtty ? "RTTY longer than the TX time left" : "CW longer than the TX time left";
        } else {
            cw_piece_t *p = &s_pieces[(s_piece_head + s_piece_count) % CW_TEXT_PIECES];
            memcpy(p->text, f.text, sizeof(p->text));
            p->ms = ms;
            ++s_piece_count;
        }
    }
    xSemaphoreGive(s_mutex);
    if (error) {
        tx_release(owner, error);
        return error;
    }
    tx_heartbeat(owner);
    xTaskNotifyGive(s_task);
    return NULL;
}
