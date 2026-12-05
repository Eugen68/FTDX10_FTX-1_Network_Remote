/* SPDX-License-Identifier: GPL-3.0-only */
// The stream decimator: a tone's level after decimation from 48 kHz, in the pass band and for tones above the new
// Nyquist (which must not fold back into the audio), and the same output whatever size the USB reads have.
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "decim.inc"

static int fail(const char *what, double v)
{
    fprintf(stderr, "FAIL: %s (%.2f)\n", what, v);
    return 1;
}

// Level (dB re the input) of a mono tone at f after decimating 1 s of it, in reads of `read` bytes
static double level_db(uint8_t factor, double f, size_t read, int16_t *keep, size_t *kept)
{
    static uint8_t in[48000 * 2];
    for (int i = 0; i < 48000; i++) {
        const int16_t v = (int16_t)lround(10000.0 * sin(2 * M_PI * f * i / 48000.0));
        in[2 * i] = (uint8_t)(v & 0xff);
        in[2 * i + 1] = (uint8_t)((uint16_t)v >> 8);
    }
    decimator_t d;
    decimator_init(&d, factor, 1, 48000, 48000 / factor);
    double sum = 0;
    size_t n = 0;
    for (size_t o = 0; o < sizeof(in); o += read) {
        const size_t len = (o + read <= sizeof(in)) ? read : sizeof(in) - o;
        const size_t outb = decimate(&d, in + o, len);
        for (size_t k = 0; k < outb / 2; k++, n++) {
            if (keep && n < *kept) keep[n] = s_dec_out[k];
            if (n >= 400) sum += (double)s_dec_out[k] * s_dec_out[k];   // after the filter has filled
        }
    }
    if (kept) *kept = n;
    return 20 * log10(sqrt(sum / (double)(n - 400)) / (10000.0 / sqrt(2)) + 1e-9);
}

int main(void)
{
    // 48 to 8 kHz: flat through the SSB / data band, nothing folding back from above 4 kHz
    double v;
    if ((v = level_db(6, 1000, 2048, NULL, NULL)) < -0.1 || v > 0.1) return fail("8 kHz: 1 kHz", v);
    if ((v = level_db(6, 3000, 2048, NULL, NULL)) < -0.5) return fail("8 kHz: 3 kHz kept", v);
    if ((v = level_db(6, 4500, 2048, NULL, NULL)) > -50) return fail("8 kHz: 4.5 kHz folds onto 3.5 kHz", v);
    if ((v = level_db(6, 5000, 2048, NULL, NULL)) > -70) return fail("8 kHz: 5 kHz folds onto 3 kHz", v);
    // 16 kHz as before (64 taps)
    if ((v = level_db(3, 6000, 2048, NULL, NULL)) < -0.6) return fail("16 kHz: 6 kHz kept", v);
    if ((v = level_db(3, 9000, 2048, NULL, NULL)) > -50) return fail("16 kHz: 9 kHz folds onto 7 kHz", v);
    // Any read size gives the same samples (odd sizes split a frame between two reads)
    static int16_t a[8000], b[8000];
    size_t na = 8000, nb = 8000;
    level_db(6, 1234, 2048, a, &na);
    level_db(6, 1234, 333, b, &nb);
    if (na != nb || na != 8000) return fail("read split: count", (double)nb);
    if (memcmp(a, b, sizeof(a)) != 0) return fail("read split: samples", 0);
    printf("Stream decimator test passed (48 to 8 kHz: 128 taps, 48 to 16 kHz: 64 taps)\n");
    return 0;
}
