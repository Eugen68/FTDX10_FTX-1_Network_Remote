/* SPDX-License-Identifier: GPL-3.0-only */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "cw_sched.h"

static size_t frame(uint8_t *b, uint8_t flags, uint16_t burst, const uint32_t *start, const uint16_t *down, unsigned n)
{
    b[0] = CW_FRAME_TYPE; b[1] = flags; b[2] = burst & 255; b[3] = burst >> 8; b[4] = (uint8_t)n;
    for (unsigned i = 0; i < n; i++) {
        uint8_t *p = b + CW_FRAME_HEADER + i * CW_ELEM_BYTES;
        p[0] = start[i] & 255; p[1] = (start[i] >> 8) & 255; p[2] = (start[i] >> 16) & 255; p[3] = start[i] >> 24;
        p[4] = down[i] & 255; p[5] = down[i] >> 8;
    }
    return CW_FRAME_HEADER + n * CW_ELEM_BYTES;
}

static cw_queue_t q;

static cw_result_t add(uint8_t flags, uint16_t burst, const uint32_t *start, const uint16_t *down, unsigned n,
                       int64_t now, int64_t delay)
{
    uint8_t b[CW_FRAME_MAX_BYTES];
    cw_frame_t f;
    cw_elem_t e[CW_FRAME_MAX_ELEMS];
    const size_t len = frame(b, flags, burst, start, down, n);
    const cw_result_t r = cw_frame_parse(b, len, &f, e);
    return r != CW_OK ? r : cw_queue_add(&q, &f, e, now, delay);
}

int main(void)
{
    uint8_t b[CW_FRAME_MAX_BYTES];
    cw_frame_t f;
    cw_elem_t e[CW_FRAME_MAX_ELEMS];

    // Parse checks
    const uint32_t s2[] = {0, 120}; const uint16_t d2[] = {60, 180};
    size_t len = frame(b, CW_FLAG_FIRST, 7, s2, d2, 2);
    assert(cw_frame_parse(b, len, &f, e) == CW_OK && f.count == 2 && f.burst == 7 && e[1].start_ms == 120 && e[1].down_ms == 180);
    assert(cw_frame_parse(b, len - 1, &f, e) == CW_ERR_FRAME);                 // length
    b[0] = 3; assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME); b[0] = CW_FRAME_TYPE;
    b[1] = 0x18; assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME);        // line 3 does not exist
    b[1] = CW_FLAG_FIRST | (CW_LINE_DTR << CW_FLAG_LINE_SHIFT) | (2 << CW_FLAG_DELAY_SHIFT);
    assert(cw_frame_parse(b, len, &f, e) == CW_OK && f.flags == CW_FLAG_FIRST && f.line == CW_LINE_DTR &&
           f.delay_ms == 200);
    b[1] = (uint8_t)(CW_FLAG_FIRST | (7 << CW_FLAG_DELAY_SHIFT));
    assert(cw_frame_parse(b, len, &f, e) == CW_OK && f.line == CW_LINE_AUTO && f.delay_ms == 450);
    const uint16_t dlong[] = {60, 401};
    len = frame(b, 1, 1, s2, dlong, 2); assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME);   // held carrier
    const uint16_t dshort[] = {9, 60};
    len = frame(b, 1, 1, s2, dshort, 2); assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME);
    const uint32_t sover[] = {0, 60}; const uint16_t dover[] = {60, 60};
    len = frame(b, 1, 1, sover, dover, 2); assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME);  // no space
    len = frame(b, 1, 1, s2, d2, 0); assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME);        // empty
    len = frame(b, CW_FLAG_STOP, 1, s2, d2, 0); assert(cw_frame_parse(b, len, &f, e) == CW_OK);
    len = frame(b, CW_FLAG_STOP, 1, s2, d2, 1); assert(cw_frame_parse(b, len, &f, e) == CW_ERR_FRAME);
    b[4] = CW_FRAME_MAX_ELEMS + 1; assert(cw_frame_parse(b, CW_FRAME_HEADER + (CW_FRAME_MAX_ELEMS + 1) * 6, &f, e) == CW_ERR_FRAME);

    // A burst is played the delay after its first element arrived, each element at its own offset
    cw_queue_init(&q);
    const int64_t T = 1000000, D = 200000;
    const uint32_t a0[] = {0}; const uint16_t ad[] = {60};
    assert(add(CW_FLAG_FIRST, 1, a0, ad, 1, T, D) == CW_OK);
    const uint32_t a1[] = {120}; const uint16_t ad1[] = {180};
    assert(add(0, 1, a1, ad1, 1, T + 90000, D) == CW_OK);      // 90 ms jitter: no effect
    int64_t next;
    assert(!cw_queue_line(&q, T, &next) && next == T + D);
    assert(cw_queue_line(&q, T + D, &next) && next == T + D + 60000);
    assert(!cw_queue_line(&q, T + D + 60000, &next) && next == T + D + 120000);
    assert(cw_queue_line(&q, T + D + 120000, &next) && next == T + D + 300000);
    assert(!cw_queue_line(&q, T + D + 300000, &next) && next == INT64_MAX && q.count == 0 && q.late == 0);

    // A late element moves the rest of the burst later; lengths stay
    cw_queue_init(&q);
    assert(add(CW_FLAG_FIRST, 2, a0, ad, 1, T, D) == CW_OK);
    const uint32_t l1[] = {120, 240}; const uint16_t ld[] = {60, 180};
    assert(add(0, 2, l1, ld, 2, T + 400000, D) == CW_OK);     // due at T+320 ms, came at T+400 ms
    assert(q.late == 1);
    assert(cw_queue_line(&q, T + D, &next));
    assert(!cw_queue_line(&q, T + D + 60000, &next) && next == T + 400000 + CW_LATE_MARGIN_US);
    assert(cw_queue_line(&q, next, &next) && next == T + 400000 + CW_LATE_MARGIN_US + 60000);
    const int64_t second = T + 400000 + CW_LATE_MARGIN_US + 120000;   // the original 120 ms step kept
    assert(!cw_queue_line(&q, next, &next) && next == second);
    assert(cw_queue_line(&q, second, &next) && next == second + 180000);

    // A frame of an unknown burst without FIRST is refused; LAST closes the burst
    cw_queue_init(&q);
    assert(add(0, 3, a0, ad, 1, T, D) == CW_ERR_BURST);
    assert(add(CW_FLAG_FIRST | CW_FLAG_LAST, 3, a0, ad, 1, T, D) == CW_OK);
    assert(add(0, 3, a1, ad1, 1, T, D) == CW_ERR_BURST);
    // A new burst while one is queued starts after it
    assert(add(CW_FLAG_FIRST, 4, a0, ad, 1, T + 10000, D) == CW_OK);
    assert(q.count == 2 && q.slots[1].down_us == q.slots[0].up_us + CW_BURST_GAP_US);
    // An element overlapping the burst's previous one is refused
    const uint32_t o[] = {30}; const uint16_t od[] = {60};
    assert(add(0, 4, o, od, 1, T + 20000, D) == CW_ERR_FRAME);

    // STOP empties the queue
    len = frame(b, CW_FLAG_STOP, 0, s2, d2, 0);
    assert(cw_frame_parse(b, len, &f, e) == CW_OK && cw_queue_add(&q, &f, e, T, D) == CW_OK);
    assert(q.count == 0 && !q.burst_open && !cw_queue_line(&q, T, &next) && next == INT64_MAX);

    // The queue limit: a macro too long for it is refused whole
    cw_queue_init(&q);
    uint32_t ms[CW_FRAME_MAX_ELEMS]; uint16_t md[CW_FRAME_MAX_ELEMS];
    for (unsigned i = 0; i < CW_FRAME_MAX_ELEMS; i++) { ms[i] = i * 120; md[i] = 60; }
    assert(add(CW_FLAG_FIRST, 5, ms, md, CW_FRAME_MAX_ELEMS, T, D) == CW_OK);
    for (unsigned k = 1; k < CW_QUEUE_MAX / CW_FRAME_MAX_ELEMS; k++) {
        for (unsigned i = 0; i < CW_FRAME_MAX_ELEMS; i++) ms[i] = (k * CW_FRAME_MAX_ELEMS + i) * 120;
        assert(add(0, 5, ms, md, CW_FRAME_MAX_ELEMS, T, D) == CW_OK);
    }
    assert(q.count == CW_QUEUE_MAX);
    for (unsigned i = 0; i < CW_FRAME_MAX_ELEMS; i++) ms[i] = (CW_QUEUE_MAX + i) * 120;
    assert(add(0, 5, ms, md, 1, T, D) == CW_ERR_FULL && q.count == CW_QUEUE_MAX);

    // Radio keyer text frames (type 6)
    cw_text_frame_t tf;
    const uint8_t t1[] = {CW_TEXT_FRAME_TYPE, CW_FLAG_FIRST, 5, 22, 6, 'C', 'Q', ' ', 'D', 'E', '/'};
    assert(cw_text_parse(t1, sizeof(t1), &tf) == CW_OK && tf.memory == 5 && tf.wpm == 22 && !strcmp(tf.text, "CQ DE/"));
    assert(cw_text_parse(t1, sizeof(t1) - 1, &tf) == CW_ERR_FRAME);            // length
    uint8_t t2[sizeof(t1)];
    memcpy(t2, t1, sizeof(t1)); t2[2] = 0; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);   // memory 0
    memcpy(t2, t1, sizeof(t1)); t2[2] = 6; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);
    memcpy(t2, t1, sizeof(t1)); t2[3] = 3; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);   // 4-60 WPM
    memcpy(t2, t1, sizeof(t1)); t2[3] = 61; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);
    memcpy(t2, t1, sizeof(t1)); t2[5] = 'c'; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);  // uppercase only
    memcpy(t2, t1, sizeof(t1)); t2[6] = '}'; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);  // the KM terminator
    memcpy(t2, t1, sizeof(t1)); t2[7] = ';'; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME);  // the CAT terminator
    memcpy(t2, t1, sizeof(t1)); t2[1] = 0x08; assert(cw_text_parse(t2, sizeof(t2), &tf) == CW_ERR_FRAME); // unknown flag
    const uint8_t blank[] = {CW_TEXT_FRAME_TYPE, 0, 1, 20, 2, ' ', ' '};
    assert(cw_text_parse(blank, sizeof(blank), &tf) == CW_ERR_FRAME);           // nothing to play
    const uint8_t stop[] = {CW_TEXT_FRAME_TYPE, CW_FLAG_STOP, 0, 0, 0};
    assert(cw_text_parse(stop, sizeof(stop), &tf) == CW_OK && (tf.flags & CW_FLAG_STOP) && tf.text[0] == 0);
    const uint8_t stop_text[] = {CW_TEXT_FRAME_TYPE, CW_FLAG_STOP, 1, 20, 1, 'E'};
    assert(cw_text_parse(stop_text, sizeof(stop_text), &tf) == CW_ERR_FRAME);
    uint8_t big[CW_TEXT_HEADER + CW_TEXT_MAX + 1] = {CW_TEXT_FRAME_TYPE, 0, 1, 20, CW_TEXT_MAX};
    memset(big + CW_TEXT_HEADER, 'E', CW_TEXT_MAX + 1);
    assert(cw_text_parse(big, CW_TEXT_HEADER + CW_TEXT_MAX, &tf) == CW_OK && strlen(tf.text) == CW_TEXT_MAX);
    big[4] = CW_TEXT_MAX + 1;
    assert(cw_text_parse(big, sizeof(big), &tf) == CW_ERR_FRAME);
    // Durations: PARIS plus its word space is 50 dots, a dot 1200 / WPM ms
    assert(cw_text_ms("PARIS PARIS", 20) == (50 + 43) * 60);
    assert(cw_text_ms("E", 12) == 100 && cw_text_ms("T", 12) == 300 && cw_text_ms("EE", 12) == 500);
    assert(cw_text_ms("E E", 12) == 900 && cw_text_ms("E  E", 12) == 900 && cw_text_ms("E ", 12) == 500 && cw_text_ms("", 20) == 0 && cw_text_ms("E", 0) == 0);

    // RTTY text frames: CW_FLAG_RTTY, no speed, the Baudot characters
    const uint8_t r1[] = {CW_TEXT_FRAME_TYPE, CW_FLAG_FIRST | CW_FLAG_RTTY, 2, 0, 9, 'C', 'Q', ' ', '5', '9', '9', ' ', '(', ')'};
    assert(cw_text_parse(r1, sizeof(r1), &tf) == CW_OK && (tf.flags & CW_FLAG_RTTY) && !strcmp(tf.text, "CQ 599 ()"));
    uint8_t r2[sizeof(r1)];
    memcpy(r2, r1, sizeof(r1)); r2[3] = 22; assert(cw_text_parse(r2, sizeof(r2), &tf) == CW_ERR_FRAME);   // no WPM
    memcpy(r2, r1, sizeof(r1)); r2[5] = '='; assert(cw_text_parse(r2, sizeof(r2), &tf) == CW_ERR_FRAME);  // CCITT only
    memcpy(r2, r1, sizeof(r1)); r2[5] = '+'; assert(cw_text_parse(r2, sizeof(r2), &tf) == CW_ERR_FRAME);
    memcpy(r2, r1, sizeof(r1)); r2[5] = ';'; assert(cw_text_parse(r2, sizeof(r2), &tf) == CW_ERR_FRAME);
    memcpy(r2, r1, sizeof(r1)); r2[5] = 'q'; assert(cw_text_parse(r2, sizeof(r2), &tf) == CW_ERR_FRAME);
    memcpy(r2, r1, sizeof(r1)); r2[2] = 6; assert(cw_text_parse(r2, sizeof(r2), &tf) == CW_ERR_FRAME);
    const uint8_t rcw[] = {CW_TEXT_FRAME_TYPE, CW_FLAG_FIRST, 2, 20, 1, ':'};
    assert(cw_text_parse(rcw, sizeof(rcw), &tf) == CW_ERR_FRAME);                // ':' is RTTY only
    const uint8_t rstop[] = {CW_TEXT_FRAME_TYPE, CW_FLAG_STOP | CW_FLAG_RTTY, 0, 0, 0};
    assert(cw_text_parse(rstop, sizeof(rstop), &tf) == CW_OK);
    // 165 ms a character, the shifts, and 4 more (CR LF and shifts the encoder adds)
    assert(rtty_text_ms("CQ") == (2 + 4) * 165);
    assert(rtty_text_ms("CQ 599") == (6 + 1 + 4) * 165);                       // FIGS before 5
    assert(rtty_text_ms("599 K") == (5 + 2 + 4) * 165);                        // FIGS, then LTRS before K
    assert(rtty_text_ms("") == 4 * 165 && rtty_text_ms(NULL) == 0);

    puts("CW keyer frames and timeline: all checks passed");
    return 0;
}
