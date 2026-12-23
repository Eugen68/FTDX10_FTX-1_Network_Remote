/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// Who is connected to the board: the long-lived connections (audio stream, TX session, ACC scope stream, NET rigctl,
// Yaesu CAT) and the pages that polled recently, for the page's Settings -> Clients list, which can also
// disconnect one. A disconnect only shuts the socket down: its owner sees the connection end and closes it through
// its usual path (the TX session releases TX, the Yaesu CAT server sends TX0 if that client keyed the radio).
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum {
    CONN_AUDIO,     // the audio stream (/stream.pcm, /stream.wav)
    CONN_TX,        // an authorized TX WebSocket session
    CONN_SCOPE,     // an ACC scope stream (/scope.bin)
    CONN_RIGCTL,    // a NET rigctl client
    CONN_YAESU,     // a Yaesu CAT over TCP client
    CONN_KINDS
} conn_kind_t;

#define CONN_LIST_MAX     12   // long-lived connections tracked at once (audio 1, scope 2, rigctl 2, Yaesu 2, TX)
#define CONN_PAGES_MAX    6    // pages remembered by address
#define CONN_PAGE_SEEN_MS 15000   // a page that has not polled for this long is no longer listed
#define CONN_BLOCKS_MAX   4    // addresses blocked at once (Disconnect with "Block 1 min")
#define CONN_BLOCK_S      60   // how long such a block lasts

/** Registers a connected socket; its address is read from the socket. Returns its id (0 when the list is full:
 *  the connection works, it is only not listed). Call conn_list_remove() before the socket is closed. */
uint32_t conn_list_add(conn_kind_t kind, int fd);
void conn_list_remove(uint32_t id);

/** A page request from this IPv4 address (a.b.c.d) */
void conn_list_seen(const char *ip);

/** Shuts down the connection with this id; false if there is none. */
bool conn_list_kick(uint32_t id);
/** Shuts down every web connection (audio, TX, scope) from this address; returns how many. */
unsigned conn_list_kick_ip(const char *ip);

/** Refuses the page to this IPv4 address for `seconds` (0 lifts the block). Only the web page is refused
 *  (web_auth_check); NET rigctl / Yaesu CAT have their own allowed client IPv4. */
void conn_list_block(const char *ip, unsigned seconds);
/** Seconds left of this address's block, 0 if it is not blocked */
unsigned conn_list_blocked_s(const char *ip);

/** The list as JSON: {"you":"<ip>","list":[{"id":N,"kind":"audio","ip":"a.b.c.d","s":seconds},...],
 *  "pages":[{"ip":"a.b.c.d","ago":seconds},...],"blocked":[{"ip":"a.b.c.d","s":seconds left},...]}. `extra` (may be NULL) is appended inside "list" as-is
 *  (entries from another server, comma-separated, no leading comma). Returns the length, 0 if it did not fit. */
size_t conn_list_json(const char *you, const char *extra, char *out, size_t size);

/** The IPv4 address of a socket's peer as text ("?" if unknown) */
void conn_list_peer(int fd, char ip[16]);
/** As conn_list_peer, but an IPv6 peer (a PC on the LAN reaching the board over IPv6) is given as its IPv6 address
 *  instead of "?": for telling one browser from another (the audio stream's take-over). `ip` holds
 *  CONN_PEER_TEXT_LEN bytes. */
#define CONN_PEER_TEXT_LEN 46
void conn_list_peer_text(int fd, char ip[CONN_PEER_TEXT_LEN]);
