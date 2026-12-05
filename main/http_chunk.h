/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
#include <stddef.h>
#include <stdint.h>

/** Room the chunked framing needs before the data ("1000\r\n" for 4096 bytes); 8 keeps the data 4-byte aligned */
#define HTTP_CHUNK_HEAD 8
/** Room after the data (the closing "\r\n") */
#define HTTP_CHUNK_TAIL 2

/**
 * Frame `n` bytes at `data` as one HTTP/1.1 chunk in place, so the framing and the data can go out in one send.
 * `data` needs HTTP_CHUNK_HEAD bytes free before it and HTTP_CHUNK_TAIL after it.
 * @return the framed length (written from *start), or 0 if n is 0 or too large for the head room
 */
size_t http_chunk_frame(uint8_t *data, size_t n, uint8_t **start);
