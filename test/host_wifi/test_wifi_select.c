/* SPDX-License-Identifier: GPL-3.0-only */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "wifi_select.h"

static void set(wifi_select_net_t *n, const char *ssid, uint8_t prio)
{
    memset(n, 0, sizeof(*n));
    strcpy(n->ssid, ssid);
    n->prio = prio;
}

int main(void)
{
    wifi_select_net_t nets[5] = {0};
    set(&nets[0], "home", 5);
    set(&nets[1], "field", 5);
    set(&nets[3], "phone", 9);
    const wifi_select_seen_t seen[] = {
        {"neighbour", -30}, {"home", -70}, {"field", -50}, {"home", -45},
    };
    int rssi = 0;

    // Equal priority: the strongest signal (best BSSID of each SSID) wins.
    assert(wifi_select_pick(nets, 5, seen, 4, &rssi) == 0 && rssi == -45);
    // A higher priority wins over a stronger signal.
    nets[1].prio = 7;
    assert(wifi_select_pick(nets, 5, seen, 4, &rssi) == 1 && rssi == -50);
    // A network out of range is never picked, however high its priority.
    const wifi_select_seen_t with_phone[] = {{"home", -45}, {"phone", -80}};
    assert(wifi_select_pick(nets, 5, with_phone, 2, &rssi) == 3 && rssi == -80);
    // Nothing known in range.
    const wifi_select_seen_t none[] = {{"neighbour", -30}};
    assert(wifi_select_pick(nets, 5, none, 1, &rssi) == -1);
    assert(wifi_select_pick(nets, 5, none, 0, &rssi) == -1);

    // Failing network (wrong password) is passed over while another known one is in range.
    nets[1].fails = WIFI_SELECT_MAX_FAILS;
    assert(wifi_select_pick(nets, 5, seen, 4, &rssi) == 0);
    assert(nets[1].fails == WIFI_SELECT_MAX_FAILS);
    // All in range failed: counters reset, the normal choice again.
    nets[0].fails = WIFI_SELECT_MAX_FAILS;
    nets[3].fails = WIFI_SELECT_MAX_FAILS;   // out of range: keeps its count
    assert(wifi_select_pick(nets, 5, seen, 4, &rssi) == 1);
    assert(nets[0].fails == 0 && nets[1].fails == 0 && nets[3].fails == WIFI_SELECT_MAX_FAILS);

    // Hidden networks: round robin over the used slots.
    int cursor = 0;
    assert(wifi_select_next_hidden(nets, 5, &cursor) == 0);
    assert(wifi_select_next_hidden(nets, 5, &cursor) == 1);
    assert(wifi_select_next_hidden(nets, 5, &cursor) == 3);
    assert(wifi_select_next_hidden(nets, 5, &cursor) == 0);
    wifi_select_net_t empty[5] = {0};
    cursor = 0;
    assert(wifi_select_next_hidden(empty, 5, &cursor) == -1);
    assert(wifi_select_pick(empty, 5, seen, 4, &rssi) == -1);
    puts("Wi-Fi network choice tests passed");
    return 0;
}
