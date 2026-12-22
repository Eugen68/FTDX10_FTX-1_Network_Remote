<!-- SPDX-License-Identifier: GPL-3.0-only -->
# Setting up a new board from scratch

This guide takes a new ESP32-S3 board to a working remote for a Yaesu **FTDX10** or **FTX-1**, on Windows,
without building anything. It takes about 20 minutes. More detail on each step is in the [README](../README.md).

## 1. What you need

- **An ESP32-S3 board with 16 MB flash.** An **N16R8** board (16 MB flash, 8 MB PSRAM) is recommended, for example
  the Espressif ESP32-S3-DevKitC-1 or the Freenove FNK0099. The board needs two USB ports:
  - **USB-UART**, for the PC and for power;
  - **USB-OTG**, for the radio.
- **Two USB cables that carry data.** A charge-only cable does not work. Match the connectors on your board and
  your radio (Type-C or Micro-USB).
- **A 5 V USB power supply** for normal use. An ordinary phone charger is enough.
- **A Windows PC** with [Python](https://www.python.org/downloads/). When you install Python, tick
  **"Add python.exe to PATH"**.
- **A serial terminal**, for example [Tera Term](https://teratermproject.github.io/index-en.html).
- **A 2.4 GHz Wi-Fi network.** Reserve a fixed IP address for the board in your router (a DHCP reservation).

> **Never expose the board to the Internet.** Do not forward any router port to it, and do not put it in the DMZ or
> rely on UPnP. For access from outside your home, use a VPN into your LAN.

## 2. Download the firmware

1. Open the latest release: **<https://github.com/Eugen68/FTDX10_FTX-1_Network_Remote/releases/latest>**. Older versions are on the
   [Releases](https://github.com/Eugen68/FTDX10_FTX-1_Network_Remote/releases) page.
2. Download these files into **one empty folder**:
   - `network_remote-merged.bin`: the complete image for a new board;
   - `network_remote_ota.bin` and `ota_data_initial.bin`: used for later updates;
   - `scrie_firmware.bat`: the Windows flashing script;
   - `SHA256SUMS`: optional. It lets you check the downloads with `certutil -hashfile <file> SHA256`.

## 3. Flash the board

1. Connect **only the board's USB-UART port** to the PC. The radio must **not** be connected yet.
2. If Windows shows no new COM port, install the driver for the board's USB-serial chip:
   - **WCH CH343 / CH340** (Freenove and many clones);
   - **Silicon Labs CP210x** (some Espressif boards).

   To find the port, unplug and plug in the cable again and watch **Device Manager → Ports (COM & LPT)**.
3. Double-click `scrie_firmware.bat`:
   - The script installs `esptool` if it is missing, and finds the board's port. If it cannot find it, type it,
     for example `COM5`.
   - Choose **2 = New board / full reset**, then confirm with `y`.
   - The script writes `network_remote-merged.bin` at address `0x0`.
4. If you see **"Failed to connect"**, hold **BOOT**, press **RST** briefly, release **BOOT**, then run the script
   again.

From now on, use option **1** for every update. It keeps your settings. You can also update from the web page with
OTA.

## 4. First configuration in the serial menu

1. Close any program that uses the board's COM port.
2. Open the board's COM port in Tera Term at **115200 baud**, then press **RST** on the board.
3. On a new board the **configuration menu opens by itself**. Later, it opens during the 3-second countdown at boot
   when you press `c`, `m` or `Enter`.

Set these items:

| Key | Setting | Notes |
| --- | --- | --- |
| `1` | Wi-Fi SSID | 2.4 GHz network |
| `2` | Wi-Fi password | |
| `0` | **Web password** | at least 6 characters; **required**, the page stays locked without it |
| `9` | Web user ID | optional, default `admin` |
| `h` | Host name | optional, default `trx-remote`; with two boards use e.g. `ftdx10-remote` and `ftx1-remote` |
| `4` | OTA password | optional, at least 12 characters (needed for web updates) |
| `p` | **TX password** | at least 6 characters; needed to transmit from the page |
| `t` | Remote TX on | off by default |
| `m` | TX time limit | 10–600 s, default 120 |
| `s` | SWR limit | 1.5–3.0 |
| `6` | **Save to NVS and restart** | **nothing is kept until you press `6`** |

Passwords accept only plain ASCII characters, not letters with diacritics.

These options are useful later and are all **off by default**. Turn one on only on a trusted LAN or over a VPN:

- `n`: NET rigctl, for Log4OM or WSJT-X;
- `y`: Yaesu CAT over TCP, for OmniRig, SDRuno or CW Skimmer;
- `a`: the ACC scope page (FTDX10);
- `k`: the CAT console;
- `l`: Log4OM over UDP;
- `e`: the TX heartbeat (1.5–4.0 s).

After the restart, the log shows `Got IP: x.x.x.x` and `Open https://<host name>.local/`. Write down the IP.

## 5. Radio menus (do this before connecting)

**Safety first: stop RTS / DTR from keying the radio.** The radio's USB serial chip can pulse these lines when the
board boots, or when the cable is plugged in or unplugged.

| Radio | Menu | Setting |
| --- | --- | --- |
| FTDX10 | **RPTT SELECT** (SSB, AM, FM, DATA …) | **DAKY** |
| FTDX10 | **PC KEYING** (CW SETTING) | **OFF** (unless you use the board's CW keyer on DTR / RTS) |
| FTX-1 | **RPTT SELECT** / **PC KEYING** | **OFF** (the factory default) |

Remote PTT from the page uses the CAT command `TX1;`, not RTS / DTR, so it keeps working.

**CAT:** the board finds the speed by itself. It tries 115200, 38400, 4800, 9600 and 19200 baud. On the FTDX10,
38400 (**CAT RATE**) is a good choice.

**Transmit audio from the page** (voice, FT8):

| Radio | Menu | Setting |
| --- | --- | --- |
| FTDX10 | SSB **MOD SOURCE** | **REAR**, with **REAR SELECT = USB** |
| FTDX10 | MODE PSK/DATA **DATA MOD SOURCE** | **REAR**, with **REAR SELECT = USB** |
| FTX-1 | SSB **MOD SOURCE** | **USB** or **AUTO** |
| FTX-1 | MODE DATA **MOD SOURCE** | **USB** |

**Optional, if you use the CW / RTTY keyer panels on DTR / RTS:**

- set **PC KEYING** (CW) on the line you choose in the page;
- set **RTTY SHIFT PORT** on the other line (FTDX10);
- keep RTS / DTR keying **only in those modes**, and do not plug, unplug or restart the board while the radio is in
  them.

## 6. Connect the radio

1. Plug the board's **USB-OTG** port into the radio's USB port. This one cable carries both the CAT ports and the
   audio.
2. Power the board from its **USB-UART** port with the 5 V supply. The PC is no longer needed.
3. Turn the radio on. The board identifies it by itself (`ID0761` = FTDX10, `ID0840` = FTX-1).

## 7. Open the page

1. On a PC or phone on the same LAN, open `https://<host name>.local/` or `https://<board IP>/`. Use `https`, not
   `http`.
2. The browser warns about the **self-signed certificate**. Check the details and continue: this is your own board.
   To remove the warning for good, install the board's certificate as trusted. See
   [README → Trusting the board certificate](../README.md#trusting-the-board-certificate).
3. Log in with the web user ID (`admin`) and the web password.
4. Press **PLAY ON** to hear the radio.
5. To transmit:
   - open **TX / mic** and type the TX password;
   - press **Authorize TX**;
   - use **Hold to talk**, the test tones or FT8.

   The board stops TX by itself on the time limit, high SWR, a lost connection or heartbeat, and CAT loss.

## 8. Check it is healthy

- **Settings → About** shows the firmware version, Wi-Fi signal, RAM, audio stream, HTTPS connections and the last
  TX stops.
- **HTTPS handshake errors growing quickly** usually mean another computer or browser tab keeps trying to connect.
  "Handshake errors from" lists their addresses. Close that tab.
- If something does not work, see [README → Troubleshooting](../README.md#troubleshooting).

## Later updates

- **Over the cable:** download the new release and run `scrie_firmware.bat` with option **1**. Your settings are kept.
- **Over the network:** use OTA, which needs the OTA password from step 4. See [README → OTA update](../README.md#ota-update).
