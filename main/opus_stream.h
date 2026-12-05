/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "opus_packet.h"

/*
 * The Opus encoder of the live audio stream (?codec=opus on /stream.pcm). One stream at a time, so one encoder:
 * opened by the stream task when its stream starts and closed when it ends. The encoder state, the packetizer
 * and Opus's working memory (its pseudostack, per task) live in PSRAM.
 */

typedef struct {
    bool active;
    uint32_t rate, channels, bitrate, complexity;
    uint32_t packets, errors, dropped, bytes;
    uint32_t enc_avg_us, enc_max_us;   // per 20 ms frame, over the last 10 s window (the first window: so far)
    uint32_t enc_peak_us;              // slowest frame since the stream started
} opus_stream_stats_t;

/** Create the encoder and its packetizer for `rate` (opus_pkt_rate_ok) and 1 or 2 channels.
 *  Returns NULL if it cannot (no memory, unsupported format). */
opus_pkt_t *opus_stream_open(uint32_t rate, unsigned channels);

/** Free what opus_stream_open made (safe to call when nothing is open) */
void opus_stream_close(void);

/** Count bytes put on the wire and copy the packet counters, for the status (stream task only) */
void opus_stream_add_bytes(uint32_t n);

void opus_stream_get_stats(opus_stream_stats_t *st);
