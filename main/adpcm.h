/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stddef.h>
#include <stdint.h>

/*
 * IMA ADPCM for the live audio stream (?codec=adpcm): 4 bits per sample instead of 16, a quarter of the data
 * over Wi-Fi or a VPN. The stream is a run of self-contained blocks, so a reader can start at any block:
 *
 *   byte 0      'A'
 *   byte 1      channels (1 or 2)
 *   bytes 2-3   frames in this block, LE16
 *   per channel: predictor (int16 LE), step index (uint8), 0
 *   samples     frame by frame, channel by channel, 4 bits each, low nibble first
 *
 * The encoder state carries from block to block; each header holds the state at the block's start.
 */
typedef struct {
    int16_t predictor;
    uint8_t index;
} adpcm_state_t;

#define ADPCM_MAX_CHANNELS 2
#define ADPCM_HEADER_BYTES(ch) (4 + 4 * (ch))

/** Bytes a block of `frames` frames takes */
static inline size_t adpcm_block_bytes(size_t frames, unsigned channels)
{
    return ADPCM_HEADER_BYTES(channels) + (frames * channels + 1) / 2;
}

/** Encode interleaved 16-bit PCM (`frames` frames of `channels` channels) into one block at `out`.
 *  Returns the block size, or 0 when the arguments are out of range. */
size_t adpcm_encode_block(adpcm_state_t state[ADPCM_MAX_CHANNELS], unsigned channels, const int16_t *pcm,
                          size_t frames, uint8_t *out, size_t out_size);

/** Check one block of exactly `len` bytes and read its header: returns its frames (0 when invalid)
 *  and sets `channels` and the start `state` of each channel. */
size_t adpcm_block_parse(const uint8_t *in, size_t len, unsigned *channels, adpcm_state_t state[ADPCM_MAX_CHANNELS]);

/** Decode samples [first, first + count) of a mono block's data (the bytes after the header) into `out`,
 *  carrying `state`; call in order from sample 0. */
void adpcm_decode_mono(adpcm_state_t *state, const uint8_t *data, size_t first, size_t count, int16_t *out);
