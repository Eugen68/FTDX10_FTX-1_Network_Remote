/* SPDX-License-Identifier: GPL-3.0-only */
// rx_ring_t and pkt_ring_t (main/rx_ring.c): each reader keeps its own place, a reader the writer laps loses only
// its own audio (counted) and goes on with valid audio, and readers never see torn data while the writer runs.
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "rx_ring.h"

#define CHECK(c, what) do { if (!(c)) { fprintf(stderr, "FAIL: %s (line %d)\n", what, __LINE__); exit(1); } } while (0)

enum { FRAME = 4 };   // one frame = its index, LE32

static void put_frames(rx_ring_t *r, uint32_t *next, size_t frames)
{
    uint8_t buf[4096];
    while (frames > 0) {
        size_t n = frames < sizeof(buf) / FRAME ? frames : sizeof(buf) / FRAME;
        for (size_t i = 0; i < n; i++, (*next)++) memcpy(buf + i * FRAME, next, FRAME);
        rx_ring_write(r, buf, n * FRAME);
        frames -= n;
    }
}

/** Read everything waiting; check that frames follow each other except where `lost` says audio was skipped */
static size_t drain(rx_ring_t *r, uint64_t *pos, uint32_t *expect, uint64_t *lost_total)
{
    uint8_t buf[1000 * FRAME];
    size_t total = 0;
    for (;;) {
        uint64_t lost = 0;
        const size_t n = rx_ring_read(r, pos, buf, sizeof(buf), &lost);
        CHECK(lost % FRAME == 0, "lost whole frames");
        *expect += (uint32_t)(lost / FRAME);
        *lost_total += lost;
        CHECK(n % FRAME == 0, "whole frames read");
        for (size_t i = 0; i < n; i += FRAME) {
            uint32_t v;
            memcpy(&v, buf + i, FRAME);
            CHECK(v == *expect, "frames in order");
            (*expect)++;
        }
        total += n;
        if (n == 0) break;
    }
    return total;
}

static void test_independent_readers(void)
{
    static uint8_t mem[100 * FRAME];
    rx_ring_t r;
    rx_ring_init(&r, mem, sizeof(mem), FRAME);
    uint32_t next = 0;
    put_frames(&r, &next, 30);
    // Two listeners joining at different times start from the live audio
    uint64_t a = rx_ring_head(&r);
    uint32_t ea = 30;
    put_frames(&r, &next, 20);
    uint64_t b = rx_ring_head(&r);
    uint32_t eb = 50;
    put_frames(&r, &next, 40);
    uint64_t la = 0, lb = 0;
    CHECK(rx_ring_avail(&r, a) == 60 * FRAME, "avail of the first reader");
    CHECK(drain(&r, &a, &ea, &la) == 60 * FRAME && la == 0, "first reader gets all of its audio");
    // The second one stalls while the writer goes a whole ring and more past it: it loses only its own audio
    put_frames(&r, &next, 150);
    CHECK(drain(&r, &b, &eb, &lb) == 100 * FRAME, "lapped reader gets what the ring still holds");
    CHECK(lb == 90 * FRAME, "lapped reader counts what it lost");
    CHECK(drain(&r, &a, &ea, &la) == 100 * FRAME && la == 50 * FRAME, "the other reader is lapped as well, alone");
    // Stuck link: skip to the newest 10 frames
    put_frames(&r, &next, 40);
    CHECK(rx_ring_skip(&r, &b, 10 * FRAME + 3) == 30 * FRAME, "skip keeps the newest whole frames");
    eb += 30;
    CHECK(drain(&r, &b, &eb, &lb) == 10 * FRAME, "after the skip");
    CHECK(rx_ring_skip(&r, &b, 10 * FRAME) == 0, "nothing to skip");
    // A write of a partial frame is not seen until it is whole
    uint8_t half[2] = {0};
    uint32_t v = next++;
    memcpy(half, &v, 2);
    rx_ring_write(&r, half, 2);
    CHECK(rx_ring_avail(&r, b) == 0, "half a frame is not readable");
    rx_ring_write(&r, (uint8_t *)&v + 2, 2);
    CHECK(drain(&r, &b, &eb, &lb) == FRAME, "the frame once whole");
    puts("rx_ring: independent readers, lapped reader, skip: ok");
}

static void test_pkt_ring(void)
{
    static uint8_t mem[8 * (2 + 16)];
    pkt_ring_t r;
    pkt_ring_init(&r, mem, 16, 8);
    uint8_t rec[17], out[16];
    uint32_t a = pkt_ring_head(&r), lost = 0;
    CHECK(pkt_ring_get(&r, &a, out, sizeof(out), &lost) == 0, "empty");
    for (int i = 0; i < 5; i++) {
        memset(rec, i, sizeof(rec));
        CHECK(pkt_ring_put(&r, rec, 1 + (size_t)i), "put");
    }
    CHECK(!pkt_ring_put(&r, rec, 17), "a record longer than a slot is refused");
    for (int i = 0; i < 5; i++) {
        const long n = pkt_ring_get(&r, &a, out, sizeof(out), &lost);
        CHECK(n == 1 + i && out[0] == i, "records in order");
    }
    // A reader 20 records behind: 12 lost, the last 8 still there
    uint32_t b = pkt_ring_head(&r);
    for (int i = 0; i < 20; i++) {
        memset(rec, 100 + i, sizeof(rec));
        pkt_ring_put(&r, rec, 4);
    }
    lost = 0;
    long n = pkt_ring_get(&r, &b, out, sizeof(out), &lost);
    CHECK(n == 4 && lost == 12 && out[0] == 112, "lapped reader goes on with the oldest record left");
    CHECK(pkt_ring_get(&r, &b, out, 2, &lost) == -1, "a record too big for the caller is skipped");
    CHECK(pkt_ring_get(&r, &b, out, sizeof(out), &lost) == 4 && out[0] == 114, "and the next one comes");
    puts("pkt_ring: records, lapped reader: ok");
}

// ---- One writer, several readers at once (one of them slow): never torn data, every gap counted --------------
static uint8_t s_mem[1024 * FRAME];
static rx_ring_t s_ring;
static atomic_bool s_done;
#define TOTAL_FRAMES 3000000u

static void *writer(void *arg)
{
    (void)arg;
    uint32_t next = 0;
    unsigned seed = 1;
    while (next < TOTAL_FRAMES) {
        seed = seed * 1103515245u + 12345u;
        size_t n = 1 + (seed >> 16) % 300;
        if (n > TOTAL_FRAMES - next) n = TOTAL_FRAMES - next;
        put_frames(&s_ring, &next, n);
    }
    atomic_store(&s_done, true);
    return NULL;
}

typedef struct {
    unsigned slow;
    uint64_t got, lost;
} reader_arg_t;

static void *reader(void *arg)
{
    reader_arg_t *ra = arg;
    uint64_t pos = 0;
    uint32_t expect = 0;
    for (;;) {
        const bool done = atomic_load(&s_done);
        ra->got += drain(&s_ring, &pos, &expect, &ra->lost);
        if (done && rx_ring_avail(&s_ring, pos) == 0) break;
        for (volatile unsigned i = 0; i < ra->slow; i++) {
        }
    }
    CHECK(ra->got + ra->lost == (uint64_t)TOTAL_FRAMES * FRAME, "every frame read or counted lost");
    return NULL;
}

static void test_threads(void)
{
    rx_ring_init(&s_ring, s_mem, sizeof(s_mem), FRAME);
    pthread_t w, rd[4];
    reader_arg_t ra[4] = {{0, 0, 0}, {0, 0, 0}, {2000, 0, 0}, {200000, 0, 0}};
    for (int i = 0; i < 4; i++) pthread_create(&rd[i], NULL, reader, &ra[i]);
    pthread_create(&w, NULL, writer, NULL);
    pthread_join(w, NULL);
    for (int i = 0; i < 4; i++) pthread_join(rd[i], NULL);
    CHECK(ra[3].lost > 0, "the slow reader was lapped (the test exercised overruns)");
    printf("rx_ring: 1 writer, 4 readers, %u frames: lost %llu / %llu / %llu / %llu frames, no torn data: ok\n",
           TOTAL_FRAMES, (unsigned long long)(ra[0].lost / FRAME), (unsigned long long)(ra[1].lost / FRAME),
           (unsigned long long)(ra[2].lost / FRAME), (unsigned long long)(ra[3].lost / FRAME));
}

// The Opus packet ring the same way: each record is its index repeated over a length that varies
static uint8_t s_pmem[16 * (2 + 64)];
static pkt_ring_t s_pring;
static atomic_bool s_pdone;
#define TOTAL_PKTS 2000000u

static size_t rec_len(uint32_t i)
{
    return 4 * (1 + i % 16);   // whole words, 4..64 bytes
}

static void *pkt_writer(void *arg)
{
    (void)arg;
    uint8_t rec[64];
    for (uint32_t i = 0; i < TOTAL_PKTS; i++) {
        for (size_t k = 0; k < rec_len(i); k += 4) memcpy(rec + k, &i, 4);
        pkt_ring_put(&s_pring, rec, rec_len(i));
    }
    atomic_store(&s_pdone, true);
    return NULL;
}

static void *pkt_reader(void *arg)
{
    reader_arg_t *ra = arg;
    uint32_t idx = 0, lost = 0, expect = 0;
    uint8_t out[64];
    for (;;) {
        const bool done = atomic_load(&s_pdone);
        const long n = pkt_ring_get(&s_pring, &idx, out, sizeof(out), &lost);
        if (n > 0) {
            expect += lost;
            ra->lost += lost;
            lost = 0;
            CHECK((size_t)n == rec_len(expect), "record length");
            for (long k = 0; k < n; k += 4) {
                uint32_t v;
                memcpy(&v, out + k, 4);
                CHECK(v == expect, "record intact and in order");
            }
            expect++;
            ra->got++;
        } else if (n == 0 && done && idx == pkt_ring_head(&s_pring)) {
            break;
        }
        for (volatile unsigned i = 0; i < ra->slow; i++) {
        }
    }
    ra->lost += lost;
    CHECK(ra->got + ra->lost == TOTAL_PKTS, "every record read or counted lost");
    return NULL;
}

static void test_pkt_threads(void)
{
    pkt_ring_init(&s_pring, s_pmem, 64, 16);
    pthread_t w, rd[3];
    reader_arg_t ra[3] = {{0, 0, 0}, {500, 0, 0}, {50000, 0, 0}};
    for (int i = 0; i < 3; i++) pthread_create(&rd[i], NULL, pkt_reader, &ra[i]);
    pthread_create(&w, NULL, pkt_writer, NULL);
    pthread_join(w, NULL);
    for (int i = 0; i < 3; i++) pthread_join(rd[i], NULL);
    CHECK(ra[2].lost > 0, "the slow packet reader was lapped");
    printf("pkt_ring: 1 writer, 3 readers, %u records: lost %llu / %llu / %llu, no torn records: ok\n", TOTAL_PKTS,
           (unsigned long long)ra[0].lost, (unsigned long long)ra[1].lost, (unsigned long long)ra[2].lost);
}

int main(void)
{
    test_independent_readers();
    test_pkt_ring();
    test_threads();
    test_pkt_threads();
    return 0;
}
