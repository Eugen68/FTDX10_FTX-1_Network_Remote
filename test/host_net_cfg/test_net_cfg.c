/* SPDX-License-Identifier: GPL-3.0-only */
// Host test: the page's Network settings (main/net_cfg.c): parsing, ranges, ports that must differ, the TX
// password required, nothing changed on an error, and the JSON for GET /netcfg.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "net_cfg.h"

static app_config_t base(void)
{
    app_config_t c = {0};
    c.rigctl_port = 4532; c.yaesu_port = 4533; c.acc_web_port = 8081; c.log_udp_port = 2241; c.tci_port = 40001;
    strcpy(c.hostname, "ftdx10-remote"); strcpy(c.tx_pass, "secret1"); c.tx_enabled = true; c.tx_max_seconds = 120;
    c.swr_max = 30;
    return c;
}

int main(void)
{
    char pass[65], why[96];
    app_config_t c = base();
    assert(net_cfg_apply_json("{\"pass\":\"abc123\",\"rigctl_on\":true,\"rigctl_port\":4600,\"rigctl_allow\":\" 192.168.1.5, 10.8.0.0/16\","
                              "\"rigctl_ro\":true,\"yaesu_allow\":\"192.168.1.0/24\","
                              "\"yaesu_on\":true,\"yaesu_trace\":true,\"cat_console\":true,\"log_udp_ip\":\"192.168.1.10\","
                              "\"log_udp_port\":2242,\"acc_web_on\":true,\"acc_web_port\":8082}", &c, pass, sizeof(pass),
                              why, sizeof(why)));
    assert(!strcmp(pass, "abc123") && c.rigctl_enabled && c.rigctl_port == 4600 && !strcmp(c.rigctl_allow, "192.168.1.5,10.8.0.0/16"));
    assert(c.rigctl_ro && !c.yaesu_ro && !strcmp(c.yaesu_allow, "192.168.1.0/24"));
    assert(c.yaesu_enabled && c.yaesu_debug && c.yaesu_port == 4533 && c.cat_console);
    assert(!strcmp(c.log_udp_ip, "192.168.1.10") && c.log_udp_port == 2242 && c.acc_web_enabled && c.acc_web_port == 8082);
    assert(!strcmp(c.tx_pass, "secret1") && c.tx_enabled && c.tx_max_seconds == 120);   // untouched
    // TCI: on, port, read-only, allowed clients
    assert(net_cfg_apply_json("{\"pass\":\"x\",\"tci_on\":true,\"tci_port\":50001,\"tci_ro\":true,\"tci_allow\":\"10.8.0.0/16\"}",
                              &c, pass, sizeof(pass), why, sizeof(why)));
    assert(c.tci_enabled && c.tci_port == 50001 && c.tci_ro && !strcmp(c.tci_allow, "10.8.0.0/16"));
    // Clearing: "" = any client / Log4OM off
    assert(net_cfg_apply_json("{\"pass\":\"x\",\"rigctl_allow\":\"\",\"yaesu_allow\":\"\",\"log_udp_ip\":\"\"}", &c, pass, sizeof(pass), why, sizeof(why)));
    assert(!c.rigctl_allow[0] && !c.yaesu_allow[0] && !c.log_udp_ip[0]);
    // Errors leave the settings as they were
    const app_config_t before = c;
    const char *bad[] = {
        "{\"rigctl_port\":4600}",                                   // no TX password
        "{\"pass\":\"x\",\"rigctl_port\":80}",                      // 80 / 443 are the web server's
        "{\"pass\":\"x\",\"rigctl_port\":0}",
        "{\"pass\":\"x\",\"rigctl_port\":70000}",
        "{\"pass\":\"x\",\"yaesu_port\":4600}",                     // the same as NET rigctl
        "{\"pass\":\"x\",\"acc_web_port\":4533}",
        "{\"pass\":\"x\",\"tci_port\":4533}",                       // the same as Yaesu CAT
        "{\"pass\":\"x\",\"tci_port\":443}",
        "{\"pass\":\"x\",\"tci_allow\":\"10.8.0.1/16\"}",
        "{\"pass\":\"x\",\"rigctl_allow\":\"192.168.1.256\"}",
        "{\"pass\":\"x\",\"rigctl_allow\":\"192.168.1\"}",
        "{\"pass\":\"x\",\"yaesu_allow\":\"192.168.1.5/24\"}",   // host bits under the prefix
        "{\"pass\":\"x\",\"allowed_ip\":\"192.168.1.5\"}",       // the old key
        "{\"pass\":\"x\",\"yaesu_ro\":1}",
        "{\"pass\":\"x\",\"log_udp_ip\":\"pc.local\"}",
        "{\"pass\":\"x\",\"rigctl_on\":1}",
        "{\"pass\":\"x\",\"tx_enabled\":true}",                     // serial menu only
        "{\"pass\":\"x\",\"yaesu_full\":true}",
        "{\"pass\":\"x\",\"tci_tx\":true}",                         // serial menu only
        "{\"pass\":\"x\",\"hostname\":\"other\"}",
        "{\"pass\":\"x\",\"rigctl_on\":true,\"rigctl_on\":false}",
        "{\"pass\":\"x\"} trailing",
        "{\"pass\":\"a\\\"b\"}",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        assert(!net_cfg_apply_json(bad[i], &c, pass, sizeof(pass), why, sizeof(why)));
        assert(!memcmp(&c, &before, sizeof(c)));
    }
    assert(!net_cfg_apply_json("{\"rigctl_on\":true}", &c, pass, sizeof(pass), why, sizeof(why)) &&
           !strcmp(why, "TX password required"));
    // GET /netcfg: the settings, and the serial-menu-only ones for display; never a password
    char out[NET_CFG_OUT_BYTES];
    c = base();
    c.yaesu_full = true;
    c.tci_tx = true;
    assert(net_cfg_format(&c, out, sizeof(out)) > 0);
    assert(strstr(out, "\"rigctl_port\":4532") && strstr(out, "\"acc_web_port\":8081") && strstr(out, "\"yaesu_full\":true") &&
           strstr(out, "\"tci_tx\":true,\"tx_pass_set\":true}"));
    assert(strstr(out, "\"rigctl_ro\":false") && strstr(out, "\"yaesu_allow\":\"\""));
    assert(strstr(out, "\"tci_on\":false,\"tci_port\":40001,\"tci_ro\":false,\"tci_allow\":\"\""));
    assert(strstr(out, "\"hostname\":\"ftdx10-remote\"") && !strstr(out, "secret1"));
    // The longest answer (three full client lists) fits
    app_config_t big = c;
    for (int i = 0; i < 3; ++i) {
        char *l = i == 0 ? big.rigctl_allow : i == 1 ? big.yaesu_allow : big.tci_allow;
        memset(l, '1', NET_ACL_TEXT_MAX);
        l[NET_ACL_TEXT_MAX] = '\0';
    }
    strcpy(big.log_udp_ip, "255.255.255.255");
    memset(big.hostname, 'h', sizeof(big.hostname) - 1);
    assert(net_cfg_format(&big, out, sizeof(out)) > 0);
    assert(net_cfg_format(&c, out, 40) == -1);
    puts("host_net_cfg: all tests passed");
    return 0;
}
