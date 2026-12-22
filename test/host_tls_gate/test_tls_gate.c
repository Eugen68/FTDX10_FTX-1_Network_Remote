/* SPDX-License-Identifier: GPL-3.0-only */
#include <assert.h>
#include <stdio.h>
#include "tls_gate.h"

int main(void)
{
    const uint32_t laptop = 0xb237a8c0, phone = 0xa737a8c0;   // 192.168.55.178, 192.168.55.167
    const int64_t s = 1000000;
    assert(tls_gate_wait_ms(laptop, 0) == TLS_GATE_WAIT_MS);   // nobody known yet
    tls_gate_note_silent(laptop, 1 * s);
    assert(tls_gate_wait_ms(laptop, 2 * s) == TLS_GATE_WAIT_MS);   // one silent connection is a browser's preconnect
    tls_gate_note_silent(laptop, 3 * s);
    assert(tls_gate_wait_ms(laptop, 4 * s) == TLS_GATE_QUICK_MS);  // it keeps doing it: shorter wait
    assert(tls_gate_wait_ms(phone, 4 * s) == TLS_GATE_WAIT_MS);    // others keep the normal wait
    assert(tls_gate_wait_ms(0, 4 * s) == TLS_GATE_WAIT_MS);
    tls_gate_note_silent(laptop, 30 * s);
    assert(tls_gate_wait_ms(laptop, 89 * s) == TLS_GATE_QUICK_MS);
    assert(tls_gate_wait_ms(laptop, 91 * s) == TLS_GATE_WAIT_MS);  // quiet for a minute: the normal wait again
    tls_gate_note_silent(laptop, 92 * s);
    assert(tls_gate_wait_ms(laptop, 93 * s) == TLS_GATE_WAIT_MS);  // counting starts over
    // More addresses than entries: the one quiet the longest makes room
    for (uint32_t i = 1; i <= TLS_GATE_PEERS + 2; ++i) {
        tls_gate_note_silent(i, (100 + i) * s);
        tls_gate_note_silent(i, (100 + i) * s);
    }
    assert(tls_gate_wait_ms(TLS_GATE_PEERS + 2, 120 * s) == TLS_GATE_QUICK_MS);
    assert(tls_gate_wait_ms(1, 120 * s) == TLS_GATE_WAIT_MS);
    tls_gate_note_silent(0, 121 * s);   // address unknown: only counted
    assert(tls_gate_silent_total() == 4 + 2 * (TLS_GATE_PEERS + 2) + 1);
    puts("TLS gate: short wait for silent connections, shorter for repeat addresses passed");
    return 0;
}
