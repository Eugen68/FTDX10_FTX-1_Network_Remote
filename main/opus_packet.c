/* SPDX-License-Identifier: GPL-3.0-only */
#include "opus_packet.h"

#include <string.h>

bool opus_pkt_rate_ok(uint32_t rate)
{
    return rate == 8000 || rate == 12000 || rate == 16000 || rate == 24000 || rate == 48000;
}

bool opus_pkt_init(opus_pkt_t *p, uint32_t rate, unsigned channels, opus_pkt_encode_fn encode, void *enc)
{
    if (!opus_pkt_rate_ok(rate) || channels < 1 || channels > OPUS_PKT_MAX_CHANNELS || encode == NULL) {
        return false;
    }
    memset(p, 0, sizeof(*p));
    p->encode = encode;
    p->enc = enc;
    p->channels = (uint8_t)channels;
    p->frame_samples = (uint16_t)(rate / 1000 * OPUS_PKT_FRAME_MS);
    return true;
}

static void put_header(uint8_t *h, const opus_pkt_t *p, size_t payload_len)
{
    h[0] = OPUS_PKT_MAGIC;
    h[1] = OPUS_PKT_VERSION;
    h[2] = p->channels;
    h[3] = OPUS_PKT_FRAME_MS;
    h[4] = p->seq & 0xFF;
    h[5] = p->seq >> 8;
    h[6] = p->ts & 0xFF;
    h[7] = (p->ts >> 8) & 0xFF;
    h[8] = (p->ts >> 16) & 0xFF;
    h[9] = (p->ts >> 24) & 0xFF;
    h[10] = payload_len & 0xFF;
    h[11] = (payload_len >> 8) & 0xFF;
}

size_t opus_pkt_feed(opus_pkt_t *p, const int16_t *pcm, size_t frames, uint8_t *out, size_t out_size)
{
    size_t used = 0;
    while (frames > 0) {
        size_t take = (size_t)(p->frame_samples - p->fill);
        if (take > frames) take = frames;
        memcpy(&p->pcm[(size_t)p->fill * p->channels], pcm, take * p->channels * sizeof(int16_t));
        pcm += take * p->channels;
        frames -= take;
        p->fill = (uint16_t)(p->fill + take);
        if (p->fill < p->frame_samples) break;
        p->fill = 0;

        // A whole frame: encode it behind its header if there is room for the largest payload
        if (out_size - used >= OPUS_PKT_MAX_RECORD) {
            uint8_t *rec = out + used;
            const int n = p->encode(p->enc, p->pcm, p->frame_samples, rec + OPUS_PKT_HEADER_BYTES, OPUS_PKT_MAX_PAYLOAD);
            if (n > 0 && n <= OPUS_PKT_MAX_PAYLOAD) {
                put_header(rec, p, (size_t)n);
                used += OPUS_PKT_HEADER_BYTES + (size_t)n;
                p->seq++;
                p->packets++;
            } else {
                p->errors++;
            }
        } else {
            p->dropped++;
        }
        p->ts += p->frame_samples;
    }
    return used;
}

void opus_pkt_skip(opus_pkt_t *p, size_t frames)
{
    p->ts += (uint32_t)(p->fill + frames);
    p->fill = 0;
}

long opus_pkt_parse(const uint8_t *in, size_t len, opus_pkt_info_t *info)
{
    if (len >= 1 && in[0] != OPUS_PKT_MAGIC) return -1;
    if (len >= 2 && in[1] != OPUS_PKT_VERSION) return -1;
    if (len >= 3 && (in[2] < 1 || in[2] > OPUS_PKT_MAX_CHANNELS)) return -1;
    if (len < OPUS_PKT_HEADER_BYTES) return 0;
    const size_t payload_len = (size_t)in[10] | ((size_t)in[11] << 8);
    if (payload_len == 0 || payload_len > OPUS_PKT_MAX_PAYLOAD) return -1;
    if (len < OPUS_PKT_HEADER_BYTES + payload_len) return 0;
    if (info) {
        info->channels = in[2];
        info->frame_ms = in[3];
        info->seq = (uint16_t)(in[4] | (in[5] << 8));
        info->ts = (uint32_t)in[6] | ((uint32_t)in[7] << 8) | ((uint32_t)in[8] << 16) | ((uint32_t)in[9] << 24);
        info->payload = in + OPUS_PKT_HEADER_BYTES;
        info->payload_len = payload_len;
    }
    return (long)(OPUS_PKT_HEADER_BYTES + payload_len);
}
