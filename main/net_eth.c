/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Optional wired network through a W5500 SPI Ethernet chip (espressif/w5500). Ethernet is preferred when its link
 * is up and it has an address (higher route priority than Wi-Fi); Wi-Fi stays connected as the fallback, so a
 * pulled cable only moves the traffic back to Wi-Fi.
 */

#include "sdkconfig.h"
#include "net_eth.h"

#if CONFIG_NET_ETH_W5500

#include <stdatomic.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_check.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_eth.h"
#include "esp_mac.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#if !__has_include("esp_eth_mac_w5500.h")
#error "CONFIG_NET_ETH_W5500 needs the W5500 driver: add 'espressif/w5500: ^1.0.0' to main/idf_component.yml"
#endif
#include "esp_eth_mac_w5500.h"
#include "esp_eth_phy_w5500.h"
#include "app_config.h"

#define ETH_SPI_HOST      SPI3_HOST   // SPI2 belongs to the FTDX10 ACC scope
#define ETH_ROUTE_PRIO    150         // above Wi-Fi (100): Ethernet carries the traffic while it is up

static const char *TAG = "net_eth";
static atomic_bool s_up;

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == ETH_EVENT && id == ETHERNET_EVENT_CONNECTED) {
        ESP_LOGI(TAG, "Ethernet link up");
    } else if (base == ETH_EVENT && id == ETHERNET_EVENT_DISCONNECTED) {
        atomic_store(&s_up, false);
        ESP_LOGW(TAG, "Ethernet link down: traffic over Wi-Fi");
    } else if (base == IP_EVENT && id == IP_EVENT_ETH_GOT_IP) {
        const ip_event_got_ip_t *event = (const ip_event_got_ip_t *)data;
        atomic_store(&s_up, true);
        ESP_LOGI(TAG, "Ethernet IP: " IPSTR " (preferred over Wi-Fi)", IP2STR(&event->ip_info.ip));
    } else if (base == IP_EVENT && id == IP_EVENT_ETH_LOST_IP) {
        atomic_store(&s_up, false);
        ESP_LOGW(TAG, "Ethernet lost its address: traffic over Wi-Fi");
    }
}

esp_err_t net_eth_start(void)
{
    // Install the GPIO ISR service once (the W5500 interrupt); already installed is fine.
    esp_err_t err = gpio_install_isr_service(0);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) return err;

    const spi_bus_config_t bus = {
        .sclk_io_num = CONFIG_NET_ETH_SPI_SCLK_GPIO,
        .mosi_io_num = CONFIG_NET_ETH_SPI_MOSI_GPIO,
        .miso_io_num = CONFIG_NET_ETH_SPI_MISO_GPIO,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
    };
    ESP_RETURN_ON_ERROR(spi_bus_initialize(ETH_SPI_HOST, &bus, SPI_DMA_CH_AUTO), TAG, "SPI bus");

    spi_device_interface_config_t dev = {
        .mode = 0,
        .clock_speed_hz = CONFIG_NET_ETH_SPI_MHZ * 1000 * 1000,
        .queue_size = 20,
        .spics_io_num = CONFIG_NET_ETH_SPI_CS_GPIO,
    };
    eth_w5500_config_t w5500 = ETH_W5500_DEFAULT_CONFIG(ETH_SPI_HOST, &dev);
    w5500.int_gpio_num = CONFIG_NET_ETH_INT_GPIO;
    if (w5500.int_gpio_num < 0) w5500.poll_period_ms = 10;

    eth_mac_config_t mac_cfg = ETH_MAC_DEFAULT_CONFIG();
    eth_phy_config_t phy_cfg = ETH_PHY_DEFAULT_CONFIG();
    phy_cfg.reset_gpio_num = CONFIG_NET_ETH_RST_GPIO;
    esp_eth_mac_t *mac = esp_eth_mac_new_w5500(&w5500, &mac_cfg);
    esp_eth_phy_t *phy = esp_eth_phy_new_w5500(&phy_cfg);
    ESP_RETURN_ON_FALSE(mac && phy, ESP_FAIL, TAG, "W5500 driver");

    esp_eth_config_t eth_cfg = ETH_DEFAULT_CONFIG(mac, phy);
    esp_eth_handle_t eth = NULL;
    ESP_RETURN_ON_ERROR(esp_eth_driver_install(&eth_cfg, &eth), TAG, "W5500 not found (check the pins)");
    // The W5500 has no MAC address of its own: use the one the chip reserves for Ethernet.
    uint8_t mac_addr[6];
    ESP_RETURN_ON_ERROR(esp_read_mac(mac_addr, ESP_MAC_ETH), TAG, "MAC");
    ESP_RETURN_ON_ERROR(esp_eth_ioctl(eth, ETH_CMD_S_MAC_ADDR, mac_addr), TAG, "set MAC");

    esp_netif_inherent_config_t base = ESP_NETIF_INHERENT_DEFAULT_ETH();
    base.route_prio = ETH_ROUTE_PRIO;
    const esp_netif_config_t netif_cfg = {.base = &base, .stack = ESP_NETIF_NETSTACK_DEFAULT_ETH};
    esp_netif_t *netif = esp_netif_new(&netif_cfg);
    ESP_RETURN_ON_FALSE(netif, ESP_ERR_NO_MEM, TAG, "netif");
    app_config_t cfg;
    app_config_get(&cfg);
    esp_netif_set_hostname(netif, cfg.hostname);
    ESP_RETURN_ON_ERROR(esp_netif_attach(netif, esp_eth_new_netif_glue(eth)), TAG, "attach");

    ESP_RETURN_ON_ERROR(esp_event_handler_register(ETH_EVENT, ESP_EVENT_ANY_ID, on_event, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, on_event, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_ETH_LOST_IP, on_event, NULL), TAG, "events");
    ESP_RETURN_ON_ERROR(esp_eth_start(eth), TAG, "start");
    ESP_LOGI(TAG, "W5500 Ethernet started (SCLK %d, MOSI %d, MISO %d, CS %d, INT %d, RST %d)",
             CONFIG_NET_ETH_SPI_SCLK_GPIO, CONFIG_NET_ETH_SPI_MOSI_GPIO, CONFIG_NET_ETH_SPI_MISO_GPIO,
             CONFIG_NET_ETH_SPI_CS_GPIO, CONFIG_NET_ETH_INT_GPIO, CONFIG_NET_ETH_RST_GPIO);
    return ESP_OK;
}

bool net_eth_up(void)
{
    return atomic_load(&s_up);
}

bool net_eth_wait_up(unsigned timeout_ms)
{
    for (unsigned t = 0; !atomic_load(&s_up) && t < timeout_ms; t += 100) {
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    return atomic_load(&s_up);
}

#else

esp_err_t net_eth_start(void)
{
    return ESP_ERR_NOT_SUPPORTED;
}

bool net_eth_up(void)
{
    return false;
}

bool net_eth_wait_up(unsigned timeout_ms)
{
    (void)timeout_ms;
    return false;
}

#endif
