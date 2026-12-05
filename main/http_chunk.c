/* SPDX-License-Identifier: GPL-3.0-only */
#include <stdio.h>
#include <string.h>
#include "http_chunk.h"

size_t http_chunk_frame(uint8_t *data, size_t n, uint8_t **start)
{
    char len[HTTP_CHUNK_HEAD + 1];
    const int l = n ? snprintf(len, sizeof(len), "%x\r\n", (unsigned)n) : 0;
    if (l <= 0 || l > HTTP_CHUNK_HEAD) return 0;
    *start = data - l;
    memcpy(*start, len, (size_t)l);
    memcpy(data + n, "\r\n", HTTP_CHUNK_TAIL);
    return (size_t)l + n + HTTP_CHUNK_TAIL;
}
