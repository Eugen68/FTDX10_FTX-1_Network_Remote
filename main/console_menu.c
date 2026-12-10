/*
 * SPDX-License-Identifier: GPL-3.0-only
 */

/*
 * Serial setup menu: lets you enter the Wi-Fi, OTA / web credentials and host name from a terminal, and
 * stores them in NVS. It opens when no Wi-Fi is configured, when the BOOT button is held at power-on, or
 * when a key is pressed during the 3 s window at boot.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_rom_sys.h"
#include "esp_rom_serial_output.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "app_config.h"
#include "lwip/inet.h"
#include "build_info.h"
#include "https_identity.h"
#include "console_menu.h"
#include "user_store.h"
#include "wifi_nets.h"
#include "wifi_select.h"
#include <fcntl.h>
#include <unistd.h>

#define UART_PORT_NUM UART_NUM_0
#define BOOT_BUTTON_GPIO GPIO_NUM_0

static bool s_io_initialized = false;
static bool s_uart_driver_installed = false;

static void init_console_io(void)
{
    if (s_io_initialized) return;

    // Configure BOOT button (GPIO 0, active LOW with internal pull-up)
    gpio_config_t btn_cfg = {
        .pin_bit_mask = (1ULL << BOOT_BUTTON_GPIO),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&btn_cfg);

    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stdin, NULL, _IONBF, 0);

    // Set non-blocking mode on stdin
    int flags = fcntl(fileno(stdin), F_GETFL, 0);
    fcntl(fileno(stdin), F_SETFL, flags | O_NONBLOCK);

    if (!uart_is_driver_installed(UART_PORT_NUM)) {
        uart_config_t uart_config = {
            .baud_rate = 115200,
            .data_bits = UART_DATA_8_BITS,
            .parity    = UART_PARITY_DISABLE,
            .stop_bits = UART_STOP_BITS_1,
            .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
            .source_clk = UART_SCLK_DEFAULT,
        };
        if (uart_param_config(UART_PORT_NUM, &uart_config) == ESP_OK) {
            uart_set_pin(UART_PORT_NUM, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
            if (uart_driver_install(UART_PORT_NUM, 256, 256, 0, NULL, 0) == ESP_OK) {
                s_uart_driver_installed = true;
            }
        }
    } else {
        s_uart_driver_installed = true;
    }

    s_io_initialized = true;
}

static void console_write_str(const char *str)
{
    init_console_io();
    fputs(str, stdout);
    fflush(stdout);
}

/** Read a single character with timeout in ms from UART0, stdin, or ROM. Returns -1 on timeout. */
static int read_char_timeout(int timeout_ms)
{
    init_console_io();
    int waited = 0;
    while (waited < timeout_ms) {
        // Try UART0 driver first
        if (s_uart_driver_installed) {
            uint8_t uc = 0;
            int len = uart_read_bytes(UART_PORT_NUM, &uc, 1, 0);
            if (len > 0) {
                return (int)uc;
            }
        }

        // Try standard VFS stdin
        char sc = 0;
        ssize_t n = read(fileno(stdin), &sc, 1);
        if (n > 0) {
            return (unsigned char)sc;
        }

        // Try ROM Serial output RX
        uint8_t rc = 0;
        if (esp_rom_output_rx_one_char(&rc) == 0) {
            return (int)rc;
        }

        vTaskDelay(pdMS_TO_TICKS(10));
        waited += 10;
    }
    return -1;
}

/** Read a single line with backspace handling and optional masking */
static void read_line(char *buf, size_t max_len, bool mask)
{
    size_t pos = 0;
    buf[0] = '\0';

    while (1) {
        int c = read_char_timeout(100);
        if (c < 0) {
            continue;
        }

        if (c == '\r' || c == '\n') {
            console_write_str("\r\n");
            buf[pos] = '\0';
            break;
        } else if (c == '\b' || c == 0x7F) { // Backspace or DEL
            if (pos > 0) {
                pos--;
                buf[pos] = '\0';
                console_write_str("\b \b");
            }
        } else if (c >= 32 && c <= 126) {
            if (pos + 1 < max_len) {
                buf[pos++] = (char)c;
                buf[pos] = '\0';
                char echo[2] = {mask ? '*' : (char)c, '\0'};
                console_write_str(echo);
            }
        }
    }
}

static void mask_string(const char *src, char *dst, size_t dst_len)
{
    size_t len = strlen(src);
    if (len == 0) {
        strlcpy(dst, "(empty / disabled)", dst_len);
        return;
    }
    if (len <= 4) {
        strlcpy(dst, "****", dst_len);
        return;
    }
    snprintf(dst, dst_len, "%c", src[0]);
    for (size_t i = 1; i < len - 1 && strlen(dst) + 2 < dst_len; i++) {
        strlcat(dst, "*", dst_len);
    }
    char last[2] = {src[len - 1], '\0'};
    strlcat(dst, last, dst_len);
}

/** Accept a Basic-auth user ID: 1..max_len printable ASCII characters, no ':' (it separates user and password) */
static bool user_id_is_valid(const char *s, size_t max_len)
{
    size_t len = strlen(s);
    if (len == 0 || len > max_len) {
        return false;
    }
    for (size_t i = 0; i < len; i++) {
        if (s[i] < 33 || s[i] > 126 || s[i] == ':') {
            return false;
        }
    }
    return true;
}

/** Ask for a secret that protects network access (OTA / web UI). Returns true when cfg value was changed. */
static bool prompt_secret(const char *prompt, char *out, size_t out_size, size_t minimum,
                          const char *cleared_msg, const char *updated_msg)
{
    console_write_str(prompt);
    char temp[APP_CONFIG_PASS_MAX_LEN + 1];
    read_line(temp, sizeof(temp), true);
    if (temp[0] == '\0') {
        return false;
    }
    if (strcmp(temp, "CLEAR") == 0 || strcmp(temp, "none") == 0) {
        out[0] = '\0';
        console_write_str(cleared_msg);
        return true;
    }
    if (strlen(temp) < minimum) {
        char err[96];
        snprintf(err, sizeof(err), "-> Rejected: the password must have at least %u characters\r\n", (unsigned)minimum);
        console_write_str(err);
        return false;
    }
    strlcpy(out, temp, out_size);
    console_write_str(updated_msg);
    return true;
}

/** Ask for a new account password twice. False if left empty, too short or not the same twice. */
static bool prompt_new_password(const char *prompt, char out[USER_PASS_MAX + 1])
{
    char again[USER_PASS_MAX + 1];
    console_write_str(prompt);
    read_line(out, USER_PASS_MAX + 1, true);
    if (!out[0]) return false;
    bool ok = user_db_pass_valid(out);
    if (!ok) {
        console_write_str("-> Rejected: 6 to 64 printable characters\r\n");
    } else {
        console_write_str("Again: ");
        read_line(again, sizeof(again), true);
        ok = strcmp(out, again) == 0;
        if (!ok) console_write_str("-> Rejected: the two passwords differ\r\n");
    }
    memset(again, 0, sizeof(again));
    if (!ok) memset(out, 0, USER_PASS_MAX + 1);
    return ok;
}

/** The first admin: asked for when there is no account (first start). Empty Enter skips (web page later). */
static void menu_create_admin(void)
{
    char name[USER_NAME_MAX + 1], pass[USER_PASS_MAX + 1], msg[160];
    console_write_str("Admin user name [admin] (a-z A-Z 0-9 . _ - @): ");
    read_line(name, sizeof(name), false);
    if (!name[0]) strlcpy(name, "admin", sizeof(name));
    if (!user_db_name_valid(name)) {
        console_write_str("-> Rejected: 1 to 24 of a-z A-Z 0-9 . _ - @\r\n");
        return;
    }
    if (!prompt_new_password("Admin password, 6+ chars (Enter to skip): ", pass)) return;
    const user_err_t err = user_store_setup(name, pass, NULL);
    memset(pass, 0, sizeof(pass));
    snprintf(msg, sizeof(msg), err == USER_OK ? "-> Admin \"%s\" created (with TX). Log in with it in the web page.\r\n"
                                              : "-> Not created: %s\r\n", err == USER_OK ? name : user_err_text(err));
    console_write_str(msg);
}

static void menu_users(void)
{
    user_info_t list[USER_DB_MAX];
    const int n = user_store_list(list, USER_DB_MAX);
    char line[96];
    console_write_str("\r\nUser accounts (add, edit and delete them in the web page: Settings, Users):\r\n");
    for (int i = 0; i < n; i++) {
        snprintf(line, sizeof(line), "  %-24s %-8s%s%s\r\n", list[i].name, user_role_name(list[i].role),
                 list[i].tx ? "  TX" : "", list[i].has_token ? "  API token" : "");
        console_write_str(line);
    }
    if (n == 0) {
        console_write_str("  (none)\r\n");
        menu_create_admin();
    }
}

static void menu_reset_admin(void)
{
    char name[USER_NAME_MAX + 1], pass[USER_PASS_MAX + 1], done[USER_NAME_MAX + 1], msg[160];
    console_write_str("Admin whose password to reset (Enter: the first admin): ");
    read_line(name, sizeof(name), false);
    if (!prompt_new_password("New password, 6+ chars (Enter to cancel): ", pass)) return;
    const user_err_t err = user_store_reset_admin(name, pass, done);
    memset(pass, 0, sizeof(pass));
    if (err == USER_OK) {
        snprintf(msg, sizeof(msg), "-> Password of the admin \"%s\" changed; their sessions end.\r\n", done);
    } else {
        snprintf(msg, sizeof(msg), "-> Not changed: %s\r\n", err == USER_ERR_NOT_FOUND ? "no admin with that name"
                                                                                       : user_err_text(err));
    }
    console_write_str(msg);
}

/** Serial menu v: the saved Wi-Fi networks. Network 1 is options 1 / 2; networks 2..5 and the priorities are saved at once. */
static void menu_wifi_nets(const app_config_t *cfg)
{
    for (;;) {
        console_write_str("\r\nSaved Wi-Fi networks. The board joins the saved network in range with the highest\r\n"
                          "priority (1-9); with equal priorities the strongest signal.\r\n");
        wifi_net_t net;
        for (int n = 1; n <= WIFI_NETS_MAX; n++) {
            char line[128];
            if (wifi_nets_get(cfg, n, &net)) {
                snprintf(line, sizeof(line), " %d) %-32s priority %u%s%s\r\n", n, net.ssid, net.prio,
                         net.pass[0] ? "" : ", open", n == 1 ? " (options 1 / 2)" : "");
            } else {
                snprintf(line, sizeof(line), " %d) (empty)%s\r\n", n, n == 1 ? " (options 1 / 2)" : "");
            }
            console_write_str(line);
        }
        char ap_pass[APP_CONFIG_PASS_MAX_LEN + 1];
        wifi_nets_ap_pass(ap_pass, sizeof(ap_pass));
        console_write_str(wifi_select_ap_pass_ok(ap_pass)
            ? " A) Own access point : on when no saved network is reachable (WPA2, password set)\r\n"
            : " A) Own access point : off (no password set)\r\n");
        memset(ap_pass, 0, sizeof(ap_pass));
        console_write_str("Network to change (1-5, A: access point password, Enter to go back): ");
        char value[8];
        read_line(value, sizeof(value), false);
        if ((value[0] == 'A' || value[0] == 'a') && !value[1]) {
            console_write_str("The board opens its own access point YaesuBridge-XXXX (WPA2) when no saved network is\r\n"
                              "reachable at boot or for 60 s, and closes it when one connects (not while transmitting).\r\n"
                              "Access point password, 8-63 characters (CLEAR: access point off, Enter to keep): ");
            read_line(ap_pass, sizeof(ap_pass), true);
            if (!strcmp(ap_pass, "CLEAR")) {
                console_write_str(wifi_nets_set_ap_pass("") == ESP_OK ? "-> Access point off\r\n" : "-> [ERROR] Could not save\r\n");
            } else if (ap_pass[0] && !wifi_select_ap_pass_ok(ap_pass)) {
                console_write_str("-> Rejected: 8 to 63 printable characters\r\n");
            } else if (ap_pass[0]) {
                console_write_str(wifi_nets_set_ap_pass(ap_pass) == ESP_OK ? "-> Saved; used at the next start\r\n"
                                                                           : "-> [ERROR] Could not save\r\n");
            }
            memset(ap_pass, 0, sizeof(ap_pass));
            continue;
        }
        const int n = value[0] >= '1' && value[0] <= '0' + WIFI_NETS_MAX && !value[1] ? value[0] - '0' : 0;
        if (!n) break;
        wifi_nets_get(cfg, n, &net);
        if (n > 1) {
            char prompt[96];
            snprintf(prompt, sizeof(prompt), "SSID [%s] (Enter to keep, CLEAR to delete): ", net.ssid[0] ? net.ssid : "empty");
            console_write_str(prompt);
            char ssid[APP_CONFIG_SSID_MAX_LEN + 1];
            read_line(ssid, sizeof(ssid), false);
            if (!strcmp(ssid, "CLEAR")) {
                memset(&net, 0, sizeof(net));
            } else if (ssid[0]) {
                strlcpy(net.ssid, ssid, sizeof(net.ssid));
                net.pass[0] = '\0';
                console_write_str("Password (Enter or none: open network): ");
                read_line(net.pass, sizeof(net.pass), true);
                if (!strcmp(net.pass, "none")) net.pass[0] = '\0';
            } else if (net.ssid[0]) {
                console_write_str("Password (Enter to keep, none: open network): ");
                char pass[APP_CONFIG_PASS_MAX_LEN + 1];
                read_line(pass, sizeof(pass), true);
                if (!strcmp(pass, "none")) net.pass[0] = '\0';
                else if (pass[0]) strlcpy(net.pass, pass, sizeof(net.pass));
                memset(pass, 0, sizeof(pass));
            }
        }
        if (net.ssid[0] || n == 1) {
            char prompt[64];
            snprintf(prompt, sizeof(prompt), "Priority 1-9 [%u] (Enter to keep): ", net.prio);
            console_write_str(prompt);
            read_line(value, sizeof(value), false);
            if (value[0] >= '1' && value[0] <= '9' && !value[1]) net.prio = (uint8_t)(value[0] - '0');
            else if (value[0]) console_write_str("-> Rejected: a number from 1 to 9\r\n");
        }
        const esp_err_t err = wifi_nets_set(n, &net);
        memset(&net, 0, sizeof(net));
        console_write_str(err == ESP_OK ? "-> Saved; used at the next start\r\n" : "-> [ERROR] Could not save\r\n");
    }
}

static void print_config_summary(const app_config_t *cfg)
{
    char masked_wifi_pass[64];
    char masked_ota_pass[64];
    char masked_tx_pass[64];
    mask_string(cfg->tx_pass, masked_tx_pass, sizeof(masked_tx_pass));
    mask_string(cfg->wifi_pass, masked_wifi_pass, sizeof(masked_wifi_pass));
    mask_string(cfg->ota_pass, masked_ota_pass, sizeof(masked_ota_pass));
    char udp_port[8] = "", acc_web[48] = "off", com_port[80] = "this menu and the log";
    if (cfg->com_cat) {
        snprintf(com_port, sizeof(com_port), "Yaesu CAT at %lu baud after the boot menu (log in BOARD LOG)",
                 (unsigned long)cfg->com_cat_baud);
    }
    if (cfg->acc_web_enabled) snprintf(acc_web, sizeof(acc_web), "on, http://<board>:%u/ (no password)", cfg->acc_web_port);
    if (cfg->log_udp_ip[0]) snprintf(udp_port, sizeof(udp_port), "%u", cfg->log_udp_port);
    char users[64];
    const int n_users = user_store_count();
    if (n_users) snprintf(users, sizeof(users), "%d account%s (web login)", n_users, n_users == 1 ? "" : "s");
    else strlcpy(users, "none: create the admin (9)", sizeof(users));

    char msg[2048];
    snprintf(msg, sizeof(msg),
        "\r\n"
        "==================================================\r\n"
        "           CURRENT RUNTIME CONFIGURATION          \r\n"
        "==================================================\r\n"
        " 1) Wi-Fi SSID       : %s\r\n"
        " 2) Wi-Fi Password   : %s\r\n"
        " v) Wi-Fi networks   : %d saved (up to %d)\r\n"
        " 3) OTA User ID      : %s\r\n"
        " 4) OTA Password     : %s\r\n"
        " 9) Users            : %s\r\n"
        " t) TX enabled       : %s\r\n"
        " p) TX password      : %s\r\n"
        " m) TX limit         : %u s\r\n"
        " s) SWR limit        : %u.%u:1\r\n"
        " n) NET rigctl       : %s, TCP %u%s, clients (i): %s\r\n"
        " d) NET rigctl trace : %s\r\n"
        " y) Yaesu CAT (TCP)  : %s, TCP %u%s, clients (j): %s\r\n"
        " g) Yaesu CAT trace  : %s\r\n"
        " f) Yaesu CAT access : %s\r\n"
        " x) TCI server       : %s, ws %u%s, clients: %s, transmit %s\r\n"
        " k) CAT console      : %s\r\n"
        " l) Log4OM UDP (ADIF): %s%s%s\r\n"
        " a) ACC Scope page   : %s\r\n"
        " b) Board log (page) : %s\r\n"
        " o) COM port         : %s\r\n"
        " h) Host name        : %s.local\r\n"
        "==================================================\r\n",
        cfg->wifi_ssid[0] ? cfg->wifi_ssid : "(not set)",
        masked_wifi_pass, wifi_nets_count(cfg), WIFI_NETS_MAX,
        cfg->ota_user[0] ? cfg->ota_user : "ota",
        masked_ota_pass,
        users,
        cfg->tx_enabled ? "yes" : "no",
        cfg->tx_pass[0] ? masked_tx_pass : "(not set)", cfg->tx_max_seconds,
        cfg->swr_max / 10, cfg->swr_max % 10,
        cfg->rigctl_enabled ? "on" : "off", cfg->rigctl_port, cfg->rigctl_ro ? ", read-only (e)" : "",
        cfg->rigctl_allow[0] ? cfg->rigctl_allow : "any", cfg->rigctl_debug ? "on" : "off",
        cfg->yaesu_enabled ? "on" : "off", cfg->yaesu_port, cfg->yaesu_ro ? ", read-only (w)" : "",
        cfg->yaesu_allow[0] ? cfg->yaesu_allow : "any", cfg->yaesu_debug ? "on" : "off",
        cfg->yaesu_full ? "FULL (every command, TX / PS / EX too)" : "limited (no TX, PS, EX)",
        cfg->tci_enabled ? "on" : "off", cfg->tci_port, cfg->tci_ro ? ", read-only" : "",
        cfg->tci_allow[0] ? cfg->tci_allow : "any", cfg->tci_tx ? "ON (TX)" : "off",
        cfg->cat_console ? "on (CAT LOG panel)" : "off",
        cfg->log_udp_ip[0] ? cfg->log_udp_ip : "off", cfg->log_udp_ip[0] ? ":" : "", udp_port, acc_web,
        cfg->board_log || cfg->com_cat ? "on (BOARD LOG panel)" : "off", com_port, cfg->hostname
    );
    console_write_str(msg);
}

void console_menu_run(void)
{
    init_console_io();
    app_config_t cfg;
    app_config_get(&cfg);

    console_write_str(
        "\r\n"
        "**************************************************\r\n"
        "* " NETWORK_REMOTE_NAME " Configuration Menu *\r\n"
        "**************************************************\r\n"
    );

    if (user_store_count() == 0) {
        // First start (or accounts lost): the web page has no login yet. Create the admin here, or skip and do it
        // in the web page.
        console_write_str("\r\n[!] No user account yet: create the admin now (Enter at the password to skip).\r\n");
        menu_create_admin();
    }

    bool running = true;
    while (running) {
        print_config_summary(&cfg);
        console_write_str(
            "Options:\r\n"
            "  1: Set Wi-Fi SSID\r\n"
            "  2: Set Wi-Fi Password\r\n"
            "  v: Saved Wi-Fi networks (up to 5, each with a priority) and the own access point password (saved at once)\r\n"
            "  3: Set OTA User ID\r\n"
            "  4: Set OTA Password (12+ chars)\r\n"
            "  5: Show passwords in plain text\r\n"
            "  6: Save to NVS and Restart device\r\n"
            "  7: Exit and continue boot without saving\r\n"
            "  8: Erase NVS configuration (Reset to defaults)\r\n"
            "  9: Users: list them; create the admin when there is none (saved at once)\r\n"
            "  0: Reset an admin's password (recovery; saved at once)\r\n"
            "  t: Toggle remote TX\r\n"
            "  p: Set TX password (6+ chars)\r\n"
            "  m: Set TX time limit (10–600 seconds)\r\n"
            "  s: Set SWR limit (1.5–3.0)\r\n"
            "  n: Toggle NET rigctl (trusted LAN/VPN only)\r\n"
            "  r: Set NET rigctl port\r\n"
            "  d: Toggle tracing of all NET rigctl commands and replies\r\n"
            "  i: Set allowed NET rigctl clients (IPv4 / CIDR list, e.g. 192.168.1.0/24,10.8.0.5)\r\n"
            "  e: Toggle NET rigctl read-only (reads answered, every write refused)\r\n"
            "  j: Set allowed Yaesu CAT clients (IPv4 / CIDR list)\r\n"
            "  w: Toggle Yaesu CAT read-only over TCP (the COM port keeps its writes)\r\n"
            "  y: Toggle Yaesu CAT over TCP for OmniRig (trusted LAN/VPN only)\r\n"
            "  u: Set Yaesu CAT TCP port\r\n"
            "  g: Toggle tracing of all Yaesu CAT commands and replies\r\n"
            "  f: Toggle Yaesu CAT full access: every command reaches the radio, including TX (transmit),\r\n"
            "     PS (power) and EX (menus). A network program can then key the radio\r\n"
            "  x: TCI server (WebSocket, for WSJT-X / JTDX / Log4OM ...): on / off, port, read-only, allowed\r\n"
            "     clients (trusted LAN/VPN only), TX (transmit from TCI programs; off by default)\r\n"
            "  k: Toggle the CAT console in the page (typed CAT commands, allow-list checked, never TX)\r\n"
            "  l: Send logged FT8 QSOs to Log4OM over UDP (PC IPv4 and port; CLEAR = off)\r\n"
            "  a: ACC Scope page on its own port (FTDX10 scope and waterfall, plain HTTP, no password)\r\n"
            "  b: Toggle the board log in the page (BOARD LOG panel: the log and diagnostic commands)\r\n"
            "  o: COM port: this menu and the log, or Yaesu CAT for programs on the PC (OmniRig, WSJT-X ...)\r\n"
            "  h: Set Host name (mDNS / DHCP)\r\n"
            "  c: Regenerate HTTPS certificate\r\n"
            "--------------------------------------------------\r\n"
            "Enter selection (0-9, v, h, t, p, m, s, c, n, r, i, e, d, y, u, j, w, g, f, x, k, l, a, b, o): "
        );

        char opt[8] = {0};
        read_line(opt, sizeof(opt), false);

        switch (opt[0]) {
            case '1': {
                char prompt[128];
                snprintf(prompt, sizeof(prompt), "Enter Wi-Fi SSID [Current: %s] (Enter to keep): ", cfg.wifi_ssid);
                console_write_str(prompt);
                char temp[APP_CONFIG_SSID_MAX_LEN + 1];
                read_line(temp, sizeof(temp), false);
                if (strlen(temp) > 0) {
                    strlcpy(cfg.wifi_ssid, temp, sizeof(cfg.wifi_ssid));
                    char res[128];
                    snprintf(res, sizeof(res), "-> Wi-Fi SSID set to: %s\r\n", cfg.wifi_ssid);
                    console_write_str(res);
                }
                break;
            }
            case '2': {
                console_write_str("Enter Wi-Fi Password (leave empty for open, Enter to keep): ");
                char temp[APP_CONFIG_PASS_MAX_LEN + 1];
                read_line(temp, sizeof(temp), true);
                if (strlen(temp) > 0) {
                    if (strcmp(temp, "CLEAR") == 0 || strcmp(temp, "none") == 0) {
                        cfg.wifi_pass[0] = '\0';
                        console_write_str("-> Wi-Fi Password cleared (Open network)\r\n");
                    } else {
                        strlcpy(cfg.wifi_pass, temp, sizeof(cfg.wifi_pass));
                        console_write_str("-> Wi-Fi Password updated\r\n");
                    }
                }
                break;
            }
            case '3': {
                char prompt[128];
                snprintf(prompt, sizeof(prompt), "Enter OTA User ID [Current: %s] (Enter to keep): ", cfg.ota_user);
                console_write_str(prompt);
                char temp[APP_CONFIG_OTA_USER_MAX_LEN + 1];
                read_line(temp, sizeof(temp), false);
                if (strlen(temp) > 0) {
                    if (user_id_is_valid(temp, APP_CONFIG_OTA_USER_MAX_LEN)) {
                        strlcpy(cfg.ota_user, temp, sizeof(cfg.ota_user));
                        char res[128];
                        snprintf(res, sizeof(res), "-> OTA User ID set to: %s\r\n", cfg.ota_user);
                        console_write_str(res);
                    } else {
                        console_write_str("-> Rejected: use printable characters without ':' or spaces\r\n");
                    }
                }
                break;
            }
            case '4': {
                prompt_secret("Enter OTA Password, 12+ chars (CLEAR to disable OTA, Enter to keep): ",
                              cfg.ota_pass, sizeof(cfg.ota_pass), APP_CONFIG_MIN_SECRET_LEN,
                              "-> OTA Password cleared (OTA disabled)\r\n",
                              "-> OTA Password updated\r\n");
                break;
            }
            case '9':
                menu_users();
                break;
            case '0':
                menu_reset_admin();
                break;
            case 't':
                cfg.tx_enabled = !cfg.tx_enabled;
                break;
            case 'p':
                prompt_secret("Set TX password, 6+ chars (CLEAR to disable, Enter to keep): ",
                              cfg.tx_pass, sizeof(cfg.tx_pass), APP_CONFIG_MIN_TX_SECRET_LEN, "-> TX password cleared\r\n",
                              "-> TX password updated\r\n");
                break;
            case 'm': {
                char value[12] = {0};
                console_write_str("TX limit in seconds [10–600]: ");
                read_line(value, sizeof(value), false);
                char *end;
                const long seconds = strtol(value, &end, 10);
                if (*end || seconds < TX_MIN_SECONDS || seconds > TX_MAX_SECONDS) {
                    console_write_str("-> Enter an integer from 10 to 600\r\n");
                } else {
                    cfg.tx_max_seconds = (unsigned)seconds;
                }
                break;
            }
            case 's': {
                char value[12] = {0};
                console_write_str("SWR limit (1.5 to 3.0): ");
                read_line(value, sizeof(value), false);
                if (strlen(value) == 3 && (value[0] >= '1' && value[0] <= '3') &&
                    value[1] == '.' && (value[2] >= '0' && value[2] <= '9')) {
                    const unsigned limit = (value[0] - '0') * 10 + (value[2] - '0');
                    if (limit >= TX_SWR_MIN && limit <= TX_SWR_MAX) {
                        cfg.swr_max = limit;
                        break;
                    }
                }
                console_write_str("-> Enter a limit from 1.5 to 3.0 with one decimal\r\n");
                break;
            }
            case 'd':
                cfg.rigctl_debug = !cfg.rigctl_debug;
                break;
            case 'n':
                cfg.rigctl_enabled = !cfg.rigctl_enabled;
                break;
            case 'y':
                cfg.yaesu_enabled = !cfg.yaesu_enabled;
                break;
            case 'k':
                cfg.cat_console = !cfg.cat_console;
                break;
            case 'x': {
                char value[NET_ACL_TEXT_MAX + 2] = {0};
                char prompt[160];
                snprintf(prompt, sizeof(prompt), "TCI: ON, OFF, a port, RO (read-only %s), TX (transmit %s), CLIENTS "
                         "[Current: %s, port %u] (Enter to keep): ", cfg.tci_ro ? "on -> off" : "off -> on",
                         cfg.tci_tx ? "on -> off" : "off -> on", cfg.tci_enabled ? "on" : "off", cfg.tci_port);
                console_write_str(prompt);
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                if (strcasecmp(value, "ON") == 0) {
                    cfg.tci_enabled = true;
                } else if (strcasecmp(value, "OFF") == 0) {
                    cfg.tci_enabled = false;
                } else if (strcasecmp(value, "RO") == 0) {
                    cfg.tci_ro = !cfg.tci_ro;
                } else if (strcasecmp(value, "TX") == 0) {
                    cfg.tci_tx = !cfg.tci_tx;
                    if (cfg.tci_tx) {
                        console_write_str("-> TCI TRANSMIT on: a TCI program on the allowed IPv4 can key the radio (remote TX\r\n"
                                          "   must be on too). TX time limit, SWR stop and heartbeat apply; TX off when it\r\n"
                                          "   disconnects. Not while TCI is read-only.\r\n");
                    }
                } else if (strcasecmp(value, "CLIENTS") == 0) {
                    console_write_str("Allowed TCI clients, IPv4 or CIDR, comma separated (CLEAR for any, Enter to keep): ");
                    read_line(value, sizeof(value), false);
                    net_acl_t acl;
                    if (!value[0]) break;
                    if (strcmp(value, "CLEAR") == 0) {
                        cfg.tci_allow[0] = '\0';
                    } else if (net_acl_parse(value, &acl) && net_acl_format(&acl, cfg.tci_allow, sizeof(cfg.tci_allow)) >= 0) {
                        char msg[NET_ACL_TEXT_MAX + 32];
                        snprintf(msg, sizeof(msg), "-> Allowed: %s\r\n", cfg.tci_allow);
                        console_write_str(msg);
                    } else {
                        console_write_str("-> Rejected: up to 6 entries such as 192.168.1.5 or 192.168.1.0/24 "
                                          "(no host bits under the prefix)\r\n");
                    }
                } else {
                    char *end;
                    const long port = strtol(value, &end, 10);
                    if (*end || port < 1 || port > 65535 || port == 80 || port == 443 || port == cfg.rigctl_port ||
                        port == cfg.yaesu_port || port == cfg.acc_web_port) {
                        console_write_str("-> Enter ON, OFF, RO, TX, CLIENTS or a free port (not 80, 443, rigctl, Yaesu CAT "
                                          "or the ACC page)\r\n");
                    } else {
                        cfg.tci_port = (uint16_t)port;
                    }
                }
                break;
            }
            case 'b':
                cfg.board_log = !cfg.board_log;
                break;
            case 'o': {
                char value[12] = {0};
                char prompt[128];
                snprintf(prompt, sizeof(prompt), "COM port as Yaesu CAT: ON, OFF or a baud rate [Current: %s, %lu]: ",
                         cfg.com_cat ? "on" : "off", (unsigned long)cfg.com_cat_baud);
                console_write_str(prompt);
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                if (strcmp(value, "OFF") == 0 || strcmp(value, "off") == 0) {
                    cfg.com_cat = false;
                    break;
                }
                if (strcmp(value, "ON") != 0 && strcmp(value, "on") != 0) {
                    char *end;
                    const unsigned long baud = strtoul(value, &end, 10);
                    if (*end || (baud != 4800 && baud != 9600 && baud != 19200 && baud != 38400 && baud != 57600 &&
                                 baud != 115200)) {
                        console_write_str("-> Enter ON, OFF or 4800, 9600, 19200, 38400, 57600, 115200\r\n");
                        break;
                    }
                    cfg.com_cat_baud = (uint32_t)baud;
                }
                cfg.com_cat = true;
                console_write_str("-> After the boot menu the COM port answers Yaesu CAT (no log there: see BOARD LOG).\r\n"
                                  "   This menu still opens in the first 3 s after a restart, at 115200: press Enter.\r\n");
                break;
            }
            case 'a': {
                char value[12] = {0};
                char prompt[96];
                snprintf(prompt, sizeof(prompt), "ACC Scope page: ON or OFF, or a TCP port to turn it on [Current: %s, %u]: ",
                         cfg.acc_web_enabled ? "on" : "off", cfg.acc_web_port);
                console_write_str(prompt);
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                if (strcmp(value, "OFF") == 0 || strcmp(value, "off") == 0) {
                    cfg.acc_web_enabled = false;
                    break;
                }
                if (strcmp(value, "ON") == 0 || strcmp(value, "on") == 0) {
                    cfg.acc_web_enabled = true;
                    break;
                }
                char *end;
                const long port = strtol(value, &end, 10);
                if (*end || port < 1 || port > 65535 || port == 80 || port == 443 || port == cfg.rigctl_port ||
                    port == cfg.yaesu_port) {
                    console_write_str("-> Enter ON, OFF or a free port (not 80, 443, rigctl or Yaesu CAT)\r\n");
                } else {
                    cfg.acc_web_port = (uint16_t)port;
                    cfg.acc_web_enabled = true;
                }
                break;
            }
            case 'l': {
                char value[32] = {0};
                console_write_str("Log4OM PC IPv4 (CLEAR = off, Enter to keep): ");
                read_line(value, sizeof(value), false);
                struct in_addr address;
                if (strcmp(value, "CLEAR") == 0) {
                    cfg.log_udp_ip[0] = '\0';
                    break;
                } else if (value[0]) {
                    if (inet_pton(AF_INET, value, &address) != 1) {
                        console_write_str("-> Enter one IPv4 address, e.g. 192.168.1.5\r\n");
                        break;
                    }
                    strlcpy(cfg.log_udp_ip, value, sizeof(cfg.log_udp_ip));
                }
                if (!cfg.log_udp_ip[0]) break;
                char prompt[96];
                snprintf(prompt, sizeof(prompt), "Log4OM UDP port [Current: %u] (Enter to keep): ", cfg.log_udp_port);
                console_write_str(prompt);
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                char *end;
                const long port = strtol(value, &end, 10);
                if (*end || port < 1 || port > 65535) {
                    console_write_str("-> Enter a port from 1 to 65535\r\n");
                } else {
                    cfg.log_udp_port = (uint16_t)port;
                }
                break;
            }
            case 'g':
                cfg.yaesu_debug = !cfg.yaesu_debug;
                break;
            case 'f':
                cfg.yaesu_full = !cfg.yaesu_full;
                if (cfg.yaesu_full) {
                    console_write_str("-> Yaesu CAT FULL access: a program on the allowed IPv4 can make the radio transmit.\r\n"
                                      "   The board sends TX0 after the TX limit and when that program disconnects.\r\n");
                }
                break;
            case 'u': {
                char value[12] = {0};
                console_write_str("Yaesu CAT TCP port [1-65535] (Enter to keep): ");
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                char *end;
                const long port = strtol(value, &end, 10);
                if (*end || port < 1 || port > 65535 || port == cfg.rigctl_port || port == 80 || port == 443) {
                    console_write_str("-> Enter a free port from 1 to 65535 (not 80, 443 or the rigctl port)\r\n");
                } else {
                    cfg.yaesu_port = (uint16_t)port;
                }
                break;
            }
            case 'r': {
                char value[12] = {0};
                console_write_str("NET rigctl port [1-65535] (Enter to keep): ");
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                char *end;
                const long port = strtol(value, &end, 10);
                if (*end || port < 1 || port > 65535) {
                    console_write_str("-> Enter a port from 1 to 65535\r\n");
                } else {
                    cfg.rigctl_port = (uint16_t)port;
                }
                break;
            }
            case 'i':
            case 'j': {
                const bool rig = opt[0] == 'i';
                char value[NET_ACL_TEXT_MAX + 2] = {0};
                console_write_str(rig ? "Allowed NET rigctl clients, IPv4 or CIDR, comma separated (CLEAR for any, Enter to keep): "
                                      : "Allowed Yaesu CAT clients, IPv4 or CIDR, comma separated (CLEAR for any, Enter to keep): ");
                read_line(value, sizeof(value), false);
                if (!value[0]) break;
                char *dst = rig ? cfg.rigctl_allow : cfg.yaesu_allow;
                const size_t size = rig ? sizeof(cfg.rigctl_allow) : sizeof(cfg.yaesu_allow);
                net_acl_t acl;
                if (strcmp(value, "CLEAR") == 0) {
                    dst[0] = '\0';
                } else if (net_acl_parse(value, &acl) && net_acl_format(&acl, dst, size) >= 0) {
                    char msg[NET_ACL_TEXT_MAX + 32];
                    snprintf(msg, sizeof(msg), "-> Allowed: %s\r\n", dst);
                    console_write_str(msg);
                } else {
                    console_write_str("-> Rejected: up to 6 entries such as 192.168.1.5 or 192.168.1.0/24 "
                                      "(no host bits under the prefix)\r\n");
                }
                break;
            }
            case 'e':
                cfg.rigctl_ro = !cfg.rigctl_ro;
                break;
            case 'w':
                cfg.yaesu_ro = !cfg.yaesu_ro;
                break;
            case 'h':
            case 'H': {
                char prompt[256];
                snprintf(prompt, sizeof(prompt),
                         "Enter Host name without \".local\" [Current: %s] (a-z, 0-9, '-'; DEFAULT to reset; Enter to keep): ",
                         cfg.hostname);
                console_write_str(prompt);
                char temp[APP_CONFIG_HOSTNAME_MAX_LEN + 1];
                read_line(temp, sizeof(temp), false);
                if (strlen(temp) > 0) {
                    if (strcmp(temp, "DEFAULT") == 0) {
                        strlcpy(cfg.hostname, APP_CONFIG_DEFAULT_HOSTNAME, sizeof(cfg.hostname));
                    } else if (app_config_hostname_is_valid(temp)) {
                        strlcpy(cfg.hostname, temp, sizeof(cfg.hostname));
                    } else {
                        console_write_str("-> Rejected: use lowercase a-z, 0-9 and '-' (not at the start or end), max 63 characters\r\n");
                        break;
                    }
                    char res[128];
                    snprintf(res, sizeof(res), "-> Host name set to: %s.local\r\n", cfg.hostname);
                    console_write_str(res);
                }
                break;
            }
            case 'c':
            case 'C': {
                console_write_str("Replace the HTTPS certificate saved in NVS? "
                                  "The new certificate persists across reboots and firmware updates. Type 'yes' to confirm: ");
                char confirm[8];
                read_line(confirm, sizeof(confirm), false);
                if (strcmp(confirm, "yes") == 0) {
                    https_identity_request_regeneration();
                    console_write_str("Certificate generation queued. Choose 7 to continue boot.\r\n");
                }
                break;
            }
            case '5': {
                char msg[768];
                snprintf(msg, sizeof(msg),
                    "\r\n--- PLAIN TEXT CREDENTIALS ---\r\n"
                    "Wi-Fi SSID    : %s\r\n"
                    "Wi-Fi Password: %s\r\n"
                    "OTA User ID   : %s\r\n"
                    "OTA Password  : %s\r\n"
                    "Host name     : %s.local\r\n"
                    "------------------------------\r\n"
                    "Press Enter to return to menu...",
                    cfg.wifi_ssid[0] ? cfg.wifi_ssid : "(empty)",
                    cfg.wifi_pass[0] ? cfg.wifi_pass : "(empty / open)",
                    cfg.ota_user[0] ? cfg.ota_user : "(empty)",
                    cfg.ota_pass[0] ? cfg.ota_pass : "(empty / disabled)",
                    cfg.hostname
                );
                console_write_str(msg);
                char dummy[4];
                read_line(dummy, sizeof(dummy), false);
                break;
            }
            case '6': {
                console_write_str("Saving configuration to NVS...\r\n");
                esp_err_t err = app_config_save(&cfg);
                if (err == ESP_OK) {
                    console_write_str("[OK] Configuration saved successfully. Rebooting in 1s...\r\n");
                    vTaskDelay(pdMS_TO_TICKS(1000));
                    esp_restart();
                } else {
                    char err_msg[128];
                    snprintf(err_msg, sizeof(err_msg), "[ERROR] Failed to save configuration: %s\r\n", esp_err_to_name(err));
                    console_write_str(err_msg);
                }
                break;
            }
            case 'v':
                menu_wifi_nets(&cfg);
                break;
            case '7': {
                console_write_str("Exiting configuration menu without saving.\r\n");
                running = false;
                break;
            }
            case '8': {
                console_write_str("Are you sure you want to erase NVS config? (type 'yes' to confirm): ");
                char confirm[8];
                read_line(confirm, sizeof(confirm), false);
                if (strcmp(confirm, "yes") == 0 || strcmp(confirm, "YES") == 0) {
                    app_config_erase();
                    wifi_nets_erase();
                    app_config_load(&cfg);
                    console_write_str("[OK] NVS configuration erased to defaults.\r\n");
                } else {
                    console_write_str("Aborted.\r\n");
                }
                break;
            }
            default:
                console_write_str("Invalid selection. Choose a menu option.\r\n");
                break;
        }
    }
}

bool console_menu_check_and_run(int timeout_seconds)
{
    init_console_io();

    // Give a brief moment for USB JTAG / UART host connection to settle
    vTaskDelay(pdMS_TO_TICKS(300));

    app_config_t cfg;
    app_config_get(&cfg);

    // If BOOT button (GPIO 0) is held during power-on/reset, enter menu immediately
    if (gpio_get_level(BOOT_BUTTON_GPIO) == 0) {
        console_write_str("\r\n[BOOT Button Pressed] Entering configuration menu...\r\n");
        console_menu_run();
        app_config_get(&cfg);
        return app_config_is_valid(&cfg);
    }

    if (!app_config_is_valid(&cfg)) {
        console_write_str("\r\n[!] Wi-Fi SSID is not configured in NVS. Entering configuration menu automatically...\r\n");
        console_menu_run();
        app_config_get(&cfg);
        return app_config_is_valid(&cfg);
    }

    if (timeout_seconds <= 0) {
        return true;
    }

    // With the COM port answering CAT (serial menu o), a program on it keeps sending commands ("MD0;" ...): m, c or
    // Space would open the menu and stop the boot there. Then only Enter opens it (a CAT program never sends one).
    const bool com_cat = cfg.com_cat;
    char msg[512];
    snprintf(msg, sizeof(msg),
        "\r\n=================================================================\r\n"
        " " NETWORK_REMOTE_NAME " Booting (SSID: \"%s\")\r\n"
        " Press [BOOT button] or %s within %d seconds for Config Menu...\r\n"
        "=================================================================\r\n",
        cfg.wifi_ssid, "[Enter]", timeout_seconds
    );
    console_write_str(msg);

    int total_steps = timeout_seconds * 10;
    bool trigger_menu = false;

    for (int i = 0; i < total_steps; i++) {
        // Check BOOT button (active LOW)
        if (gpio_get_level(BOOT_BUTTON_GPIO) == 0) {
            trigger_menu = true;
            break;
        }

        int c = read_char_timeout(100);
        if (c >= 0 && com_cat) {
            if (c == '\r' || c == '\n') {
                trigger_menu = true;
                break;
            }
        } else if (c >= 0) {
            if (c == 'c' || c == 'C' || c == 'm' || c == 'M' || c == '\r' || c == '\n' || c == ' ') {
                trigger_menu = true;
                break;
            }
        }
        if ((i + 1) % 10 == 0) {
            int remaining = timeout_seconds - ((i + 1) / 10);
            if (remaining > 0) {
                char rem_msg[16];
                snprintf(rem_msg, sizeof(rem_msg), "... %d\r\n", remaining);
                console_write_str(rem_msg);
            }
        }
    }

    if (trigger_menu) {
        console_write_str("\r\nEntering configuration menu...\r\n");
        console_menu_run();
    } else {
        console_write_str("Booting with saved configuration...\r\n\r\n");
    }

    app_config_get(&cfg);
    return app_config_is_valid(&cfg);
}
