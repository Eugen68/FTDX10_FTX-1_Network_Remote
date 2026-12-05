/* SPDX-License-Identifier: GPL-3.0-only */
// fifo_trim keeps the newest audio (whole frames, across the ring's wrap), fifo_read then returns it in order.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

typedef void *SemaphoreHandle_t;
typedef void *TaskHandle_t;
#define portMAX_DELAY 0
static int locks;
static void xSemaphoreTake(SemaphoreHandle_t s, int t) { (void)s; (void)t; ++locks; }
static void xSemaphoreGive(SemaphoreHandle_t s) { (void)s; --locks; }

#include "fifo.inc"

static int fail(const char *what)
{
    fprintf(stderr, "FAIL: %s\n", what);
    return 1;
}

int main(void)
{
    enum { FRAME = 4, FRAMES = 100 };
    static uint8_t ring[FRAME * FRAMES], out[FRAME * FRAMES];
    audio_fifo_t f = {.data = ring, .size = sizeof(ring), .frame_bytes = FRAME, .bytes_per_ms = 64};
    // Fill 90 frames with their index, starting near the end of the ring so the content wraps
    f.head = f.tail = 70 * FRAME;
    for (unsigned i = 0; i < 90; i++) {
        for (unsigned b = 0; b < FRAME; b++) ring[(f.head + b) % f.size] = (uint8_t)i;
        f.head = (f.head + FRAME) % f.size;
        f.fill += FRAME;
    }
    if (fifo_fill(&f) != 90 * FRAME) return fail("fill");
    // Keep 25 frames and a bit: the 25 newest whole frames remain
    if (fifo_trim(&f, 25 * FRAME + 3) != 65 * FRAME) return fail("dropped bytes");
    if (fifo_fill(&f) != 25 * FRAME) return fail("fill after the trim");
    if (fifo_read(&f, out, sizeof(out)) != 25 * FRAME) return fail("read length");
    for (unsigned i = 0; i < 25; i++) {
        if (out[i * FRAME] != (uint8_t)(65 + i) || out[i * FRAME + FRAME - 1] != (uint8_t)(65 + i)) return fail("order");
    }
    // Nothing to drop below the limit
    if (fifo_trim(&f, 10 * FRAME) != 0 || fifo_fill(&f) != 0) return fail("trim of an empty FIFO");
    if (locks != 0) return fail("lock not released");
    puts("stream FIFO trim test passed");
    return 0;
}
