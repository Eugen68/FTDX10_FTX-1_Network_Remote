/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * Opus packets for the live audio stream (?codec=opus): 20 ms frames, each sent as one record so that a reader
 * can start at any record and see what was lost:
 *
 *   byte 0      'O'
 *   byte 1      version (1)
 *   byte 2      channels (1 or 2)
 *   byte 3      frame length in ms (20)
 *   bytes 4-5   sequence number, LE16 (+1 per packet sent)
 *   bytes 6-9   timestamp of the first sample, LE32, in samples per channel at the stream rate since the stream
 *               started; it also counts frames that were not sent, so a jump shows a gap
 *   bytes 10-11 payload length, LE16
 *   payload     one Opus packet (RFC 6716)
 *
 * The codec itself is reached through a function pointer, so the framing is tested on the host without Opus.
 */

#define OPUS_PKT_MAGIC              'O'
#define OPUS_PKT_VERSION            1
#define OPUS_PKT_HEADER_BYTES       12
#define OPUS_PKT_FRAME_MS           20
#define OPUS_PKT_MAX_CHANNELS       2
#define OPUS_PKT_MAX_FRAME_SAMPLES  960     // 20 ms at 48 kHz
#define OPUS_PKT_MAX_PAYLOAD        400     // 160 kbit/s at 20 ms; the stream runs at 24-32 kbit/s
#define OPUS_PKT_MAX_RECORD         (OPUS_PKT_HEADER_BYTES + OPUS_PKT_MAX_PAYLOAD)

/** Encode one frame of interleaved 16-bit PCM; returns the payload length, or <= 0 on an error */
typedef int (*opus_pkt_encode_fn)(void *enc, const int16_t *pcm, int frame_samples, uint8_t *out, int out_size);

typedef struct {
    opus_pkt_encode_fn encode;
    void *enc;
    uint8_t channels;
    uint16_t frame_samples;     // per channel
    uint16_t fill;              // frames gathered for the next packet
    uint16_t seq;
    uint32_t ts;
    uint32_t packets, errors, dropped;
    int16_t pcm[OPUS_PKT_MAX_FRAME_SAMPLES * OPUS_PKT_MAX_CHANNELS];
} opus_pkt_t;

typedef struct {
    unsigned channels, frame_ms;
    uint16_t seq;
    uint32_t ts;
    const uint8_t *payload;
    size_t payload_len;
} opus_pkt_info_t;

/** True for the sample rates Opus encodes (8, 12, 16, 24 and 48 kHz) */
bool opus_pkt_rate_ok(uint32_t rate);

/** Prepare a packetizer; false when the rate or the channel count is not supported */
bool opus_pkt_init(opus_pkt_t *p, uint32_t rate, unsigned channels, opus_pkt_encode_fn encode, void *enc);

/** Gather `frames` frames of interleaved PCM and encode every 20 ms that is complete into records at `out`.
 *  Returns the bytes written (0 while a frame is still gathering). A frame that does not fit `out_size`
 *  (or that the codec refuses) is not sent: it is counted, and the timestamp moves on. */
size_t opus_pkt_feed(opus_pkt_t *p, const int16_t *pcm, size_t frames, uint8_t *out, size_t out_size);

/** `frames` frames were skipped before reaching the encoder (a stuck link): the frame being gathered is
 *  dropped too, and the timestamp moves past both, so the reader sees the gap */
void opus_pkt_skip(opus_pkt_t *p, size_t frames);

/** Check one record at the start of `in` (`len` bytes there): returns its total size, 0 if it is not complete
 *  yet, or -1 if `in` does not start a valid record (the reader skips a byte and looks again) */
long opus_pkt_parse(const uint8_t *in, size_t len, opus_pkt_info_t *info);
