/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Wi-Fi station: connects to the best saved network in range (up to five, serial menu 1 / 2 and v), sets
 * the DHCP host name, and reconnects automatically when the link drops.
 */

#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "esp_log.h"
#include "esp_check.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include <stdlib.h>
#include "app_config.h"
#include "wifi_sta.h"
#include "wifi_nets.h"
#include "wifi_select.h"
#include "tx.h"
#include <stdatomic.h>

#define GOT_IP_BIT          BIT0
#define CONNECT_TIMEOUT_MS  30000
#define SCAN_MAX_RECORDS    32
#define RESCAN_DELAY_US     3000000
#define AP_AFTER_LOSS_US    (60 * 1000000LL)   // own access point after the link has been down this long
#define AP_RETRY_US         (30 * 1000000LL)   // while it is on, retry the saved networks this often
#define AP_STOP_RETRY_US    (5 * 1000000LL)    // not while transmitting: check again later
#define AP_MAX_CLIENTS      4

static const char *TAG = "wifi_sta";
static EventGroupHandle_t s_event_group;

// The saved networks (serial menu 1 / 2 and v). With one, the board joins it directly as before; with several,
// each (re)connect scans first and joins the known network in range with the highest priority, then the strongest.
static wifi_net_t *s_nets;          // WIFI_NETS_MAX entries in PSRAM (internal RAM is tight)
static wifi_select_net_t s_choice[WIFI_NETS_MAX];
static int s_net_count;
static int s_current = -1;          // index of the network being joined, -1 = none
static bool s_got_ip;               // the current attempt got an address
static int s_hidden_cursor;
static esp_timer_handle_t s_rescan_timer;
// The board's own WPA2 access point (owner, 2026-12-07): on when no saved network is reachable, off again once one is.
static esp_timer_handle_t s_ap_timer;
static esp_netif_t *s_ap_netif;
static atomic_bool s_ap_on;
static char s_hostname[APP_CONFIG_HOSTNAME_MAX_LEN + 1];

static void ap_start(void)
{
    if (atomic_load(&s_ap_on)) return;
    char pass[APP_CONFIG_PASS_MAX_LEN + 1];
    wifi_nets_ap_pass(pass, sizeof(pass));
    if (!wifi_select_ap_pass_ok(pass)) {
        // Never an open access point.
        ESP_LOGW(TAG, "No saved network reachable; own access point off: no access point password (serial menu v)");
        memset(pass, 0, sizeof(pass));
        return;
    }
    if (!s_ap_netif) {
        s_ap_netif = esp_netif_create_default_wifi_ap();
        if (!s_ap_netif) {
            memset(pass, 0, sizeof(pass));
            return;
        }
        esp_netif_set_hostname(s_ap_netif, s_hostname);
    }
    uint8_t mac[6] = {0};
    esp_wifi_get_mac(WIFI_IF_AP, mac);
    wifi_config_t ap = {0};
    char ssid[WIFI_SELECT_AP_SSID_LEN];
    wifi_select_ap_ssid(mac, ssid);
    strlcpy((char *)ap.ap.ssid, ssid, sizeof(ap.ap.ssid));
    ap.ap.ssid_len = strlen(ssid);
    strlcpy((char *)ap.ap.password, pass, sizeof(ap.ap.password));
    memset(pass, 0, sizeof(pass));
    ap.ap.authmode = WIFI_AUTH_WPA2_PSK;
    ap.ap.max_connection = AP_MAX_CLIENTS;
    ap.ap.pmf_cfg.capable = true;
    ap.ap.channel = 1;
    esp_err_t err = esp_wifi_set_mode(WIFI_MODE_APSTA);
    if (err == ESP_OK) err = esp_wifi_set_config(WIFI_IF_AP, &ap);
    memset(&ap, 0, sizeof(ap));
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Own access point failed: %s", esp_err_to_name(err));
        esp_wifi_set_mode(WIFI_MODE_STA);
        return;
    }
    atomic_store(&s_ap_on, true);
    esp_netif_ip_info_t ip = {0};
    esp_netif_get_ip_info(s_ap_netif, &ip);
    ESP_LOGW(TAG, "No saved network reachable: own access point \"%s\" (WPA2) on, page at https://" IPSTR "/; "
             "the saved networks are retried every %d s", ssid, IP2STR(&ip.ip), (int)(AP_RETRY_US / 1000000));
}

static void ap_stop(void)
{
    if (!atomic_load(&s_ap_on)) return;
    // A client on the access point may be transmitting: switch only when TX is idle.
    if (tx_get_state().phase != TX_IDLE) {
        esp_timer_start_once(s_ap_timer, AP_STOP_RETRY_US);
        return;
    }
    if (esp_wifi_set_mode(WIFI_MODE_STA) == ESP_OK) {
        atomic_store(&s_ap_on, false);
        ESP_LOGI(TAG, "Saved network connected: own access point off");
    }
}

static void ap_timer_cb(void *arg)
{
    (void)arg;
    if (xEventGroupGetBits(s_event_group) & GOT_IP_BIT) ap_stop();
    else ap_start();
}

static void join(int i)
{
    wifi_config_t wifi_cfg = {0};
    strlcpy((char *)wifi_cfg.sta.ssid, s_nets[i].ssid, sizeof(wifi_cfg.sta.ssid));
    strlcpy((char *)wifi_cfg.sta.password, s_nets[i].pass, sizeof(wifi_cfg.sta.password));
    wifi_cfg.sta.threshold.authmode = strlen(s_nets[i].pass) ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    wifi_cfg.sta.pmf_cfg.capable = true;
    // Several access points share an SSID: scan every channel and join the strongest one,
    // not the first one the fast scan finds (also on each reconnect).
    wifi_cfg.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    wifi_cfg.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    s_current = i;
    s_got_ip = false;
    esp_err_t err = esp_wifi_set_config(WIFI_IF_STA, &wifi_cfg);
    memset(&wifi_cfg, 0, sizeof(wifi_cfg));
    if (err == ESP_OK) err = esp_wifi_connect();
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Join \"%s\" failed: %s", s_nets[i].ssid, esp_err_to_name(err));
        esp_timer_start_once(s_rescan_timer, RESCAN_DELAY_US);
    }
}

static void start_scan(void)
{
    if (s_net_count <= 1) {
        // One network: join it directly (also when its SSID is hidden).
        for (int i = 0; i < WIFI_NETS_MAX; i++) {
            if (s_nets[i].ssid[0]) {
                join(i);
                return;
            }
        }
        return;
    }
    const esp_err_t err = esp_wifi_scan_start(NULL, false);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "Scan failed: %s", esp_err_to_name(err));
        esp_timer_start_once(s_rescan_timer, RESCAN_DELAY_US);
    }
}

static void rescan_cb(void *arg)
{
    (void)arg;
    start_scan();
}

static void on_scan_done(void)
{
    uint16_t n = SCAN_MAX_RECORDS;
    wifi_ap_record_t *rec = heap_caps_malloc(n * sizeof(*rec), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    wifi_select_seen_t *seen = heap_caps_malloc(n * sizeof(*seen), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int n_seen = 0;
    if (rec && seen && esp_wifi_scan_get_ap_records(&n, rec) == ESP_OK) {
        for (int i = 0; i < n; i++) {
            strlcpy(seen[n_seen].ssid, (const char *)rec[i].ssid, sizeof(seen[n_seen].ssid));
            seen[n_seen++].rssi = rec[i].rssi;
        }
    } else {
        esp_wifi_clear_ap_list();
    }
    int rssi = 0;
    int i = wifi_select_pick(s_choice, WIFI_NETS_MAX, seen, n_seen, &rssi);
    free(rec);
    free(seen);
    if (i >= 0) {
        ESP_LOGI(TAG, "Joining \"%s\" (network %d, priority %u, %d dBm)", s_nets[i].ssid, i + 1,
                 s_choice[i].prio, rssi);
    } else {
        // None in range, or hidden: try each saved network by name in turn.
        i = wifi_select_next_hidden(s_choice, WIFI_NETS_MAX, &s_hidden_cursor);
        if (i < 0) return;
        ESP_LOGW(TAG, "No saved network in range; trying \"%s\" (network %d) by name", s_nets[i].ssid, i + 1);
    }
    join(i);
}

static void event_handler(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        start_scan();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_SCAN_DONE) {
        on_scan_done();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_CONNECTED) {
        // Create the IPv6 link-local address so mDNS can answer AAAA queries.
        // Without it macOS waits ~5 s for an AAAA reply before using the A record.
        esp_netif_t *netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
        if (netif) {
            esp_netif_create_ip6_linklocal(netif);
        }
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        ESP_LOGW(TAG, "Disconnected, reconnecting");
        xEventGroupClearBits(s_event_group, GOT_IP_BIT);
        if (s_current >= 0 && !s_got_ip && s_choice[s_current].fails < 255) {
            s_choice[s_current].fails++;   // e.g. a wrong password: pass it over while another is in range
        }
        if (atomic_load(&s_ap_on)) {
            // Each attempt scans other channels, which the access point's clients feel: retry slowly.
            esp_timer_start_once(s_rescan_timer, AP_RETRY_US);
        } else {
            if (!esp_timer_is_active(s_ap_timer)) esp_timer_start_once(s_ap_timer, AP_AFTER_LOSS_US);
            start_scan();
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *event = (const ip_event_got_ip_t *)data;
        ESP_LOGI(TAG, "Got IP: " IPSTR, IP2STR(&event->ip_info.ip));
        if (s_current >= 0) {
            s_got_ip = true;
            s_choice[s_current].fails = 0;
        }
        xEventGroupSetBits(s_event_group, GOT_IP_BIT);
        esp_timer_stop(s_ap_timer);
        if (atomic_load(&s_ap_on)) esp_timer_start_once(s_ap_timer, 0);   // ap_stop() outside the event task
    }
}

esp_err_t wifi_sta_connect(void)
{
    s_event_group = xEventGroupCreate();
    ESP_RETURN_ON_FALSE(s_event_group, ESP_ERR_NO_MEM, TAG, "no memory");

    ESP_RETURN_ON_ERROR(esp_netif_init(), TAG, "netif init");
    ESP_RETURN_ON_ERROR(esp_event_loop_create_default(), TAG, "event loop");
    esp_netif_t *netif = esp_netif_create_default_wifi_sta();
    ESP_RETURN_ON_FALSE(netif, ESP_FAIL, TAG, "create netif");
    app_config_t cfg;
    app_config_get(&cfg);
    ESP_RETURN_ON_ERROR(esp_netif_set_hostname(netif, cfg.hostname), TAG, "set hostname");

    wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_RETURN_ON_ERROR(esp_wifi_init(&init_cfg), TAG, "wifi init");

    ESP_RETURN_ON_ERROR(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, event_handler, NULL), TAG, "register");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, event_handler, NULL), TAG, "register");

    s_nets = heap_caps_calloc(WIFI_NETS_MAX, sizeof(*s_nets), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    ESP_RETURN_ON_FALSE(s_nets, ESP_ERR_NO_MEM, TAG, "no memory");
    for (int n = 1; n <= WIFI_NETS_MAX; n++) {
        wifi_net_t *net = &s_nets[n - 1];
        if (wifi_nets_get(&cfg, n, net)) s_net_count++;
        strlcpy(s_choice[n - 1].ssid, net->ssid, sizeof(s_choice[n - 1].ssid));
        s_choice[n - 1].prio = net->prio;
    }
    const esp_timer_create_args_t timer_args = {.callback = rescan_cb, .name = "wifi_rescan"};
    ESP_RETURN_ON_ERROR(esp_timer_create(&timer_args, &s_rescan_timer), TAG, "timer");
    const esp_timer_create_args_t ap_args = {.callback = ap_timer_cb, .name = "wifi_ap"};
    ESP_RETURN_ON_ERROR(esp_timer_create(&ap_args, &s_ap_timer), TAG, "timer");
    strlcpy(s_hostname, cfg.hostname, sizeof(s_hostname));

    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(WIFI_MODE_STA), TAG, "set mode");
    // 20 MHz channel instead of 40 MHz: the audio stream needs about 1.5 Mbit/s, far below what 20 MHz
    // carries, and on a busy 2.4 GHz band a 40 MHz channel meets more interference and retries, which
    // showed as send stalls of several seconds. Not fatal if the driver refuses it.
    esp_err_t bw_err = esp_wifi_set_bandwidth(WIFI_IF_STA, WIFI_BW20);
    if (bw_err != ESP_OK) {
        ESP_LOGW(TAG, "Could not set the 20 MHz bandwidth: %s", esp_err_to_name(bw_err));
    }
    ESP_RETURN_ON_ERROR(esp_wifi_start(), TAG, "start");
    // Real-time audio: disable modem sleep, otherwise latency jitters by up to a few hundred ms
    ESP_RETURN_ON_ERROR(esp_wifi_set_ps(WIFI_PS_NONE), TAG, "disable power save");

    ESP_LOGI(TAG, "Connecting to SSID \"%s\"%s", cfg.wifi_ssid,
             s_net_count > 1 ? " or another saved network (the highest priority in range)" : "");
    EventBits_t bits = xEventGroupWaitBits(s_event_group, GOT_IP_BIT, pdFALSE, pdTRUE,
                                           pdMS_TO_TICKS(CONNECT_TIMEOUT_MS));
    if (!(bits & GOT_IP_BIT)) {
        // No saved network at boot: the own access point, when a password for it is set.
        esp_timer_stop(s_ap_timer);
        ap_start();
        ESP_RETURN_ON_FALSE(atomic_load(&s_ap_on), ESP_ERR_TIMEOUT, TAG, "Wi-Fi connection timed out");
    }
    return ESP_OK;
}

bool wifi_sta_ap_active(void)
{
    return atomic_load(&s_ap_on);
}
