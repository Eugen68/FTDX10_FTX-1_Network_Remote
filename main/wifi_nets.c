/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * The saved Wi-Fi networks 2..5 and the priority of each network, in their own NVS namespace, so a board
 * set up before keeps its one network (serial menu 1 / 2) unchanged.
 */

#include <stdio.h>
#include <string.h>
#include "nvs.h"
#include "wifi_select.h"
#include "wifi_nets.h"

#define NVS_NAMESPACE "wifi_nets"

static uint8_t read_prio(nvs_handle_t h, int n)
{
    char key[8];
    snprintf(key, sizeof(key), "prio%d", n);
    uint8_t prio = 0;
    nvs_get_u8(h, key, &prio);
    return prio >= WIFI_SELECT_PRIO_MIN && prio <= WIFI_SELECT_PRIO_MAX ? prio : WIFI_SELECT_PRIO_DEFAULT;
}

bool wifi_nets_get(const app_config_t *cfg, int n, wifi_net_t *out)
{
    memset(out, 0, sizeof(*out));
    out->prio = WIFI_SELECT_PRIO_DEFAULT;
    if (n < 1 || n > WIFI_NETS_MAX) return false;
    nvs_handle_t h;
    const bool open = nvs_open(NVS_NAMESPACE, NVS_READONLY, &h) == ESP_OK;
    if (n == 1) {
        strlcpy(out->ssid, cfg->wifi_ssid, sizeof(out->ssid));
        strlcpy(out->pass, cfg->wifi_pass, sizeof(out->pass));
    } else if (open) {
        char key[8];
        size_t len = sizeof(out->ssid);
        snprintf(key, sizeof(key), "ssid%d", n);
        if (nvs_get_str(h, key, out->ssid, &len) != ESP_OK) out->ssid[0] = '\0';
        len = sizeof(out->pass);
        snprintf(key, sizeof(key), "pass%d", n);
        if (nvs_get_str(h, key, out->pass, &len) != ESP_OK) out->pass[0] = '\0';
    }
    if (open) {
        out->prio = read_prio(h, n);
        nvs_close(h);
    }
    return out->ssid[0] != '\0';
}

esp_err_t wifi_nets_set(int n, const wifi_net_t *net)
{
    if (n < 1 || n > WIFI_NETS_MAX) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    char key[8];
    if (n > 1) {
        snprintf(key, sizeof(key), "ssid%d", n);
        err = nvs_set_str(h, key, net->ssid);
        snprintf(key, sizeof(key), "pass%d", n);
        if (err == ESP_OK) err = nvs_set_str(h, key, net->ssid[0] ? net->pass : "");
    }
    snprintf(key, sizeof(key), "prio%d", n);
    const uint8_t prio = net->prio >= WIFI_SELECT_PRIO_MIN && net->prio <= WIFI_SELECT_PRIO_MAX
                         ? net->prio : WIFI_SELECT_PRIO_DEFAULT;
    if (err == ESP_OK) err = nvs_set_u8(h, key, prio);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

int wifi_nets_count(const app_config_t *cfg)
{
    int count = 0;
    wifi_net_t net;
    for (int n = 1; n <= WIFI_NETS_MAX; n++) {
        if (wifi_nets_get(cfg, n, &net)) count++;
    }
    memset(&net, 0, sizeof(net));
    return count;
}

void wifi_nets_ap_pass(char *out, size_t size)
{
    out[0] = '\0';
    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_str(h, "ap_pass", out, &size) != ESP_OK) out[0] = '\0';
    nvs_close(h);
}

esp_err_t wifi_nets_set_ap_pass(const char *pass)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_str(h, "ap_pass", pass);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

esp_err_t wifi_nets_erase(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_erase_all(h);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}
