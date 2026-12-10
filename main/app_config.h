/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Saved settings (Wi-Fi, OTA / web credentials, host name) kept in NVS, and the functions to read and
 * change them. The defaults and length limits are defined here.
 */

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "net_acl.h"

#ifdef __cplusplus
extern "C" {
#endif

#define APP_CONFIG_SSID_MAX_LEN     32
#define APP_CONFIG_PASS_MAX_LEN     64
#define APP_CONFIG_OTA_USER_MAX_LEN 32
#define APP_CONFIG_OTA_PASS_MAX_LEN 64
#define APP_CONFIG_WEB_USER_MAX_LEN 32
#define APP_CONFIG_WEB_PASS_MAX_LEN 64
#define APP_CONFIG_HOSTNAME_MAX_LEN 63   /* one DNS label */

/** Host name used while none is stored in NVS (reachable as https://trx-remote.local/) */
#define APP_CONFIG_DEFAULT_HOSTNAME "trx-remote"

/** Shortest accepted OTA password when it is entered on the console (it can replace the firmware) */
#define APP_CONFIG_MIN_SECRET_LEN   12
/** Shortest accepted web password (owner's choice: LAN / VPN only, 5 failures lock the client out for 60 s) */
#define APP_CONFIG_MIN_WEB_SECRET_LEN 6
#define APP_CONFIG_MIN_TX_SECRET_LEN 6
#define RIGCTL_DEFAULT_PORT 4532
#define YAESU_CAT_DEFAULT_PORT 4533
#define COM_CAT_DEFAULT_BAUD 38400  /* the COM port as a Yaesu CAT port (serial menu o) */
#define ACC_WEB_DEFAULT_PORT 8081   /* the ACC Scope page (plain HTTP, no password), when enabled */
#define LOG_UDP_DEFAULT_PORT 2241   /* Log4OM inbound UDP connection (ADIF_MESSAGE) */
#define TX_DEFAULT_SECONDS 120
#define TX_SWR_DEFAULT 30
#define TX_SWR_MIN 15
#define TX_SWR_MAX 30
#define TX_MIN_SECONDS 10
#define TX_MAX_SECONDS 600

/**
 * Application persistent runtime configuration stored in NVS.
 *
 * web_user / web_pass protect the web UI, the audio streams and /cat (HTTP Basic over HTTPS).
 * While web_pass is empty the web UI falls back to the OTA credentials; with both empty it refuses
 * every request.
 */
typedef struct {
    char wifi_ssid[APP_CONFIG_SSID_MAX_LEN + 1];
    char wifi_pass[APP_CONFIG_PASS_MAX_LEN + 1];
    char ota_user[APP_CONFIG_OTA_USER_MAX_LEN + 1];
    char ota_pass[APP_CONFIG_OTA_PASS_MAX_LEN + 1];
    char web_user[APP_CONFIG_WEB_USER_MAX_LEN + 1];
    char web_pass[APP_CONFIG_WEB_PASS_MAX_LEN + 1];
    bool rigctl_enabled;
    bool rigctl_debug;
    uint16_t rigctl_port;
    bool rigctl_ro;          /* NET rigctl read-only: every write (frequency, mode, VFO, split) refused */
    char rigctl_allow[NET_ACL_TEXT_MAX + 1];  /* allowed NET rigctl clients, IPv4 CIDR list, "" = any */
    bool yaesu_enabled;      /* Yaesu CAT over TCP (OmniRig through a virtual COM port) */
    bool yaesu_debug;
    bool yaesu_ro;           /* Yaesu CAT over TCP read-only (the COM port is not affected) */
    char yaesu_allow[NET_ACL_TEXT_MAX + 1];   /* allowed Yaesu CAT clients, IPv4 CIDR list, "" = any */
    bool yaesu_full;         /* Yaesu CAT full access: every command to the radio, TX / PS / EX too (owner, 2026-12-03); off by default */
    uint16_t yaesu_port;
    bool tci_enabled;        /* TCI server (WebSocket), off by default */
    bool tci_tx;             /* TCI transmit (TRX / TUNE / DRIVE / TX audio), serial menu only, off by default (owner, 2026-12-06) */
    bool tci_ro;             /* TCI read-only: every change of the radio refused (audio and reads still served) */
    uint16_t tci_port;
    char tci_allow[NET_ACL_TEXT_MAX + 1];     /* allowed TCI clients, IPv4 CIDR list, "" = any */
    bool tx_enabled;
    bool cat_console;        /* the page's CAT console (typed commands); off by default */
    bool com_cat;            /* the COM (USB-serial) port answers Yaesu CAT after the boot menu; off by default */
    uint32_t com_cat_baud;
    bool board_log;          /* the board's log in the page's BOARD LOG panel (32 KB of PSRAM); off by default */
    bool acc_web_enabled;    /* the ACC Scope page on its own port: plain HTTP, no password, view only; off by default */
    uint16_t acc_web_port;
    char log_udp_ip[16];     /* each logged FT8 QSO is sent here over UDP (Log4OM), "" = off */
    uint16_t log_udp_port;
    unsigned tx_max_seconds;
    unsigned swr_max; // tenths of the SWR ratio
    char tx_pass[APP_CONFIG_PASS_MAX_LEN + 1];
    char hostname[APP_CONFIG_HOSTNAME_MAX_LEN + 1];   /* DHCP / mDNS host name, without ".local" */
} app_config_t;

/**
 * @brief Initialize config manager and load current settings from NVS (or fall back to Kconfig defaults)
 */
esp_err_t app_config_init(void);

/**
 * @brief Load configuration from NVS. If a field is not found in NVS, Kconfig default is used.
 */
esp_err_t app_config_load(app_config_t *cfg);

/**
 * @brief Save configuration to NVS and update in-memory active config.
 */
esp_err_t app_config_save(const app_config_t *cfg);

/**
 * @brief Clear configuration from NVS (reset to defaults).
 */
esp_err_t app_config_erase(void);

/**
 * @brief Get a copy of the current active configuration.
 */
void app_config_get(app_config_t *cfg);

/** Remote PTT requires the serial-menu setting and a configured TX secret. */
bool app_config_tx_enabled(void);
bool app_config_rigctl_enabled(void);
bool app_config_yaesu_enabled(void);
/** Yaesu CAT full access: commands the server does not answer itself go to the radio as they are. */
bool app_config_yaesu_full(void);
/** TCI transmit: the server on, not read-only, and its TX switch on (remote TX is checked by tx.c) */
bool app_config_tci_tx(void);
bool app_config_cat_console_enabled(void);

typedef enum { APP_SERVICE_RIGCTL, APP_SERVICE_YAESU, APP_SERVICE_TCI } app_service_id_t;
/** A CAT server's settings (on, read-only, port, allowed clients). False if its allowed list does not parse:
 *  the service is then reported off (fail closed). */
bool app_config_service(const app_config_t *cfg, app_service_id_t id, net_service_t *out);

/**
 * @brief Check if the configuration has a valid Wi-Fi SSID configured.
 */
bool app_config_is_valid(const app_config_t *cfg);

/**
 * @brief Check that s is a valid host name label: 1..63 chars of a-z, 0-9 and '-', not starting or ending with '-'.
 */
bool app_config_hostname_is_valid(const char *s);

#ifdef __cplusplus
}
#endif
