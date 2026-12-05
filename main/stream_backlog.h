/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stdbool.h>
#include <stdint.h>

/**
 * Audio (ms) still in the TCP send buffer: the unacknowledged bytes at the rate the stream has put on the wire
 * so far (framing and TLS included). 0 before anything was sent.
 */
static inline uint32_t stream_backlog_ms(int queued_bytes, uint64_t sent_bytes, uint64_t sent_audio_ms)
{
    if (queued_bytes <= 0 || sent_bytes == 0) return 0;
    return (uint32_t)((uint64_t)queued_bytes * sent_audio_ms / sent_bytes);
}

/**
 * Whether the link has been stuck (more than the allowed audio waiting in TCP) for at least limit_us. While stuck
 * the stream sends nothing, so the socket's send timeout never ends a stream whose client is gone (a phone that
 * changed its mobile or VPN address): lwIP alone would keep it for minutes of retransmissions, and every new
 * stream from the page would be refused as "another client". *since_us holds when it started (0 = not stuck).
 */
static inline bool stream_stuck_too_long(int64_t *since_us, bool stuck, int64_t now_us, int64_t limit_us)
{
    if (!stuck) {
        *since_us = 0;
        return false;
    }
    if (*since_us == 0) *since_us = now_us ? now_us : 1;
    return now_us - *since_us >= limit_us;
}
