/* SPDX-License-Identifier: GPL-3.0-only */
#include "opus_stream.h"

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

static OpusEncoder *s_enc;
static opus_pkt_t *s_pkt;           // PSRAM
static opus_stream_stats_t s_st;    // written by the stream task, read (racy but harmless) by /status
static int64_t s_win_start_us;
static uint64_t s_win_sum_us;
static uint32_t s_win_frames, s_win_max_us;

static int encode_frame(void *enc, const int16_t *pcm, int frame_samples, uint8_t *out, int out_size)
{
    const int64_t t0 = esp_timer_get_time();
    const int n = opus_encode((OpusEncoder *)enc, pcm, frame_samples, out, out_size);
    const int64_t now = esp_timer_get_time();
    const uint32_t us = (uint32_t)(now - t0);

    s_win_sum_us += us;
    s_win_frames++;
    if (us > s_win_max_us) s_win_max_us = us;
    if (us > s_st.enc_peak_us) s_st.enc_peak_us = us;
    if (s_win_start_us == 0) s_win_start_us = t0;
    s_st.enc_avg_us = (uint32_t)(s_win_sum_us / s_win_frames);
    s_st.enc_max_us = s_win_max_us;
    if (now - s_win_start_us >= OPUS_STATS_WINDOW_US) {
        ESP_LOGI(TAG, "encode per %d ms frame: avg %lu us, max %lu us (%lu frames, %lu errors, %lu dropped)",
                 OPUS_PKT_FRAME_MS, (unsigned long)s_st.enc_avg_us, (unsigned long)s_st.enc_max_us,
                 (unsigned long)s_win_frames, (unsigned long)s_pkt->errors, (unsigned long)s_pkt->dropped);
        s_win_start_us = now;
        s_win_sum_us = 0;
        s_win_frames = 0;
        s_win_max_us = 0;
    }
    if (n < 0) {
        ESP_LOGW(TAG, "opus_encode: %s", opus_strerror(n));
    }
    return n;
}

opus_pkt_t *opus_stream_open(uint32_t rate, unsigned channels)
{
    opus_stream_close();
    if (!opus_pkt_rate_ok(rate) || channels < 1 || channels > OPUS_PKT_MAX_CHANNELS) {
        return NULL;
    }
    const bool stereo = channels == 2;
    const int bitrate = stereo ? OPUS_BITRATE_STEREO : OPUS_BITRATE_MONO;
    const int complexity = stereo ? OPUS_COMPLEXITY_STEREO : OPUS_COMPLEXITY_MONO;
    int err = OPUS_OK;
    s_pkt = heap_caps_malloc(sizeof(*s_pkt), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_enc = opus_encoder_create((opus_int32)rate, (int)channels, OPUS_APPLICATION_VOIP, &err);
    if (s_pkt == NULL || s_enc == NULL || err != OPUS_OK) {
        ESP_LOGE(TAG, "No Opus encoder (%s)", s_enc == NULL ? opus_strerror(err) : "no memory");
        opus_stream_close();
        return NULL;
    }
    opus_encoder_ctl(s_enc, OPUS_SET_BITRATE(bitrate));
    opus_encoder_ctl(s_enc, OPUS_SET_COMPLEXITY(complexity));
    opus_encoder_ctl(s_enc, OPUS_SET_VBR(1));
    opus_encoder_ctl(s_enc, OPUS_SET_VBR_CONSTRAINT(1));    // a steady rate for the TCP stream
    opus_encoder_ctl(s_enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
    opus_pkt_init(s_pkt, rate, channels, encode_frame, s_enc);

    memset(&s_st, 0, sizeof(s_st));
    s_win_start_us = 0;
    s_win_sum_us = 0;
    s_win_frames = s_win_max_us = 0;
    s_st.active = true;
    s_st.rate = rate;
    s_st.channels = channels;
    s_st.bitrate = (uint32_t)bitrate;
    s_st.complexity = (uint32_t)complexity;
    ESP_LOGI(TAG, "Opus %lu Hz, %u ch, %d bit/s, complexity %d", (unsigned long)rate, channels, bitrate, complexity);
    return s_pkt;
}

void opus_stream_close(void)
{
    if (s_pkt) {
        s_st.packets = s_pkt->packets;
        s_st.errors = s_pkt->errors;
        s_st.dropped = s_pkt->dropped;
    }
    s_st.active = false;
    if (s_enc) {
        opus_encoder_destroy(s_enc);
        s_enc = NULL;
    }
    free(s_pkt);
    s_pkt = NULL;
}

void opus_stream_add_bytes(uint32_t n)
{
    // The stream task copies the counters here, so /status never reads the packetizer, which close frees
    s_st.bytes += n;
    if (s_pkt) {
        s_st.packets = s_pkt->packets;
        s_st.errors = s_pkt->errors;
        s_st.dropped = s_pkt->dropped;
    }
}

void opus_stream_get_stats(opus_stream_stats_t *st)
{
    *st = s_st;
}
