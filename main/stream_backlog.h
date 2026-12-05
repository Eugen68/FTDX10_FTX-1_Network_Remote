/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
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
