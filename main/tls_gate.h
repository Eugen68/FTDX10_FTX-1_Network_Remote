// SPDX-License-Identifier: GPL-3.0-only
#pragma once
#include <stdint.h>

// A connection that sends no TLS ClientHello (a browser's speculative "preconnect", a tab that keeps retrying) holds
// the single HTTPS server task for the whole handshake timeout. Before the handshake the board now waits only a
// short time for the first byte, and less for an address that did this recently (owner, 2026-12-22: one laptop's
// silent connections delayed the TX connection's messages by 15-18 s).
#define TLS_GATE_WAIT_MS     500      // the first byte of a real client arrives with the connection
#define TLS_GATE_QUICK_MS    100      // an address with recent silent connections
#define TLS_GATE_REPEAT      2        // that many silent connections ...
#define TLS_GATE_WINDOW_US   (60LL * 1000 * 1000)   // ... within this long
#define TLS_GATE_PEERS       8

/** How long to wait for the first byte from this IPv4 address (network order; 0 = unknown) */
int tls_gate_wait_ms(uint32_t ip, int64_t now_us);
/** A connection from this address sent nothing in time and was closed */
void tls_gate_note_silent(uint32_t ip, int64_t now_us);
/** Silent connections closed since start */
uint32_t tls_gate_silent_total(void);
