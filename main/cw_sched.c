/* SPDX-License-Identifier: GPL-3.0-only */
#include "cw_sched.h"
#include <string.h>

static uint32_t get32(const uint8_t *p) { return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }

cw_result_t cw_frame_parse(const uint8_t *buf, size_t len, cw_frame_t *frame, cw_elem_t *elems)
{
    if (len < CW_FRAME_HEADER || buf[0] != CW_FRAME_TYPE) return CW_ERR_FRAME;
    frame->flags = buf[1] & (CW_FLAG_FIRST | CW_FLAG_LAST | CW_FLAG_STOP);
    frame->line = (buf[1] >> CW_FLAG_LINE_SHIFT) & 3;
    frame->delay_ms = 100 + 50 * (buf[1] >> CW_FLAG_DELAY_SHIFT);
    if (frame->line > CW_LINE_DTR) return CW_ERR_FRAME;
    frame->burst = get16(buf + 2);
    frame->count = buf[4];
    if (frame->count > CW_FRAME_MAX_ELEMS || len != CW_FRAME_HEADER + (size_t)frame->count * CW_ELEM_BYTES) {
        return CW_ERR_FRAME;
    }
    if (frame->flags & CW_FLAG_STOP) return frame->count == 0 ? CW_OK : CW_ERR_FRAME;
    if (frame->count == 0) return CW_ERR_FRAME;
    uint64_t prev_end = 0;
    for (unsigned i = 0; i < frame->count; i++) {
        const uint8_t *p = buf + CW_FRAME_HEADER + i * CW_ELEM_BYTES;
        elems[i].start_ms = get32(p);
        elems[i].down_ms = get16(p + 4);
        if (elems[i].down_ms < CW_DOWN_MIN_MS || elems[i].down_ms > CW_DOWN_MAX_MS) return CW_ERR_FRAME;
        // A space between elements: the line must rise between two of them
        if (i && elems[i].start_ms <= prev_end) return CW_ERR_FRAME;
        prev_end = (uint64_t)elems[i].start_ms + elems[i].down_ms;
    }
    return CW_OK;
}

void cw_queue_init(cw_queue_t *q)
{
    memset(q, 0, sizeof(*q));
}

void cw_queue_clear(cw_queue_t *q)
{
    q->head = q->count = 0;
    q->burst_open = false;
}

cw_result_t cw_queue_add(cw_queue_t *q, const cw_frame_t *frame, const cw_elem_t *elems, int64_t now_us,
                         int64_t delay_us)
{
    if (frame->flags & CW_FLAG_STOP) {
        cw_queue_clear(q);
        return CW_OK;
    }
    const bool first = (frame->flags & CW_FLAG_FIRST) != 0;
    if (!first && (!q->burst_open || frame->burst != q->burst)) return CW_ERR_BURST;
    if (q->count + frame->count > CW_QUEUE_MAX) return CW_ERR_FULL;
    if (first) {
        int64_t base = now_us + delay_us - (int64_t)elems[0].start_ms * 1000;
        // After the queued burst, never over it
        if (q->count && base + (int64_t)elems[0].start_ms * 1000 < q->last_up_us + CW_BURST_GAP_US) {
            base = q->last_up_us + CW_BURST_GAP_US - (int64_t)elems[0].start_ms * 1000;
        }
        q->base_us = base;
        q->burst = frame->burst;
        q->burst_open = true;
        q->last_end_ms = 0;
    } else if (elems[0].start_ms <= q->last_end_ms) {
        return CW_ERR_FRAME;   // overlaps the burst's previous element
    }
    for (unsigned i = 0; i < frame->count; i++) {
        int64_t down = q->base_us + (int64_t)elems[i].start_ms * 1000;
        // Came after its time: the rest of the burst moves later, the element keeps its length
        if (down < now_us + CW_LATE_MARGIN_US) {
            q->base_us += now_us + CW_LATE_MARGIN_US - down;
            down = now_us + CW_LATE_MARGIN_US;
            q->late++;
        }
        cw_slot_t *s = &q->slots[(q->head + q->count) % CW_QUEUE_MAX];
        s->down_us = down;
        s->up_us = down + (int64_t)elems[i].down_ms * 1000;
        q->count++;
        q->last_up_us = s->up_us;
        q->last_end_ms = elems[i].start_ms + elems[i].down_ms;
    }
    if (frame->flags & CW_FLAG_LAST) q->burst_open = false;
    return CW_OK;
}

bool cw_queue_line(cw_queue_t *q, int64_t now_us, int64_t *next_us)
{
    while (q->count) {
        const cw_slot_t *s = &q->slots[q->head];
        if (now_us >= s->up_us) {
            q->head = (q->head + 1) % CW_QUEUE_MAX;
            q->count--;
            continue;
        }
        if (now_us < s->down_us) {
            *next_us = s->down_us;
            return false;
        }
        *next_us = s->up_us;
        return true;
    }
    *next_us = INT64_MAX;
    return false;
}

// Morse of the characters the radio keyer is sent: '.' dot, '-' dash
static const char *morse_of(char c)
{
    static const char *const letters[26] = {
        ".-", "-...", "-.-.", "-..", ".", "..-.", "--.", "....", "..", ".---", "-.-", ".-..", "--",
        "-.", "---", ".--.", "--.-", ".-.", "...", "-", "..-", "...-", ".--", "-..-", "-.--", "--.."};
    static const char *const digits[10] = {
        "-----", ".----", "..---", "...--", "....-", ".....", "-....", "--...", "---..", "----."};
    if (c >= 'A' && c <= 'Z') return letters[c - 'A'];
    if (c >= '0' && c <= '9') return digits[c - '0'];
    switch (c) {
    case '/': return "-..-.";
    case '?': return "..--..";
    case '.': return ".-.-.-";
    case ',': return "--..--";
    case '=': return "-...-";
    case '+': return ".-.-.";
    case '-': return "-....-";
    default: return NULL;
    }
}

// RTTY: the characters Baudot has in both its CCITT and US figure sets
static bool baudot_ok(char c)
{
    return (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || (c && strchr("-?:().,'/", c));
}

cw_result_t cw_text_parse(const uint8_t *buf, size_t len, cw_text_frame_t *frame)
{
    if (len < CW_TEXT_HEADER || buf[0] != CW_TEXT_FRAME_TYPE ||
        (buf[1] & ~(CW_FLAG_FIRST | CW_FLAG_STOP | CW_FLAG_RTTY))) {
        return CW_ERR_FRAME;
    }
    frame->flags = buf[1];
    frame->memory = buf[2];
    frame->wpm = buf[3];
    frame->count = buf[4];
    if (frame->count > CW_TEXT_MAX || len != CW_TEXT_HEADER + (size_t)frame->count) return CW_ERR_FRAME;
    if (frame->flags & CW_FLAG_STOP) {
        frame->text[0] = '\0';
        return frame->count == 0 ? CW_OK : CW_ERR_FRAME;
    }
    const bool rtty = frame->flags & CW_FLAG_RTTY;
    if (frame->memory < 1 || frame->memory > 5 || frame->count == 0 ||
        (rtty ? frame->wpm != 0 : frame->wpm < 4 || frame->wpm > 60)) {
        return CW_ERR_FRAME;
    }
    bool letters = false;
    for (unsigned i = 0; i < frame->count; ++i) {
        const char c = (char)buf[CW_TEXT_HEADER + i];
        if (c != ' ' && !(rtty ? baudot_ok(c) : morse_of(c) != NULL)) return CW_ERR_FRAME;
        letters |= c != ' ';
        frame->text[i] = c;
    }
    frame->text[frame->count] = '\0';
    return letters ? CW_OK : CW_ERR_FRAME;
}

uint32_t cw_text_ms(const char *text, unsigned wpm)
{
    if (!text || wpm == 0) return 0;
    uint32_t units = 0;
    bool after_letter = false, word_space = false;
    for (const char *c = text; *c; ++c) {
        const char *m = morse_of(*c);
        if (!m) {                       // a word space: 7 dots in all, its other 3 come with the next letter
            if (after_letter && !word_space) units += 4;
            word_space = true;
            continue;
        }
        if (after_letter) units += 3;   // letter space
        word_space = false;
        for (const char *e = m; *e; ++e) units += (*e == '-' ? 3 : 1) + (e[1] ? 1 : 0);
        after_letter = true;
    }
    return (uint32_t)((uint64_t)units * 1200 / wpm);
}

uint32_t rtty_text_ms(const char *text)
{
    if (!text) return 0;
    unsigned chars = 4;   // CR LF and the shift characters the encoder may add
    bool figures = false;
    for (const char *c = text; *c; ++c) {
        if (*c != ' ') {
            const bool fig = !(*c >= 'A' && *c <= 'Z');
            if (fig != figures) ++chars;   // LTRS or FIGS first
            figures = fig;
        }
        ++chars;
    }
    return chars * 165u;   // 45.45 baud: 1 start, 5 data, 1.5 stop bits of 22 ms
}
