/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Entry point (app_main). Starts everything in order: NVS and saved settings, the serial setup menu
 * (3 s window at boot), USB audio, CAT, Wi-Fi, the HTTPS server, and finally mDNS (https://<host name>.local/).
 */

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "app_config.h"
#include "build_info.h"
#include "acc_scope.h"
#include "acc_web.h"
#include "board_log.h"
#include "cat.h"
#include "tx.h"
#include "cw_key.h"
#include "ft8_tx.h"
#include "console_menu.h"
#include "user_store.h"
#include "mdns.h"
#include "nvs_flash.h"
#include "ota.h"
#include "qso_log.h"
#include "usb_audio.h"
#include "web_server.h"
#include "rigctld.h"
#include "yaesu_catd.h"
#include "wavelog.h"
#include "tci.h"
#include "wifi_sta.h"
#include "net_eth.h"

static const char *TAG = "main";

void app_main(void)
{
    // Ensure stdout is unbuffered so messages appear immediately
    setvbuf(stdout, NULL, _IONBF, 0);
    printf("\r\n\r\n========================================\r\n");
    printf("   " NETWORK_REMOTE_NAME " app_main started!   \r\n");
    printf("========================================\r\n\r\n");
    fflush(stdout);

    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);
    ESP_ERROR_CHECK(app_config_init());
    ESP_ERROR_CHECK(user_store_init());

    // Check UART console for interactive menu or unconfigured Wi-Fi (3s timeout)
    if (!console_menu_check_and_run(3)) {
        ESP_LOGE(TAG, "Wi-Fi is not configured. Halting boot.");
        return;
    }

    board_log_init();   // the log in the page's BOARD LOG panel, when enabled (not fatal)
    ESP_ERROR_CHECK(tx_init());
    ESP_ERROR_CHECK(cw_key_init());
    ESP_ERROR_CHECK(usb_audio_init());
    ESP_ERROR_CHECK(cat_init());   // after usb_audio_init(): that installs the USB Host Library
    ESP_ERROR_CHECK(acc_scope_init());   // waits for CAT to identify an FTDX10 before touching any pin

    const esp_err_t wifi_err = wifi_sta_connect();
    // The optional W5500 Ethernet (menuconfig): preferred while its cable is in, Wi-Fi as the fallback.
    const esp_err_t eth_err = net_eth_start();
    if (eth_err != ESP_OK && eth_err != ESP_ERR_NOT_SUPPORTED) {
        ESP_LOGW(TAG, "Ethernet not started: %s; continuing on Wi-Fi", esp_err_to_name(eth_err));
    }
    if (wifi_err != ESP_OK && !(eth_err == ESP_OK && net_eth_wait_up(15000))) {
        ESP_LOGE(TAG, "Wi-Fi connection failed. Please check Wi-Fi credentials in serial menu.");
        return;
    }
    ESP_ERROR_CHECK(ft8_tx_init());
    ft8_tx_start_clock();
    qso_log_init();   // not fatal: without the storage partition only the QSO log is off
    ESP_ERROR_CHECK(web_server_start());
    // Reserve the web ports first, even if NET rigctl was configured to use one.
    rigctld_start();
    yaesu_catd_start();
    acc_web_start();   // the ACC Scope page, when enabled in the serial menu (not fatal)
    if (wavelog_start() != ESP_OK) ESP_LOGW(TAG, "Wavelog client not started");   // not fatal
    if (tci_start() != ESP_OK) ESP_LOGW(TAG, "TCI server not started");           // not fatal
    ota_confirm_running();   // reached only when Wi-Fi and the web server came up

    // Advertise https://<hostname>.local/ on the LAN (default: trx-remote.local)
    app_config_t cfg;
    app_config_get(&cfg);
    ESP_ERROR_CHECK(mdns_init());
    ESP_ERROR_CHECK(mdns_hostname_set(cfg.hostname));
    ESP_ERROR_CHECK(mdns_instance_name_set(NETWORK_REMOTE_NAME));
    ESP_ERROR_CHECK(mdns_service_add(NULL, "_https", "_tcp", 443, NULL, 0));
    ESP_LOGI(TAG, "Open https://%s.local/", cfg.hostname);

    // The lowest free internal RAM (/status int_min, the board log) counts from here, not from power-on. It is the
    // sum of each internal heap's own low, and the 32 KB pool kept internal for DMA (SPIRAM_MALLOC_RESERVE_INTERNAL)
    // reads 0 from its creation although nothing has used it: int_min was 32 KB too low. The boot's own lows
    // (Wi-Fi start-up) say nothing about streaming, which is what int_min is watched for.
    heap_caps_monitor_local_minimum_free_size_start();
}
