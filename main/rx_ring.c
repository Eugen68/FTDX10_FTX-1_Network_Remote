/* SPDX-License-Identifier: GPL-3.0-only */
#include "rx_ring.h"

#include <string.h>

void rx_ring_init(rx_ring_t *r, uint8_t *data, size_t size, uint32_t frame_bytes)
{
    r->data = data;
    r->frame_bytes = frame_bytes ? frame_bytes : 1;
    r->size = size / r->frame_bytes * r->frame_bytes;
    atomic_store_explicit(&r->written, 0, memory_order_relaxed);
    atomic_store_explicit(&r->reserved, 0, memory_order_release);
}

void rx_ring_write(rx_ring_t *r, const uint8_t *src, size_t n)
{
    uint64_t w = atomic_load_explicit(&r->written, memory_order_relaxed);
    if (n > r->size) {              // only the newest audio fits
        src += n - r->size;
        w += n - r->size;
        n = r->size;
    }
    // Announce the overwrite before the bytes change, so a reader copying them sees that it must drop its copy
    atomic_store_explicit(&r->reserved, w + n, memory_order_relaxed);
    atomic_thread_fence(memory_order_release);
    const size_t at = (size_t)(w % r->size);
    const size_t first = (n < r->size - at) ? n : r->size - at;
    memcpy(r->data + at, src, first);
    memcpy(r->data, src + first, n - first);
    // Readers see the new position only after the data
    atomic_store_explicit(&r->written, w + n, memory_order_release);
}

static uint64_t align_down(const rx_ring_t *r, uint64_t pos)
{
    return pos / r->frame_bytes * r->frame_bytes;
}

static uint64_t align_up(const rx_ring_t *r, uint64_t pos)
{
    return (pos + r->frame_bytes - 1) / r->frame_bytes * r->frame_bytes;
}

/** The oldest position whose bytes are still in the ring */
static uint64_t oldest(const rx_ring_t *r, uint64_t written)
{
    return written > r->size ? align_up(r, written - r->size) : 0;
}

uint64_t rx_ring_head(const rx_ring_t *r)
{
    return align_down(r, atomic_load_explicit(&r->written, memory_order_acquire));
}

size_t rx_ring_avail(const rx_ring_t *r, uint64_t pos)
{
    const uint64_t head = rx_ring_head(r);
    return head > pos ? (size_t)(head - pos) : 0;
}

size_t rx_ring_read(const rx_ring_t *r, uint64_t *pos, uint8_t *dst, size_t max, uint64_t *lost)
{
    const uint64_t w = atomic_load_explicit(&r->written, memory_order_acquire);
    const uint64_t old = oldest(r, atomic_load_explicit(&r->reserved, memory_order_relaxed));
    if (*pos < old) {
        if (lost) *lost += old - *pos;
        *pos = old;
    }
    const uint64_t head = align_down(r, w);
    if (head <= *pos) return 0;
    size_t n = (size_t)(head - *pos);
    if (n > max) n = max;
    n = n / r->frame_bytes * r->frame_bytes;
    if (n == 0) return 0;
    const size_t at = (size_t)(*pos % r->size);
    const size_t first = (n < r->size - at) ? n : r->size - at;
    memcpy(dst, r->data + at, first);
    memcpy(dst + first, r->data, n - first);
    // The writer kept going during the copy: if it reached what was copied, that copy is not to be trusted
    atomic_thread_fence(memory_order_acquire);
    const uint64_t old_after = oldest(r, atomic_load_explicit(&r->reserved, memory_order_relaxed));
    if (*pos < old_after) {
        if (lost) *lost += old_after - *pos;
        *pos = old_after;
        return 0;
    }
    *pos += n;
    return n;
}

size_t rx_ring_skip(const rx_ring_t *r, uint64_t *pos, size_t keep)
{
    const uint64_t head = rx_ring_head(r);
    keep = keep / r->frame_bytes * r->frame_bytes;
    if (head <= *pos || head - *pos <= keep) return 0;
    const uint64_t to = head - keep;
    const size_t skipped = (size_t)(to - *pos);
    *pos = to;
    return skipped;
}

void pkt_ring_init(pkt_ring_t *r, uint8_t *mem, uint16_t slot_size, uint32_t count)
{
    r->slots = mem;
    r->slot_size = slot_size;
    r->count = count;
    atomic_store_explicit(&r->next, 0, memory_order_relaxed);
    atomic_store_explicit(&r->reserved, 0, memory_order_release);
}

bool pkt_ring_put(pkt_ring_t *r, const uint8_t *rec, size_t len)
{
    if (len == 0 || len > r->slot_size || r->count == 0) return false;
    const uint32_t n = atomic_load_explicit(&r->next, memory_order_relaxed);
    atomic_store_explicit(&r->reserved, n + 1, memory_order_relaxed);
    atomic_thread_fence(memory_order_release);
    uint8_t *slot = r->slots + (size_t)(n % r->count) * (2u + r->slot_size);
    slot[0] = len & 0xFF;
    slot[1] = (len >> 8) & 0xFF;
    memcpy(slot + 2, rec, len);
    atomic_store_explicit(&r->next, n + 1, memory_order_release);
    return true;
}

long pkt_ring_get(const pkt_ring_t *r, uint32_t *idx, uint8_t *dst, size_t cap, uint32_t *lost)
{
    const uint32_t next = atomic_load_explicit(&r->next, memory_order_acquire);
    // The counters wrap after 2^32 records (2.7 years of 20 ms packets): compare differences, not values
    if ((uint32_t)(next - *idx) > r->count) {
        const uint32_t to = next - r->count;
        if (lost) *lost += to - *idx;
        *idx = to;
    }
    if (*idx == next) return 0;
    const uint8_t *slot = r->slots + (size_t)(*idx % r->count) * (2u + r->slot_size);
    const size_t len = (size_t)slot[0] | ((size_t)slot[1] << 8);
    long ret;
    if (len == 0 || len > r->slot_size || len > cap) {
        ret = -1;
    } else {
        memcpy(dst, slot + 2, len);
        ret = (long)len;
    }
    // Overwritten during the copy (the writer reached this slot again): drop it
    atomic_thread_fence(memory_order_acquire);
    const uint32_t after = atomic_load_explicit(&r->reserved, memory_order_relaxed);
    if ((uint32_t)(after - *idx) > r->count) {
        if (lost) *lost += 1;
        *idx += 1;
        return 0;
    }
    *idx += 1;
    return ret;
}
