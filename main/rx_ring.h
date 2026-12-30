/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * The receive audio shared by several listeners: one writer (the USB reader), any number of readers, each with
 * its own read position. Nothing is locked: the writer only moves a monotonic write position forward, and a
 * reader that the writer has lapped (a stalled listener) loses only its own audio and goes on with what is still
 * in the ring. As in a seqlock, the writer first says how far it is about to write (`reserved`), copies, then
 * publishes (`written`); a reader checks after its copy, against `reserved`, that nothing it copied was being
 * overwritten.
 *
 *   rx_ring_t  bytes of whole PCM frames; positions are byte counts since the ring started, frame aligned
 *   pkt_ring_t fixed-size slots, one record each (the Opus packets); positions are slot counts
 */

typedef struct {
    uint8_t *data;
    size_t size;                    // a multiple of frame_bytes
    uint32_t frame_bytes;
    _Atomic uint64_t written;       // bytes written since the start
    _Atomic uint64_t reserved;      // bytes being written (>= written): what readers must not trust beyond
} rx_ring_t;

void rx_ring_init(rx_ring_t *r, uint8_t *data, size_t size, uint32_t frame_bytes);

/** Writer only. `n` need not be whole frames; readers only ever see whole frames. */
void rx_ring_write(rx_ring_t *r, const uint8_t *src, size_t n);

/** The write position rounded down to a whole frame: where a new reader starts (the live audio) */
uint64_t rx_ring_head(const rx_ring_t *r);

/** Bytes (whole frames) waiting for the reader at `pos` */
size_t rx_ring_avail(const rx_ring_t *r, uint64_t pos);

/** Copy up to `max` bytes (whole frames) from `*pos` and move it on. If the writer has lapped the reader, the
 *  lost bytes are added to `*lost` and the reader goes on from the oldest audio still in the ring. */
size_t rx_ring_read(const rx_ring_t *r, uint64_t *pos, uint8_t *dst, size_t max, uint64_t *lost);

/** A listener far behind: skip to the newest `keep` bytes (whole frames). Returns the bytes skipped. */
size_t rx_ring_skip(const rx_ring_t *r, uint64_t *pos, size_t keep);

typedef struct {
    uint8_t *slots;                 // count slots of (2 + slot_size) bytes: length LE16, then the record
    uint16_t slot_size;
    uint32_t count;
    _Atomic uint32_t next;          // records written since the start
    _Atomic uint32_t reserved;      // records being written (next, or next + 1 during a put)
} pkt_ring_t;

/** `mem` must hold pkt_ring_bytes(slot_size, count) */
static inline size_t pkt_ring_bytes(uint16_t slot_size, uint32_t count)
{
    return (size_t)count * (2u + slot_size);
}

void pkt_ring_init(pkt_ring_t *r, uint8_t *mem, uint16_t slot_size, uint32_t count);

/** Writer only. A record longer than slot_size is refused (false). */
bool pkt_ring_put(pkt_ring_t *r, const uint8_t *rec, size_t len);

static inline uint32_t pkt_ring_head(const pkt_ring_t *r)
{
    return atomic_load_explicit(&r->next, memory_order_acquire);
}

/** Copy the record at `*idx` (if there is one) and move on. Returns its length, 0 if none is waiting, or -1 if
 *  it does not fit `cap` (skipped). Records the writer has already overwritten are added to `*lost`. */
long pkt_ring_get(const pkt_ring_t *r, uint32_t *idx, uint8_t *dst, size_t cap, uint32_t *lost);
