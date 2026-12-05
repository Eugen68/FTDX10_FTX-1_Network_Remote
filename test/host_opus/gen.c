/* SPDX-License-Identifier: GPL-3.0-only */
// The board's Opus stream framing (main/opus_pack.h): writes a stream of packets of known sizes for the page's
// parser (test_opus.cjs) and checks the helpers.
#include <stdio.h>
#include <string.h>
#include "opus_pack.h"

static int fail(const char *what)
{
    fprintf(stderr, "FAIL: %s\n", what);
    return 1;
}

int main(int argc, char **argv)
{
    if (argc < 2) return fail("output directory");
    uint8_t buf[8];
    if (opus_pack_put(buf, sizeof(buf), 0) != 0) return fail("empty packet");
    if (opus_pack_put(buf, sizeof(buf), 7) != 0) return fail("packet larger than the room");
    if (opus_pack_put(buf, sizeof(buf), 6) != 8 || buf[0] != 6 || buf[1] != 0) return fail("packet that fits");
    static uint8_t big[OPUS_PACK_MAX + 8];
    if (opus_pack_put(big, sizeof(big), OPUS_PACK_MAX + 1) != 0) return fail("over the Opus maximum");
    if (opus_pack_put(big, sizeof(big), OPUS_PACK_MAX) != OPUS_PACK_MAX + 2 || big[0] != (OPUS_PACK_MAX & 0xff) ||
        big[1] != (OPUS_PACK_MAX >> 8)) return fail("the largest packet");
    if (opus_frame_bytes(16000, 1) != 640 || opus_frame_bytes(16000, 2) != 1280 || opus_frame_bytes(24000, 2) != 1920)
        return fail("frame bytes");
    if (!opus_rate_ok(16000) || !opus_rate_ok(24000) || !opus_rate_ok(48000) || opus_rate_ok(32000) || opus_rate_ok(44100))
        return fail("rates");

    // A stream: packet i is (i * 37) % 300 + 1 bytes of (i + j) & 0xff
    char path[512];
    snprintf(path, sizeof(path), "%s/stream.bin", argv[1]);
    FILE *f = fopen(path, "wb");
    if (!f) return fail("open");
    static uint8_t out[2 + OPUS_PACK_MAX];
    for (int i = 0; i < 200; i++) {
        const size_t len = (size_t)(i * 37) % 300 + 1;
        for (size_t j = 0; j < len; j++) out[2 + j] = (uint8_t)(i + j);
        const size_t n = opus_pack_put(out, sizeof(out), len);
        if (n != len + 2) return fail("put");
        fwrite(out, 1, n, f);
    }
    fclose(f);
    printf("Opus framing helpers passed\n");
    return 0;
}
