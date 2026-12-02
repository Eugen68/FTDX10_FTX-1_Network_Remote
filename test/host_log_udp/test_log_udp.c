/* SPDX-License-Identifier: GPL-3.0-only */
// Host test: a logged QSO goes to the PC set in the serial menu as one UDP datagram holding its ADIF record,
// and nothing is sent while no IP is set.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <unistd.h>
#include "app_config.h"
#include "log_udp.h"

static app_config_t config;
void app_config_get(app_config_t *cfg) { *cfg = config; }

static int listener(uint16_t *port)
{
    const int s = socket(AF_INET, SOCK_DGRAM, 0);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    assert(s >= 0 && bind(s, (struct sockaddr *)&a, sizeof(a)) == 0);
    socklen_t n = sizeof(a);
    assert(getsockname(s, (struct sockaddr *)&a, &n) == 0);
    *port = ntohs(a.sin_port);
    struct timeval tv = {.tv_usec = 200000};
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    return s;
}

int main(void)
{
    uint16_t port;
    const int s = listener(&port);
    const char *record = "<CALL:5>EY7BP <GRIDSQUARE:4>MN50 <MODE:3>FT8 <EOR>\n";
    char got[512];
    // Off: nothing arrives
    config.log_udp_port = port;
    log_udp_send(record);
    assert(recv(s, got, sizeof(got), 0) < 0);
    // On: exactly the record
    strcpy(config.log_udp_ip, "127.0.0.1");
    log_udp_send(record);
    const ssize_t n = recv(s, got, sizeof(got), 0);
    assert(n == (ssize_t)strlen(record) && memcmp(got, record, (size_t)n) == 0);
    close(s);
    puts("host_log_udp: all tests passed");
    return 0;
}
