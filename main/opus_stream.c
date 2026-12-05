/* SPDX-License-Identifier: GPL-3.0-only */
// The Opus receive stream's encoder (libopus, BSD-3-Clause: see NOTICE).
#include "opus_stream.h"

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "opus.h"

static const char *TAG = "opus_stream";

// CELT only (restricted low delay): radio audio is not only speech (CW, FT8 and RTTY tones, noise), and CELT
// keeps tones clean where SILK models a voice; 2.5 ms of codec delay instead of about 6.5. Constant bit rate:
// a steady load on the link. 32 kbit/s mono is half of the 4-bit ADPCM at 16 kHz (64 kbit/s) and an eighth
// of PCM; two receivers get 48 kbit/s.
#define OPUS_BITRATE_MONO   32000
#define OPUS_BITRATE_STEREO 48000
#define OPUS_COMPLEXITY     4

static OpusEncoder *s_enc;
static uint32_t s_rate;
static unsigned s_channels;
static uint32_t s_frames, s_max_us, s_bitrate;
static uint64_t s_total_us;

bool opus_stream_open(uint32_t rate, unsigned channels)
{
    if (channels < 1 || channels > 2) return false;
    if (s_enc == NULL) {
        // Sized for two channels, so a later stereo stream fits in the same block
        s_enc = heap_caps_malloc((size_t)opus_encoder_get_size(2), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (s_enc == NULL) return false;
    }
    const int err = opus_encoder_init(s_enc, (opus_int32)rate, (int)channels, OPUS_APPLICATION_RESTRICTED_LOWDELAY);
    if (err != OPUS_OK) {
        ESP_LOGE(TAG, "opus_encoder_init(%lu, %u): %d", (unsigned long)rate, channels, err);
        return false;
    }
    s_bitrate = channels == 2 ? OPUS_BITRATE_STEREO : OPUS_BITRATE_MONO;
    opus_encoder_ctl(s_enc, OPUS_SET_BITRATE((opus_int32)s_bitrate));
    opus_encoder_ctl(s_enc, OPUS_SET_VBR(0));
    opus_encoder_ctl(s_enc, OPUS_SET_COMPLEXITY(OPUS_COMPLEXITY));
    s_rate = rate;
    s_channels = channels;
    s_frames = s_max_us = 0;
    s_total_us = 0;
    return true;
}

size_t opus_stream_encode(const int16_t *pcm, uint8_t *out, size_t cap)
{
    if (s_enc == NULL || s_rate == 0) return 0;
    const int64_t t0 = esp_timer_get_time();
    const opus_int32 n = opus_encode(s_enc, pcm, (int)(s_rate / 50), out, (opus_int32)cap);
    const uint32_t us = (uint32_t)(esp_timer_get_time() - t0);
    s_frames++;
    s_total_us += us;
    if (us > s_max_us) s_max_us = us;
    return n > 0 ? (size_t)n : 0;
}

void opus_stream_stats(uint32_t *avg_us, uint32_t *max_us, uint32_t *bitrate)
{
    *avg_us = s_frames ? (uint32_t)(s_total_us / s_frames) : 0;
    *max_us = s_max_us;
    *bitrate = s_bitrate;
}
