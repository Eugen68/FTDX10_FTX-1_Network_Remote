// SPDX-License-Identifier: GPL-3.0-only
#include "tls_gate.h"
#include <stdatomic.h>

// Used only from the HTTPS server task (the handshake runs there), so the table needs no lock
static struct { uint32_t ip, count; int64_t last_us; } s_peers[TLS_GATE_PEERS];
static atomic_uint s_silent_total;

static int find(uint32_t ip, int64_t now_us)
{
    for (int i = 0; i < TLS_GATE_PEERS; ++i) {
        if (s_peers[i].count && s_peers[i].ip == ip) {
            if (now_us - s_peers[i].last_us > TLS_GATE_WINDOW_US) s_peers[i].count = 0;   // quiet for a while
            return s_peers[i].count ? i : -1;
        }
    }
    return -1;
}

int tls_gate_wait_ms(uint32_t ip, int64_t now_us)
{
    const int i = ip ? find(ip, now_us) : -1;
    return i >= 0 && s_peers[i].count >= TLS_GATE_REPEAT ? TLS_GATE_QUICK_MS : TLS_GATE_WAIT_MS;
}

void tls_gate_note_silent(uint32_t ip, int64_t now_us)
{
    atomic_fetch_add(&s_silent_total, 1);
    if (!ip) return;
    int i = find(ip, now_us);
    if (i < 0) {
        // An empty entry, else the one quiet the longest
        i = 0;
        for (int j = 0; j < TLS_GATE_PEERS; ++j) {
            if (!s_peers[j].count) { i = j; break; }
            if (s_peers[j].last_us < s_peers[i].last_us) i = j;
        }
        s_peers[i].ip = ip;
        s_peers[i].count = 0;
    }
    ++s_peers[i].count;
    s_peers[i].last_us = now_us;
}

uint32_t tls_gate_silent_total(void)
{
    return atomic_load(&s_silent_total);
}

#ifndef TLS_GATE_HOST_TEST
#include <string.h>
#include "esp_timer.h"
#include "esp_tls.h"
#include "lwip/sockets.h"

int __real_esp_tls_server_session_create(esp_tls_cfg_server_t *cfg, int sockfd, esp_tls_t *tls);

static uint32_t peer_ipv4(int fd)
{
    struct sockaddr_storage addr;
    socklen_t len = sizeof(addr);
    if (getpeername(fd, (struct sockaddr *)&addr, &len) != 0) return 0;
    if (addr.ss_family == AF_INET) return ((struct sockaddr_in *)&addr)->sin_addr.s_addr;
    uint32_t ip = 0;
    if (addr.ss_family == AF_INET6) memcpy(&ip, &((struct sockaddr_in6 *)&addr)->sin6_addr.s6_addr[12], sizeof(ip));
    return ip;
}

// Linked in place of esp_tls_server_session_create (-Wl,--wrap, main/CMakeLists.txt): the HTTPS server's handshake
int __wrap_esp_tls_server_session_create(esp_tls_cfg_server_t *cfg, int sockfd, esp_tls_t *tls)
{
    const int64_t now = esp_timer_get_time();
    const uint32_t ip = peer_ipv4(sockfd);
    const int wait_ms = tls_gate_wait_ms(ip, now);
    fd_set readable;
    FD_ZERO(&readable);
    FD_SET(sockfd, &readable);
    struct timeval tv = {.tv_sec = wait_ms / 1000, .tv_usec = (wait_ms % 1000) * 1000};
    if (select(sockfd + 1, &readable, NULL, NULL, &tv) == 0) {
        tls_gate_note_silent(ip, now);
        return -1;   // the server closes it; a browser opens a new connection when it has a request
    }
    return __real_esp_tls_server_session_create(cfg, sockfd, tls);
}
#endif
