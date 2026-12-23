/* SPDX-License-Identifier: GPL-3.0-only */
#include "conn_list.h"

#include <stdio.h>
#include <string.h>

#ifdef CONN_LIST_HOST
#include <arpa/inet.h>
#include <pthread.h>
#include <sys/socket.h>
#include <time.h>
static pthread_mutex_t s_lock = PTHREAD_MUTEX_INITIALIZER;
static void lock(void) { pthread_mutex_lock(&s_lock); }
static void unlock(void) { pthread_mutex_unlock(&s_lock); }
int64_t conn_list_test_now_ms;   // the host test sets the clock
static int64_t now_ms(void) { return conn_list_test_now_ms; }
#else
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"
// A mutex, not a spinlock: shutdown() waits for the lwIP task. The owners remove an entry under it before they
// close the socket, so a kick never reaches a socket number that has been reused.
static SemaphoreHandle_t s_lock;
static StaticSemaphore_t s_lock_buf;
static void lock(void)
{
    if (!s_lock) {
        static portMUX_TYPE init = portMUX_INITIALIZER_UNLOCKED;
        taskENTER_CRITICAL(&init);
        if (!s_lock) s_lock = xSemaphoreCreateMutexStatic(&s_lock_buf);
        taskEXIT_CRITICAL(&init);
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
}
static void unlock(void) { xSemaphoreGive(s_lock); }
static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
#endif

typedef struct {
    uint32_t id;      // 0: free
    int fd;
    conn_kind_t kind;
    char ip[16];
    int64_t since_ms;
} conn_t;

typedef struct {
    char ip[16];      // "": free
    int64_t seen_ms;
} page_t;

typedef struct {
    char ip[16];      // "": free
    int64_t until_ms;
} block_t;

static conn_t s_conns[CONN_LIST_MAX];
static page_t s_pages[CONN_PAGES_MAX];
static block_t s_blocks[CONN_BLOCKS_MAX];
static uint32_t s_next_id;

static const char *const KIND_NAMES[CONN_KINDS] = {"audio", "tx", "scope", "rigctl", "yaesu"};

void conn_list_peer(int fd, char ip[16])
{
    // The web server listens on IPv6 (LWIP_IPV6), so an IPv4 browser arrives as ::ffff:a.b.c.d: show and compare it
    // as a.b.c.d, as rigctld / Yaesu CAT (IPv4 sockets) see the same client
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    strcpy(ip, "?");
    if (fd < 0 || getpeername(fd, (struct sockaddr *)&ss, &len) != 0) return;
    const void *v4 = NULL;
    if (ss.ss_family == AF_INET) {
        v4 = &((const struct sockaddr_in *)&ss)->sin_addr;
    } else if (ss.ss_family == AF_INET6) {
        static const uint8_t mapped[12] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff};
        const uint8_t *a6 = (const uint8_t *)&((const struct sockaddr_in6 *)&ss)->sin6_addr;
        if (memcmp(a6, mapped, sizeof(mapped)) == 0) v4 = a6 + 12;
    }
    if (!v4 || !inet_ntop(AF_INET, v4, ip, 16)) strcpy(ip, "?");
}

void conn_list_peer_text(int fd, char ip[CONN_PEER_TEXT_LEN])
{
    char v4[16];
    conn_list_peer(fd, v4);
    if (strcmp(v4, "?") != 0) {
        memcpy(ip, v4, sizeof(v4));
        return;
    }
    strcpy(ip, "?");
    struct sockaddr_storage ss;
    socklen_t len = sizeof(ss);
    if (fd < 0 || getpeername(fd, (struct sockaddr *)&ss, &len) != 0 || ss.ss_family != AF_INET6) return;
    if (!inet_ntop(AF_INET6, &((const struct sockaddr_in6 *)&ss)->sin6_addr, ip, CONN_PEER_TEXT_LEN)) strcpy(ip, "?");
}

uint32_t conn_list_add(conn_kind_t kind, int fd)
{
    if (fd < 0 || kind >= CONN_KINDS) return 0;
    char ip[16];
    conn_list_peer(fd, ip);
    uint32_t id = 0;
    lock();
    for (size_t i = 0; i < CONN_LIST_MAX; ++i) {
        if (s_conns[i].id) continue;
        if (++s_next_id == 0) ++s_next_id;
        id = s_next_id;
        s_conns[i] = (conn_t){.id = id, .fd = fd, .kind = kind, .since_ms = now_ms()};
        memcpy(s_conns[i].ip, ip, sizeof(ip));
        break;
    }
    unlock();
    return id;
}

void conn_list_remove(uint32_t id)
{
    if (!id) return;
    lock();
    for (size_t i = 0; i < CONN_LIST_MAX; ++i) {
        if (s_conns[i].id == id) s_conns[i] = (conn_t){0};
    }
    unlock();
}

void conn_list_seen(const char *ip)
{
    if (!ip || !ip[0] || strlen(ip) > 15) return;
    const int64_t now = now_ms();
    lock();
    page_t *slot = NULL;
    for (size_t i = 0; i < CONN_PAGES_MAX; ++i) {
        page_t *p = &s_pages[i];
        if (p->ip[0] && strcmp(p->ip, ip) == 0) { slot = p; break; }
        // otherwise a free slot, else the one quiet the longest
        if (!slot || (slot->ip[0] && (!p->ip[0] || p->seen_ms < slot->seen_ms))) slot = p;
    }
    strcpy(slot->ip, ip);
    slot->seen_ms = now;
    unlock();
}

bool conn_list_kick(uint32_t id)
{
    bool found = false;
    if (!id) return false;
    lock();
    for (size_t i = 0; i < CONN_LIST_MAX; ++i) {
        if (s_conns[i].id != id) continue;
        shutdown(s_conns[i].fd, SHUT_RDWR);
        found = true;
    }
    unlock();
    return found;
}

unsigned conn_list_kick_ip(const char *ip)
{
    unsigned n = 0;
    if (!ip || !ip[0]) return 0;
    lock();
    for (size_t i = 0; i < CONN_LIST_MAX; ++i) {
        const conn_t *c = &s_conns[i];
        if (!c->id || strcmp(c->ip, ip) != 0 || (c->kind != CONN_AUDIO && c->kind != CONN_TX && c->kind != CONN_SCOPE)) {
            continue;
        }
        shutdown(c->fd, SHUT_RDWR);
        ++n;
    }
    unlock();
    return n;
}

void conn_list_block(const char *ip, unsigned seconds)
{
    if (!ip || !ip[0] || strlen(ip) > 15) return;
    const int64_t now = now_ms();
    lock();
    block_t *slot = NULL;
    for (size_t i = 0; i < CONN_BLOCKS_MAX && !slot; ++i) {
        if (s_blocks[i].ip[0] && strcmp(s_blocks[i].ip, ip) == 0) slot = &s_blocks[i];
    }
    for (size_t i = 0; i < CONN_BLOCKS_MAX && !slot && seconds; ++i) {
        if (!s_blocks[i].ip[0] || s_blocks[i].until_ms <= now) slot = &s_blocks[i];
    }
    if (!slot && seconds) {   // all taken: the one ending first
        slot = &s_blocks[0];
        for (size_t i = 1; i < CONN_BLOCKS_MAX; ++i) {
            if (s_blocks[i].until_ms < slot->until_ms) slot = &s_blocks[i];
        }
    }
    if (seconds) {
        strcpy(slot->ip, ip);
        slot->until_ms = now + (int64_t)seconds * 1000;
    } else if (slot) {
        slot->ip[0] = '\0';
    }
    unlock();
}

unsigned conn_list_blocked_s(const char *ip)
{
    if (!ip || !ip[0]) return 0;
    const int64_t now = now_ms();
    unsigned left = 0;
    lock();
    for (size_t i = 0; i < CONN_BLOCKS_MAX; ++i) {
        const block_t *b = &s_blocks[i];
        if (b->ip[0] && b->until_ms > now && strcmp(b->ip, ip) == 0) left = (unsigned)((b->until_ms - now + 999) / 1000);
    }
    unlock();
    return left;
}

size_t conn_list_json(const char *you, const char *extra, char *out, size_t size)
{
    const int64_t now = now_ms();
    size_t len = 0;
    bool ok = true, first = true;
#define PUT(...) do { if (ok) { const int n_ = snprintf(out + len, size - len, __VA_ARGS__); \
                                ok = n_ >= 0 && (size_t)n_ < size - len; if (ok) len += (size_t)n_; } } while (0)
    PUT("{\"you\":\"%s\",\"list\":[", you ? you : "");
    lock();
    for (size_t i = 0; i < CONN_LIST_MAX; ++i) {
        const conn_t *c = &s_conns[i];
        if (!c->id) continue;
        PUT("%s{\"id\":%lu,\"kind\":\"%s\",\"ip\":\"%s\",\"s\":%lld}", first ? "" : ",", (unsigned long)c->id,
            KIND_NAMES[c->kind], c->ip, (long long)((now - c->since_ms) / 1000));
        first = false;
    }
    if (extra && extra[0]) PUT("%s%s", first ? "" : ",", extra);
    PUT("],\"pages\":[");
    first = true;
    for (size_t i = 0; i < CONN_PAGES_MAX; ++i) {
        const page_t *p = &s_pages[i];
        if (!p->ip[0] || now - p->seen_ms > CONN_PAGE_SEEN_MS) continue;
        PUT("%s{\"ip\":\"%s\",\"ago\":%lld}", first ? "" : ",", p->ip, (long long)((now - p->seen_ms) / 1000));
        first = false;
    }
    PUT("],\"blocked\":[");
    first = true;
    for (size_t i = 0; i < CONN_BLOCKS_MAX; ++i) {
        const block_t *b = &s_blocks[i];
        if (!b->ip[0] || b->until_ms <= now) continue;
        PUT("%s{\"ip\":\"%s\",\"s\":%lld}", first ? "" : ",", b->ip, (long long)((b->until_ms - now + 999) / 1000));
        first = false;
    }
    unlock();
    PUT("]}");
#undef PUT
    if (!ok) {
        if (size) out[0] = '\0';
        return 0;
    }
    return len;
}
