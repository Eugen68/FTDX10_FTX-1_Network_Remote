/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * Opus encoder for the receive stream (opus_pack.h). One stream at a time; the encoder's memory is taken from
 * PSRAM at the first Opus stream and kept. libopus puts its work buffers on the stack (alloca): the stream task
 * runs on a PSRAM stack of OPUS_STREAM_STACK bytes when it encodes Opus.
 */
#define OPUS_STREAM_STACK (48 * 1024)

/** Prepares the encoder for rate (8/12/16/24/48 kHz) and 1 or 2 channels; false without memory */
bool opus_stream_open(uint32_t rate, unsigned channels);

/** Encodes one 20 ms frame of interleaved 16-bit PCM into out; returns the packet length, 0 on an error */
size_t opus_stream_encode(const int16_t *pcm, uint8_t *out, size_t cap);

/** Encode time per frame since the stream opened (µs), for /status */
void opus_stream_stats(uint32_t *avg_us, uint32_t *max_us, uint32_t *bitrate);
