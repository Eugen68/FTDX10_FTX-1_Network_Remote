/* SPDX-License-Identifier: GPL-3.0-only */
// Frames chunks of many sizes in place, concatenates them as the stream sends them and parses the result back
// as an HTTP/1.1 chunked body: every size, every byte, the head room and the alignment of the audio. Also the
// stream's backlog in the TCP send buffer, in ms of audio (stream_backlog.h).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "http_chunk.h"
#include "stream_backlog.h"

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
    // The audio waiting in the TCP send buffer, at the stream's wire rate (bytes per ms of audio so far)
    if (stream_backlog_ms(0, 1000, 100) != 0) return fail("backlog with nothing queued", 0);
    if (stream_backlog_ms(500, 0, 0) != 0) return fail("backlog before anything was sent", 0);
    if (stream_backlog_ms(-1, 1000, 100) != 0) return fail("backlog of a closed socket", 0);
    if (stream_backlog_ms(6400, 87000, 10000) != 735) return fail("ADPCM 8.7 bytes/ms: 6400 bytes", 0);
    if (stream_backlog_ms(65535, 87000, 10000) != 7532) return fail("ADPCM: a full 65 KB buffer is 7.5 s", 0);
    if (stream_backlog_ms(65535, 6400000, 100000) != 1023) return fail("PCM 64 bytes/ms: a full buffer is 1 s", 0);
    // A link stuck for the limit ends the stream; any chunk that goes out starts the count again
    {
        int64_t since = 0;
        const int64_t lim = 4000000;
        if (stream_stuck_too_long(&since, false, 1000, lim)) return fail("not stuck", 0);
        if (stream_stuck_too_long(&since, true, 1000000, lim)) return fail("just stuck", 0);
        if (stream_stuck_too_long(&since, true, 4999999, lim)) return fail("stuck 3.99 s", 0);
        if (!stream_stuck_too_long(&since, true, 5000000, lim)) return fail("stuck 4 s", 0);
        if (stream_stuck_too_long(&since, false, 5000001, lim) || since != 0) return fail("moving again", 0);
        if (stream_stuck_too_long(&since, true, 6000000, lim)) return fail("stuck again, from the start", 0);
        if (!stream_stuck_too_long(&since, true, 10000000, lim)) return fail("stuck again 4 s", 0);
        since = 0;
        if (stream_stuck_too_long(&since, true, 0, lim) || since == 0) return fail("stuck at time 0", 0);
    }
    printf("HTTP chunk framing test passed (%zu chunks)\n", count);
    return 0;
}
