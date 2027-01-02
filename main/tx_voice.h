/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
    TX_VOICE_RATE = 16000,
    TX_VOICE_SAMPLES = 320,
    TX_VOICE_FRAME_BYTES = 2 + 2 * TX_VOICE_SAMPLES,
    TX_VOICE_PACKET_BYTES = 2 + 4 * TX_VOICE_SAMPLES,
    // Type 4: one mono IMA ADPCM block (main/adpcm.h, 8-byte header) of one or two frames
    TX_VOICE_ADPCM_FRAME_BYTES = 2 + 8 + TX_VOICE_SAMPLES / 2,
    TX_VOICE_ADPCM_PACKET_BYTES = 2 + 8 + TX_VOICE_SAMPLES,
};

static inline bool tx_voice_packet_size_valid(size_t size)
{
    return size == TX_VOICE_FRAME_BYTES || size == TX_VOICE_PACKET_BYTES ||
           size == TX_VOICE_ADPCM_FRAME_BYTES || size == TX_VOICE_ADPCM_PACKET_BYTES;
}

typedef struct {
    unsigned level_ms, target_ms, underruns, dropped_frames;
    int rate_ppm;
} tx_voice_stats_t;

bool tx_voice_start(void);
/** The prefill before playout starts (after tx_voice_start), 80..200 ms: a TCI client's audio comes in requested
 *  blocks over Wi-Fi, its jitter needs the deepest one from the start, not after a gap per underrun */
void tx_voice_set_target_ms(unsigned ms);
void tx_voice_stop(void);
void tx_voice_push(const uint8_t pcm[2 * TX_VOICE_SAMPLES]);
void tx_voice_render(int16_t *pcm, unsigned rate, unsigned channels);
tx_voice_stats_t tx_voice_stats(void);
