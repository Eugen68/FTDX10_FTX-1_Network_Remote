/* SPDX-License-Identifier: GPL-3.0-only */
#include "opus_stream.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "sdkconfig.h"

#if CONFIG_RX_OPUS_ENABLE
#include "opus.h"

// Settings for receiver audio: SILK (speech mode), complexity 0 for both. On the board, stereo at complexity 0
// measured 23 ms per 20 ms frame (4 listeners, encoder on core 1); on a PC, mono costs as much as stereo at
// complexity 0 and twice as much at complexity 2. See opus_stream_bench_start() for the board's own numbers.
#define OPUS_BITRATE_MONO      24000
#define OPUS_BITRATE_STEREO    32000
#define OPUS_COMPLEXITY_MONO   0
#define OPUS_COMPLEXITY_STEREO 0
#define OPUS_STATS_WINDOW_US   (10 * 1000 * 1000)

static const char *TAG = "opus_stream";

typedef struct {
    OpusEncoder *enc;
    opus_pkt_t *pkt;            // PSRAM
    unsigned mode;
    int64_t win_start_us;
    uint64_t win_sum_us;
    uint32_t win_frames, win_max_us;
} opus_slot_t;

static opus_slot_t s_slot[OPUS_STREAM_MODES];
static opus_stream_stats_t s_st[OPUS_STREAM_MODES];   // never freed: /status reads it (racy but harmless)

static int encode_frame(void *arg, const int16_t *pcm, int frame_samples, uint8_t *out, int out_size)
{
    opus_slot_t *s = arg;
    opus_stream_stats_t *st = &s_st[s->mode];
    const int64_t t0 = esp_timer_get_time();
    const int n = opus_encode(s->enc, pcm, frame_samples, out, out_size);
    const int64_t now = esp_timer_get_time();
    const uint32_t us = (uint32_t)(now - t0);

    s->win_sum_us += us;
    s->win_frames++;
    if (us > s->win_max_us) s->win_max_us = us;
    if (us > st->enc_peak_us) st->enc_peak_us = us;
    if (s->win_start_us == 0) s->win_start_us = t0;
    st->enc_avg_us = (uint32_t)(s->win_sum_us / s->win_frames);
    st->enc_max_us = s->win_max_us;
    if (now - s->win_start_us >= OPUS_STATS_WINDOW_US) {
        ESP_LOGI(TAG, "%s: encode per %d ms frame: avg %lu us, max %lu us (%lu frames, %lu errors, %lu dropped)",
                 s->mode == OPUS_STREAM_MONO ? "mono" : "stereo", OPUS_PKT_FRAME_MS, (unsigned long)st->enc_avg_us,
                 (unsigned long)st->enc_max_us, (unsigned long)s->win_frames, (unsigned long)s->pkt->errors,
                 (unsigned long)s->pkt->dropped);
        s->win_start_us = now;
        s->win_sum_us = 0;
        s->win_frames = 0;
        s->win_max_us = 0;
    }
    if (n < 0) {
        ESP_LOGW(TAG, "opus_encode: %s", opus_strerror(n));
    }
    return n;
}

opus_pkt_t *opus_stream_open(unsigned mode, uint32_t rate)
{
    if (mode >= OPUS_STREAM_MODES) return NULL;
    opus_stream_close(mode);
    if (!opus_pkt_rate_ok(rate)) return NULL;
    opus_slot_t *s = &s_slot[mode];
    const bool stereo = mode == OPUS_STREAM_STEREO;
    const unsigned channels = stereo ? 2 : 1;
    const int bitrate = stereo ? OPUS_BITRATE_STEREO : OPUS_BITRATE_MONO;
    const int complexity = stereo ? OPUS_COMPLEXITY_STEREO : OPUS_COMPLEXITY_MONO;
    int err = OPUS_OK;
    memset(s, 0, sizeof(*s));
    s->mode = mode;
    s->pkt = heap_caps_malloc(sizeof(*s->pkt), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s->enc = opus_encoder_create((opus_int32)rate, (int)channels, OPUS_APPLICATION_VOIP, &err);
    if (s->pkt == NULL || s->enc == NULL || err != OPUS_OK) {
        ESP_LOGE(TAG, "No Opus encoder (%s)", s->enc == NULL ? opus_strerror(err) : "no memory");
        opus_stream_close(mode);
        return NULL;
    }
    opus_encoder_ctl(s->enc, OPUS_SET_BITRATE(bitrate));
    opus_encoder_ctl(s->enc, OPUS_SET_COMPLEXITY(complexity));
    opus_encoder_ctl(s->enc, OPUS_SET_VBR(1));
    opus_encoder_ctl(s->enc, OPUS_SET_VBR_CONSTRAINT(1));    // a steady rate for the TCP stream
    opus_encoder_ctl(s->enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
    opus_encoder_ctl(s->enc, OPUS_SET_MAX_BANDWIDTH(OPUS_BANDWIDTH_WIDEBAND));   // SILK only, never hybrid/CELT
    opus_pkt_init(s->pkt, rate, channels, encode_frame, s);

    opus_stream_stats_t *st = &s_st[mode];
    memset(st, 0, sizeof(*st));
    st->active = true;
    st->rate = rate;
    st->channels = channels;
    st->bitrate = (uint32_t)bitrate;
    st->complexity = (uint32_t)complexity;
    ESP_LOGI(TAG, "Opus %lu Hz, %u ch, %d bit/s, complexity %d", (unsigned long)rate, channels, bitrate, complexity);
    return s->pkt;
}

void opus_stream_close(unsigned mode)
{
    if (mode >= OPUS_STREAM_MODES) return;
    opus_slot_t *s = &s_slot[mode];
    s_st[mode].active = false;
    if (s->enc) {
        opus_encoder_destroy(s->enc);
        s->enc = NULL;
    }
    free(s->pkt);
    s->pkt = NULL;
}

void opus_stream_note(unsigned mode, uint32_t bytes)
{
    if (mode >= OPUS_STREAM_MODES || s_slot[mode].pkt == NULL) return;
    opus_stream_stats_t *st = &s_st[mode];
    const opus_pkt_t *p = s_slot[mode].pkt;
    st->bytes += bytes;
    st->packets = p->packets;
    st->errors = p->errors;
    st->dropped = p->dropped;
}

void opus_stream_get_stats(unsigned mode, opus_stream_stats_t *st)
{
    if (mode >= OPUS_STREAM_MODES) {
        memset(st, 0, sizeof(*st));
        return;
    }
    *st = s_st[mode];
}

// ---- Self-benchmark: a minute after boot, encode 1 s of a test signal in each candidate setting on core 1 -------
static opus_bench_t s_bench;

static const struct {
    const char *name;
    int channels, application, bitrate;
} k_bench[OPUS_BENCH_CASES] = {
    {"SILK mono", 1, OPUS_APPLICATION_VOIP, OPUS_BITRATE_MONO},
    {"SILK stereo", 2, OPUS_APPLICATION_VOIP, OPUS_BITRATE_STEREO},
    {"CELT mono", 1, OPUS_APPLICATION_RESTRICTED_LOWDELAY, 32000},
    {"CELT stereo", 2, OPUS_APPLICATION_RESTRICTED_LOWDELAY, 40000},
};

#define BENCH_RATE    16000
#define BENCH_FRAME   (BENCH_RATE / 50)
#define BENCH_FRAMES  50                     // 1 s
#define BENCH_PASSES  3
#define BENCH_DELAY_S 60                     // after Wi-Fi, HTTPS and the USB devices have settled

static void bench_task(void *arg)
{
    (void)arg;
    // 1 s of a speech-like test signal (a tone swept in level, plus noise), stereo; mono reads the left channel
    int16_t *pcm = heap_caps_malloc(BENCH_FRAMES * BENCH_FRAME * 2 * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int16_t *mono = heap_caps_malloc(BENCH_FRAME * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint8_t *out = heap_caps_malloc(OPUS_PKT_MAX_PAYLOAD, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (pcm && mono && out) {
        uint32_t seed = 1;
        for (int i = 0; i < BENCH_FRAMES * BENCH_FRAME; i++) {
            const float t = (float)i / BENCH_RATE;
            seed = seed * 1103515245u + 12345u;
            const float v = 6000.0f * sinf(6.2831853f * 700.0f * t) * (0.5f + 0.5f * sinf(6.2831853f * 3.0f * t)) +
                            (float)((int)(seed >> 16) % 2000 - 1000);
            pcm[2 * i] = (int16_t)v;
            pcm[2 * i + 1] = (int16_t)(v * 0.5f);
        }
        // The encoders exactly as the stream sets them up. Three passes, the cases interleaved, and each case keeps
        // its best pass: the board is busy at times (TLS handshakes of tabs reconnecting after the boot evict the
        // encoder's code from the cache both cores share), and min_us is the fastest frame, the CPU time alone.
        OpusEncoder *enc[OPUS_BENCH_CASES] = {0};
        for (int c = 0; c < OPUS_BENCH_CASES; c++) {
            int err = OPUS_OK;
            enc[c] = opus_encoder_create(BENCH_RATE, k_bench[c].channels, k_bench[c].application, &err);
            if (enc[c] == NULL || err != OPUS_OK) {
                if (enc[c]) opus_encoder_destroy(enc[c]);
                enc[c] = NULL;
                continue;
            }
            opus_encoder_ctl(enc[c], OPUS_SET_BITRATE(k_bench[c].bitrate));
            opus_encoder_ctl(enc[c], OPUS_SET_COMPLEXITY(0));
            opus_encoder_ctl(enc[c], OPUS_SET_VBR(1));
            opus_encoder_ctl(enc[c], OPUS_SET_VBR_CONSTRAINT(1));
            opus_encoder_ctl(enc[c], OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
            opus_encoder_ctl(enc[c], OPUS_SET_MAX_BANDWIDTH(OPUS_BANDWIDTH_WIDEBAND));
            s_bench.min_us[c] = UINT32_MAX;
        }
        for (int pass = 0; pass < BENCH_PASSES; pass++) {
            for (int c = 0; c < OPUS_BENCH_CASES; c++) {
                if (enc[c] == NULL) continue;
                uint64_t sum = 0;
                uint32_t max = 0;
                for (int f = 0; f < BENCH_FRAMES; f++) {
                    const int16_t *src = &pcm[f * BENCH_FRAME * 2];
                    if (k_bench[c].channels == 1) {
                        for (int i = 0; i < BENCH_FRAME; i++) mono[i] = src[2 * i];
                        src = mono;
                    }
                    const int64_t t0 = esp_timer_get_time();
                    if (opus_encode(enc[c], src, BENCH_FRAME, out, OPUS_PKT_MAX_PAYLOAD) <= 0) s_bench.errors++;
                    const uint32_t us = (uint32_t)(esp_timer_get_time() - t0);
                    sum += us;
                    if (us > max) max = us;
                    if (us < s_bench.min_us[c]) s_bench.min_us[c] = us;
                }
                const uint32_t avg = (uint32_t)(sum / BENCH_FRAMES);
                if (pass == 0 || avg < s_bench.avg_us[c]) {
                    s_bench.avg_us[c] = avg;
                    s_bench.max_us[c] = max;
                }
            }
        }
        for (int c = 0; c < OPUS_BENCH_CASES; c++) {
            if (enc[c] == NULL) continue;
            opus_encoder_destroy(enc[c]);
            ESP_LOGI(TAG, "Bench %s 16 kHz complexity 0: best pass avg %lu us (max %lu), fastest frame %lu us per 20 ms",
                     k_bench[c].name, (unsigned long)s_bench.avg_us[c], (unsigned long)s_bench.max_us[c],
                     (unsigned long)s_bench.min_us[c]);
        }
        s_bench.done = true;
    }
    free(pcm);
    free(mono);
    free(out);
    vTaskDelete(NULL);   // Opus's working memory of this task is freed with it
}

static bool (*s_bench_busy)(void);
static esp_timer_handle_t s_bench_timer;

static void bench_timer_cb(void *arg)
{
    (void)arg;
    // Only on a quiet board: with audio streaming, core 0's TLS and Wi-Fi evict the encoder from the shared cache
    // and the numbers would not compare (the encoder's live time is in the stream statistics anyway)
    if (s_bench_busy && s_bench_busy()) {
        esp_timer_start_once(s_bench_timer, 30 * 1000000ULL);
        return;
    }
    // Core 1 at the lowest priority, like the stream's encoder; the stack is internal (SILK uses it), only for the
    // second or so the benchmark runs
    if (xTaskCreatePinnedToCore(bench_task, "opus_bench", 12288, NULL, 1, NULL, 1) != pdPASS) {
        ESP_LOGW(TAG, "No memory for the Opus benchmark");
    }
}

void opus_stream_bench_start(bool (*busy)(void))
{
    if (s_bench_timer) return;   // once per boot
    s_bench_busy = busy;
    const esp_timer_create_args_t args = {.callback = bench_timer_cb, .name = "opus_bench"};
    if (esp_timer_create(&args, &s_bench_timer) == ESP_OK) {
        esp_timer_start_once(s_bench_timer, (uint64_t)BENCH_DELAY_S * 1000000u);
    }
}

void opus_stream_get_bench(opus_bench_t *b)
{
    *b = s_bench;
}

const char *opus_stream_bench_name(unsigned i)
{
    return i < OPUS_BENCH_CASES ? k_bench[i].name : "";
}

#else   // built without Opus (CONFIG_RX_OPUS_ENABLE off): nothing is encoded, and the page offers no Opus

opus_pkt_t *opus_stream_open(unsigned mode, uint32_t rate)
{
    (void)mode;
    (void)rate;
    return NULL;
}

void opus_stream_close(unsigned mode)
{
    (void)mode;
}

void opus_stream_note(unsigned mode, uint32_t bytes)
{
    (void)mode;
    (void)bytes;
}

void opus_stream_get_stats(unsigned mode, opus_stream_stats_t *st)
{
    (void)mode;
    memset(st, 0, sizeof(*st));
}

void opus_stream_bench_start(bool (*busy)(void))
{
    (void)busy;
}

void opus_stream_get_bench(opus_bench_t *b)
{
    memset(b, 0, sizeof(*b));
}

const char *opus_stream_bench_name(unsigned i)
{
    (void)i;
    return "";
}

#endif
