/* SPDX-License-Identifier: GPL-3.0-only */
#include "rx_hub.h"

#include <stdatomic.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/task.h"
#include "rx_ring.h"

static const char *TAG = "rx_hub";

#define HUB_READ_BYTES   2048
#define HUB_RING_MS      3000                  // room for a reader that stalls up to this long (TCI over Wi-Fi: 1.5 s)
#define HUB_READ_TIMEOUT pdMS_TO_TICKS(200)

static rx_ring_t s_ring;
static uint8_t *s_ring_mem;
static size_t s_ring_cap;                     // bytes allocated for s_ring_mem
static uint8_t *s_buf;
static usb_audio_format_t s_fmt;
static atomic_bool s_ready;                   // a device streams and the ring holds its format
static atomic_bool s_paused;                  // RX paused for USB TX
static atomic_uint s_epoch;                   // changes when the device goes or its format changes
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t s_readers[RX_HUB_MAX_READERS];

static void wake_readers(void)
{
    portENTER_CRITICAL(&s_lock);
    for (int i = 0; i < RX_HUB_MAX_READERS; i++) {
        if (s_readers[i]) xTaskNotifyGive(s_readers[i]);
    }
    portEXIT_CRITICAL(&s_lock);
}

static void device_gone(void)
{
    if (atomic_exchange(&s_ready, false)) {
        atomic_fetch_add(&s_epoch, 1);
        wake_readers();
    }
}

/** The ring for the device's format: a new format starts a new epoch (readers stop, as at a device change) */
static bool ring_for(const usb_audio_format_t *fmt)
{
    if (atomic_load(&s_ready) && !memcmp(fmt, &s_fmt, sizeof(*fmt))) return true;
    const uint32_t frame_bytes = (uint32_t)fmt->channels * fmt->subframe_size;
    const size_t need = (size_t)fmt->sample_rate * frame_bytes / 1000 * HUB_RING_MS;
    if (frame_bytes == 0 || need == 0) return false;
    atomic_store(&s_ready, false);
    atomic_fetch_add(&s_epoch, 1);
    wake_readers();
    if (need > s_ring_cap) {
        // Readers of the old epoch only read while s_ready was set; they see the new epoch before touching it
        heap_caps_free(s_ring_mem);
        s_ring_mem = heap_caps_malloc(need, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        s_ring_cap = s_ring_mem ? need : 0;
        if (!s_ring_mem) {
            ESP_LOGE(TAG, "No PSRAM for the RX audio ring (%u bytes)", (unsigned)need);
            return false;
        }
    }
    rx_ring_init(&s_ring, s_ring_mem, need, frame_bytes);
    s_fmt = *fmt;
    atomic_store(&s_ready, true);
    ESP_LOGI(TAG, "RX audio ring: %lu Hz, %u ch, %u bytes (%u ms) in PSRAM", (unsigned long)fmt->sample_rate,
             fmt->channels, (unsigned)need, HUB_RING_MS);
    return true;
}

static void hub_task(void *arg)
{
    (void)arg;
    for (;;) {
        uint32_t n = 0;
        const esp_err_t r = usb_audio_read(s_buf, HUB_READ_BYTES, &n, HUB_READ_TIMEOUT);
        if (r == ESP_ERR_NOT_FINISHED) {
            // RX paused for USB TX: readers keep their own time (as the web stream's silence does)
            if (!atomic_exchange(&s_paused, true)) wake_readers();
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        if (atomic_exchange(&s_paused, false)) wake_readers();
        if (r == ESP_ERR_TIMEOUT) continue;
        if (r != ESP_OK) {
            device_gone();
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        usb_audio_format_t fmt;
        if (n == 0 || !usb_audio_get_format(&fmt) || !ring_for(&fmt)) continue;
        rx_ring_write(&s_ring, s_buf, n > HUB_READ_BYTES ? HUB_READ_BYTES : n);
        wake_readers();
    }
}

esp_err_t rx_hub_start(void)
{
    s_buf = heap_caps_malloc(HUB_READ_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_buf) return ESP_ERR_NO_MEM;
    // Core 1 at 19, where the web stream's own USB reader ran: above LwIP (18), below the USB host tasks (20)
    if (xTaskCreatePinnedToCore(hub_task, "rx_hub", 3072, NULL, 19, NULL, 1) != pdPASS) return ESP_ERR_NO_MEM;
    return ESP_OK;
}

esp_err_t rx_hub_open(rx_hub_reader_t *rd)
{
    rd->slot = -1;
    rd->lost_bytes = 0;
    rd->bound = atomic_load(&s_ready);
    rd->epoch = atomic_load(&s_epoch);
    rd->pos = rd->bound ? rx_ring_head(&s_ring) : 0;
    const TaskHandle_t me = xTaskGetCurrentTaskHandle();
    portENTER_CRITICAL(&s_lock);
    for (int i = 0; i < RX_HUB_MAX_READERS && rd->slot < 0; i++) {
        if (!s_readers[i]) { s_readers[i] = me; rd->slot = i; }
    }
    portEXIT_CRITICAL(&s_lock);
    return rd->slot >= 0 ? ESP_OK : ESP_ERR_NO_MEM;
}

void rx_hub_open_poll(rx_hub_reader_t *rd)
{
    rd->slot = -1;
    rd->lost_bytes = 0;
    rd->bound = atomic_load(&s_ready);
    rd->epoch = atomic_load(&s_epoch);
    rd->pos = rd->bound ? rx_ring_head(&s_ring) : 0;
}

void rx_hub_close(rx_hub_reader_t *rd)
{
    if (rd->slot < 0) return;
    portENTER_CRITICAL(&s_lock);
    s_readers[rd->slot] = NULL;
    portEXIT_CRITICAL(&s_lock);
    rd->slot = -1;
}

static esp_err_t state_of(const rx_hub_reader_t *rd)
{
    if (atomic_load(&s_paused)) return ESP_ERR_NOT_FINISHED;
    if (!atomic_load(&s_ready) || atomic_load(&s_epoch) != rd->epoch) return ESP_ERR_INVALID_STATE;
    return ESP_OK;
}

esp_err_t rx_hub_read(rx_hub_reader_t *rd, uint8_t *buf, uint32_t size, uint32_t *bytes_read, TickType_t timeout)
{
    *bytes_read = 0;
    const TickType_t start = xTaskGetTickCount();
    for (;;) {
        const TickType_t waited = xTaskGetTickCount() - start;
        if (!rd->bound) {
            // Opened before the hub had the device's first audio (just after boot or a reconnect): start at its
            // live audio once it comes, as a direct USB read would have
            if (atomic_load(&s_ready)) {
                rd->epoch = atomic_load(&s_epoch);
                rd->pos = rx_ring_head(&s_ring);
                rd->bound = true;
            } else if (atomic_load(&s_paused)) {
                return ESP_ERR_NOT_FINISHED;
            } else if (waited >= timeout) {
                return ESP_ERR_INVALID_STATE;
            } else {
                ulTaskNotifyTake(pdTRUE, timeout - waited);
                continue;
            }
        }
        const esp_err_t st = state_of(rd);
        if (st != ESP_OK) return st;
        const size_t n = rx_ring_read(&s_ring, &rd->pos, buf, size, &rd->lost_bytes);
        // The ring may have been replaced during the copy (a new format): that copy is not this device's audio
        if (state_of(rd) == ESP_ERR_INVALID_STATE) return ESP_ERR_INVALID_STATE;
        if (n > 0) { *bytes_read = (uint32_t)n; return ESP_OK; }
        if (waited >= timeout) return ESP_ERR_TIMEOUT;
        ulTaskNotifyTake(pdTRUE, timeout - waited);
    }
}

size_t rx_hub_avail(const rx_hub_reader_t *rd)
{
    return rd->bound && state_of(rd) == ESP_OK ? rx_ring_avail(&s_ring, rd->pos) : 0;
}

size_t rx_hub_skip(rx_hub_reader_t *rd, size_t keep)
{
    return rd->bound && state_of(rd) == ESP_OK ? rx_ring_skip(&s_ring, &rd->pos, keep) : 0;
}

bool rx_hub_format(usb_audio_format_t *fmt)
{
    if (!atomic_load(&s_ready)) return false;
    *fmt = s_fmt;
    return true;
}
