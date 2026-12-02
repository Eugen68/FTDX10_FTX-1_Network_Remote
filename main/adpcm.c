/* SPDX-License-Identifier: GPL-3.0-only */
#include "adpcm.h"

#include <string.h>

// The IMA / DVI ADPCM tables (the same as in WAV IMA ADPCM)
static const int16_t s_steps[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
    107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
    876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428,
    4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
    22385, 24623, 27086, 29794, 32767};
static const int8_t s_index_step[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

static uint8_t encode_sample(adpcm_state_t *st, int16_t sample)
{
    const int step = s_steps[st->index];
    int diff = sample - st->predictor;
    uint8_t code = 0;
    if (diff < 0) {
        code = 8;
        diff = -diff;
    }
    // Quantise and reconstruct exactly as the decoder will, so both stay in step
    int delta = step >> 3;
    if (diff >= step) { code |= 4; diff -= step; delta += step; }
    if (diff >= step >> 1) { code |= 2; diff -= step >> 1; delta += step >> 1; }
    if (diff >= step >> 2) { code |= 1; delta += step >> 2; }
    int pred = st->predictor + ((code & 8) ? -delta : delta);
    if (pred > 32767) pred = 32767;
    if (pred < -32768) pred = -32768;
    st->predictor = (int16_t)pred;
    int index = st->index + s_index_step[code];
    if (index < 0) index = 0;
    if (index > 88) index = 88;
    st->index = (uint8_t)index;
    return code;
}

size_t adpcm_encode_block(adpcm_state_t state[ADPCM_MAX_CHANNELS], unsigned channels, const int16_t *pcm,
                          size_t frames, uint8_t *out, size_t out_size)
{
    if (channels < 1 || channels > ADPCM_MAX_CHANNELS || frames == 0 || frames > 0xFFFF ||
        adpcm_block_bytes(frames, channels) > out_size) {
        return 0;
    }
    out[0] = 'A';
    out[1] = (uint8_t)channels;
    out[2] = (uint8_t)(frames & 0xFF);
    out[3] = (uint8_t)(frames >> 8);
    for (unsigned c = 0; c < channels; ++c) {
        uint8_t *h = out + 4 + 4 * c;
        h[0] = (uint8_t)((uint16_t)state[c].predictor & 0xFF);
        h[1] = (uint8_t)((uint16_t)state[c].predictor >> 8);
        h[2] = state[c].index;
        h[3] = 0;
    }
    uint8_t *data = out + ADPCM_HEADER_BYTES(channels);
    const size_t n = frames * channels;
    memset(data, 0, (n + 1) / 2);
    for (size_t i = 0; i < n; ++i) {
        const uint8_t code = encode_sample(&state[i % channels], pcm[i]);
        data[i >> 1] |= (i & 1) ? (uint8_t)(code << 4) : code;
    }
    return adpcm_block_bytes(frames, channels);
}

size_t adpcm_block_parse(const uint8_t *in, size_t len, unsigned *channels, adpcm_state_t state[ADPCM_MAX_CHANNELS])
{
    if (len < ADPCM_HEADER_BYTES(1) || in[0] != 'A' || in[1] < 1 || in[1] > ADPCM_MAX_CHANNELS) return 0;
    const unsigned ch = in[1];
    const size_t frames = in[2] | (size_t)in[3] << 8;
    if (frames == 0 || adpcm_block_bytes(frames, ch) != len) return 0;
    for (unsigned c = 0; c < ch; ++c) {
        const uint8_t *h = in + 4 + 4 * c;
        if (h[2] > 88) return 0;
        state[c].predictor = (int16_t)(h[0] | (uint16_t)h[1] << 8);
        state[c].index = h[2];
    }
    *channels = ch;
    return frames;
}

void adpcm_decode_mono(adpcm_state_t *state, const uint8_t *data, size_t first, size_t count, int16_t *out)
{
    for (size_t i = first; i < first + count; ++i) {
        const uint8_t code = (i & 1) ? data[i >> 1] >> 4 : data[i >> 1] & 15;
        const int step = s_steps[state->index];
        int delta = step >> 3;
        if (code & 4) delta += step;
        if (code & 2) delta += step >> 1;
        if (code & 1) delta += step >> 2;
        int pred = state->predictor + ((code & 8) ? -delta : delta);
        if (pred > 32767) pred = 32767;
        if (pred < -32768) pred = -32768;
        state->predictor = (int16_t)pred;
        int index = state->index + s_index_step[code];
        if (index < 0) index = 0;
        if (index > 88) index = 88;
        state->index = (uint8_t)index;
        *out++ = (int16_t)pred;
    }
}
