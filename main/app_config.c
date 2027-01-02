/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Saved settings (Wi-Fi, OTA / web credentials, host name) kept in NVS: load, save, erase, the default
 * values, and the validity checks (for example the host name rules).
 */

#include <string.h>
#include "esp_log.h"
#include "nvs_flash.h"
#include "nvs.h"
#include "app_config.h"

#define NVS_NAMESPACE     "app_cfg"
#define NVS_KEY_WIFI_SSID "wifi_ssid"
#define NVS_KEY_WIFI_PASS "wifi_pass"
#define NVS_KEY_OTA_USER  "ota_user"
#define NVS_KEY_OTA_PASS  "ota_pass"
#define NVS_KEY_WEB_USER  "web_user"
#define NVS_KEY_WEB_PASS  "web_pass"
#define NVS_KEY_HOSTNAME  "hostname"

static const char *TAG = "app_config";
static app_config_t s_active_config;
static bool s_initialized = false;

static void read_nvs_str_or_default(nvs_handle_t handle, const char *key, char *out, size_t max_len, const char *fallback)
{
    size_t req_len = max_len;
    esp_err_t err = nvs_get_str(handle, key, out, &req_len);
    if (err != ESP_OK) {
        strlcpy(out, fallback ? fallback : "", max_len);
    }
}

esp_err_t app_config_load(app_config_t *cfg)
{
    if (!cfg) return ESP_ERR_INVALID_ARG;
    memset(cfg, 0, sizeof(*cfg));
    // Enable the trace for the Log4OM compatibility test, including existing installations.
    cfg->rigctl_debug = true;
    cfg->rigctl_port = RIGCTL_DEFAULT_PORT;
    cfg->yaesu_port = YAESU_CAT_DEFAULT_PORT;
    cfg->log_udp_port = LOG_UDP_DEFAULT_PORT;
    cfg->acc_web_port = ACC_WEB_DEFAULT_PORT;
    cfg->tci_port = TCI_DEFAULT_TCP_PORT;
    cfg->com_cat_baud = COM_CAT_DEFAULT_BAUD;
    cfg->tx_max_seconds = TX_DEFAULT_SECONDS;
    cfg->swr_max = TX_SWR_DEFAULT;
    cfg->tx_heartbeat_ds = TX_HEARTBEAT_DEFAULT_DS;

    nvs_handle_t handle;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READONLY, &handle);

    const char *def_ssid = "";
    const char *def_pass = "";
    const char *def_ota_user = "ota";
    const char *def_ota_pass = "";
    const char *def_web_user = "admin";
    const char *def_web_pass = "";
    const char *def_hostname = APP_CONFIG_DEFAULT_HOSTNAME;

    if (err == ESP_OK) {
        read_nvs_str_or_default(handle, NVS_KEY_WIFI_SSID, cfg->wifi_ssid, sizeof(cfg->wifi_ssid), def_ssid);
        read_nvs_str_or_default(handle, NVS_KEY_WIFI_PASS, cfg->wifi_pass, sizeof(cfg->wifi_pass), def_pass);
        read_nvs_str_or_default(handle, NVS_KEY_OTA_USER, cfg->ota_user, sizeof(cfg->ota_user), def_ota_user);
        read_nvs_str_or_default(handle, NVS_KEY_OTA_PASS, cfg->ota_pass, sizeof(cfg->ota_pass), def_ota_pass);
        read_nvs_str_or_default(handle, NVS_KEY_WEB_USER, cfg->web_user, sizeof(cfg->web_user), def_web_user);
        read_nvs_str_or_default(handle, NVS_KEY_WEB_PASS, cfg->web_pass, sizeof(cfg->web_pass), def_web_pass);
        read_nvs_str_or_default(handle, NVS_KEY_HOSTNAME, cfg->hostname, sizeof(cfg->hostname), def_hostname);
        uint8_t tx_enabled = 0;
        uint16_t tx_seconds = 0;
        nvs_get_u8(handle, "tx_enabled", &tx_enabled);
        nvs_get_u16(handle, "tx_max_seconds", &tx_seconds);
        uint8_t swr = 0;
        nvs_get_u8(handle, "swr_max", &swr);
        if (swr >= TX_SWR_MIN && swr <= TX_SWR_MAX) {
            cfg->swr_max = swr;
        }
        uint8_t hb = 0;
        nvs_get_u8(handle, "tx_hb_ds", &hb);
        if (hb >= TX_HEARTBEAT_MIN_DS && hb <= TX_HEARTBEAT_MAX_DS) {
            cfg->tx_heartbeat_ds = hb;
        }
        cfg->tx_enabled = tx_enabled == 1;
        if (tx_seconds >= TX_MIN_SECONDS && tx_seconds <= TX_MAX_SECONDS) {
            cfg->tx_max_seconds = tx_seconds;
        }
        read_nvs_str_or_default(handle, "tx_pass", cfg->tx_pass, sizeof(cfg->tx_pass), "");
        uint8_t rigctl_enabled = 0;
        nvs_get_u8(handle, "rigctl_enable", &rigctl_enabled);
        cfg->rigctl_enabled = rigctl_enabled != 0;
        uint8_t rigctl_debug;
        if (nvs_get_u8(handle, "rigctl_trace", &rigctl_debug) == ESP_OK) {
            cfg->rigctl_debug = rigctl_debug != 0;
        }
        nvs_get_u16(handle, "rigctl_port", &cfg->rigctl_port);
        if (!cfg->rigctl_port) cfg->rigctl_port = RIGCTL_DEFAULT_PORT;
        // Fail closed if the stored IP is invalid. Only an absent key allows all IPs.
        size_t ip_size = sizeof(cfg->rigctl_ip);
        esp_err_t ip_err = nvs_get_str(handle, "rigctl_ip", cfg->rigctl_ip, &ip_size);
        if (ip_err != ESP_OK && ip_err != ESP_ERR_NVS_NOT_FOUND) {
            cfg->rigctl_enabled = false;
            cfg->yaesu_enabled = false;
        }
        uint8_t yaesu_enabled = 0;
        nvs_get_u8(handle, "yaesu_enable", &yaesu_enabled);
        cfg->yaesu_enabled = yaesu_enabled != 0 && (ip_err == ESP_OK || ip_err == ESP_ERR_NVS_NOT_FOUND);
        uint8_t yaesu_debug = 0;
        nvs_get_u8(handle, "yaesu_trace", &yaesu_debug);
        cfg->yaesu_debug = yaesu_debug != 0;
        nvs_get_u16(handle, "yaesu_port", &cfg->yaesu_port);
        if (!cfg->yaesu_port) cfg->yaesu_port = YAESU_CAT_DEFAULT_PORT;
        uint8_t yaesu_full = 0;      // absent key: off
        nvs_get_u8(handle, "yaesu_full", &yaesu_full);
        cfg->yaesu_full = yaesu_full != 0;
        uint8_t cat_console = 0;     // absent key: off
        nvs_get_u8(handle, "cat_console", &cat_console);
        cfg->cat_console = cat_console != 0;
        uint8_t com_cat = 0;         // absent key: off
        nvs_get_u8(handle, "com_cat", &com_cat);
        cfg->com_cat = com_cat != 0;
        nvs_get_u32(handle, "com_cat_baud", &cfg->com_cat_baud);
        if (!cfg->com_cat_baud) cfg->com_cat_baud = COM_CAT_DEFAULT_BAUD;
        uint8_t board_log = 0;       // absent key: off
        nvs_get_u8(handle, "board_log", &board_log);
        cfg->board_log = board_log != 0;
        uint8_t acc_web = 0;         // absent key: off
        nvs_get_u8(handle, "accweb_on", &acc_web);
        cfg->acc_web_enabled = acc_web != 0;
        nvs_get_u16(handle, "accweb_port", &cfg->acc_web_port);
        if (!cfg->acc_web_port) cfg->acc_web_port = ACC_WEB_DEFAULT_PORT;
        uint8_t tci_on = 0, tci_ro = 0, tci_tx = 0;   // absent keys: off
        nvs_get_u8(handle, "tci_on", &tci_on);
        nvs_get_u8(handle, "tci_ro", &tci_ro);
        nvs_get_u8(handle, "tci_tx", &tci_tx);
        cfg->tci_enabled = tci_on != 0;
        cfg->tci_read_only = tci_ro != 0;
        cfg->tci_tx = tci_tx != 0;
        nvs_get_u16(handle, "tci_port", &cfg->tci_port);
        if (!cfg->tci_port) cfg->tci_port = TCI_DEFAULT_TCP_PORT;
        size_t udp_ip_size = sizeof(cfg->log_udp_ip);   // absent or unreadable key: off
        if (nvs_get_str(handle, "log_udp_ip", cfg->log_udp_ip, &udp_ip_size) != ESP_OK) cfg->log_udp_ip[0] = '\0';
        nvs_get_u16(handle, "log_udp_port", &cfg->log_udp_port);
        if (!cfg->log_udp_port) cfg->log_udp_port = LOG_UDP_DEFAULT_PORT;
        nvs_close(handle);
    } else {
        // NVS namespace not created yet; fall back to defaults
        strlcpy(cfg->wifi_ssid, def_ssid, sizeof(cfg->wifi_ssid));
        strlcpy(cfg->wifi_pass, def_pass, sizeof(cfg->wifi_pass));
        strlcpy(cfg->ota_user, def_ota_user, sizeof(cfg->ota_user));
        strlcpy(cfg->ota_pass, def_ota_pass, sizeof(cfg->ota_pass));
        strlcpy(cfg->web_user, def_web_user, sizeof(cfg->web_user));
        strlcpy(cfg->web_pass, def_web_pass, sizeof(cfg->web_pass));
        strlcpy(cfg->hostname, def_hostname, sizeof(cfg->hostname));
    }

    // Treat the old factory default as the new default without rewriting NVS.
    // Valid custom names continue to use their saved value.
    if (!app_config_hostname_is_valid(cfg->hostname) || strcmp(cfg->hostname, "ftx-1c") == 0) {
        strlcpy(cfg->hostname, def_hostname, sizeof(cfg->hostname));
    }

    return ESP_OK;
}

esp_err_t app_config_save(const app_config_t *cfg)
{
    if (!cfg) return ESP_ERR_INVALID_ARG;

    nvs_handle_t handle;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READWRITE, &handle);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Failed to open NVS namespace for writing: %s", esp_err_to_name(err));
        return err;
    }

    err = nvs_set_str(handle, NVS_KEY_WIFI_SSID, cfg->wifi_ssid);
    if (err == ESP_OK) err = nvs_set_str(handle, NVS_KEY_WIFI_PASS, cfg->wifi_pass);
    if (err == ESP_OK) err = nvs_set_str(handle, NVS_KEY_OTA_USER, cfg->ota_user);
    if (err == ESP_OK) err = nvs_set_str(handle, NVS_KEY_OTA_PASS, cfg->ota_pass);
    if (err == ESP_OK) err = nvs_set_str(handle, NVS_KEY_WEB_USER, cfg->web_user);
    if (err == ESP_OK) err = nvs_set_str(handle, NVS_KEY_WEB_PASS, cfg->web_pass);
    if (err == ESP_OK) err = nvs_set_str(handle, NVS_KEY_HOSTNAME, cfg->hostname);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tx_enabled", cfg->tx_enabled);
    if (err == ESP_OK) err = nvs_set_str(handle, "tx_pass", cfg->tx_pass);
    if (err == ESP_OK) err = nvs_set_u16(handle, "tx_max_seconds", cfg->tx_max_seconds);
    if (err == ESP_OK) err = nvs_set_u8(handle, "swr_max", cfg->swr_max);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tx_hb_ds", cfg->tx_heartbeat_ds);
    if (err == ESP_OK) err = nvs_set_u8(handle, "rigctl_enable", cfg->rigctl_enabled);
    if (err == ESP_OK) err = nvs_set_u8(handle, "rigctl_trace", cfg->rigctl_debug);
    if (err == ESP_OK) err = nvs_set_u16(handle, "rigctl_port", cfg->rigctl_port);
    if (err == ESP_OK) err = nvs_set_str(handle, "rigctl_ip", cfg->rigctl_ip);
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_enable", cfg->yaesu_enabled);
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_trace", cfg->yaesu_debug);
    if (err == ESP_OK) err = nvs_set_u16(handle, "yaesu_port", cfg->yaesu_port);
    if (err == ESP_OK) err = nvs_set_u8(handle, "cat_console", cfg->cat_console);
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_full", cfg->yaesu_full);
    if (err == ESP_OK) err = nvs_set_u8(handle, "board_log", cfg->board_log);
    if (err == ESP_OK) err = nvs_set_u8(handle, "com_cat", cfg->com_cat);
    if (err == ESP_OK) err = nvs_set_u32(handle, "com_cat_baud", cfg->com_cat_baud);
    if (err == ESP_OK) err = nvs_set_u8(handle, "accweb_on", cfg->acc_web_enabled);
    if (err == ESP_OK) err = nvs_set_u16(handle, "accweb_port", cfg->acc_web_port);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tci_on", cfg->tci_enabled);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tci_ro", cfg->tci_read_only);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tci_tx", cfg->tci_tx);
    if (err == ESP_OK) err = nvs_set_u16(handle, "tci_port", cfg->tci_port);
    if (err == ESP_OK) err = nvs_set_str(handle, "log_udp_ip", cfg->log_udp_ip);
    if (err == ESP_OK) err = nvs_set_u16(handle, "log_udp_port", cfg->log_udp_port);

    if (err == ESP_OK) {
        err = nvs_commit(handle);
        if (err == ESP_OK) {
            ESP_LOGI(TAG, "Configuration committed to NVS");
            memcpy(&s_active_config, cfg, sizeof(s_active_config));
        } else {
            ESP_LOGE(TAG, "Failed to commit NVS: %s", esp_err_to_name(err));
        }
    } else {
        ESP_LOGE(TAG, "Failed to write NVS keys: %s", esp_err_to_name(err));
    }

    nvs_close(handle);
    return err;
}

esp_err_t app_config_erase(void)
{
    nvs_handle_t handle;
    esp_err_t err = nvs_open(NVS_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        err = nvs_erase_all(handle);
        if (err == ESP_OK) {
            nvs_commit(handle);
            ESP_LOGI(TAG, "NVS configuration erased");
            app_config_load(&s_active_config);
        }
        nvs_close(handle);
    }
    return err;
}

esp_err_t app_config_init(void)
{
    esp_err_t err = app_config_load(&s_active_config);
    if (err == ESP_OK) {
        s_initialized = true;
    }
    return err;
}

void app_config_get(app_config_t *cfg)
{
    if (!cfg) return;
    if (!s_initialized) {
        app_config_load(&s_active_config);
        s_initialized = true;
    }
    memcpy(cfg, &s_active_config, sizeof(app_config_t));
}

bool app_config_hostname_is_valid(const char *s)
{
    if (!s) return false;
    size_t len = strlen(s);
    if (len == 0 || len > APP_CONFIG_HOSTNAME_MAX_LEN || s[0] == '-' || s[len - 1] == '-') {
        return false;
    }
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) {
            return false;
        }
    }
    return true;
}

bool app_config_rigctl_enabled(void)
{
    return s_active_config.rigctl_enabled;
}

bool app_config_yaesu_enabled(void)
{
    return s_active_config.yaesu_enabled;
}

bool app_config_yaesu_full(void)
{
    return s_active_config.yaesu_enabled && s_active_config.yaesu_full;
}

bool app_config_cat_console_enabled(void)
{
    return s_active_config.cat_console;
}

bool app_config_tx_enabled(void)
{
    return s_active_config.tx_enabled && strlen(s_active_config.tx_pass) >= APP_CONFIG_MIN_TX_SECRET_LEN;
}

int64_t app_config_tx_heartbeat_us(void)
{
    const unsigned ds = s_active_config.tx_heartbeat_ds;
    return ds >= TX_HEARTBEAT_MIN_DS && ds <= TX_HEARTBEAT_MAX_DS ? (int64_t)ds * 100000 : TX_HEARTBEAT_DEFAULT_DS * 100000LL;
}

bool app_config_is_valid(const app_config_t *cfg)
{
    if (!cfg) return false;
    return (cfg->wifi_ssid[0] != '\0');
}
