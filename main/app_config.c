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
#include "tci_proto.h"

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
    cfg->tci_port = TCI_DEFAULT_PORT;
    cfg->log_udp_port = LOG_UDP_DEFAULT_PORT;
    cfg->acc_web_port = ACC_WEB_DEFAULT_PORT;
    cfg->com_cat_baud = COM_CAT_DEFAULT_BAUD;
    cfg->tx_max_seconds = TX_DEFAULT_SECONDS;
    cfg->swr_max = TX_SWR_DEFAULT;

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
        // The allowed clients: a CIDR list per server. A board set up before reads the one allowed IPv4 of both
        // ("rigctl_ip"). Fail closed if a stored value is unreadable or does not parse; only absent keys allow all.
        char legacy[16] = "";
        size_t legacy_size = sizeof(legacy);
        const esp_err_t legacy_err = nvs_get_str(handle, "rigctl_ip", legacy, &legacy_size);
        bool rigctl_ok = legacy_err == ESP_OK || legacy_err == ESP_ERR_NVS_NOT_FOUND;
        bool yaesu_ok = rigctl_ok;
        size_t acl_size = sizeof(cfg->rigctl_allow);
        esp_err_t acl_err = nvs_get_str(handle, "rigctl_acl", cfg->rigctl_allow, &acl_size);
        if (acl_err == ESP_ERR_NVS_NOT_FOUND) {
            strlcpy(cfg->rigctl_allow, legacy_err == ESP_OK ? legacy : "", sizeof(cfg->rigctl_allow));
        } else {
            rigctl_ok = acl_err == ESP_OK;
        }
        acl_size = sizeof(cfg->yaesu_allow);
        acl_err = nvs_get_str(handle, "yaesu_acl", cfg->yaesu_allow, &acl_size);
        if (acl_err == ESP_ERR_NVS_NOT_FOUND) {
            strlcpy(cfg->yaesu_allow, legacy_err == ESP_OK ? legacy : "", sizeof(cfg->yaesu_allow));
        } else {
            yaesu_ok = acl_err == ESP_OK;
        }
        net_acl_t acl;
        if (!rigctl_ok || !net_acl_parse(cfg->rigctl_allow, &acl)) {
            cfg->rigctl_allow[0] = '\0';
            cfg->rigctl_enabled = false;
        }
        uint8_t ro = 0;
        nvs_get_u8(handle, "rigctl_ro", &ro);
        cfg->rigctl_ro = ro != 0;
        ro = 0;
        nvs_get_u8(handle, "yaesu_ro", &ro);
        cfg->yaesu_ro = ro != 0;
        uint8_t yaesu_enabled = 0;
        nvs_get_u8(handle, "yaesu_enable", &yaesu_enabled);
        cfg->yaesu_enabled = yaesu_enabled != 0;
        if (!yaesu_ok || !net_acl_parse(cfg->yaesu_allow, &acl)) {
            cfg->yaesu_allow[0] = '\0';
            cfg->yaesu_enabled = false;
        }
        uint8_t yaesu_debug = 0;
        nvs_get_u8(handle, "yaesu_trace", &yaesu_debug);
        cfg->yaesu_debug = yaesu_debug != 0;
        nvs_get_u16(handle, "yaesu_port", &cfg->yaesu_port);
        if (!cfg->yaesu_port) cfg->yaesu_port = YAESU_CAT_DEFAULT_PORT;
        uint8_t yaesu_full = 0;      // absent key: off
        nvs_get_u8(handle, "yaesu_full", &yaesu_full);
        cfg->yaesu_full = yaesu_full != 0;
        uint8_t tci_on = 0;          // absent key: off
        nvs_get_u8(handle, "tci_enable", &tci_on);
        cfg->tci_enabled = tci_on != 0;
        ro = 0;
        nvs_get_u8(handle, "tci_ro", &ro);
        cfg->tci_ro = ro != 0;
        uint8_t tci_tx = 0;          // absent key: off
        nvs_get_u8(handle, "tci_tx", &tci_tx);
        cfg->tci_tx = tci_tx != 0;
        nvs_get_u16(handle, "tci_port", &cfg->tci_port);
        if (!cfg->tci_port) cfg->tci_port = TCI_DEFAULT_PORT;
        acl_size = sizeof(cfg->tci_allow);
        acl_err = nvs_get_str(handle, "tci_acl", cfg->tci_allow, &acl_size);
        if (acl_err == ESP_ERR_NVS_NOT_FOUND) cfg->tci_allow[0] = '\0';
        if ((acl_err != ESP_OK && acl_err != ESP_ERR_NVS_NOT_FOUND) || !net_acl_parse(cfg->tci_allow, &acl)) {
            cfg->tci_allow[0] = '\0';
            cfg->tci_enabled = false;   // fail closed
        }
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
    if (err == ESP_OK) err = nvs_set_u8(handle, "rigctl_enable", cfg->rigctl_enabled);
    if (err == ESP_OK) err = nvs_set_u8(handle, "rigctl_trace", cfg->rigctl_debug);
    if (err == ESP_OK) err = nvs_set_u16(handle, "rigctl_port", cfg->rigctl_port);
    if (err == ESP_OK) err = nvs_set_str(handle, "rigctl_acl", cfg->rigctl_allow);
    if (err == ESP_OK) err = nvs_set_str(handle, "yaesu_acl", cfg->yaesu_allow);
    if (err == ESP_OK) err = nvs_set_u8(handle, "rigctl_ro", cfg->rigctl_ro);
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_ro", cfg->yaesu_ro);
    if (err == ESP_OK) {
        const esp_err_t gone = nvs_erase_key(handle, "rigctl_ip");   // replaced by the two lists
        if (gone != ESP_OK && gone != ESP_ERR_NVS_NOT_FOUND) err = gone;
    }
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_enable", cfg->yaesu_enabled);
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_trace", cfg->yaesu_debug);
    if (err == ESP_OK) err = nvs_set_u16(handle, "yaesu_port", cfg->yaesu_port);
    if (err == ESP_OK) err = nvs_set_u8(handle, "cat_console", cfg->cat_console);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tci_enable", cfg->tci_enabled);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tci_ro", cfg->tci_ro);
    if (err == ESP_OK) err = nvs_set_u8(handle, "tci_tx", cfg->tci_tx);
    if (err == ESP_OK) err = nvs_set_u16(handle, "tci_port", cfg->tci_port);
    if (err == ESP_OK) err = nvs_set_str(handle, "tci_acl", cfg->tci_allow);
    if (err == ESP_OK) err = nvs_set_u8(handle, "yaesu_full", cfg->yaesu_full);
    if (err == ESP_OK) err = nvs_set_u8(handle, "board_log", cfg->board_log);
    if (err == ESP_OK) err = nvs_set_u8(handle, "com_cat", cfg->com_cat);
    if (err == ESP_OK) err = nvs_set_u32(handle, "com_cat_baud", cfg->com_cat_baud);
    if (err == ESP_OK) err = nvs_set_u8(handle, "accweb_on", cfg->acc_web_enabled);
    if (err == ESP_OK) err = nvs_set_u16(handle, "accweb_port", cfg->acc_web_port);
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

bool app_config_tci_tx(void)
{
    return s_active_config.tci_enabled && !s_active_config.tci_ro && s_active_config.tci_tx;
}

bool app_config_cat_console_enabled(void)
{
    return s_active_config.cat_console;
}

bool app_config_service(const app_config_t *cfg, app_service_id_t id, net_service_t *out)
{
    memset(out, 0, sizeof(*out));
    const bool rig = id == APP_SERVICE_RIGCTL, tci = id == APP_SERVICE_TCI;
    const bool parsed = net_acl_parse(tci ? cfg->tci_allow : rig ? cfg->rigctl_allow : cfg->yaesu_allow, &out->allow);
    out->enabled = parsed && (tci ? cfg->tci_enabled : rig ? cfg->rigctl_enabled : cfg->yaesu_enabled);
    out->read_only = tci ? cfg->tci_ro : rig ? cfg->rigctl_ro : cfg->yaesu_ro;
    out->port = tci ? cfg->tci_port : rig ? cfg->rigctl_port : cfg->yaesu_port;
    return parsed;
}

bool app_config_tx_enabled(void)
{
    return s_active_config.tx_enabled && strlen(s_active_config.tx_pass) >= APP_CONFIG_MIN_TX_SECRET_LEN;
}

bool app_config_is_valid(const app_config_t *cfg)
{
    if (!cfg) return false;
    return (cfg->wifi_ssid[0] != '\0');
}
