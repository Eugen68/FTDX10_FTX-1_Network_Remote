/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * Encodes test audio with main/adpcm.c and writes, for test_adpcm.cjs:
 *   <dir>/<name>.pcm   the original 16-bit PCM (interleaved)
 *   <dir>/<name>.adp   the ADPCM blocks, as the board streams them (one block per chunk)
 *   <dir>/<name>.ref   what a decoder must give back (a reference decoder in C), 16-bit PCM
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "adpcm.h"

static const int16_t steps[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97,
    107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
    876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428,
    4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
    22385, 24623, 27086, 29794, 32767};
static const int idx_step[16] = {-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8};

static void ref_decode(const uint8_t *b, size_t len, FILE *out)
{
    size_t o = 0;
    while (o + 4 <= len) {
        const unsigned ch = b[o + 1], frames = b[o + 2] | (b[o + 3] << 8), hdr = 4 + 4 * ch, n = frames * ch;
        int pred[2], idx[2];
        for (unsigned c = 0; c < ch; c++) {
            pred[c] = (int16_t)(b[o + 4 + 4 * c] | (b[o + 5 + 4 * c] << 8));
            idx[c] = b[o + 6 + 4 * c];
        }
        for (unsigned i = 0; i < n; i++) {
            const unsigned c = i % ch, byte = b[o + hdr + i / 2], code = (i & 1) ? byte >> 4 : byte & 15;
            const int step = steps[idx[c]];
            int delta = step >> 3;
            if (code & 4) delta += step;
            if (code & 2) delta += step >> 1;
            if (code & 1) delta += step >> 2;
            int p = pred[c] + ((code & 8) ? -delta : delta);
            p = p > 32767 ? 32767 : p < -32768 ? -32768 : p;
            pred[c] = p;
            idx[c] += idx_step[code];
            if (idx[c] < 0) idx[c] = 0;
            if (idx[c] > 88) idx[c] = 88;
            const int16_t s = (int16_t)p;
            fwrite(&s, 2, 1, out);
        }
        o += hdr + (n + 1) / 2;
    }
}

static int make(const char *dir, const char *name, unsigned ch, unsigned rate, unsigned chunk_frames)
{
    const unsigned seconds = 2, frames = rate * seconds;
    int16_t *pcm = malloc(frames * ch * 2);
    srand(1);
    for (unsigned i = 0; i < frames; i++) {
        for (unsigned c = 0; c < ch; c++) {
            // MAIN: a 1 kHz tone and an FT8-like weak tone in noise; SUB: a CW-like keyed 700 Hz tone
            double v;
            if (c == 0) v = 0.4 * sin(2 * M_PI * 1000.0 * i / rate) + 0.02 * sin(2 * M_PI * 1500.0 * i / rate) +
                            0.05 * ((rand() / (double)RAND_MAX) - 0.5);
            else v = ((i / (rate / 10)) % 2 ? 0.5 : 0.0) * sin(2 * M_PI * 700.0 * i / rate);
            pcm[i * ch + c] = (int16_t)lrint(v * 32767);
        }
    }
    char path[512];
    snprintf(path, sizeof path, "%s/%s.pcm", dir, name);
    FILE *f = fopen(path, "wb"); fwrite(pcm, 2, frames * ch, f); fclose(f);
    adpcm_state_t st[ADPCM_MAX_CHANNELS] = {{0, 0}, {0, 0}};
    uint8_t *adp = malloc(frames * ch + 1024);
    size_t len = 0;
    for (unsigned done = 0; done < frames;) {
        const unsigned n = (frames - done) < chunk_frames ? frames - done : chunk_frames;
        const size_t got = adpcm_encode_block(st, ch, pcm + done * ch, n, adp + len, frames * ch + 1024 - len);
        if (got == 0 || got != adpcm_block_bytes(n, ch)) { printf("encode failed\n"); return 1; }
        len += got;
        done += n;
    }
    snprintf(path, sizeof path, "%s/%s.adp", dir, name);
    f = fopen(path, "wb"); fwrite(adp, 1, len, f); fclose(f);
    snprintf(path, sizeof path, "%s/%s.ref", dir, name);
    f = fopen(path, "wb"); ref_decode(adp, len, f); fclose(f);
    printf("%s: %u ch, %u frames, PCM %u bytes, ADPCM %zu bytes (%.2f)\n", name, ch, frames, frames * ch * 2, len,
           (double)len / (frames * ch * 2));
    free(pcm); free(adp);
    return 0;
}

int main(int argc, char **argv)
{
    if (argc < 2) return 2;
    const char *dir = argv[1];
    // Chunks as the board sends them: 4096 bytes of 16-bit PCM = 1024 stereo or 2048 mono frames; an odd
    // mono block too
    if (make(dir, "stereo16k", 2, 16000, 1024) || make(dir, "mono16k", 1, 16000, 2048) ||
        make(dir, "mono_odd", 1, 16000, 333)) return 1;
    // Range checks
    adpcm_state_t st[2] = {{0, 0}, {0, 0}};
    int16_t x[4] = {0};
    uint8_t out[64];
    if (adpcm_encode_block(st, 3, x, 1, out, sizeof out) || adpcm_encode_block(st, 1, x, 0, out, sizeof out) ||
        adpcm_encode_block(st, 2, x, 2, out, 4)) { printf("range checks failed\n"); return 1; }
    return 0;
}
