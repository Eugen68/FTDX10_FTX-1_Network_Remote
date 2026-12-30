/* SPDX-License-Identifier: GPL-3.0-only */
#include "yaesu_catd.h"
#include "conn_list.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/inet.h"
#include "lwip/sockets.h"
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#include "app_config.h"
#include "cat.h"

#define MAX_CLIENTS        2
#define INPUT_SIZE         128
#define OUTPUT_SIZE        512
#define SEND_TIMEOUT_US    1000000LL
#define FREQ_FLUSH_US      100000LL   // send at most one frequency change per VFO every 100 ms
#define FREQ_HOLD_US       1500000LL  // report a requested frequency until the radio confirms it
#define POLL_US            50000LL    // auto information and pending frequency checks
#define PASS_TIMEOUT_US    2000000LL  // full access: a command the radio has not taken in this time fails

static const char *TAG = "yaesu_catd";
static atomic_bool s_enabled, s_listening, s_debug;
static atomic_uint s_port, s_clients, s_commands, s_rejected, s_writes;
static atomic_uint s_opened, s_closed, s_accept_errors, s_send_errors;
static portMUX_TYPE s_reject_lock = portMUX_INITIALIZER_UNLOCKED;
static char s_last_rejected[YAESU_CAT_CMD_MAX + 1];

typedef struct {
    int fd;
    char input[INPUT_SIZE];
    size_t input_len;
    char output[OUTPUT_SIZE];
    size_t output_len, output_sent;
    int64_t send_deadline;
    bool discarding;
    yaesu_session_t session;
    cat_state_t reported;   // last state pushed with auto information
    char ip[INET_ADDRSTRLEN];
    uint32_t conn;      // its entry in the page's Clients list
    bool serial;            // the COM port (serial menu o), not a TCP client: never closed
    unsigned pass_ticket;   // full access: a command at the radio; this client's next commands wait for it
    int64_t pass_deadline;
    char pass_cmd[YAESU_CAT_CMD_MAX + 2];
} client_t;

/* Full access lets a network program key the radio. The board still sends TX0 after the TX limit of the serial
 * menu and when that program disconnects, as it does for its own transmissions. */
static struct {
    bool keyed;
    int fd;                 // the client that keyed
    int64_t keyed_at;
} s_net_tx = {.fd = -1};

static void net_tx_off(const char *why)
{
    if (!s_net_tx.keyed) return;
    unsigned ticket;
    const esp_err_t err = cat_passthrough("TX0;", &ticket);
    ESP_LOGW(TAG, "Network transmission ended by the board (%s): TX0 %s", why, err == ESP_OK ? "sent" : esp_err_to_name(err));
    if (err == ESP_OK || err == ESP_ERR_NOT_SUPPORTED) s_net_tx = (typeof(s_net_tx)){.fd = -1};
}

/* Frequency writes are coalesced: a program that follows a tuning knob sends many. */
typedef struct {
    bool pending;
    uint32_t hz;
    int64_t requested_at;
    int64_t sent_at;
    uint32_t held_hz;
    int64_t held_until;
} freq_slot_t;

static freq_slot_t s_freq[2];

yaesu_catd_stats_t yaesu_catd_stats(void)
{
    yaesu_catd_stats_t stats = {
        .enabled = atomic_load(&s_enabled), .listening = atomic_load(&s_listening),
        .debug = atomic_load(&s_debug), .port = atomic_load(&s_port),
        .clients = atomic_load(&s_clients), .commands = atomic_load(&s_commands),
        .writes = atomic_load(&s_writes), .opened = atomic_load(&s_opened),
        .closed = atomic_load(&s_closed), .accept_errors = atomic_load(&s_accept_errors),
        .send_errors = atomic_load(&s_send_errors),
    };
    taskENTER_CRITICAL(&s_reject_lock);
    stats.rejected = atomic_load(&s_rejected);
    memcpy(stats.last_rejected, s_last_rejected, sizeof(stats.last_rejected));
    taskEXIT_CRITICAL(&s_reject_lock);
    return stats;
}

/* The radio state as the network client should see it: requested frequencies first. */
static void current_state(cat_state_t *cat)
{
    cat_get_state(cat);
    const int64_t now = esp_timer_get_time();
    for (unsigned sub = 0; sub < 2; ++sub) {
        freq_slot_t *f = &s_freq[sub];
        uint32_t *hz = sub ? &cat->freq_sub : &cat->freq_main;
        if (f->pending) {
            *hz = f->hz;
        } else if (f->held_until > now && *hz != f->held_hz) {
            *hz = f->held_hz;
        } else {
            f->held_until = 0;
        }
    }
    // Full access: a radio this server keyed with TX1 / TX2 answers TX1, as it does to a CAT keying. Hamlib (WS
    // Suite) reads TX2 as "not yet keyed by CAT" and sent TX1 again for half a minute, without showing PTT on.
    if (s_net_tx.keyed && (cat->tx || cat->tx_radio)) cat->tx_cat = true;
}

static void flush_frequencies(void)
{
    const int64_t now = esp_timer_get_time();
    for (unsigned sub = 0; sub < 2; ++sub) {
        freq_slot_t *f = &s_freq[sub];
        if (!f->pending || now - f->sent_at < FREQ_FLUSH_US) continue;
        const esp_err_t err = cat_set_freq(sub, f->hz);
        if (err != ESP_OK && err != ESP_ERR_TIMEOUT) {
            ESP_LOGW(TAG, "Frequency %lu Hz not applied: %s", (unsigned long)f->hz, esp_err_to_name(err));
        }
        if (err == ESP_ERR_TIMEOUT) continue;   // the CAT queue is full: retry with the latest value
        f->pending = false;
        f->sent_at = now;
        f->held_hz = f->hz;
        f->held_until = err == ESP_OK ? now + FREQ_HOLD_US : 0;
    }
}

static bool apply(const yaesu_set_t *set, void *context)
{
    (void)context;
    esp_err_t err = ESP_OK;
    switch (set->action) {
    case YAESU_SET_FREQ: {
        freq_slot_t *f = &s_freq[set->sub];
        if (!f->pending) f->requested_at = esp_timer_get_time();
        f->pending = true;
        f->hz = set->value;
        flush_frequencies();
        return true;
    }
    case YAESU_SET_MODE: err = cat_set_mode_char(set->sub, (char)set->value); break;
    case YAESU_SELECT_VFO: err = cat_rigctl_select_vfo(set->sub, 0); break;
    case YAESU_SET_TX_VFO: {
        cat_state_t cat;
        cat_get_state(&cat);
        err = cat_rigctl_set_split(cat.rx_vfo_sub, set->sub, false, 0);
        break;
    }
    case YAESU_SWAP_VFO: err = cat_swap_vfo(); break;
    case YAESU_COPY_A_TO_B: err = cat_copy_main_to_sub(); break;
    case YAESU_COPY_B_TO_A: err = cat_copy_sub_to_main(); break;
    }
    return err == ESP_OK;
}

static void printable(char *out, const char *in, size_t length)
{
    for (size_t i = 0; i < length; ++i) {
        const unsigned char ch = (unsigned char)in[i];
        out[i] = ch >= 0x20 && ch <= 0x7e ? (char)ch : '.';
    }
    out[length] = '\0';
}

static void queue_output(client_t *client, const char *data, size_t length)
{
    if (!length) return;
    if (client->output_len + length > sizeof(client->output)) {
        // A client that does not read its replies is closed by the send timeout.
        return;
    }
    memcpy(client->output + client->output_len, data, length);
    client->output_len += length;
    if (!client->send_deadline) client->send_deadline = esp_timer_get_time() + SEND_TIMEOUT_US;
}

static void handle_command(client_t *client, const char *cmd)
{
    cat_state_t cat;
    current_state(&cat);
    char reply[YAESU_CAT_REPLY_MAX];
    // Full access: transmit writes (TX0 / TX1 / TX2) always go to the radio. The server alone accepts TX0 without
    // effect, so a program that keyed the radio with TX1 could not unkey it.
    const bool tx_write = (cmd[0] == 'T' || cmd[0] == 't') && (cmd[1] == 'X' || cmd[1] == 'x') && cmd[2] && !cmd[3];
    const yaesu_reply_t r = tx_write && app_config_yaesu_full()
        ? (yaesu_reply_t){.rejected = true, .write = true}
        : yaesu_cat_command(cmd, &cat, &client->session, apply, client, reply);
    atomic_fetch_add(&s_commands, 1);
    if (r.rejected && cat.connected && !app_config_yaesu_full()) {
        // Without full access, only the reads cat_net_read() allows go to the radio (KS;, KM1; to KM5;)
        char rd[YAESU_CAT_CMD_MAX + 2];
        yaesu_cat_radio_form(cmd, rd, sizeof(rd));
        unsigned ticket;
        if (cat_net_read(rd) && cat_net_read_send(rd, &ticket) == ESP_OK) {
            client->pass_ticket = ticket;
            client->pass_deadline = esp_timer_get_time() + PASS_TIMEOUT_US;
            strlcpy(client->pass_cmd, rd, sizeof(client->pass_cmd));
            return;
        }
    }
    if (r.rejected && cat.connected && app_config_yaesu_full()) {
        // Full access: what the server does not answer itself goes to the radio as it is
        char full[YAESU_CAT_CMD_MAX + 2];
        yaesu_cat_radio_form(cmd, full, sizeof(full));
        unsigned ticket;
        const esp_err_t err = cat_passthrough(full, &ticket);
        if (r.write) atomic_fetch_add(&s_writes, 1);
        if (err == ESP_OK) {
            client->pass_ticket = ticket;
            client->pass_deadline = esp_timer_get_time() + PASS_TIMEOUT_US;
            strlcpy(client->pass_cmd, full, sizeof(client->pass_cmd));
            return;
        }
        ESP_LOGI(TAG, "%s full access: %s not sent (%s)", client->ip, full, esp_err_to_name(err));
    }
    if (r.write) atomic_fetch_add(&s_writes, 1);
    if (r.rejected) {
        taskENTER_CRITICAL(&s_reject_lock);
        atomic_fetch_add(&s_rejected, 1);
        strlcpy(s_last_rejected, cmd, sizeof(s_last_rejected));
        taskEXIT_CRITICAL(&s_reject_lock);
    }
    if (r.rejected || atomic_load(&s_debug)) {
        ESP_LOGI(TAG, "%s %s [%s;] -> [%s]", client->ip, r.rejected ? "rejected" : "command", cmd,
                 r.length ? reply : "");
    }
    queue_output(client, reply, r.length);
    // Auto information starts from the state this client has just been told.
    if (!strncmp(cmd, "AI", 2) || !strncmp(cmd, "ai", 2)) current_state(&client->reported);
}

static void process_input(client_t *client)
{
    if (client->pass_ticket) return;   // full access: waiting for the radio's answer to the previous command
    size_t start = 0;
    for (size_t i = 0; i < client->input_len; ++i) {
        const char ch = client->input[i];
        if (ch != ';') continue;
        // Line breaks or spaces typed in a terminal are ignored, as is anything non-printable; spaces in a keyer
        // memory's text are kept (yaesu_cat_extract)
        char cmd[YAESU_CAT_CMD_MAX + 1];
        const size_t n = yaesu_cat_extract(client->input + start, i - start, cmd);
        start = i + 1;
        if (client->discarding) {
            client->discarding = false;
            continue;
        }
        if (n == 0) continue;
        if (n > YAESU_CAT_CMD_MAX) {
            queue_output(client, "?;", 2);
            continue;
        }
        cmd[n] = '\0';
        handle_command(client, cmd);
        if (client->pass_ticket) break;   // the next commands wait for the radio's answer
    }
    client->input_len -= start;
    memmove(client->input, client->input + start, client->input_len);
    if (client->input_len == sizeof(client->input)) {
        // No ';' in a full buffer: drop it and the rest of that command.
        char shown[33];
        printable(shown, client->input, 32);
        ESP_LOGW(TAG, "%s command too long, dropped: %s...", client->ip, shown);
        client->input_len = 0;
        client->discarding = true;
    }
}

/* Full access: the radio's answer to the command it was sent, then this client's next commands */
static void finish_passthrough(client_t *client)
{
    char reply[CAT_PASS_REPLY_MAX];
    const int state = cat_passthrough_result(client->pass_ticket, reply, sizeof(reply));
    const bool expired = esp_timer_get_time() >= client->pass_deadline;
    if (state == 0 && !expired) return;
    const char *cmd = client->pass_cmd;
    if (state == 1) {
        queue_output(client, reply, strlen(reply));
        // Its own transmissions: TX0 after the TX limit and when this client goes
        if (!strcmp(cmd, "TX1;") || !strcmp(cmd, "TX2;")) {
            if (!s_net_tx.keyed) s_net_tx.keyed_at = esp_timer_get_time();
            s_net_tx.keyed = true;
            s_net_tx.fd = client->fd;
        } else if (!strcmp(cmd, "TX0;")) {
            s_net_tx = (typeof(s_net_tx)){.fd = -1};
        }
    } else {
        queue_output(client, "?;", 2);
    }
    if (state != 1 || strcmp(reply, "?;") == 0) {
        atomic_fetch_add(&s_rejected, 1);
        taskENTER_CRITICAL(&s_reject_lock);
        strlcpy(s_last_rejected, cmd, sizeof(s_last_rejected));
        taskEXIT_CRITICAL(&s_reject_lock);
    }
    if (atomic_load(&s_debug) || state != 1) {
        ESP_LOGI(TAG, "%s full access [%s] -> [%s]", client->ip, cmd, state == 1 ? reply : expired ? "timeout" : "not sent");
    }
    client->pass_ticket = 0;
    process_input(client);
}

static void watch_net_tx(void)
{
    if (!s_net_tx.keyed) return;
    app_config_t cfg;
    app_config_get(&cfg);
    if (esp_timer_get_time() - s_net_tx.keyed_at >= (int64_t)cfg.tx_max_seconds * 1000000) net_tx_off("TX time limit");
}

static void push_changes(client_t *client)
{
    if (!client->session.ai) return;
    cat_state_t now;
    current_state(&now);
    char changes[96];
    const size_t n = yaesu_cat_changes(&client->reported, &now, changes, sizeof(changes));
    client->reported = now;
    queue_output(client, changes, n);
}

static void close_client(client_t *client, bool discard)
{
    if (client->serial) {
        // The COM port stays open: only what was pending is dropped (a program closed it, or stopped reading)
        if (s_net_tx.keyed && s_net_tx.fd == client->fd) net_tx_off("the COM port's program stopped reading");
        client->input_len = client->output_len = client->output_sent = 0;
        client->send_deadline = 0;
        client->pass_ticket = 0;
        return;
    }
    if (s_net_tx.keyed && s_net_tx.fd == client->fd) net_tx_off("the program that keyed it disconnected");
    conn_list_remove(client->conn);   // before close: a disconnect from the page never reaches a reused socket
    if (discard) {
        const struct linger reset = {.l_onoff = 1, .l_linger = 0};
        setsockopt(client->fd, SOL_SOCKET, SO_LINGER, &reset, sizeof(reset));
    }
    close(client->fd);
    *client = (client_t){.fd = -1};
    atomic_fetch_sub(&s_clients, 1);
    atomic_fetch_add(&s_closed, 1);
}

static bool socket_retry(void)
{
    return errno == EWOULDBLOCK || errno == EAGAIN || errno == EINTR;
}

static bool configure_client(int fd)
{
    const int one = 1;
    const int keep_idle = 15, keep_interval = 5, keep_count = 3;
    return fcntl(fd, F_SETFL, O_NONBLOCK) == 0 &&
           setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) == 0 &&
           setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &keep_idle, sizeof(keep_idle)) == 0 &&
           setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &keep_interval, sizeof(keep_interval)) == 0 &&
           setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &keep_count, sizeof(keep_count)) == 0 &&
           setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one)) == 0;
}

static void accept_client(int listener, client_t clients[MAX_CLIENTS], bool restricted, uint32_t allowed)
{
    struct sockaddr_in peer;
    socklen_t len = sizeof(peer);
    const int fd = accept(listener, (struct sockaddr *)&peer, &len);
    if (fd < 0) {
        if (!socket_retry()) atomic_fetch_add(&s_accept_errors, 1);
        return;
    }
    if ((!restricted || peer.sin_addr.s_addr == allowed) && fd < FD_SETSIZE) {
        for (unsigned i = 0; i < MAX_CLIENTS; ++i) {
            if (clients[i].fd >= 0) continue;
            if (!configure_client(fd)) {
                atomic_fetch_add(&s_accept_errors, 1);
                break;
            }
            clients[i] = (client_t){.fd = fd};
            inet_ntop(AF_INET, &peer.sin_addr, clients[i].ip, sizeof(clients[i].ip));
            clients[i].conn = conn_list_add(CONN_YAESU, fd);
            current_state(&clients[i].reported);
            atomic_fetch_add(&s_clients, 1);
            atomic_fetch_add(&s_opened, 1);
            ESP_LOGI(TAG, "Client %s connected", clients[i].ip);
            return;
        }
    }
    const struct linger reset = {.l_onoff = 1, .l_linger = 0};
    setsockopt(fd, SOL_SOCKET, SO_LINGER, &reset, sizeof(reset));
    close(fd);
}

static void send_output(client_t *client)
{
    const ssize_t n = client->serial
        ? write(client->fd, client->output + client->output_sent, client->output_len - client->output_sent)
        : send(client->fd, client->output + client->output_sent, client->output_len - client->output_sent, MSG_DONTWAIT);
    if (n > 0) {
        client->output_sent += (size_t)n;
        if (client->output_sent == client->output_len) {
            client->output_len = client->output_sent = 0;
            client->send_deadline = 0;
        } else {
            client->send_deadline = esp_timer_get_time() + SEND_TIMEOUT_US;   // progress: more time
        }
    } else if (!n || !socket_retry()) {
        atomic_fetch_add(&s_send_errors, 1);
        close_client(client, true);
    }
}

static void serve(int listener, bool restricted, uint32_t allowed, int com_fd)
{
    // TCP clients, and the COM port in the last slot (serial menu o). Not on the task stack: the array is ~3.5 KB
    // and with the set-frequency path (apply, cat_set_freq, logging) it overflowed the 6 KB stack and restarted the
    // board. PSRAM, as only this task touches it.
    client_t *clients = heap_caps_calloc(MAX_CLIENTS + 1, sizeof(client_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!clients) clients = calloc(MAX_CLIENTS + 1, sizeof(client_t));
    if (!clients) {
        ESP_LOGE(TAG, "No memory for the clients");
        return;
    }
    for (unsigned i = 0; i < MAX_CLIENTS; ++i) clients[i].fd = -1;
    clients[MAX_CLIENTS] = (client_t){.fd = com_fd, .serial = true, .ip = "COM"};
    if (com_fd >= 0) current_state(&clients[MAX_CLIENTS].reported);
    UBaseType_t stack_low = UINT32_MAX;
    while (true) {
        flush_frequencies();
        watch_net_tx();
        int max_fd = listener;
        fd_set reads, writes;
        FD_ZERO(&reads);
        FD_ZERO(&writes);
        if (listener >= 0) FD_SET(listener, &reads);
        const int64_t now = esp_timer_get_time();
        for (unsigned i = 0; i <= MAX_CLIENTS; ++i) {
            client_t *c = &clients[i];
            if (c->fd < 0) continue;
            if (c->pass_ticket) finish_passthrough(c);
            push_changes(c);
            if (c->output_len > c->output_sent) {
                if (now >= c->send_deadline) {
                    // Try once first: this task may itself have stalled (a flash write stops both cores),
                    // which is no reason to drop a client that reads its replies
                    send_output(c);
                    if (c->fd < 0) continue;
                }
                if (c->output_len > c->output_sent && now >= c->send_deadline) {
                    atomic_fetch_add(&s_send_errors, 1);
                    ESP_LOGI(TAG, "%s did not read its replies, closing", c->ip);
                    close_client(c, true);
                    continue;
                }
                if (c->output_len > c->output_sent) FD_SET(c->fd, &writes);
            }
            // A full input buffer (commands waiting behind a full-access command) is not read: recv() with no
            // room returns 0, which looked like the client hanging up and closed a client that only sent fast.
            // TCP holds the rest until finish_passthrough() has made room.
            if (c->input_len < sizeof(c->input)) FD_SET(c->fd, &reads);
            if (c->fd > max_fd) max_fd = c->fd;
        }
        struct timeval timeout = {.tv_sec = 0, .tv_usec = POLL_US};
        const int ready = select(max_fd + 1, &reads, &writes, NULL, &timeout);
        if (ready < 0 && !socket_retry()) break;
        if (ready > 0) {
            for (unsigned i = 0; i <= MAX_CLIENTS; ++i) {
                client_t *c = &clients[i];
                if (c->fd < 0) continue;
                if (FD_ISSET(c->fd, &reads)) {
                    const size_t room = sizeof(c->input) - c->input_len;
                    const ssize_t n = c->serial ? read(c->fd, c->input + c->input_len, room)
                                                : recv(c->fd, c->input + c->input_len, room, MSG_DONTWAIT);
                    if (n > 0) {
                        c->input_len += (size_t)n;
                        process_input(c);
                        // The answer goes out now, not after the next select()
                        if (c->fd >= 0 && c->output_len > c->output_sent) send_output(c);
                        if (c->fd < 0) continue;
                    } else if (c->serial) {
                        // Nothing to read yet on the COM port
                    } else if (!n || !socket_retry()) {
                        ESP_LOGI(TAG, "Client %s disconnected", c->ip);
                        close_client(c, n < 0);
                        continue;
                    }
                }
                if (c->fd >= 0 && FD_ISSET(c->fd, &writes)) send_output(c);
            }
            if (listener >= 0 && FD_ISSET(listener, &reads)) accept_client(listener, clients, restricted, allowed);
        }
        // Report a new stack low under 1 KB free, so a shrinking margin shows in the BOARD LOG before it overflows
        const UBaseType_t free_now = uxTaskGetStackHighWaterMark(NULL);
        if (free_now < stack_low) {
            stack_low = free_now;
            if (free_now < 1024) ESP_LOGW(TAG, "Task stack: %u bytes left", (unsigned)free_now);
        }
        // A continuously readable socket must still leave time for idle and other work.
        vTaskDelay(1);
    }
    for (unsigned i = 0; i < MAX_CLIENTS; ++i) {
        if (clients[i].fd >= 0) close_client(&clients[i], true);
    }
    free(clients);
}

/* The COM port (UART0, the USB-serial socket) as a Yaesu CAT port: after the boot menu, at the chosen baud rate,
 * through the UART driver so that select() sees it next to the TCP sockets. -1 if it cannot be opened. */
static int com_open(uint32_t baud)
{
    if (!uart_is_driver_installed(UART_NUM_0) &&
        uart_driver_install(UART_NUM_0, 1024, 1024, 0, NULL, 0) != ESP_OK) return -1;
    uart_set_baudrate(UART_NUM_0, baud);
    uart_vfs_dev_use_driver(UART_NUM_0);
    uart_vfs_dev_port_set_rx_line_endings(UART_NUM_0, ESP_LINE_ENDINGS_LF);   // bytes as they come
    uart_vfs_dev_port_set_tx_line_endings(UART_NUM_0, ESP_LINE_ENDINGS_LF);
    const int fd = open("/dev/uart/0", O_RDWR | O_NONBLOCK);
    if (fd < 0 || fd >= FD_SETSIZE) {
        if (fd >= 0) close(fd);
        return -1;
    }
    uart_flush_input(UART_NUM_0);
    return fd;
}

static void yaesu_catd_task(void *arg)
{
    (void)arg;
    app_config_t cfg;
    app_config_get(&cfg);
    const int com_fd = cfg.com_cat ? com_open(cfg.com_cat_baud) : -1;
    if (cfg.com_cat) {
        if (com_fd >= 0) ESP_LOGI(TAG, "COM port: Yaesu CAT at %lu baud", (unsigned long)cfg.com_cat_baud);
        else ESP_LOGE(TAG, "COM port could not be opened for CAT");
    }
    if (!cfg.yaesu_enabled) {
        // Only the COM port
        if (com_fd >= 0) serve(-1, false, 0, com_fd);
        vTaskDelete(NULL);
        return;
    }
    struct in_addr allowed = {0};
    const bool restricted = cfg.rigctl_ip[0] != '\0';
    if (restricted && inet_pton(AF_INET, cfg.rigctl_ip, &allowed) != 1) {
        ESP_LOGE(TAG, "Invalid configured IPv4 address. Yaesu CAT server did not start");
        vTaskDelete(NULL);
        return;
    }
    struct sockaddr_in address = {
        .sin_family = AF_INET, .sin_port = htons(cfg.yaesu_port), .sin_addr.s_addr = htonl(INADDR_ANY)
    };
    const int listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (listener >= 0 && listener < FD_SETSIZE && fcntl(listener, F_SETFL, O_NONBLOCK) == 0 &&
        bind(listener, (struct sockaddr *)&address, sizeof(address)) == 0 &&
        listen(listener, MAX_CLIENTS) == 0) {
        atomic_store(&s_listening, true);
        ESP_LOGI(TAG, "Yaesu CAT server listening on TCP %u, allowed IPv4: %s",
                 cfg.yaesu_port, restricted ? cfg.rigctl_ip : "any");
        serve(listener, restricted, allowed.s_addr, com_fd);
        atomic_store(&s_listening, false);
        ESP_LOGE(TAG, "Yaesu CAT server stopped");
    } else {
        ESP_LOGE(TAG, "Could not listen on TCP %u (errno %d)", cfg.yaesu_port, errno);
    }
    if (listener >= 0) close(listener);
    vTaskDelete(NULL);
}

void yaesu_catd_start(void)
{
    app_config_t cfg;
    app_config_get(&cfg);
    atomic_store(&s_debug, cfg.yaesu_debug);
    atomic_store(&s_port, cfg.yaesu_port);
    atomic_store(&s_enabled, cfg.yaesu_enabled);
    if (!cfg.yaesu_enabled && !cfg.com_cat) {
        ESP_LOGI(TAG, "Yaesu CAT server disabled");
        return;
    }
    // Priority 5, as the stream and scope tasks on this core: at 1 it waited behind them for hundreds of ms, and a
    // program on the COM port (which expects its answer within its timeout) saw the radio off-line
    if (xTaskCreatePinnedToCore(yaesu_catd_task, "yaesu_catd", 6144, NULL, 5, NULL, 0) != pdPASS) {
        ESP_LOGE(TAG, "Could not start the Yaesu CAT server task");
    }
}
