/* SPDX-License-Identifier: GPL-3.0-only */
#include "log_udp.h"

#include <string.h>
#include <unistd.h>
#include "app_config.h"
#include "esp_log.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"

static const char *TAG = "log_udp";

void log_udp_send(const char *record)
{
    app_config_t cfg;
    app_config_get(&cfg);
    if (!cfg.log_udp_ip[0]) return;
    struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(cfg.log_udp_port)};
    if (inet_pton(AF_INET, cfg.log_udp_ip, &to.sin_addr) != 1) return;
    // One short-lived socket per QSO: no socket stays open between QSOs (lwIP sockets are few)
    const int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (sock < 0) {
        ESP_LOGW(TAG, "no socket for the Log4OM UDP send");
        return;
    }
    const size_t len = strlen(record);
    if (sendto(sock, record, len, 0, (const struct sockaddr *)&to, sizeof(to)) != (ssize_t)len) {
        ESP_LOGW(TAG, "QSO not sent to %s:%u", cfg.log_udp_ip, cfg.log_udp_port);
    } else {
        ESP_LOGI(TAG, "QSO sent to %s:%u", cfg.log_udp_ip, cfg.log_udp_port);
    }
    close(sock);
}
