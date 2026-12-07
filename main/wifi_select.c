/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Choice among the saved Wi-Fi networks: priority first, then signal; networks that keep failing are passed over.
 */

#include <string.h>
#include "wifi_select.h"

static int best_rssi(const char *ssid, const wifi_select_seen_t *seen, int n_seen)
{
    int best = -1000;
    for (int i = 0; i < n_seen; i++) {
        if (!strcmp(seen[i].ssid, ssid) && seen[i].rssi > best) best = seen[i].rssi;
    }
    return best;
}

static int pick(const wifi_select_net_t *nets, int n_nets, const int *rssi, bool skip_failed)
{
    int chosen = -1;
    for (int i = 0; i < n_nets; i++) {
        if (!nets[i].ssid[0] || rssi[i] == -1000) continue;
        if (skip_failed && nets[i].fails >= WIFI_SELECT_MAX_FAILS) continue;
        if (chosen < 0 || nets[i].prio > nets[chosen].prio ||
            (nets[i].prio == nets[chosen].prio && rssi[i] > rssi[chosen])) {
            chosen = i;
        }
    }
    return chosen;
}

int wifi_select_pick(wifi_select_net_t *nets, int n_nets, const wifi_select_seen_t *seen, int n_seen, int *rssi)
{
    int sig[16];
    if (n_nets > 16) n_nets = 16;
    for (int i = 0; i < n_nets; i++) {
        sig[i] = nets[i].ssid[0] ? best_rssi(nets[i].ssid, seen, n_seen) : -1000;
    }
    int chosen = pick(nets, n_nets, sig, true);
    if (chosen < 0) {
        chosen = pick(nets, n_nets, sig, false);
        if (chosen >= 0) {
            for (int i = 0; i < n_nets; i++) {
                if (sig[i] != -1000) nets[i].fails = 0;
            }
        }
    }
    if (chosen >= 0 && rssi) *rssi = sig[chosen];
    return chosen;
}

int wifi_select_next_hidden(const wifi_select_net_t *nets, int n_nets, int *cursor)
{
    for (int k = 0; k < n_nets; k++) {
        const int i = (*cursor + k) % n_nets;
        if (nets[i].ssid[0]) {
            *cursor = (i + 1) % n_nets;
            return i;
        }
    }
    return -1;
}
