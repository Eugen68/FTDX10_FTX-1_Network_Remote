/* SPDX-License-Identifier: GPL-3.0-only */
#include "ft8_tx.h"

#include <inttypes.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "sdkconfig.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "app_config.h"
#include "cat.h"
#include "tx.h"
#include "usb_audio.h"

#define HEARTBEAT_US app_config_tx_heartbeat_us()   // 1.5 s, or up to 4 s from the serial menu (e)
#define NTP_MAX_AGE_US 1800000000LL
#define BROWSER_MAX_AGE_US 15000000LL
#define MAX_CLOCK_CHANGE_US 80000LL
#define PREPARE_LEAD_US 300000LL
#define FTX1_PREPARE_LEAD_US 500000LL
#define PREPARE_LATE_US 50000LL
// Armed after the slot's start (as WSJT-X allows): the frame still goes out in that slot, shifted by up to this
// much (keying at once, audio prepare_lead + 0.5 s later, as on time), and is cut at the slot's end (14.85 s):
// its data symbols end by 0.5 + 2.5 + 11.52 = 14.52 s, so only part of the last Costas block can be lost. The
// other station decodes it with a DT of up to +2.5 s, the edge of what WSJT-X searches. With the ~0.3 s the
// board takes to prepare the frame, Enable TX up to about 1.9 s into the slot (FTDX10; FTX-1 1.7 s) still
// transmits in it.
#define FT8_LATE_START_MAX_US 2500000LL
// A late frame is cut this long before the slot ends, so the radio is back in receive for the next slot
#define FT8_SLOT_END_MARGIN_US 150000LL
// Changing the message of a frame already keyed (the automatic QSO's reply decoded just after our slot began):
// the new frame is rendered into the other PCM buffer while the old one plays, then restarts late in the same
// slot, within FT8_LATE_START_MAX_US, as WSJT-X restarts a changed message. Time allowed to render it when no
// render time has been measured yet, and the lead of the restarted feed.
#define RESTART_RENDER_US 400000LL
#define RESTART_FEED_LEAD_US 30000LL

typedef struct {
    int64_t offset_us, sampled_us;
    unsigned rtt_ms;
    uint32_t owner;
} ft8_clock_t;

typedef struct {
    uint32_t owner;
    bool odd, ready, started, finishing;
    bool restart;                    // a new message for the frame on the air: restart it late when rendered
    bool stale;                      // the frame on the air carries the message before the last change
    uint8_t buf;                     // the PCM buffer holding the rendered frame
    unsigned hz, sent, prepare_ms;   // sent: frames keyed since this arming (no limit: Halt or Auto seq stops it)
    bool slot_uses_browser;
    int64_t heartbeat, slot, offset_us, end_us;
    int64_t late_us;                 // a late start into the slot (0 = on time), see FT8_LATE_START_MAX_US
    uint8_t tones[FT8_TX_SYMBOLS];
    const char *reason;
} ft8_job_t;

static SemaphoreHandle_t s_lock;
static ft8_clock_t s_ntp, s_browser;
static ft8_job_t s_job = {.reason = ""};
// Two frame buffers: a new message is rendered into the one not playing (s_play), so a frame on the air can be
// replaced without its samples changing under the USB audio task
static int16_t *s_bufs[2];
static atomic_int s_play;
static bool s_rendering;
static atomic_int s_gain_q15;

static ft8_clock_t clock_locked(uint32_t owner, int64_t now)
{
    if (s_ntp.sampled_us && now - s_ntp.sampled_us < NTP_MAX_AGE_US) return s_ntp;
    if (s_browser.owner == owner && s_browser.sampled_us &&
        now - s_browser.sampled_us < BROWSER_MAX_AGE_US) return s_browser;
    return (ft8_clock_t){0};
}

void ft8_format_utc(int64_t utc_us, char timestamp[FT8_UTC_TEXT_SIZE])
{
    const time_t seconds = utc_us / 1000000;
    struct tm utc;
    char date[20];
    if (!gmtime_r(&seconds, &utc) || !strftime(date, sizeof(date), "%Y-%m-%dT%H:%M:%S", &utc)) {
        snprintf(timestamp, FT8_UTC_TEXT_SIZE, "unavailable");
        return;
    }
    snprintf(timestamp, FT8_UTC_TEXT_SIZE, "%s.%03uZ", date, (unsigned)(utc_us / 1000 % 1000));
}

static void ntp_synced(struct timeval *utc)
{
    const int64_t now = esp_timer_get_time();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_ntp = (ft8_clock_t){.offset_us = (int64_t)utc->tv_sec * 1000000 + utc->tv_usec - now,
                         .sampled_us = now};
    xSemaphoreGive(s_lock);
}

void ft8_tx_start_clock(void)
{
    esp_sntp_config_t config = ESP_NETIF_SNTP_DEFAULT_CONFIG(CONFIG_FT8_NTP_SERVER);
    config.sync_cb = ntp_synced;
    esp_err_t err = esp_netif_sntp_init(&config);
    if (err != ESP_OK) ESP_LOGW("ft8_tx", "SNTP startup: %s", esp_err_to_name(err));
}

void ft8_tx_browser_clock(uint32_t owner, int64_t offset_ms, unsigned rtt_ms)
{
    if (!owner || rtt_ms > 160 || offset_ms < 1700000000000LL || offset_ms > 4102444800000LL) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!s_job.owner || s_job.owner == owner) {
        s_browser = (ft8_clock_t){.offset_us = offset_ms * 1000, .sampled_us = esp_timer_get_time(),
                                  .rtt_ms = rtt_ms, .owner = owner};
    }
    xSemaphoreGive(s_lock);
}

static void stop_locked(const char *reason)
{
    tx_release(s_job.owner, reason);
    s_job = (ft8_job_t){.reason = reason};
}

void ft8_tx_halt(uint32_t owner, const char *reason)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (owner && s_job.owner == owner) stop_locked(reason);
    if (s_browser.owner == owner) s_browser = (ft8_clock_t){0};
    xSemaphoreGive(s_lock);
}

void ft8_tx_heartbeat(uint32_t owner)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int64_t now = esp_timer_get_time();
    if (owner && s_job.owner == owner && now - s_job.heartbeat < HEARTBEAT_US) {
        s_job.heartbeat = now;
        tx_heartbeat(owner);
    }
    xSemaphoreGive(s_lock);
}

static int level_gain(int dbfs)
{
    return (int)lroundf(32768.f * powf(10.f, dbfs / 20.f));
}

void ft8_tx_set_level(uint32_t owner, int dbfs)
{
    if (!owner || dbfs < TX_TONE_MIN_DBFS || dbfs > TX_TONE_MAX_DBFS) return;
    const int gain = level_gain(dbfs);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_job.owner == owner && esp_timer_get_time() - s_job.heartbeat < HEARTBEAT_US) {
        atomic_store(&s_gain_q15, gain);
    }
    xSemaphoreGive(s_lock);
}

static unsigned audio_lead_ms(cat_rig_t rig);

const char *ft8_tx_arm(uint32_t owner, const char *message, unsigned hz, bool odd, int dbfs)
{
    uint8_t tones[FT8_TX_SYMBOLS];
    if (hz < 200 || hz > 3000 || dbfs < TX_TONE_MIN_DBFS || dbfs > TX_TONE_MAX_DBFS ||
        !ft8_wave_pack(message, tones)) return "Invalid FT8 message or audio settings";

    xSemaphoreTake(s_lock, portMAX_DELAY);
    const char *error = "";
    const int64_t now = esp_timer_get_time();
    const tx_state_t tx = tx_get_state();
    if (!s_bufs[0] || !s_bufs[1]) error = "FT8 PSRAM unavailable";
    else if (s_job.owner == owner && s_job.started && !s_job.finishing && !s_rendering && !s_job.restart &&
             tx.phase == TX_KEYED && tx.owner == owner && !tx.stopping) {
        // Our frame is on the air with the old message: restart it late with the new one if that still fits
        cat_state_t radio;
        cat_get_state(&radio);
        const int64_t render = s_job.prepare_ms ? (int64_t)s_job.prepare_ms * 1000 + 100000 : RESTART_RENDER_US;
        const int64_t audio_at = now + render + RESTART_FEED_LEAD_US + audio_lead_ms(radio.rig) * 1000LL;
        if (odd != s_job.odd) error = "FT8 frame on the air in the other slot";
        else {
            // Too late for this slot: the old frame finishes and the new one, rendered meanwhile, goes next
            s_job.restart = audio_at <= s_job.slot + FT8_TX_AUDIO_US + FT8_LATE_START_MAX_US;
            s_job.stale = true;
            s_job.hz = hz;
            s_job.ready = false;
            s_job.heartbeat = now;
            s_job.reason = s_job.restart ? "Changing the FT8 message" : "FT8 transmitting: the new message goes next";
            atomic_store(&s_gain_q15, level_gain(dbfs));
            for (unsigned i = 0; i < FT8_TX_SYMBOLS; ++i) s_job.tones[i] = tones[i];
        }
    } else if (s_job.owner == owner && !s_job.started && !s_job.finishing && !s_rendering &&
             tx.phase == TX_ARMED && tx.owner == owner) {
        // The same page replaces its armed message before the frame (the automatic QSO's next message):
        // keep the transmitter acquired, render the new frame and schedule it again. Releasing and
        // acquiring instead waits for the radio's receive confirmation and could miss the next slot.
        s_job.odd = odd;
        s_job.hz = hz;
        s_job.ready = false;
        s_job.slot = 0;
        s_job.heartbeat = now;
        s_job.reason = "Preparing FT8";
        atomic_store(&s_gain_q15, level_gain(dbfs));
        for (unsigned i = 0; i < FT8_TX_SYMBOLS; ++i) s_job.tones[i] = tones[i];
    } else if (s_job.owner || s_rendering) error = "FT8 busy";
    else if (!clock_locked(owner, now).sampled_us) error = "Waiting for a fresh FT8 clock";
    else if (!tx_acquire(owner)) error = "TX busy or unavailable";
    else {
        s_job = (ft8_job_t){.owner = owner, .odd = odd, .hz = hz,
                            .heartbeat = now, .reason = "Preparing FT8"};
        atomic_store(&s_gain_q15, level_gain(dbfs));
        for (unsigned i = 0; i < FT8_TX_SYMBOLS; ++i) s_job.tones[i] = tones[i];
    }
    xSemaphoreGive(s_lock);
    return error;
}

static unsigned audio_lead_ms(cat_rig_t rig)
{
    return rig == CAT_RIG_FTX1 ? CONFIG_FT8_FTX1_AUDIO_LEAD_MS : CONFIG_FT8_FTDX10_AUDIO_LEAD_MS;
}

bool ft8_tx_frame_near(int64_t within_us)
{
    if (!s_lock) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int64_t now = esp_timer_get_time();
    const bool near = s_job.owner && (s_job.started || (s_job.slot && s_job.slot - now < within_us));
    xSemaphoreGive(s_lock);
    return near;
}

ft8_tx_status_t ft8_tx_status(uint32_t owner)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int64_t now = esp_timer_get_time();
    const ft8_clock_t clock = clock_locked(owner ? owner : s_browser.owner, now);
    cat_state_t radio;
    cat_get_state(&radio);
    const ft8_tx_status_t status = {
        .armed = s_job.owner != 0, .owned = owner && owner == s_job.owner,
        .sent = s_job.sent, .reason = s_job.reason,
        .preparing = s_job.owner && !s_job.ready, .prepare_ms = s_job.prepare_ms, .stale = s_job.owner && s_job.stale,
        .clock = clock.sampled_us ? (clock.owner ? "browser" : "sntp") : "none",
        .age_ms = clock.sampled_us ? (now - clock.sampled_us) / 1000 : -1,
        .offset_ms = clock.offset_us / 1000, .rtt_ms = clock.rtt_ms, .lead_ms = audio_lead_ms(radio.rig),
    };
    xSemaphoreGive(s_lock);
    return status;
}

// The TX state is IDLE only after the USB playback task has stopped, so the
// scheduler cannot begin rendering another frame while this buffer is in use.
void ft8_tx_copy(int16_t *pcm, unsigned offset, unsigned count, unsigned channels, int *gain)
{
    if (!count) return;
    const int16_t *pcm_play = s_bufs[atomic_load(&s_play)];
    const int target = atomic_load(&s_gain_q15);
    if (!offset) *gain = target;
    // Interpolate over one PCM block to avoid clicks when the level changes.
    const int step = (target - *gain) * 32768 / (int)count;
    int gain_fraction = *gain * 32768;
    for (unsigned i = 0; i < count; ++i) {
        gain_fraction += step;
        const int sample = offset + i < FT8_TX_SAMPLES ? pcm_play[offset + i] : 0;
        const int16_t scaled = (int16_t)(sample * (gain_fraction / 32768) / 32768);
        for (unsigned ch = 0; ch < channels; ++ch) *pcm++ = scaled;
    }
    *gain = target;
}

static bool yield_render(void)
{
    vTaskDelay(1);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool alive = s_job.owner && esp_timer_get_time() - s_job.heartbeat < HEARTBEAT_US;
    xSemaphoreGive(s_lock);
    return alive;
}

static void log_tx_schedule(cat_rig_t rig, const ft8_clock_t *clock,
                            int64_t audio_at, int64_t feed_at)
{
    const int64_t now = esp_timer_get_time();
    char current[FT8_UTC_TEXT_SIZE], slot[FT8_UTC_TEXT_SIZE];
    char audio[FT8_UTC_TEXT_SIZE], feed[FT8_UTC_TEXT_SIZE];
    ft8_format_utc(now + s_job.offset_us, current);
    ft8_format_utc(s_job.slot + s_job.offset_us, slot);
    ft8_format_utc(audio_at + s_job.offset_us, audio);
    ft8_format_utc(feed_at + s_job.offset_us, feed);
    ESP_LOGI("ft8_tx", "FT8 timing rig=%s source=%s clock_age_ms=%" PRId64
             " now_utc=%s slot_utc=%s rf_target_utc=%s usb_target_utc=%s lead_ms=%u",
             rig == CAT_RIG_FTX1 ? "FTX-1" : "FTDX10", s_job.slot_uses_browser ? "browser" : "sntp",
             (now - clock->sampled_us) / 1000, current, slot, audio, feed, audio_lead_ms(rig));
    if (s_browser.owner == s_job.owner && now - s_browser.sampled_us < BROWSER_MAX_AGE_US) {
        ESP_LOGI("ft8_tx", "FT8 clock comparison schedule_minus_browser_ms=%" PRId64
                 " browser_rtt_ms=%u browser_age_ms=%" PRId64,
                 (s_job.offset_us - s_browser.offset_us) / 1000, s_browser.rtt_ms,
                 (now - s_browser.sampled_us) / 1000);
    }
}

static void ft8_tick(void)
{
    if (!s_job.owner) return;
    const int64_t now = esp_timer_get_time();
    const ft8_clock_t clock = clock_locked(s_job.owner, now);
    const tx_state_t state = tx_get_state();
    if (now - s_job.heartbeat >= HEARTBEAT_US) {
        stop_locked("FT8 heartbeat lost");
    } else if (!clock.sampled_us) {
        stop_locked("FT8 clock expired: check SNTP or browser RTT");
    } else if (s_job.slot && llabs(clock.offset_us - s_job.offset_us) > MAX_CLOCK_CHANGE_US) {
        stop_locked("FT8 clock offset changed: re-arm for a new slot");
    } else if (s_job.finishing) {
        if (state.phase != TX_IDLE) return;
        if (!tx_acquire(s_job.owner)) stop_locked("TX busy or unavailable");
        else {
            s_job.finishing = s_job.started = false;
            s_job.slot = 0;
        }
    } else if (state.owner != s_job.owner || state.stopping) {
        if (s_job.started && strcmp(state.reason, TX_FT8_SLOT_MISSED) == 0) {
            // No FT8 samples were submitted. Wait for RX, then schedule a later slot.
            s_job.finishing = true;
        } else {
            stop_locked(state.reason[0] ? state.reason : "FT8 TX stopped");
        }
    } else if (s_job.started) {
        if (s_job.restart && s_job.ready) {
            // The new message is rendered: restart the frame with it, late in this slot, keeping the radio keyed
            s_job.restart = false;
            cat_state_t radio;
            cat_get_state(&radio);
            const int64_t lead = audio_lead_ms(radio.rig) * 1000LL;
            // On time when the old frame's audio has not begun yet, otherwise as soon as possible
            int64_t audio_at = s_job.slot + FT8_TX_AUDIO_US + s_job.late_us;
            if (audio_at - lead < now + RESTART_FEED_LEAD_US) audio_at = now + RESTART_FEED_LEAD_US + lead;
            const int64_t feed_at = audio_at - lead;
            const int64_t late = audio_at - (s_job.slot + FT8_TX_AUDIO_US);
            if (late >= 0 && late <= FT8_LATE_START_MAX_US) {
                atomic_store(&s_play, s_job.buf);
                if (tx_ft8_restart(s_job.owner, feed_at, s_job.offset_us)) {
                    ESP_LOGI("ft8_tx", "FT8 message changed after keying: audio %" PRId64 " ms late", late / 1000);
                    s_job.late_us = late;
                    s_job.end_us = audio_at + FT8_TX_FRAME_US + 30000;
                    s_job.stale = false;
                    s_job.reason = "FT8 transmitting";
                }
                return;
            }
            // Rendered too late for this slot: the old frame finishes, the new one goes in the next slot
            ESP_LOGW("ft8_tx", "FT8 message change too late (%" PRId64 " ms): next slot", late / 1000);
            s_job.reason = "FT8 transmitting: the new message goes next";
        }
        if (s_job.late_us && now >= s_job.slot + FT8_TX_SLOT_US - FT8_SLOT_END_MARGIN_US) {
            // A late frame stops at the end of its slot, as in WSJT-X: only the tail (part of the last
            // Costas block) is lost, the data symbols have gone out, and the other station's slot stays free
            tx_release(s_job.owner, "FT8 frame complete (cut at the slot end)");
            s_job.finishing = true;
            s_job.restart = s_job.stale = false;
        } else if (now >= s_job.end_us) {
            if (usb_audio_ft8_complete()) {
                tx_release(s_job.owner, "FT8 frame complete");
                s_job.finishing = true;
                s_job.restart = s_job.stale = false;
            } else {
                stop_locked("FT8 playback missed its deadline");
            }
        }
    } else if (s_job.ready) {
        cat_state_t radio;
        cat_get_state(&radio);
        // FTX-1 hands off the RX USB channel before it can key. Preserve the UTC audio target.
        const int64_t prepare_lead = radio.rig == CAT_RIG_FTX1 ? FTX1_PREPARE_LEAD_US : PREPARE_LEAD_US;
        if (!s_job.slot) {
            s_job.offset_us = clock.offset_us;
            s_job.slot_uses_browser = clock.owner != 0;
            s_job.slot = ft8_next_slot(now + clock.offset_us, s_job.odd, prepare_lead) - clock.offset_us;
            s_job.late_us = 0;
            // Our slot has already begun: start late in it when the frame still fits
            const int64_t current = s_job.slot - 2 * FT8_TX_SLOT_US;
            // Shift the whole schedule (keying, then audio prepare_lead + 0.5 s later) to start now
            const int64_t late = now + prepare_lead - current;
            s_job.reason = "Waiting for FT8 slot";
            if (late > 0 && late <= FT8_LATE_START_MAX_US) {
                s_job.slot = current;
                s_job.late_us = late;
            } else if (late > 0 && late < FT8_TX_SLOT_US) {
                s_job.reason = "Waiting for FT8 slot: armed too late in this one";
            }
        }
        const int64_t prepare = s_job.slot + s_job.late_us - prepare_lead;
        if (now < prepare) return;
        if (now > prepare + PREPARE_LATE_US) {
            s_job.slot = 0;
            return;
        }
        const int64_t audio_at = s_job.slot + FT8_TX_AUDIO_US + s_job.late_us;
        const int64_t feed_at = audio_at - audio_lead_ms(radio.rig) * 1000LL;
        log_tx_schedule(radio.rig, &clock, audio_at, feed_at);
        atomic_store(&s_play, s_job.buf);
        if (!tx_key_ft8(s_job.owner, feed_at, s_job.offset_us)) {
            const tx_state_t refused = tx_get_state();
            if (strcmp(refused.reason, TX_FT8_SLOT_MISSED) == 0) {
                s_job.finishing = true;
            } else {
                stop_locked(refused.reason[0] ? refused.reason : "FT8 PTT refused");
            }
        } else {
            s_job.started = true;
            ++s_job.sent;
            s_job.end_us = audio_at + FT8_TX_FRAME_US + 30000;
            s_job.reason = "FT8 transmitting";
        }
    }
}

static void ft8_task(void *arg)
{
    (void)arg;
    for (;;) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        if (s_job.owner && !s_job.ready) {
            const ft8_job_t job = s_job;
            const uint8_t target = (uint8_t)(atomic_load(&s_play) ^ 1);   // never the buffer that may be playing
            s_rendering = true;
            xSemaphoreGive(s_lock);
            const int64_t start = esp_timer_get_time();
            const bool ready = ft8_wave_render(s_bufs[target], job.tones, job.hz, 0, yield_render);
            const unsigned prepare_ms = (unsigned)((esp_timer_get_time() - start) / 1000);
            if (ready) {
                ESP_LOGI("ft8_tx", "Prepared %u PCM bytes in %u ms",
                         (unsigned)(FT8_TX_SAMPLES * sizeof(int16_t)), prepare_ms);
            }
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_rendering = false;
            if (s_job.owner == job.owner) {
                if (ready) {
                    s_job.ready = true;
                    s_job.buf = target;
                    s_job.prepare_ms = prepare_ms;
                } else {
                    stop_locked("FT8 frame preparation cancelled");
                }
            }
        }
        ft8_tick();
        xSemaphoreGive(s_lock);
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

esp_err_t ft8_tx_init(void)
{
    s_lock = xSemaphoreCreateMutex();
    if (!s_lock) return ESP_ERR_NO_MEM;
    for (unsigned i = 0; i < 2; ++i) {
        s_bufs[i] = heap_caps_malloc(FT8_TX_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    }
    if (xTaskCreatePinnedToCore(ft8_task, "ft8_tx", 6144, NULL, 2, NULL, 1) != pdPASS) return ESP_ERR_NO_MEM;
    return ESP_OK;
}
