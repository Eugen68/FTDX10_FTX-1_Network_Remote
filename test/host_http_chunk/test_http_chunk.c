/* SPDX-License-Identifier: GPL-3.0-only */
// Frames chunks of many sizes in place, concatenates them as the stream sends them and parses the result back
// as an HTTP/1.1 chunked body: every size, every byte, the head room and the alignment of the audio.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "http_chunk.h"

static unsigned char body[1 << 20];
static size_t body_len;

static int fail(const char *what, size_t i)
{
    fprintf(stderr, "FAIL: %s (chunk %zu)\n", what, i);
    return 1;
}

int main(void)
{
    static const size_t sizes[] = {1, 2, 15, 16, 255, 256, 640, 1043, 1280, 3840, 4095, 4096};
    const size_t count = sizeof(sizes) / sizeof(sizes[0]);
    static uint8_t buf[HTTP_CHUNK_HEAD + 4096 + HTTP_CHUNK_TAIL] __attribute__((aligned(4)));
    uint8_t *data = buf + HTTP_CHUNK_HEAD;
    if (((uintptr_t)data & 3) != 0) return fail("data not 4-byte aligned", 0);

    for (size_t i = 0; i < count; i++) {
        for (size_t j = 0; j < sizes[i]; j++) data[j] = (uint8_t)(i * 31 + j);
        uint8_t *start = NULL;
        const size_t len = http_chunk_frame(data, sizes[i], &start);
        if (len == 0 || start < buf || start + len > buf + sizeof(buf)) return fail("framed outside the buffer", i);
        memcpy(body + body_len, start, len);
        body_len += len;
    }
    uint8_t *start = NULL;
    if (http_chunk_frame(data, 0, &start) != 0) return fail("an empty chunk was framed (it ends the body)", 0);

    const unsigned char *p = body, *end = body + body_len;
    for (size_t i = 0; i < count; i++) {
        char *after;
        const unsigned long n = strtoul((const char *)p, &after, 16);
        if ((const unsigned char *)after == p || after[0] != '\r' || after[1] != '\n') return fail("size line", i);
        if (n != sizes[i]) return fail("size", i);
        p = (const unsigned char *)after + 2;
        for (size_t j = 0; j < n; j++) {
            if (p[j] != (unsigned char)(i * 31 + j)) return fail("data", i);
        }
        p += n;
        if (p + 2 > end || p[0] != '\r' || p[1] != '\n') return fail("closing CRLF", i);
        p += 2;
    }
    if (p != end) return fail("trailing bytes", count);
    printf("HTTP chunk framing test passed (%zu chunks)\n", count);
    return 0;
}
