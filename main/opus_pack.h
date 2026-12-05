/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stddef.h>
#include <stdint.h>

/*
 * The Opus receive stream (?codec=opus): each HTTP chunk holds whole packets, each 20 ms of audio, as
 *
 *   bytes 0-1   packet length, LE16 (1 to OPUS_PACK_MAX)
 *   bytes 2..   the Opus packet (RFC 6716)
 *
 * so a reader decodes packet by packet whatever way TCP splits the chunks.
 */
#define OPUS_PACK_HEAD 2
#define OPUS_PACK_MAX  1275   // the largest Opus packet

/** Writes the length of a packet already at dst + OPUS_PACK_HEAD; returns the bytes used, 0 if it does not fit */
static inline size_t opus_pack_put(uint8_t *dst, size_t cap, size_t len)
{
    if (len == 0 || len > OPUS_PACK_MAX || len + OPUS_PACK_HEAD > cap) return 0;
    dst[0] = (uint8_t)(len & 0xff);
    dst[1] = (uint8_t)(len >> 8);
    return len + OPUS_PACK_HEAD;
}

/** Bytes of 16-bit PCM in one 20 ms frame at this rate and channel count */
static inline size_t opus_frame_bytes(uint32_t rate, unsigned channels)
{
    return (size_t)(rate / 50) * channels * 2;
}

/** Whether libopus encodes this rate (its input rates) */
static inline int opus_rate_ok(uint32_t rate)
{
    return rate == 8000 || rate == 12000 || rate == 16000 || rate == 24000 || rate == 48000;
}
