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
