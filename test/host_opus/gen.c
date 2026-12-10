/* SPDX-License-Identifier: GPL-3.0-only */
/*
 * The Opus packetizer (main/opus_packet.c) with a stand-in codec, for test_opus.cjs: checks the framing in C and
 * writes <dir>/<name>.bin (the records as the board streams them) and <dir>/<name>.txt (one line per record:
 * seq ts channels payload-length first-payload-byte), with a skipped stretch (a stuck link) in the middle.
 */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "opus_packet.h"

typedef struct {
    unsigned calls;
    int fail_at;     // the call that fails (-1: none)
} fake_t;

/* A deterministic "codec": the payload length varies with the frame, byte 0 is the frame's first sample */
static int fake_encode(void *enc, const int16_t *pcm, int frame_samples, uint8_t *out, int out_size)
{
    fake_t *f = enc;
    const unsigned call = f->calls++;
    if ((int)call == f->fail_at) return -1;
    const int len = 1 + (int)((call * 37 + (unsigned)frame_samples) % 120);
    assert(len <= out_size);
    out[0] = (uint8_t)pcm[0];
    for (int i = 1; i < len; i++) out[i] = (uint8_t)(call + i);
    return len;
}

static void run(const char *dir, const char *name, uint32_t rate, unsigned ch)
{
    char path[512];
    snprintf(path, sizeof(path), "%s/%s.bin", dir, name);
    FILE *bin = fopen(path, "wb");
    snprintf(path, sizeof(path), "%s/%s.txt", dir, name);
    FILE *txt = fopen(path, "w");
    assert(bin && txt);

    fake_t fake = {0, 7};
    opus_pkt_t *p = malloc(sizeof(*p));
    assert(opus_pkt_init(p, rate, ch, fake_encode, &fake));
    const unsigned fs = rate / 50;
    assert(p->frame_samples == fs);

    // Input in uneven pieces; sample value = its frame number (mod 256), so each record's byte 0 tells which
    // frame started it
    static int16_t in[4096 * 2];
    static uint8_t out[16 * OPUS_PKT_MAX_RECORD];
    uint32_t frame = 0;
    unsigned seed = 11;
    for (int round = 0; round < 60; round++) {
        if (round == 30) {
            opus_pkt_skip(p, fs * 3 + 17);     // a stuck link: three and a bit frames never reach the encoder
            frame += fs * 3 + 17;
        }
        seed = seed * 1103515245u + 12345u;
        const size_t n = 1 + (seed >> 8) % 1500;
        for (size_t i = 0; i < n; i++, frame++) {
            for (unsigned c = 0; c < ch; c++) in[i * ch + c] = (int16_t)(frame & 0xFF);
        }
        const size_t len = opus_pkt_feed(p, in, n, out, sizeof(out));
        // Every record must parse, back to back, and fill exactly what was written
        size_t o = 0;
        while (o < len) {
            opus_pkt_info_t info;
            const long r = opus_pkt_parse(out + o, len - o, &info);
            assert(r > 0);
            assert(info.channels == ch && info.frame_ms == 20);
            assert(info.payload[0] == (uint8_t)(info.ts & 0xFF));   // the record carries the frame it says
            fprintf(txt, "%u %lu %u %zu %u\n", info.seq, (unsigned long)info.ts, info.channels, info.payload_len,
                    info.payload[0]);
            // A cut record is "not complete", never valid
            assert(opus_pkt_parse(out + o, (size_t)r - 1, NULL) == 0);
            o += (size_t)r;
        }
        assert(o == len);
        fwrite(out, 1, len, bin);
    }
    assert(p->errors == 1);                     // the failing call: counted, not sent
    assert(p->packets == fake.calls - 1);

    // Too little room: the frame is counted as dropped and the timestamp still moves on
    const uint32_t ts = p->ts;
    const unsigned dropped = p->dropped;
    for (unsigned i = 0; i < fs * ch; i++) in[i] = 0;
    assert(opus_pkt_feed(p, in, fs - p->fill, out, OPUS_PKT_MAX_RECORD - 1) == 0);
    assert(p->dropped == dropped + 1 && p->ts == ts + fs);

    // Garbage is refused at once
    const uint8_t bad[] = {'X', 1, 1}, badv[] = {'O', 9, 1}, badch[] = {'O', 1, 3};
    assert(opus_pkt_parse(bad, sizeof(bad), NULL) == -1);
    assert(opus_pkt_parse(badv, sizeof(badv), NULL) == -1);
    assert(opus_pkt_parse(badch, sizeof(badch), NULL) == -1);
    free(p);
    fclose(bin);
    fclose(txt);
}

int main(int argc, char **argv)
{
    assert(argc == 2);
    opus_pkt_t p;
    assert(!opus_pkt_init(&p, 44100, 1, fake_encode, NULL));
    assert(!opus_pkt_init(&p, 16000, 3, fake_encode, NULL));
    assert(opus_pkt_rate_ok(8000) && opus_pkt_rate_ok(48000) && !opus_pkt_rate_ok(32000));
    run(argv[1], "mono16k", 16000, 1);
    run(argv[1], "stereo16k", 16000, 2);
    run(argv[1], "mono48k", 48000, 1);
    printf("opus packetizer: ok\n");
    return 0;
}
