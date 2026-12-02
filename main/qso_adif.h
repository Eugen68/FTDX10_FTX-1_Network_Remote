/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * FT8 QSO log entries: parse the JSON the page posts to /log, check every field and format one ADIF
 * record. No I/O here, so the host test can cover it (test/host_qso_log).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define QSO_ADIF_JSON_BYTES   384   // largest accepted POST /log body, including the NUL
#define QSO_ADIF_RECORD_BYTES 384   // one formatted record, including "<EOR>\n" and the NUL

typedef struct {
    char call[12], grid[5];
    char my_call[12], my_grid[5];
    char rst_sent[4], rst_rcvd[4];   // "-10", "+05"
    char time_on[15], time_off[15];  // UTC "YYYYMMDDHHMMSS"
    uint32_t freq_hz;                // dial + audio offset of our transmission
} qso_adif_t;

/** Parse and check {"call","grid","sent","rcvd","freq","on","off","mycall","mygrid"}. */
bool qso_adif_parse(const char *json, qso_adif_t *qso);

/** ADIF band name ("20m") for a frequency, or NULL outside the amateur bands both radios cover. */
const char *qso_adif_band(uint32_t freq_hz);

/** One ADIF record on a single line ending in "<EOR>\n". Returns its length, or -1 if it does not fit. */
int qso_adif_format(const qso_adif_t *qso, char *out, size_t capacity);

/** The ADIF file header, ending in "<EOH>\n". Returns its length, or -1 if it does not fit. */
int qso_adif_header(const char *program_version, char *out, size_t capacity);

/** The newest `last` records of a log file of `bytes` bytes (one record per line), oldest first: emit(offset of
 *  the line, the line without its newline, ctx) for each; it returns false to stop. Reads only the end of the
 *  file. `line` is a buffer of `line_size` bytes (QSO_ADIF_RECORD_BYTES + 2). Returns the lines emitted. */
unsigned qso_adif_tail(FILE *f, size_t bytes, unsigned last, char *line, size_t line_size,
                       bool (*emit)(long offset, const char *line, void *ctx), void *ctx);

/** CRC-32 (IEEE) of n bytes: identifies a record in /log.json and when it is edited. */
uint32_t qso_adif_crc32(const char *s, size_t n);

/** Copy a log file of `bytes` bytes from `in` to `out`, replacing the line at `offset` with `record` (a full line
 *  ending in "\n"), or leaving it out when `record` is NULL. The line must start at `offset` and its CRC-32
 *  (without the newline) must be `crc`, so a line that moved or changed since the page read it is not touched.
 *  `buf` holds `buf_size` bytes (QSO_ADIF_RECORD_BYTES + 2 or more). On success *old_len is the replaced line's
 *  length with its newline. Returns 1 on success, 0 when the line is not there any more, -1 on a read/write error. */
int qso_adif_rewrite(FILE *in, size_t bytes, long offset, uint32_t crc, const char *record, FILE *out,
                     char *buf, size_t buf_size, size_t *old_len);
