/* SPDX-License-Identifier: GPL-3.0-only */
#include "opus_stream.h"

#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "opus.h"

// Settings for receiver audio. Mono: SILK (speech mode), complexity 2, about a third of a core at 16 kHz
// (micro-opus benchmark, fixed point). Stereo costs twice the SILK work, so it gets complexity 0.
#define OPUS_BITRATE_MONO      24000
#define OPUS_BITRATE_STEREO    32000
#define OPUS_COMPLEXITY_MONO   2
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
