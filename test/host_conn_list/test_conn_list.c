/* SPDX-License-Identifier: GPL-3.0-only */
// Host test: the Clients list (main/conn_list.c) on real loopback TCP sockets: the peer address, the JSON,
// a page seen recently, a full list, removal, and a disconnect that shuts the socket down (the owner then
// reads the end of the connection and closes it as usual).
#include <arpa/inet.h>
#include <assert.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include "conn_list.h"

extern int64_t conn_list_test_now_ms;

static int listener;
static struct sockaddr_in addr;

/* A connected pair: *client is the program's end, the returned one the board's */
static int accept_pair(int *client)
{
    *client = socket(AF_INET, SOCK_STREAM, 0);
    assert(connect(*client, (struct sockaddr *)&addr, sizeof(addr)) == 0);
    const int fd = accept(listener, NULL, NULL);
    assert(fd >= 0);
    return fd;
}

int main(void)
{
    listener = socket(AF_INET, SOCK_STREAM, 0);
    addr = (struct sockaddr_in){.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    socklen_t len = sizeof(addr);
    assert(bind(listener, (struct sockaddr *)&addr, sizeof(addr)) == 0 && listen(listener, 16) == 0);
    assert(getsockname(listener, (struct sockaddr *)&addr, &len) == 0);

    char json[1792], ip[16];
    conn_list_peer(-1, ip);
    assert(!strcmp(ip, "?"));
    assert(conn_list_json("10.0.0.2", NULL, json, sizeof(json)));
    assert(!strcmp(json, "{\"you\":\"10.0.0.2\",\"list\":[],\"pages\":[],\"blocked\":[]}"));

    int c1, c2;
    const int s1 = accept_pair(&c1), s2 = accept_pair(&c2);
    conn_list_peer(s1, ip);
    assert(!strcmp(ip, "127.0.0.1"));
    // The board's web server is an IPv6 socket: an IPv4 browser is ::ffff:a.b.c.d, listed as a.b.c.d
    const int l6 = socket(AF_INET6, SOCK_STREAM, 0);
    if (l6 < 0) {
        printf("  (no IPv6 on this host: the IPv4-mapped peer is not checked)\n");
    } else {
        const int off = 0;
        assert(setsockopt(l6, IPPROTO_IPV6, IPV6_V6ONLY, &off, sizeof(off)) == 0);
        struct sockaddr_in6 a6 = {.sin6_family = AF_INET6, .sin6_addr = in6addr_any};
        socklen_t l6len = sizeof(a6);
        assert(bind(l6, (struct sockaddr *)&a6, sizeof(a6)) == 0 && listen(l6, 1) == 0);
        assert(getsockname(l6, (struct sockaddr *)&a6, &l6len) == 0);
        struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = a6.sin6_port, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
        const int c6 = socket(AF_INET, SOCK_STREAM, 0);
        assert(connect(c6, (struct sockaddr *)&to, sizeof(to)) == 0);
        const int s6 = accept(l6, NULL, NULL);
        assert(s6 >= 0);
        conn_list_peer(s6, ip);
        assert(!strcmp(ip, "127.0.0.1"));
        char text[CONN_PEER_TEXT_LEN];
        conn_list_peer_text(s6, text);
        assert(!strcmp(text, "127.0.0.1"));
        close(s6);
        close(c6);
        // A real IPv6 browser (a PC on the LAN): "?" in the IPv4 form, its IPv6 address for the stream take-over
        struct sockaddr_in6 to6 = {.sin6_family = AF_INET6, .sin6_port = a6.sin6_port, .sin6_addr = in6addr_loopback};
        const int c7 = socket(AF_INET6, SOCK_STREAM, 0);
        if (c7 >= 0 && connect(c7, (struct sockaddr *)&to6, sizeof(to6)) == 0) {
            const int s7 = accept(l6, NULL, NULL);
            assert(s7 >= 0);
            conn_list_peer(s7, ip);
            assert(!strcmp(ip, "?"));
            conn_list_peer_text(s7, text);
            assert(!strcmp(text, "::1"));
            close(s7);
        } else {
            printf("  (no IPv6 loopback on this host: the IPv6 peer text is not checked)\n");
        }
        if (c7 >= 0) close(c7);
        conn_list_peer_text(-1, text);
        assert(!strcmp(text, "?"));
        close(l6);
    }
    conn_list_test_now_ms = 1000;
    const uint32_t a = conn_list_add(CONN_AUDIO, s1);
    conn_list_test_now_ms = 2000;
    const uint32_t r = conn_list_add(CONN_RIGCTL, s2);
    assert(a && r && a != r);
    assert(!conn_list_add(CONN_TX, -1) && !conn_list_add(CONN_KINDS, s1));
    conn_list_seen("192.168.1.20");
    conn_list_test_now_ms = 63500;
    conn_list_seen("192.168.1.21");
    assert(conn_list_json("127.0.0.1", "{\"acc\":7,\"kind\":\"accpage\",\"ip\":\"10.0.0.9\"}", json, sizeof(json)));
    char want[512];
    snprintf(want, sizeof(want), "{\"you\":\"127.0.0.1\",\"list\":[{\"id\":%u,\"kind\":\"audio\",\"ip\":\"127.0.0.1\",\"s\":62},"
             "{\"id\":%u,\"kind\":\"rigctl\",\"ip\":\"127.0.0.1\",\"s\":61},{\"acc\":7,\"kind\":\"accpage\",\"ip\":\"10.0.0.9\"}],"
             "\"pages\":[{\"ip\":\"192.168.1.21\",\"ago\":0}],\"blocked\":[]}", a, r);   // the page quiet for 61.5 s is not listed
    assert(!strcmp(json, want));
    assert(!conn_list_json("x", NULL, json, 40) && json[0] == '\0');   // too small: nothing half-written

    // Blocks: a minute, listed with the seconds left; lifted, expired; a full table drops the one ending first
    conn_list_block("10.0.0.5", 60);
    assert(conn_list_blocked_s("10.0.0.5") == 60 && conn_list_blocked_s("10.0.0.6") == 0 && conn_list_blocked_s(NULL) == 0);
    conn_list_test_now_ms += 20500;
    assert(conn_list_blocked_s("10.0.0.5") == 40);
    assert(conn_list_json("x", NULL, json, sizeof(json)) && strstr(json, "\"blocked\":[{\"ip\":\"10.0.0.5\",\"s\":40}]"));
    conn_list_block("10.0.0.5", 60);   // again: renewed, still one entry
    assert(conn_list_blocked_s("10.0.0.5") == 60);
    conn_list_block("10.0.0.5", 0);
    assert(conn_list_blocked_s("10.0.0.5") == 0);
    for (int i = 0; i < CONN_BLOCKS_MAX; ++i) {
        char who[16];
        snprintf(who, sizeof(who), "10.0.1.%d", i);
        conn_list_block(who, 10 + i);
    }
    conn_list_block("10.0.2.1", 60);
    assert(conn_list_blocked_s("10.0.1.0") == 0 && conn_list_blocked_s("10.0.1.1") == 11 && conn_list_blocked_s("10.0.2.1") == 60);
    conn_list_test_now_ms += 61000;
    assert(conn_list_blocked_s("10.0.2.1") == 0);
    assert(conn_list_json("x", NULL, json, sizeof(json)) && strstr(json, "\"blocked\":[]}"));
    conn_list_test_now_ms -= 81500;

    // Disconnect by id: the program's end sees the connection closed, the board's end reads its end
    assert(conn_list_kick(r));
    char b;
    assert(recv(c2, &b, 1, 0) == 0 && recv(s2, &b, 1, 0) == 0);
    conn_list_remove(r);
    assert(!conn_list_kick(r) && !conn_list_kick(0));

    // By address: only web connections (audio, TX, scope); NET rigctl / Yaesu CAT go by id
    int c3;
    const int s3 = accept_pair(&c3);
    const uint32_t y = conn_list_add(CONN_YAESU, s3);
    assert(conn_list_kick_ip("10.1.1.1") == 0);
    assert(conn_list_kick_ip("127.0.0.1") == 1);
    assert(recv(c1, &b, 1, 0) == 0);
    assert(send(c3, "x", 1, 0) == 1 && recv(s3, &b, 1, 0) == 1);   // the Yaesu CAT client still works
    conn_list_remove(a);
    conn_list_remove(y);

    // A full list: the connection is not listed (0), others still are after one leaves
    int cs[CONN_LIST_MAX + 1], ss[CONN_LIST_MAX + 1];
    uint32_t ids[CONN_LIST_MAX + 1];
    for (int i = 0; i <= CONN_LIST_MAX; ++i) {
        ss[i] = accept_pair(&cs[i]);
        ids[i] = conn_list_add(CONN_SCOPE, ss[i]);
        assert(i < CONN_LIST_MAX ? ids[i] != 0 : ids[i] == 0);
    }
    conn_list_remove(ids[3]);
    assert(conn_list_add(CONN_SCOPE, ss[CONN_LIST_MAX]));

    // Pages: the slot quiet the longest is reused when all are taken
    for (int i = 0; i < CONN_PAGES_MAX + 1; ++i) {
        char p[16];
        snprintf(p, sizeof(p), "10.0.0.%d", i);
        conn_list_test_now_ms = 70000 + i;
        conn_list_seen(p);
    }
    conn_list_seen("10.0.0.6");   // again: the same slot
    assert(conn_list_json("", NULL, json, sizeof(json)));
    assert(!strstr(json, "\"10.0.0.0\"") && strstr(json, "\"10.0.0.1\"") && strstr(json, "\"10.0.0.6\""));
    conn_list_seen("");
    conn_list_seen("1234567890123456");   // too long: ignored
    printf("Clients list: peer address, JSON, pages, full list, disconnect by id and by address\n");
    return 0;
}
