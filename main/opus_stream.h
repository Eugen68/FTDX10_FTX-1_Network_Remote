/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "opus_packet.h"

/*
 * The Opus encoders of the receive audio (?codec=opus on /stream.pcm): one per channel mode, shared by every Opus
 * listener of that mode, opened and closed by the one task that encodes (Opus keeps its working memory per task).
 * The encoder state, the packetizer and Opus's working memory (pseudostack) live in PSRAM.
 */

#define OPUS_STREAM_MONO   0    // MAIN (left) only
#define OPUS_STREAM_STEREO 1    // MAIN left, SUB right
#define OPUS_STREAM_MODES  2

typedef struct {
    bool active;
    uint32_t rate, channels, bitrate, complexity;
    uint32_t packets, errors, dropped, bytes;
    uint32_t enc_avg_us, enc_max_us;   // per 20 ms frame, over the last 10 s window (the first window: so far)
    uint32_t enc_peak_us;              // slowest frame since the encoder was opened
} opus_stream_stats_t;

/** Create the encoder of `mode` and its packetizer for `rate` (opus_pkt_rate_ok); the channels follow the mode.
 *  Returns NULL if it cannot (no memory, unsupported format). */
opus_pkt_t *opus_stream_open(unsigned mode, uint32_t rate);

/** Free what opus_stream_open made (safe to call when nothing is open) */
void opus_stream_close(unsigned mode);

/** Count the bytes the encoder produced and copy the packet counters, for the status (encoding task only) */
void opus_stream_note(unsigned mode, uint32_t bytes);

void opus_stream_get_stats(unsigned mode, opus_stream_stats_t *st);

/** Encode time per 20 ms frame at 16 kHz, complexity 0, measured once, a minute after boot or later when no audio streams (SILK / CELT, mono /
 *  stereo), so the board's own Opus speed shows in /status and the serial log: the best of three passes (avg, max)
 *  and the fastest frame (min) */
#define OPUS_BENCH_CASES 4
typedef struct {
    bool done;
    uint32_t errors;
    uint32_t avg_us[OPUS_BENCH_CASES], max_us[OPUS_BENCH_CASES], min_us[OPUS_BENCH_CASES];
} opus_bench_t;

/** `busy` (may be NULL): true while audio streams; the benchmark then waits, 30 s at a time */
void opus_stream_bench_start(bool (*busy)(void));
void opus_stream_get_bench(opus_bench_t *b);
const char *opus_stream_bench_name(unsigned i);
