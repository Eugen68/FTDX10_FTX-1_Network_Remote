# ESP32-YaesuRemoteBridge

A fork of [FTDX10 / FTX-1 Network Remote](https://github.com/Eugen68/FTDX10_FTX-1_Network_Remote) that turns an
ESP32-S3 into a USB host bridge for the Yaesu FTX-1: CAT and two-way audio in the browser, REST/WebSocket API,
rigctld, TCI (no IQ), a built-in Wavelog client and FT8. Licence: GPL-3.0, like upstream (see `NOTICE`).

## Building with PlatformIO

1. Install Visual Studio Code with the PlatformIO extension.
2. Open this folder. PlatformIO reads `platformio.ini` and installs the pioarduino platform with ESP-IDF 6.1.1
   on the first build (this takes a while and needs `openssl` on the PATH for the HTTPS certificate).
3. Build: PlatformIO > esp32s3-n16r8 > Build (or `pio run`).
4. Flash over the board's USB-UART port: Upload (or `pio run -t upload`), then Monitor for the serial menu.

The original `idf.py build` workflow (ESP-IDF v6.1) still works unchanged.

**Hardware note (N16R8 boards):** on ESP32-S3-DevKitC-1-style N16R8 boards the **USB-OTG 5 V solder jumper**
(often marked `USB-OTG` or `IN-OUT`) must be closed, otherwise the native USB port gives the FTX-1 no VBUS and the
radio is never detected (the serial log shows no USB device). Plug the FTX-1 into the native USB port and use the
USB-UART port (CH343 / CP210x) for flashing and the serial menu.

## Several listeners

Several browsers (or external players) can receive the audio at once, each in its own format: PCM, Compressed
(ADPCM) or Opus, at any rate, mixed freely. One USB reader fills a shared ring in PSRAM (1.5 s); every listener
has its own place in it and its own sender task, so a slow or stalled client loses only its own audio. Opus is
encoded once per channel mode (mono, stereo) and the packets are shared by all Opus listeners.

The most listeners at once is a build setting, `CONFIG_RX_STREAM_MAX_LISTENERS` (menuconfig → the project's menu;
default 6, range 1–8). It is only a resource guard: one more gets **503** with `X-Reason: listeners-full` and the
page shows "The board is full" and tries again every 5 s. Settings → Audio shows "Board: listeners" (how many and
their codecs, and how many were refused); `/status` has `listeners`, `max_listeners`, `listeners_refused`,
`listeners_low_ram` and `listener_list`, and `/status?stream=<id>` (the `X-Stream-Id` the stream answered with)
gives that listener's statistics under `stream`. TX stays single-user.

A new stream is also refused while the board's main DRAM heap (`dram_free` in `/status`) has less than 12 KB free (**503** with
`X-Reason: low-memory`, counted in `listeners_low_ram`): the audio buffers are in PSRAM, but each connection's
socket, TLS and Wi-Fi buffers need internal RAM, and below about 8 KB the listeners already playing would start to
fail. The page waits and asks again, as when the board is full.

One browser plays in at most **4 tabs** at once; a fifth tab says so and waits. A browser keeps only 6
connections to one host, shared by all its tabs, and each playing tab holds one for its audio: with 6 playing
tabs, every other request (CAT, `/status`) and the next stream wait forever. For more listeners use other
browsers or devices. A tab the board refuses (all places taken) asks again after 5 s, then 10, 20, 40 and 60 s.

## Planned changes in this fork

Opus audio for several clients at once (see "Several listeners"), user accounts with roles, TCI 2.1 (transmit opt-in; done, see
"TCI over Wi-Fi"), a Wavelog client (radio status, QSY,
QSO upload with a RAM queue; done, see "Wavelog (instead of WaveLogGate)"), Ethernet (W5500) and a Wi-Fi access-point fallback for portable use,
and an on-device FT8 decoder. See the project plan for details.

---

The upstream README follows.

| Supported Targets | ESP32-S3 |
| ----------------- | -------- |

# FTDX10 / FTX-1 Network Remote

*Built for hams by a lazy ham*

![FTDX10 / FTX-1 Network Remote in a PC browser with an FTDX10: VFO controls, the S-meter, VFO-A and VFO-B, and the radio's own spectrum and waterfall from the ACC socket](docs/network-remote-screenshot.jpg)

Propagation never sits still, and sometimes you just can't stop wondering what the bands are doing right now. Is 20 m open? Is that station still coming through?
You'd like to know, but getting up and walking to the shack, let alone settling in front of the radio, feels like too much effort.

This is built for exactly those moments. The rig stays where it is. From anywhere in the house, a PC, Mac, tablet or phone with a browser is all you need to change frequency and mode, listen to the receive audio, read the S-meter, and even watch FT8 decodes scroll by.
Do it from the sofa, or next to your after-dinner coffee. For the gloriously lazy ham, it is the right tool.

The firmware starts in receive-only mode. Remote transmit (voice, FT8, TUNE and the CW keyer) is available on the FTX-1 and FTDX10 after it is enabled in the serial menu. See [Transmit](#transmit).

## Contents

- [Based on FTX-1 Network Companion by pizzamax](#based-on-ftx-1-network-companion-by-pizzamax)
- [Overview](#overview)
- [Supported radios (this fork)](#supported-radios-this-fork)
- [Hardware requirements](#hardware-requirements)
- [How to approach this project](#how-to-approach-this-project)
- [Disclaimer](#disclaimer)
- [License](#license)
- [Development environment setup](#development-environment-setup)
- [Changing the flash size](#changing-the-flash-size)
- [First-time setup and flashing](#first-time-setup-and-flashing)
- [Host name (mDNS)](#host-name-mdns)
- [Usage](#usage)
- [The FTDX10's own scope from the ACC socket](#the-ftdx10s-own-scope-from-the-acc-socket)
- [Pseudo squelch (in the browser)](#pseudo-squelch-in-the-browser)
- [Decoder selector](#decoder-selector)
- [About the FT8 decoder](#about-the-ft8-decoder)
- [CW decoder](#cw-decoder)
- [RTTY decoder](#rtty-decoder)
- [AI noise reduction](#ai-noise-reduction)
- [OTA update](#ota-update)
- [Self-signed certificate](#self-signed-certificate)
- [Security notes](#security-notes)
- [Transmit](#transmit)
- [Input validation and build settings](#input-validation-and-build-settings)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Source layout](#source-layout)
- [Glossary](#glossary)

## Based on FTX-1 Network Companion by pizzamax

This project is based on [FTX-1 Network Companion by pizzamax](https://github.com/pizzamax/FTX-1_Network_Companion). It continues as an independent project with the author's permission (see [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md)). See `LICENSE` and `NOTICE` for licensing and attribution.

## Overview

Firmware for the ESP32-S3, a small Wi-Fi-capable microcontroller board. You connect it to a Yaesu FTX-1 or FTDX10 over USB, and it relays the rig's receive audio and status over Wi-Fi to the PC, Mac or phone at hand, and, once enabled, carries your voice and FT8 back for transmit.

- **Audio**: the ESP32-S3 takes the receive audio from the radio's USB audio and streams it to your browser over Wi-Fi (PCM, ADPCM at a quarter of the data, or Opus at about a twentieth, for a VPN or mobile data). The radio appears to a computer like a "USB microphone", using the standard USB audio class (UAC 1.0).
- **Control and status**: through the radio's USB serial port, the browser changes frequency and mode and reads the S-meter and other values. This way of controlling and monitoring a radio from a computer is called **CAT** (Computer Aided Transceiver).
- **FT8**: the received audio is decoded inside the browser; with transmit enabled, FT8 QSOs from a click on a CQ or with Auto seq, logged on the board as ADIF and sent to Log4OM over UDP (see [Automatic FT8 QSO](#automatic-ft8-qso-auto-seq) and [FT8 QSO log](#ft8-qso-log-adif)).
- **CW**: Morse is decoded inside the browser by the DeepCW neural decoder (see "CW decoder").
- **RTTY**: 45.45 baud / 170 Hz RTTY is decoded inside the browser by the DeepRTTY neural decoder (see "RTTY decoder").
- **AI noise reduction**: the HamNoise neural denoiser cleans the audio you hear, in the browser (see "AI noise reduction").
- **Transmit** (off until enabled in the serial menu): voice from the browser microphone, FT8, TUNE and a CW keyer (on-screen paddles, Ctrl keys or a USB paddle adapter, and macros M1–M8), behind a TX password, a time limit, a heartbeat and SWR protection (see [Transmit](#transmit) and [CW keyer panel](#cw-keyer-panel-paddles-and-macros)).
- **Other programs**: Log4OM / WSJT-X (Hamlib rigctl) and OmniRig (SDRuno, CW Skimmer) over Wi-Fi, read and tune only; Yaesu CAT **full access** (serial menu `f`, off by default) passes every command, TX included (see [OmniRig](#omnirig-sdruno-cw-skimmer--over-wi-fi-yaesu-cat-over-tcp)).
- **Phone and tablet**: a one-column layout, the audio kept playing with the screen off, and **Mobile mode** for mobile data (about 15 KB/s instead of 35).

All the PC, Mac or phone needs is a browser on the same LAN (or a VPN into it). No dedicated software is required.

```
FTX-1 / FTDX10
 ├─ USB Audio (UAC 1.0) <─────────> ESP32-S3 ──Wi-Fi / HTTPS──> browser / ffplay / VLC
 └─ USB Serial (CP210x / CAT) <───>            ├─ Audio streaming (PCM / ADPCM / Opus / WAV)
                                               ├─ FT8, CW (DeepCW), RTTY (DeepRTTY) decoders in the browser
                                               ├─ CAT control (frequency, mode, filters, tuner, ...)
                                               ├─ Transmit: browser microphone, FT8, TUNE, CW keyer (when enabled)
                                               ├─ Hamlib rigctl / Yaesu CAT over TCP (when enabled)
                                               └─ OTA firmware update
```

> "OTA" in the diagram stands for Over-The-Air: updating the firmware over the network, without a cable (see "OTA update").

## Supported radios (this fork)

The firmware recognises the radio from its answer to the CAT command `ID;` and loads a profile for it.

| | Yaesu FTX-1 | Yaesu FTDX10 |
| --- | --- | --- |
| `ID;` answer | `ID0840;` | `ID0761;` |
| CAT rates tried | 115200, 38400, 4800, 9600, 19200 bps (whatever **CAT-1 RATE** is set to) | the same list; the FTDX10 offers up to 38400 (**CAT RATE**) |
| Receivers | MAIN + SUB (two S-meters, AF gain, squelch, notch and FT8 decoders for each) | one receiver; "SUB" is only VFO-B (frequency and mode) |
| Frequency range accepted | 30 kHz – 470 MHz | 30 kHz – 75 MHz |
| Squelch range | 0 – 255 | 0 – 100 |
| BUSY / TX state | `RI0;` | `BY;` and the read form `TX;` |
| S-meter | `RM0;` (MAIN and SUB) | `RM1;` |
| Menu item written in DATA-USB | `EX010411` USB OUT LEVEL = 100 | `EX010413` DATA OUT LEVEL = 100 |
| USB audio (measured) | UAC 1.0, 48 kHz / 44.1 kHz, 2 ch, 16 bit; L = MAIN, R = SUB | UAC 1.0, 18 formats from 8 to 48 kHz, 1 or 2 ch, 8 or 16 bit; 48 kHz 2 ch 16 bit is used |
| USB descriptor | fits the default 256-byte control buffer | larger: needs `CONFIG_USB_HOST_CONTROL_TRANSFER_MAX_SIZE=2048` (set in `sdkconfig.defaults`) |

Both radios connect the same way: one USB cable carries the two CP210x serial ports (the CAT one is found automatically) and the USB audio codec. The browser page adapts to the radio it reports: on the FTDX10 the SUB receiver controls, the SUB scope and the SUB FT8 decoder are hidden, and 2 m / 70 cm and the C4FM modes are not offered. Each receiver card has a **BAND** and a **MODE** list on one row: BAND shows the band of the current frequency (— outside the amateur bands) and jumps to a band's usual frequency; MODE lists all of the radio's modes.

A radio that answers `ID;` with a model the firmware does not know gets a read-only profile: its frequency and mode are shown, but nothing is ever sent to it except read commands.

> The menu numbers differ between the two radios. For example `EX010411` is USB OUT LEVEL on the FTX-1 but HCUT FREQ on the FTDX10, which is why every menu write belongs to a radio profile.

## Hardware requirements

| Item | Requirement |
| --- | --- |
| Board | ESP32-S3 (tested with the **ESP32-S3-DevKitC-1**; see "Recommended board" below) |
| Flash | **16 MB** for the partition table in [`partitions.csv`](partitions.csv) (two 4 MB OTA slots and a data partition). For a smaller flash, see [Changing the flash size](#changing-the-flash-size) |
| PSRAM | Not required. Used when present (for example an **ESP32-S3-N16R8** board with 8 MB octal PSRAM): large buffers (TLS, Wi-Fi) then go to PSRAM and leave internal RAM free |
| Network | A LAN with Wi-Fi (2.4 GHz) |

> If your module has a flash size other than 16 MB, see [Changing the flash size](#changing-the-flash-size) after setting up the development environment.

### Recommended board

This project targets the **ESP32-S3-DevKitC-1**, a development board from Espressif, the maker of the ESP32. It is an entry-level, inexpensive board and is easy to get from online shops such as Amazon. You can start using it with just a USB cable to your PC.

The author uses a compatible board from Freenove (see "How to connect it" for details). Compatible boards with the same layout (two USB ports, a USB-to-UART bridge, an ESP32-S3-WROOM-1 module) should work the same way.

A bare board can short against metal or wiring around the radio, or collect dust. Putting it in a case is recommended if needed. When choosing one, keep the following in mind.

- Both USB ports must stay usable (see "How to connect it" below for what each one is for).
- You must be able to reach the BOOT / RST buttons on the board.
- On many boards the Wi-Fi antenna is on the board itself, so a resin case is the safer choice over a metal one.

### How to connect it

The ESP32-S3-DevKitC-1 has two USB ports. Use them as follows.

| Port | Connect to | When |
| --- | --- | --- |
| **USB-OTG** | **FTX-1** (audio and CAT) | In normal use |
| **USB-UART** | **PC** | Only for the initial setup and flashing |

The label for each port is printed on the board (the silkscreen), next to the port. On the Freenove board the two ports are labeled, and other boards are likely to be labeled in the same way. Check the label before you connect.

- The port that goes to the FTX-1 is USB-OTG. In normal use you do not need to connect a PC to the USB-UART port.
- Connect the USB-UART port to a PC only to use the serial menu (Wi-Fi settings and so on) and to flash the firmware (see "First-time setup and flashing").
- In normal use, the USB-OTG port goes to the FTX-1, so connect a power source to the **USB-UART port**. It does not need to be anything special: an ordinary USB charger or a USB battery pack is enough (the power consumption is small).
- With an FTDX10 you can instead power the board from the radio's ACC socket through a fused, filtered 5 V converter. See [`docs/acc-power.md`](docs/acc-power.md) (a proposal, not yet tested).
- **Use USB cables that carry data.** A charge-only cable does not work for either port.
- **The connector shapes depend on the board.** The official ESP32-S3-DevKitC-1 has two **Micro-USB** ports (see Espressif's [user guide](https://docs.espressif.com/projects/esp-dev-kits/en/latest/esp32s3/esp32-s3-devkitc-1/user_guide_v1.1.html)), while the FTX-1 has a **USB Type-C** port. Choose the cable or adapter to match the connector on your board and on the FTX-1.
- **The author's setup (one example):** a compatible board from Freenove ([FNK0099](https://store.freenove.com/products/fnk0099), with two **USB Type-C** ports) connected to the FTX-1 with a good-quality data cable that has **USB Type-C on both ends** (not a charge-only cable). Because both sides are Type-C, one such cable is enough.
- The ESP32-S3 acts as the USB host (the parent side), and the FTX-1 is the device it reads from.

> **Do not expose it to the Internet.** The firmware takes a reasonable level of security into account, but it is not designed to have a port open to the Internet (for example by port forwarding on your router). Use it only on a trusted LAN at home. See "Security notes" for details.

## How to approach this project

### Who this is for

People who can shrug and say, "Well, that's about what you'd expect." It is not for anyone who needs polish or thorough support.
If it works, lucky you. If it doesn't, have a look inside and fix it. If you can take it in that spirit, we will get along fine.

### Forks are very welcome

It only contains the features I wanted in order to be lazier. Whatever is missing, please feel free to fork it and build more features for the lazy ham.
I would love to see more improvements out there that make life easier.
For technical evaluations and future improvement ideas (such as on-device FT8 decoding directly on the ESP32-S3), see [`docs/future_ideas.md`](docs/future_ideas.md).

### About issues

Issue reports are welcome. Handling them is **best effort**, though: replies, fixes and new features are not promised.
Please be patient, or, even better, fork it and share what you fixed.

## Disclaimer

This project implements only the features that I, a lazy ham, found necessary to make my own life easier. It is not a general-purpose product and does not try to cover every use case.

- The software is provided "AS IS", without warranty of any kind. There is no guarantee that it works on any particular radio, environment or purpose, and no promise of maintenance, bug fixes or support.
- The author accepts no liability whatsoever for any damage arising from the use of, or the inability to use, this software, including damage to radios or peripheral equipment, loss of data, network or security problems, and any other direct or indirect damage.
- Use it entirely at your own risk. Flashing the firmware, OTA updates and connecting equipment are done on your own judgement and responsibility.
- Complying with the laws and regulations that apply to operating a radio station and to receiving radio signals is your own responsibility.
- This is a personal project. It is not affiliated with, or endorsed by, Yaesu Musen Co., Ltd. or any other product or company mentioned here.

## License

The code is released under the [GNU General Public License, version 3](LICENSE) (GPL-3.0-only; the source files
carry `SPDX-License-Identifier: GPL-3.0-only`). Releases up to 1 December 2026 were MIT and remain so.
The move to the GPL lets the page use GPL decoders derived from WSJT-X, such as [ft8-rs](https://github.com/Eugen68/ft8-rs).
The parts written by pizzamax were received under the MIT License, which allows this; his MIT notice and copyright line are
kept in `LICENSE` (see [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md)).
When you redistribute it or publish a modified version, keep the `LICENSE` file with its copyright lines and give
the source code under the same license.

Part of this project follows the structure of the example code of Espressif's `usb_host_uac` component (Apache License 2.0, the USB Host task in [`main/usb_audio.c`](main/usb_audio.c)), and that part remains under the Apache License 2.0. Details are in [`NOTICE`](NOTICE).
Third-party components fetched at build time (the ESP-IDF and the components under `managed_components`) keep their own licenses. For the projects the FT8 decoder refers to, see "About the FT8 decoder". The CW decoder is a port of DeepCW (MIT License), see "CW decoder"; the AI noise reduction uses HamNoise (MIT License), see "AI noise reduction".

---

## Development environment setup

### Option A: Dev Container (recommended)

A **Dev Container** puts the whole development environment in a Docker container.
ESP-IDF has many installation steps and is awkward to manage in Python, so a Dev Container
sets up "ESP-IDF v6.1 + openssl + the Espressif extension" automatically and gives you the same
build environment on macOS, Linux, and Windows.

**Requirements**:
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- [VS Code](https://code.visualstudio.com/) (extension: [Dev Containers](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers))

```bash
# 1. Get the repository
git clone https://github.com/Eugen68/FTDX10_FTX-1_Network_Remote

# 2. Open the folder in VS Code and choose "Reopen in Container"
#    The first run downloads the Docker image (espressif/idf:v6.1), which takes a few minutes
#    ESP-IDF v6.1, openssl, and the Espressif extension are set up automatically
```

Flashing over USB serial needs the `--privileged` flag (already set in `devcontainer.json`).

> **Note**: With Docker Desktop on macOS / Windows, the USB serial port may not be visible from inside the container. In that case, only build inside the container and flash from the PC side (outside the container). The `build/` folder created by the build is also visible from the PC side as is. For the flashing steps, see "Flashing from outside the container" in "First-time setup and flashing".

### Option B: Local (macOS / Linux)

**Requirements**:

| Tool | Version | Where to get it |
| --- | --- | --- |
| ESP-IDF | **v6.1** | [Installation guide](https://docs.espressif.com/projects/esp-idf/en/v6.1/esp32s3/get-started/index.html) |
| openssl | any (the system one is fine) | macOS: `brew install openssl` / Ubuntu: `apt install openssl` |
| Python | 3.10 or later (ESP-IDF checks this at startup and stops if it is too old) | macOS: `brew install python` / Ubuntu: `apt install python3 python3-venv` / [python.org](https://www.python.org/downloads/) |
| cmake | 3.22 or later (bundled with ESP-IDF) | Same as above |

ESP-IDF components (`espressif/usb_host_uac`, `espressif/usb_host_cp210x_vcp`, `espressif/mdns`, and others) are
downloaded from the [ESP Component Registry](https://components.espressif.com) during `idf.py build`.

```bash
# 1. Install ESP-IDF v6.1 (first time only)
mkdir -p ~/esp && cd ~/esp
git clone -b v6.1 --recursive https://github.com/espressif/esp-idf.git
cd esp-idf && ./install.sh esp32s3

# 2. Get the repository
git clone https://github.com/Eugen68/FTDX10_FTX-1_Network_Remote
cd FTDX10_FTX-1_Network_Remote

# 3. Activate the ESP-IDF environment
source ~/esp/esp-idf/export.sh        # bash / zsh

# 4. Build (the first build downloads the dependent components)
idf.py set-target esp32s3
idf.py build

# 5. Flash the ESP32-S3 (PORT is /dev/cu.usbserial-* or similar on macOS)
idf.py -p PORT flash monitor
```

> A clean build regenerates the embedded HTTPS fallback. The device certificate is kept in NVS.

## Changing the flash size

The default is 16 MB (`CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y` in [`sdkconfig.defaults`](sdkconfig.defaults)).
If your module is different, change the following.

1. In [`sdkconfig.defaults`](sdkconfig.defaults), change `CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y` to match your module
   (for example `CONFIG_ESPTOOLPY_FLASHSIZE_8MB=y` for 8 MB).

2. Rebuild:

   **Option A (Dev Container)**: run in the VS Code terminal (inside the container)
   ```bash
   idf.py fullclean && idf.py build
   ```

   **Option B (local)**: run in a terminal with the ESP-IDF environment activated
   ```bash
   source ~/esp/esp-idf/export.sh
   idf.py fullclean && idf.py build
   ```

> The partition table is [`partitions.csv`](partitions.csv): two 4 MB app slots and an 8 MB data partition for a 16 MB flash. For an 8 MB flash, make both app slots 0x300000 (3 MB) and shrink or drop `storage`; for 4 MB, go back to two 0x1A9000 slots and drop `storage` (the app must stay below that size).

## First-time setup and flashing

### 1. Build and flash

Credentials (Wi-Fi password and OTA password) do not have to be built in. You can build and flash as is.

Connect **only the USB-UART port** of the ESP32-S3 to the PC, then run the following. Replace `PORT` with the name of the ESP32-S3's serial port as seen from the PC.

```bash
idf.py build
idf.py -p PORT flash monitor
```

| OS | Example `PORT` | How to find it |
| --- | --- | --- |
| macOS | `/dev/cu.usbserial-0001` | `ls /dev/cu.usb*` |
| Linux | `/dev/ttyUSB0` | `ls /dev/ttyUSB*` |
| Windows | `COM3` | "Ports (COM & LPT)" in Device Manager |

- Unplug and replug the cable: the name that disappears and reappears is the ESP32-S3's port.
- If no port appears, you may need the driver for the board's USB-UART chip (CP210x).
- To leave `idf.py monitor`, press `Ctrl` + `]`.

#### Flashing on Windows with a double click

[`tools/scrie_firmware.bat`](tools/scrie_firmware.bat) (Romanian prompts) installs esptool if needed, lists the COM ports, and either updates the app while **keeping** the Wi-Fi and passwords (`ota_data_initial.bin` at 0xf000 and the app at 0x20000) or writes the whole merged image (which **erases** the settings, for a new board). Put it in the folder with the `.bin` files from `build/`, with `network_remote-merged.bin` from the merge command below and a copy of `network_remote.bin` named `network_remote_ota.bin`.

> Writing the merged image at 0x0 also overwrites the NVS partition (0x9000), so the settings are lost. To update a configured board, write only the app, or use OTA.

#### Flashing from outside the container

If the USB serial port is not visible from inside the Dev Container, build inside the container and flash only from the PC side.

```bash
# Inside the container (build, and create the file used for flashing)
idf.py build
idf.py merge-bin -o network_remote-merged.bin  # creates build/network_remote-merged.bin

# On the PC side (outside the container). Install esptool once, then flash
python3 -m pip install esptool
python3 -m esptool --chip esp32s3 -p PORT write-flash 0x0 build/network_remote-merged.bin
```

After flashing, open the ESP32-S3's port with any serial monitor you like, such as Tera Term (115200 bps).

### 2. Interactive setup over the USB UART serial console (stored in NVS)

Settings such as the Wi-Fi network and passwords are stored in the ESP32-S3's **NVS** (Non-Volatile Storage: an area inside the microcontroller that keeps its contents when the power is off).
After flashing, or at boot, connect a PC to the USB-UART port and open a serial monitor for the ESP32-S3 (`idf.py monitor`, Tera Term, and so on).

- **First boot (Wi-Fi not configured)**: the configuration menu opens automatically.
- **Already configured**: a 3-second countdown is shown at boot. Press `c`, `m`, or `Enter` to enter the configuration menu. You may also press the BOOT button, but **only after the board has started**. If you hold it down during a reset or power-up, the board starts in flashing mode instead of running the firmware, and the menu does not appear.

```text
**************************************************
*       FTDX10 / FTX-1 Network Remote Configuration Menu       *
**************************************************

==================================================
           CURRENT RUNTIME CONFIGURATION
==================================================
 1) Wi-Fi SSID       : (not set)
 2) Wi-Fi Password   : (empty / disabled)
 v) Wi-Fi networks   : 0 saved (up to 5)
 3) OTA User ID      : ota
 4) OTA Password     : (empty / disabled)
 9) Users            : none: create the admin (9)
 h) Host name        : trx-remote.local
==================================================
Options:
  1: Set Wi-Fi SSID
  2: Set Wi-Fi Password
  v: Saved Wi-Fi networks (up to 5, each with a priority; saved at once)
  3: Set OTA User ID
  4: Set OTA Password
  9: Users: list them; create the admin when there is none (saved at once)
  0: Reset an admin's password (recovery; saved at once)
  h: Set Host name (mDNS / DHCP)
  5: Show passwords in plain text
  6: Save to NVS and Restart device
  7: Exit and continue boot without saving
  8: Erase NVS configuration (Reset to defaults)
--------------------------------------------------
Enter selection (0-9, h):
```

While the board has no user account, the menu first asks for the **admin account** (user name, default `admin`, and a
password of at least 6 characters). It is saved at once. Press Enter at the password to skip it and create the admin in
the web page instead (see "User accounts and roles").

Then set at least these two.

1. Enter `1`, then the Wi-Fi SSID.
2. Enter `2`, then the Wi-Fi password (shown masked).

Then set the following as needed.

- `9`: list the user accounts (and create the admin when there is none)
- `0`: reset an admin's password, if it is lost (recovery)
- `3` / `4`: the OTA update user ID and password (the password must be at least 12 characters)
- `h`: the host name (the default is `trx-remote`; see "Host name (mDNS)" below)
- `v`: more Wi-Fi networks (see "Several Wi-Fi networks" below)

Finally, enter `6` to run "Save to NVS and Restart device". **Nothing takes effect until you save with `6`.**

> **A login is required.** The page never opens without one. Until the first admin exists, the page shows only the
> form that creates it: create it right after the first start, before anyone else on the LAN can.
>
> The SSID and passwords accept only half-width alphanumerics and symbols (ASCII). Other characters, such as letters with diacritics (ă, î, ș, ț), cannot be entered.

#### Several Wi-Fi networks

Up to five networks can be saved, for example the home network and a phone hotspot for portable use. Network 1 is
the SSID and password of options `1` and `2`; option `v` lists all five and changes networks 2 to 5 (SSID, password,
`CLEAR` deletes one) and the priority of each, 1 to 9 (default 5). Option `v` saves at once; the board uses the list
at its next start.

- With one network the board joins it directly, as before (a hidden SSID works too).
- With several, the board scans every channel before each connection and joins the saved network in range with the
  highest priority; among equal priorities the one with the strongest signal. Several access points with the same SSID:
  the strongest one.
- A network that fails three times in a row (for example a wrong password) is passed over while another saved one is
  in range. If none is in range (or the SSID is hidden), the board tries them by name in turn.
- The board does not roam while connected: it chooses again only after the link drops (a roam would interrupt TX).
- Erase (`8`) clears the extra networks too. Settings → info and `/status` show the network, channel and access point
  in use.

#### Own access point (field use)

When no saved network is reachable at boot (30 s) or the link has been down for 60 s, the board opens its own Wi-Fi
access point **`YaesuBridge-XXXX`** (the last four hex digits of its MAC), WPA2, and serves the normal page at
**https://192.168.4.1/** (login and roles unchanged; `trx-remote.local` answers there too).

- It needs its password, set in serial menu `v` → `A` (8 to 63 characters; `CLEAR` turns it off). Without one the
  access point stays off and the log says so: it is never open.
- While it is on, the board retries the saved networks every 30 s and closes the access point once one connects, but
  not while transmitting (it waits until TX is idle).
- Wi-Fi settings stay in the serial menu; the access point has no setup page.

> **Benefit when publishing on Git**: all passwords are stored in the microcontroller's NVS (non-volatile memory). No private settings remain in the Git repository or in build artifacts, so you can publish the source or share binaries safely.

### 3. Check it in the browser

1. After the restart the device connects to Wi-Fi, and the serial monitor log shows `Got IP: x.x.x.x` and `Open https://trx-remote.local/`.
2. Turn on the FTX-1 and connect the ESP32-S3's **USB-OTG port** to a USB port on the FTX-1 (see "How to connect it").
3. In a browser on a PC / Mac on the same LAN, open `https://trx-remote.local/` (or `https://<the IP shown in the log>/`). Use `https://`, not `http://`.
4. Because the certificate is self-signed, **a warning appears**. This is your own device on your own LAN, so check the details and continue (accept) (see "Self-signed certificate").
5. The login page opens. Log in with your account (on the first start: create the admin account there, if you did not in the serial menu).
6. Press **POWER / PLAY** to start playing the received audio. The button changes to `PWR OFF / STOP`; press the same button again to stop.

If it does not work, see "Troubleshooting".

## Wired network (W5500 Ethernet, optional)

For a board with a W5500 SPI Ethernet chip (some ESP32-S3 boards have one, with PoE as an option). It is off in the
default build: turn it on in menuconfig, **USB Audio Streamer → W5500 Ethernet (optional)**, set the six pins from the
board's schematic, and add `espressif/w5500: ^1.0.0` to `main/idf_component.yml` (left out by default, so the build
does not update the USB host components).

- Ethernet gets its own address by DHCP, with the same host name. While the cable is in and it has an address it
  carries the board's traffic; Wi-Fi stays connected as the fallback. A pulled cable moves the traffic back to Wi-Fi.
- The page, the servers and mDNS (`trx-remote.local`) answer on both addresses. Settings → info shows the Ethernet
  address, and `/status` has it as `eth_ip`.
- At boot, when no Wi-Fi network answers within 30 s, the board still starts if Ethernet has an address. A Wi-Fi
  network must still be saved (serial menu `1`).
- Default pins (free on the N16R8): SCLK 4, MOSI 5, MISO 6, CS 7, INT 15, RST 16, SPI3. They avoid GPIO19/20 (USB),
  33–37 (octal PSRAM), the strapping pins and the FTDX10 ACC scope pins (10, 11, 13, 14, 38, 39). A board whose W5500
  uses the ACC scope pins cannot read the FTDX10 scope.
- Not yet tested on a board with a W5500.

## Host name (mDNS)

While no host name is stored in NVS (first boot, or after erasing the configuration with `8`), the host name is `trx-remote`.
It is reachable at `https://trx-remote.local/` through **mDNS** (Multicast DNS: a way to reach a device on the same LAN as "name.local" without a DNS server; using [`espressif/mdns`](https://components.espressif.com/components/espressif/mdns)).
The same name is also sent as the DHCP host name (the name shown in your router's client list).
On upgrade, a stored `ftx-1c` factory default is used as `trx-remote` in memory. Custom host names
are kept.

### Changing the host name (serial menu)

1. Open the menu in the serial monitor (automatic when Wi-Fi is not configured; otherwise press `c` / `m` / `Enter` within 3 seconds after boot).
2. Enter `h`, then the host name **without** `.local`. Press Enter alone to keep the current value.
3. Enter `6` (Save to NVS and Restart device). **The change takes effect only after saving and restarting.** Leaving with `7` discards it.

```text
Enter selection (0-9, h): h
Enter Host name without ".local" [Current: trx-remote] (a-z, 0-9, '-'; DEFAULT to reset; Enter to keep): radio-shack
-> Host name set to: radio-shack.local
```

- Allowed: lowercase `a-z`, `0-9` and `-`; no `-` at the start or end; up to 63 characters. Names with uppercase letters, `_`, spaces or `.` are rejected ("Rejected" is printed) and the old value is kept.
- Enter `DEFAULT` to go back to `trx-remote` (option `8`, "Erase NVS configuration", also resets it together with the other settings).
- If the stored value is invalid for any reason, it is replaced by `trx-remote` at boot.
- The URL is also printed in the boot log as `Open https://<host name>.local/`.
- Update bookmarks and commands (`ffplay`, `curl`, and so on) to the new name. The old name no longer works.

### Notes

- **Certificate names**: the device certificate covers `<host name>.local`, `<host name>` and the board’s IPv4 address at generation time. After you change the host name, the next boot makes a new certificate for it (the browser asks to accept it once more; a certificate installed as trusted has to be installed again). `/status` shows `cert_covers_host`.
- **Duplicate names**: if another device with the same name is on the LAN, mDNS may automatically rename this one, for example `trx-remote-2.local`. When you use several units, give each a different host name.
- **Browser state**: a new host name is a different site for the browser, so you have to log in (Basic authentication) and accept the certificate again.
- macOS, iOS, Windows 10 and later, and recent Linux (avahi) resolve `.local` out of the box.
- Where it does not resolve, use the IP address shown in the log.

## Usage

### S-meter

The S-meter reads the radio's own meter over CAT (`RM0;` / `RM1;`, every 100 ms; the board holds the recent peak
between the page's reads). The raw value (0-255) is turned into dB with Hamlib's calibration tables, interpolated
between their points: `FTX1_STR_CAL` for the FTX-1, Hamlib's generic Yaesu table for the FTDX10 (Hamlib has none
of its own for it); both put S9 at 130. The face shows S0-S9 at 6 dB per S unit on 60 % of the arc and S9 to
S9+60 dB on the rest. A faint red **peak needle**
follows the needle up, holds the highest point for 1.5 s, then falls back to it; the reading then adds the peak
(`S5 · pk S9+35dB`). Double-click a meter to hide or show the peak needle (remembered in this browser).

### SWAP, A→B and A←B

**SWAP (A↔B)** (**A / B** on the FTDX10), **A→B (A=B)** and **A←B (B=A)** overwrite a VFO, so they act only on a
**double click** (a double tap on a phone): a single click or tap does nothing but outline the button in amber
for half a second, waiting for the second one.

### Split

**SPLIT** (beside SWAP and A→B) turns split on or off: receive on MAIN, transmit on SUB. It
lights up whenever the radio transmits on SUB, also when split was set on the radio itself.
**SPLIT +1k** copies MAIN to SUB, puts SUB 1 kHz up and turns split on. Neither button keys the
radio, and the change is refused while the radio transmits.

### Yaesu CAT on the COM port (serial menu `o`)

The board's **COM** socket (the USB-serial one, where the serial menu runs) can answer **Yaesu CAT** like the radio,
for programs on that PC: OmniRig, WSJT-X, Log4OM, N1MM. No network and no virtual COM port are needed.

1. In the serial menu, **o**, then `ON` (38400 baud) or a baud rate (4800 … 115200), then **6**.
2. After a restart the serial menu still opens for the first 3 s, at 115200, but only with **Enter** (or BOOT):
   a program on the port keeps sending CAT commands, and the other keys (m, c, Space) could open the menu then
   and stop the boot there. Then the board prints one
   line ("COM port: Yaesu CAT at … baud"), and from there the port speaks only CAT (nothing else is printed on it,
   not even the USB driver's messages). The board's log goes to the
   page's **BOARD LOG** (it is kept automatically in this mode).
3. Close the serial terminal first (a COM port can be open in one program only). In the program, choose that COM port, the FTDX10 or FTX-1 profile and the same baud rate. Set **DTR** and **RTS**
   to off / low: on many ESP32-S3 boards those lines reset the board.

It answers exactly as the network Yaesu CAT server (the same reads from the board's state, the same writes, and
with **full access** (`f`) the same pass-through to the radio, TX included, with the same TX0 after the TX time
limit). The network server (`y`) can stay off. To get the menu back permanently, press Enter in the first 3 s after
a restart (close the CAT program first) and choose `OFF` with **o**.

### Board log (BOARD LOG)

With **b** in the serial menu (off by default) the board also keeps its own log, the lines the serial port
shows, in 32 KB of PSRAM. The **BOARD LOG** section at the bottom of the page (under CAT LOG) then shows it
live while it is open, with **pause** and **CLEAR**, and takes a few diagnostic commands:

- `status`: firmware, uptime, Wi-Fi, internal RAM and PSRAM, CAT, TX, ACC, NET rigctl and Yaesu CAT in three lines
- `log none|error|warn|info|debug`: how much is logged (until the next restart)
- `cat FA;MD0;`: CAT commands to the radio, through the CAT console's allow-list (only with the CAT console on);
  the answers show in the CAT LOG
- `reboot` (asks first), `help`

Wi-Fi, passwords and the TX settings cannot be changed from here. While the log is off the section is hidden.

### Frequency in the card titles

Each receiver card shows its frequency in the title, beside **VFO-A** / **VFO-B** (on the FTDX10, the VFO the MAIN
card shows), so it stays in view on a phone when the large display is scrolled away.

### Recent frequencies (RECENT)

Right of the S-meter, **RECENT** lists the last 5 frequencies the receiver stayed on for at least 5 s, newest on
top (the one you are on now in green). Coming back to one (within 1 kHz) moves it to the top. Each one keeps the mode it was used in (not shown; it is in the tooltip,
and changing the mode while you stay on the newest one updates it). A click tunes the receiver there and sets that
mode (on the FTDX10, the VFO the MAIN panel shows; a list kept by an earlier version has no mode and tunes only), and
the small **✕** beside it removes it from the list. The list is kept in this browser. On a phone it sits under
the meter.

### Settings (⚙)

The controls you set once and rarely change are in the **Settings** dialog (the ⚙ gear in the header), out of the way of the
radio's controls. They keep saving as before. Those marked *board* are kept on the board (`/prefs`) and follow
you to any browser or phone; the others belong to the computer or phone you use (its sound devices, its
link) and are kept in that browser:

- **Page:** **Full screen (this browser)**, the VFO display font (*board*), **Reset UI settings**. Full screen hides
  the phone's status bar and its navigation bar (the three buttons); a swipe from the edge of the screen shows them
  for a moment. A browser enters full screen only on a tap, so after a reload or a return from another app the page
  goes back to it on the next tap. iPhone Safari has no full screen for a web page, so the option is not shown there.
- **Audio:** stream rate and codec (PCM / compressed), audio output device, latency.
  Under them, **Audio statistics** (refreshed every 2 s while the tab is open): gaps, late reads and the longest
  wait for data, the cushion, the playout engine with its cuts, catch-ups and slow-downs, the received rate, this device's audio clock and output
  latency, the browser's network type when it reports one, and the board's side of the stream (chunks, slow sends,
  its buffer, USB input). **Copy** puts them on the clipboard as text, to compare links or send them (a phone has
  no console).
- **Station** (named FT8 before): My call, My grid and QTH (*board*). My call is used by FT8, by the CW keyer macros
  (`{mycall}`) and by the CW and RTTY decoders, which leave My call out of their call scores (they had a field of
  their own before). My grid takes 4 or 6 characters (KN27 or KN27OK): FT8 messages send the first 4, the ADIF log
  keeps all 6 (MY_GRIDSQUARE). QTH is free text (up to 19 characters) for the CW keyer macros (`{qth}`).
- **Decoders & Log:** FT8, CW and RTTY, each with a tick (*board*). One unticked disappears from the receivers'
  DECODER selectors and stops on a receiver that uses it. **FT8 LOG table** shows or hides the FT8 LOG section
  under the decoders (*board*); hidden, the worked-today marks still work.
- **TX / mic:** microphone, PTT key, compressed uplink, SSB processing, echo cancel, noise suppression, monitor.
- **Network:** NET rigctl (on, port, trace), Yaesu CAT (on, port, trace), TCI (on, port, read-only, allowed clients),
  the allowed client IPv4, Log4OM UDP
  (PC address and port), the ACC Scope page (on, port) and the CAT console (*board*). Admins see them; changing
  them needs the **TX password** (serial menu), which the board checks (`POST /netcfg`, the owner's decision of
  2026-12-04). Remote TX may stay off and **Authorize TX** is not needed (before 2026-12-06 it was, so a board with
  remote TX off could not change them); with no TX password set, the tab says so and stays read-only. They are
  saved on the board and used from the next restart (**Restart the board now**). Not saved while transmitting (the
  page retries after the frame). Wi-Fi, passwords, remote TX, the TX and SWR limits, the host name, Yaesu CAT full
  access and TCI transmit stay in the serial menu; the tab shows them.
- **Wavelog:** the board's Wavelog client (see "Wavelog (instead of WaveLogGate)"). Everyone logged in sees its
  state; an operator can retry and send ADIF; the settings and Test connection are the admin's.
- **About:** the board's state from `/status` in a few lines (firmware, uptime, Wi-Fi, internal RAM, streams, its IP address,
  NET rigctl / Yaesu CAT, HTTPS connections, TX, FT8 clock), refreshed every 3 s while it is open, and a link to
  the full JSON.

The TX password, TX limit, SWR limit and Wi-Fi stay in the serial menu. On a phone the
header is compact, upright or on its side: the title (upright, only "FTDX10 / FTX-1") and the CAT / BUSY / RX
lights on one line, the buttons on the next. In a narrow
PC window the buttons go under the title. On a PC the buttons sit on the right, on the title's line (the build line
under the title), and stay on the right when a narrow window puts them under it. On a phone the
dialog fills the screen. Esc, ✕ or a click outside closes it; it opens again on the last tab.

### Front end: pre-amp, attenuator, RF gain, AGC

The receiver boxes **AF GAIN / SQL**, **MANUAL NOTCH**, **FRONT END**, **NOISE / DNR / DNF** and **WIDTH / IF SHIFT**
open and close like the DSP settings panel: tap or click their title bar (▼ open, ▶ closed). Each box keeps its
state in this browser (open by default); **Reset UI settings** opens them all again.

Below the notch, each receiver has a **FRONT END** row read from the radio every 5 s and after each change:

- **AMP** (MAIN only): IPO / AMP1 / AMP2. On the FTX-1 the CAT pre-amp command is per band and follows MAIN's frequency: IPO / AMP1 / AMP2 on HF and 50 MHz, OFF / ON on VHF and on UHF. The FTX-1 keeps a separate IPO for SUB, but CAT reaches only MAIN's, so set SUB's on the radio.
- **ATT** (MAIN only): OFF / 6 / 12 / 18 dB on the FTDX10, OFF / ON on the FTX-1.
- **RF GAIN**: 0–255.
- **AGC**: OFF / FAST / MID / SLOW / AUTO. In AUTO the radio reports which speed it chose (AUTO-FAST / -MID / -SLOW).

On the FTX-1, RF GAIN and AGC are separate for MAIN and SUB; the FTDX10 has one receiver. These are receive settings only.

### Noise, width and IF shift

Under FRONT END, each receiver has two more boxes, read the same way:

**NOISE / DNR / DNF**, on one row:

- **NB** (noise blanker): OFF or level 1–10 (0–10 on the FTDX10, which has a separate ON/OFF).
- **DNR**: OFF or level 1–15 on the FTDX10, 1–10 on the FTX-1.
- **DNF** (auto notch): ON / OFF.

**WIDTH / IF SHIFT**, one slider under the other:

- **ROOF** (FTDX10 only, at the top; the FTX-1 has no roofing filter command): the roofing filter, 12 kHz,
  3 kHz, 500 Hz or 300 Hz (CAT `RF`). 300 Hz needs the optional filter; the list always shows what the radio reports.
  After you move **WIDTH**, ROOF shows no filter (it no longer matches the width) until you pick one or the radio's
  filter changes; picking any filter, the one already shown too, sends it again.
- **WIDTH**: the receiver filter width (CAT `SH`), in the steps of the radio's bandwidth chart for the mode,
  shown in Hz. SSB has 23 steps from 300 Hz to 4 kHz; CW, RTTY, DATA and PSK 21 steps from 50 Hz to 4 kHz.
  AM and FM have fixed widths: the slider is greyed out and shows `fixed`. `default` means the radio uses
  the mode's default width (on the FTDX10 it depends on the roofing filter).
- **IF SHIFT**: −1200 to +1200 Hz in 20 Hz steps. Double-click the slider or press **0** to centre it.

All are read from the radio every 5 s and right after a change, so a change made on the radio shows up too.
On the FTX-1 they are separate for MAIN and SUB; on the FTDX10 they apply to its one receiver (the width is
the active VFO's).

### FTDX10: A / B (one receiver)

The FTDX10 has one receiver and two VFOs, and its **A/B** key selects the VFO it receives and transmits on
(CAT `VS`). The page works the same way:

- The page's **A / B** button (where the FTX-1 has SWAP) swaps VFO-A and VFO-B (CAT `SV`), so you hear the
  other frequency at once and VFO-A, which remote PTT uses, takes it. (CAT `VS` would move the display to
  VFO-B but leave the receiver on VFO-A's frequency.) The page also follows the radio's own **A/B** key.
- On a PC every slider also moves with the **mouse wheel**: one notch is one step (up = more), the same as a drag;
  the page does not scroll while the pointer is on a slider.
- The left panel always shows and changes the **active** VFO: band, mode, dial, arrows, step, ZIN and direct entry.
  It turns green and reads **VFO-B (A/B)** while VFO-B is active. The screen keeps VFO-A above and VFO-B below,
  with the active one framed in green. There is no separate VFO-B card on the FTDX10: **TX & RX SETTINGS** sits in
  the left column under the VFO-A panel (the screen and scope take the rest of the width; on a phone it follows
  VFO-A), with the TX panel and, under it, the AF GAIN / SQL, MANUAL NOTCH, FRONT END, NOISE / DNR / DNF and WIDTH / IF SHIFT boxes.
- FT8, the scope and recordings follow the active VFO.
- **Remote PTT (and FT8 transmit) works on VFO-A only**: with VFO-B active the TX panel reports
  "Select VFO-A (A/B) for remote PTT", and VFO-B becoming active while transmitting releases PTT.
- The FTDX10 reports MD0 / FT for the active VFO (MD1 for the other); the board maps them to VFO-A / VFO-B
  for the page. NET rigctl (Log4OM) is unchanged and still assumes VFO-A is active.

The FTX-1, with two receivers, keeps its MAIN and SUB panels and SWAP.

### Endpoints

All of them require a login (session cookie, API token or HTTP Basic) and a role; see "User accounts and roles"
below. A request without a login gets 401 (JSON), one whose role is too low 403.

| Path | Description |
| --- | --- |
| `/` | Browser player |
| `/status` | Stream state and diagnostics (JSON): firmware version (`version`), build time (`build`), the board's IPv4 address (`ip`; the optional Ethernet's in `eth_ip`), audio format, uptime, heap (`heap_free` / `heap_min` / `heap_block`; these include PSRAM if it is enabled), internal-RAM-only heap (`int_free` / `int_min` / `int_block`; `int_min` is the lowest since the end of the boot), the main DRAM heap alone (`dram_free` / `dram_min`, without the 32 KB DMA pool and the RTC RAM), Wi-Fi `rssi`, `ssid`, `wifi_ch` (channel) and `bssid` (the access point the board joined; with several access points on one SSID it joins the strongest, scanning every channel), stream send statistics (`stream.slow_sends` / `stream.max_send_ms`, `stream.stuck_ends`: streams the board ended because their link stayed stuck for 4 s, and others), the CAT commands the radio refused: `cat_rejected_commands` (count since boot), `cat_last_rejected` (the last one, e.g. `"BP00;"`) and `cat_last_rejected_age_s` (seconds ago, `null` if none), and the last USB audio problems: `stream.usb_last_loss` (the radio's USB audio input stopped: `device disconnected`, `RX restore failed` or `RX pause failed`) and `stream.usb_last_reset` (the board power-cycled the USB port: `no audio input` or `CAT ID missing`), each with `age_s` and the internal RAM at that moment (`int_free`, `int_min`), `null` if it did not happen since boot. Listeners: `listeners`, `max_listeners`, `listeners_refused` and `listener_list` (`id`, `codec`, `rate`, `ch`, `age_s`, `chunks`, `net_drop_ms`, `overflows` each); `stream` is the listener given by `?stream=<id>` (default: the newest) |
| `GET /sm` | Only the S meters and TX (JSON: `connected`, `tx`, `s_main`, `s_sub`, 0-255), about 60 bytes (listener); the page's Mobile mode reads it 4 times a second between the `/cat` reads |
| `POST /cat` | Controls the radio (frequency, mode, volume, and so on; JSON, `X-Requested-With: ftx1` required) |
| `GET /log` | QSO log state (JSON): `ready`, `count`, `bytes`, `max_bytes` |
| `POST /log` | Store one FT8 QSO (JSON: `call`, `grid`, `sent`, `rcvd`, `freq` in Hz, `on` / `off` as UTC `YYYYMMDDHHMMSS`, `mycall`, `mygrid`; `X-Requested-With: ftx1` required). Every field is checked; see "FT8 QSO log (ADIF)" |
| `/log.adi` | The FT8 QSO log as an ADIF file (503 while transmitting) |
| `GET /log.json?last=N` | The last N QSOs (1–200, default 100) as JSON: `count` and `records` (`o` = byte offset in the log, `c` = CRC-32 of the record, `a` = the ADIF record); 503 while transmitting |
| `GET /syslog?since=N` | The board's log from byte N (serial menu `b`), as text; `X-Log-Next` gives the N for next time. 404 while the log is not kept |
| `POST /syscmd` | One diagnostic command as text (`help`, `status`, `log none\|error\|warn\|info\|debug`, `cat <commands>`, `reboot`; `X-Requested-With: ftx1` required) |
| `GET /netcfg` | The network settings the Settings → Network tab can change, and the serial-menu-only ones for display (never a password) |
| `POST /netcfg` | Change them: JSON with `pass` (the TX password, checked by the board) and any of `rigctl_on`, `rigctl_port`, `rigctl_trace`, `rigctl_ro`, `rigctl_allow`, `yaesu_on`, `yaesu_port`, `yaesu_trace`, `yaesu_ro`, `yaesu_allow`, `tci_on`, `tci_port`, `tci_ro`, `tci_allow`, `cat_console`, `log_udp_ip`, `log_udp_port`, `acc_web_on`, `acc_web_port`; saved, used from the next restart. 400 on an invalid value, 403 with a wrong TX password or none set (remote TX may be off), 503 while transmitting (`X-Requested-With: ftx1` required) |
| `POST /log/edit?o=…&c=…` | Replace that QSO with the one in the body (the same JSON as `POST /log`); with `&del=1` and an empty body, delete it. 409 if the record changed since `/log.json`, 403 with TX disabled, 503 while transmitting (`X-Requested-With: ftx1` required) |
| `POST /reboot` | Reboot the ESP32-S3 (JSON, `X-Requested-With: ftx1` required) |
| `/stream.pcm` | Raw PCM (little endian). The format is reported in the `X-Sample-Rate` / `X-Channels` / `X-Bytes-Per-Sample` headers; `X-Stream-Id` names this listener. 503 with `X-Reason: listeners-full` when the most listeners are already receiving, `X-Reason: low-memory` while internal RAM is short |
| `/stream.wav` | With a WAV header (indefinite length). For external players |
| `POST /ota` | Firmware update (admin, or the OTA credentials of the serial menu; see "OTA update" below) |
| `GET /login`, `POST /login` | The login page; log in with JSON `{"user":…,"pass":…}` (sets the session cookie). While there is no account at all, `{"user":…,"pass":…,"setup":true}` creates the first admin |
| `POST /logout` | End the session |
| `GET /me` | Who is logged in: `user` (`id`, `name`, `role`, `tx`, `may_tx`, `token`), `via` (`session`, `token`, `basic`); 401 with `"setup":true` while the first admin has to be created |
| `GET /users`, `POST /users` | User administration (admin): JSON `op` = `add` (`name`, `pass`, `role`, `tx`), `edit` (`id`, any of `role`, `tx`, `pass`), `delete` (`id`), `token` (`id`; answers the new token once), `untoken` (`id`). Any user: `password` (`old`, `pass`) for their own password |
| `GET /wavelog` | The Wavelog client's state (JSON: `queue`, `radio`, `qso`, `test`, `qsy`, `ws`, `udp` …); for an admin also `cfg`, the settings without the key (`key_set`, `key_hint`: its last 4 characters) |
| `POST /wavelog` | Change the Wavelog settings (admin; JSON: any of `enabled`, `radio_push`, `qso_upload`, `verify`, `url`, `key`, `key_clear`, `station`, `radio`, `qsy_on`, `qsy_port`, `ws_on`, `ws_port`, `udp_on`, `udp_port`, `allow`). Saved in NVS, used at once; 503 while transmitting (`X-Requested-With: ftx1` required) |
| `POST /wavelog/op` | `{"op":"test"}` checks the saved URL and key and lists the station profiles (admin), `"retry"` sends the waiting QSOs now (operator), `"clear"` empties the queue (admin) |
| `POST /wavelog/qso` | ADIF text (a header and up to 8 KB of records) queued for upload to Wavelog (operator; `X-Requested-With: ftx1` required). 409 while QSO uploads are off |
| `http://…` (port 80) | Redirects every request to the same host over `https://` (so typing just the IP or `trx-remote.local` works). Serves nothing else and asks for no login |

Example with an external player (48 kHz / 16 bit / mono):

```
ffplay -nodisp -tls_verify 0 https://trx-remote.local/stream.wav
```

### Log4OM and WSJT-X over Wi-Fi (Hamlib NET rigctl)

In the USB serial menu, use **n** to enable NET rigctl, **r** to change its TCP port
(default **4532**), **i** for the allowed clients (IPv4 addresses or CIDR ranges, comma separated, e.g.
`192.168.1.0/24,10.8.0.5`; empty = any) and **e** for read-only (reads answered, every frequency, mode, VFO or
split change refused). Use **6** to save and restart. The server is off by default and accepts up to two clients.
Settings → Network in the page (admin, with the TX password) changes the same settings.

- **Log4OM** — open the CAT settings, choose **Hamlib** as the CAT engine and
  **NET rigctl** as the rig model. Set the connection to the board's IPv4 address
  and TCP port, for example `192.168.55.138:4532`.
- **WSJT-X** — go to **Settings → Radio**, set **Rig** to **Hamlib NET rigctl**
  and **Network Server** to the board's `IP:4532`. For **PTT Method** use
  **None** if offered, or **VOX** with the radio's VOX disabled for receive-only
  use. **Test CAT** verifies the connection. NET rigctl cannot key or unkey the radio.
- **Hamlib CLI** — run `rigctl -m 2 -r 192.168.55.138:4532 -vvvv f m v s t get_powerstat`.
  The authenticated HTTPS `/status` endpoint includes the `rigctld` enable/listen state,
  port and client, command and rejection counts.

Rejected requests appear in the serial log with the client IPv4 address, request and
response. The latest rejection is available as `rigctld.last_rejected` in HTTPS
`/status`. To trace successful requests as well, enable **d** in the serial menu and
save with **6**. The 1.9.42 Log4OM test firmware starts with tracing enabled. Use **d**, then **6**, to turn it off after the test.

If a client stops reading and a reply cannot be queued within one second, the
server closes that connection. TCP keepalive detects lost idle peers. HTTPS `/status` reports the current lwIP socket
descriptor count and limit under `lwip`. The `rigctld` section reports its own
listener and client socket count, admitted connections opened and closed, and
accept/send errors and send timeouts. The counts are snapshots of open socket
descriptors, so closed TCP connections in TIME_WAIT are outside the count.

Frequency and mode setters accept an optional VFO before their values, for example
`F VFOA 7025000` and `M VFOA CW -1`. They update that side directly while the active
VFO stays selected. A mode width of `-1` or `0` leaves the radio to handle its filter
without a separate CAT filter command. An explicit split request such as
`S VFOB 1 VFOA` selects VFO-B for receive and VFO-A for transmit.

NET rigctl is plain TCP with no password. Use it only on a trusted local network
or over a VPN. Keep the port off the public Internet. Clients can change frequency,
mode, VFO and split only while CAT confirms reception. The service rejects PTT
commands even when transmit through the web interface is enabled. Frequencies use
whole Hz. Mode sets accept an available filter width, `0` for normal or `-1` to leave
the width alone. For an adjustable filter, a reported width of `0` means the
station returned its default code or the width has yet to be read. All getters use
cached CAT state. When this feature is enabled, the existing CAT refresh also reads
the active VFO, transmit VFO and filter settings one command at a time.

### OmniRig (SDRuno, CW Skimmer …) over Wi-Fi (Yaesu CAT over TCP)

OmniRig talks only to COM ports. The board can act as the radio on a TCP port, and a virtual
COM port on the PC connects OmniRig to it:

```
Program → OmniRig (FTDX10 or FTX-1 profile) → COM10 (virtual) → Wi-Fi → board, TCP 4533 → radio
```

1. In the USB serial menu, use **y** to enable the Yaesu CAT server, **u** to change its TCP
   port (default **4533**), **j** for its allowed clients (IPv4 / CIDR list, its own) and **w** for read-only
   (TCP clients: every write refused, and no full access; the COM port keeps its writes). Save with **6**. The
   server is off by default and accepts up to two clients.
2. On the PC, create a virtual COM port mapped to TCP, for example with
   **HW Virtual Serial Port** (HW group): a new port such as **COM10**, connected to the board's
   IPv4 address and port `4533`. com0com with hub4com works as well.
3. In **OmniRig**, set Rig 1 to the radio's profile (FTDX10 or FTX-1) on **COM10**. The baud rate
   setting is not used on a virtual port, but choose one (for example 38400). Set **DTR** and
   **RTS** to **Low**, **Poll interval 1000 ms** and **Timeout 4000 ms**. With the default 500 ms,
   a cycle of eight commands through the virtual COM port and Wi-Fi does not always fit, and
   OmniRig (and CW Skimmer) flip between on-line and off-line. Set this on every rig in OmniRig
   that uses the board.
4. Point the programs at OmniRig Rig 1. Several programs can share it, for example **SDRuno**
   following the radio's frequency and **CW Skimmer** reading it and sending click-to-QSY.

How the board answers:

- Reads (`ID;`, `FA;`, `FB;`, `IF;`, `OI;`, `MD0;`, `MD1;`, `FT;`, `ST;`, `VS;`, `TX;`, `KP;`, `AI;`, `PS;`,
  `SM0;`, `SH0;` …) are answered from the CAT state the board already keeps, in the connected
  radio's exact format (`IF;` is 28 bytes on the FTDX10 and 30 on the FTX-1). They add no traffic
  on the radio's CAT port. The CW pitch (`KP;`) is read by the board every 5 s anyway (the page's CW
  decoder uses it, see RIG), whether the server is enabled or not. Unknown reads get `?;`, as from the radio.
- OmniRig's FTDX10 profile polls `VS;`, `FT;`, `TX;`, `MD0;`, `IF;`, `FA;`, `FB;` and `KP;` in
  every cycle. A wrong reply length there makes OmniRig (and CW Skimmer) flip between on-line
  and off-line.
- Writes for frequency, mode, active VFO, transmit VFO, split on / off (`ST1;` / `ST0;`, as
  OmniRig sends them) and VFO swap or copy go through the same
  allow-list as the web page. They are refused while transmitting. Like the radio, the board
  never answers a write, so programs that read fixed-length replies stay in step.
- Fast frequency changes (a program following a tuning knob) are combined: at most one per VFO
  every 100 ms reaches the radio, always the latest. Reads report the requested frequency until
  the radio confirms it.
- Without full access (below), `TX1;` and `TX2;` are refused, as are power, menu, memory and keyer
  writes. `TX0;` is accepted without effect. `AI1;` from a program is kept for that program: the board sends it `FA`, `FB`,
  `MD0` and `MD1` changes, while the radio's own auto information stays on for the board.
- While no radio answers CAT (off or still starting), the board does not answer at all, so
  OmniRig shows the radio as offline.

**Full access (serial menu `f`, off by default; the owner's decision, 2026-12-03).** With it on, every
command the board does not answer itself (above) goes to the radio as it is, without the allow-list, and
the radio's answer goes back to the program: other reads, settings, memories, menus (`EX`), power (`PS0;`)
and **transmit** (`TX1;` / `TX2;`, CW keying `KY`, tuner `AC`). A program on the allowed IPv4 address can
then make the radio transmit, without the TX password or the page's SWR protection. `TX0;`, `TX1;` and `TX2;`
always go to the radio in this mode (a program that keys with `TX1;` unkeys with `TX0;`). The board keeps two
stops for such a transmission: it sends `TX0;` when the serial menu's TX time limit has passed and when the
program that keyed the radio disconnects. While the web TX panel itself transmits, these commands are refused
(except `TX0;`). Commands go to the radio one at a time; a command the radio does not answer within 250 ms
counts as a write (no reply). They show in the page's CAT LOG. Use it only with the allowed clients set
(`j`) on a trusted network.

HTTPS `/status` reports the server under `yaesu_cat`: clients, commands, writes, rejections and
the latest rejected command. Use **g** in the serial menu to trace every command and reply.

Like NET rigctl, this is plain TCP with no password: use it only on a trusted local network or
over a VPN.

### TCI over Wi-Fi (WSJT-X / JTDX / MSHV, Log4OM, SDC)

The board can serve **TCI** (Expert Electronics "Transceiver Control Interface"), implemented after the **TCI
protocol 2.1** document of September 2026 (`docs/TCI Protocol 2.1.pdf`): a plain WebSocket (`ws://`, no TLS, no
password) that carries the radio's frequency, mode and split, and its **receive audio**, to programs that speak TCI.
It is **off by default**.

**Turning it on.** Serial menu **x**: `ON` / `OFF`, `RO` (read-only on/off), `TX` (TCI transmit on/off, see below),
`CLIENTS` (the allowed client IPv4 addresses or CIDR ranges, e.g. `192.168.1.0/24`; empty = any on the LAN), or a
number for the port (default **40001**; not 80, 443 or the port of another server). Save with `6`. Or in the page: Settings → Network → TCI
(needs the TX password) and **Restart the board now**. Applied at the next start. The log then shows
`TCI 2.1 on ws://<board>:40001/`.

**What it serves.**

- Transceiver 0 with two channels: channel 0 = MAIN / VFO-A, channel 1 = SUB / VFO-B. `DDS` is VFO-A, `IF:0,1` is
  B − A. `VFO`, `MODULATION`, `SPLIT_ENABLE` and `VOLUME` (MAIN AF gain as −60…0 dB) can be read and set (not when
  read-only); `RX_SMETER` / `RX_SENSORS` give the MAIN S meter in dBm (approximate); every change of the radio is
  pushed to all clients every 30 ms, from the board's own CAT polling (no extra CAT load).
- Modes: LSB, USB, CW, AM, NFM (FM, C4FM, DATA-FM), DIGL (DATA-LSB), DIGU (DATA-USB), RTTY. Setting `DIGU` selects
  DATA-USB, `NFM` FM, `SAM` AM.
- **Receive audio**: `AUDIO_START:0` / `AUDIO_STOP:0`, at 8, 12, 24 or 48 kHz (`AUDIO_SAMPLERATE`), as int16,
  int24, int32 or float32 (`AUDIO_STREAM_SAMPLE_TYPE`, default float32), 1 or 2 channels (`AUDIO_STREAM_CHANNELS`,
  default 2: MAIN left, SUB right on the FTX-1), in the spec's binary blocks with the 64-byte header. It comes from
  the same USB audio ring as the web listeners. A client more than 0.5 s behind skips ahead (counted as `dropped`).
- **At most 4 TCI clients**, beside the web listeners; a fifth is refused at once. A new client is also refused while
  the main internal RAM is below 16 KB, and audio blocks are not sent below 12 KB.

**Transmit (opt-in).** Off by default: then `TRX`, `TUNE`, `DRIVE` and TX audio are answered with the current state
and `TX_ENABLE:0,false`. With **x → TX** on (serial menu only; not with read-only) and remote TX on (serial menu),
the board says `TX_ENABLE:0,true` and a TCI client may transmit:

- `TRX:0,true,tci` keys the radio with the client's **TX audio**: the board asks for it with `TX_CHRONO` (real time,
  plus `TX_STREAM_AUDIO_BUFFERING`, default 50 ms) and takes the client's `TX_AUDIO_STREAM` blocks (its
  `AUDIO_SAMPLERATE`, sample type and channels; the first channel is used), converted to the board's 16 kHz TX audio
  path, as the web TX panel's microphone. Allowed in USB / LSB (SSB MOD SOURCE = USB or AUTO) and in DATA-USB /
  DATA-LSB (DATA MOD SOURCE = USB, as for FT8).
- `TRX:0,true` (no `tci`) is PTT only: the radio sends its own modulation source.
- `TUNE:0,true` sends a steady tone (the web panel's single tone) for an antenna tuner; `TUNE_DRIVE` answers the
  power, it is not set separately.
- `DRIVE:0,<0-100>` sets the radio's power as a percentage of its maximum (FTX-1 field head 10 W, SPA-1 and FTDX10
  100 W), at least the radio's 5 W.

It keys only through the board's TX control, exactly like the web TX panel: one transmitting source at a time (the
web page, FT8, another TCI client or a Yaesu CAT program keying the radio make it refuse, `TRX:0,false`), the radio
confirmed in RX first, the TX time limit, the SWR stop and the mode checks. It ends when the client sends
`TRX:0,false` / `TUNE:0,false`, when it disconnects (TX0 at once), and when it goes quiet for 1.5 s: with TCI audio
its audio blocks are the heartbeat, for PTT and TUNE the board pings it every 0.5 s and its pongs (or any message)
are. `/status` → `tci` shows `tx_allowed`, `tx_keyed`, `tx_starts`, `tx_refused`, `tx_blocks` and `tx_last` (why the
last transmission was refused or ended). Use it only on a trusted LAN or VPN with the allowed clients set.

**What it does not serve.** No IQ stream, no CW macros or spots, no lineout.

**Bandwidth.** TCI audio is uncompressed: 48 kHz float32 stereo is 3 Mbit/s per client. On the test board, one
client at 48 kHz stereo beside 4 Opus web listeners got about 97 % of its audio (the rest skipped); four
uncompressed clients at once (48 kHz float32 + 48 kHz int16 + 24 kHz int32 + 12 kHz int24) were more than the
board's Wi-Fi could send in time and lost 10–35 %. For FT8, ask for 12 kHz, mono, int16 if the program allows it.

**Programs.**

- **WSJT-X / JTDX / MSHV** (versions with TCI): Radio = **TCI Client RX1**, server `ws://<board-IPv4>:40001`; Audio
  input and output = TCI. They read and set the frequency and mode; with TCI transmit on they transmit too (PTT
  method CAT, mode DATA-USB with DATA MOD SOURCE = USB). With it off, use the page's FT8 to transmit.
  The board answers the way these programs expect: AUDIO_START / AUDIO_STOP are echoed (without it they stop with
  "TCI Audio could not be switched on"), DRIVE in the TCI 1.x form (`drive:50;`) is accepted and answered in that
  form, and their TX audio blocks are read by the header's length, with an unset channel count taken as stereo.
  Mode names go out in lower case (`modulation:0,digu;`, as ExpertSDR 2) and a mode set is echoed in the client's
  case, since these programs compare it case-sensitively ("TCI failed set mode" otherwise). `trx:0,true;` without
  `,tci` from a client that streams TCI audio (AUDIO_START) transmits that client's TCI audio. TX_CHRONO asks
  at least 200 ms ahead and the radio's audio starts once 200 ms are buffered, so a late block over Wi-Fi does not
  break the transmission (the audio goes out about 0.2 s late; WSJT-X shows that as DT). If the program's
  connection drops while it transmits, TX0 is sent at the first failed send. At most 400 ms of audio is asked for
  and not yet received, so the program's `trx:0,false;` never waits behind a backlog. WSJT-X / JTDX send about
  770 kB/s (48 kHz stereo float, in blocks twice the size of their audio): the board needs a good Wi-Fi link for
  that. Each TCI transmission is logged (frames asked / received, the largest gap, voice underruns).
- **Log4OM 2**: CAT → TCI, address and port of the board: frequency and mode for the log.
- **SDC / other TCI programs**: connect to the same address; the spectrum (IQ) is not available.

HTTPS `/status` (admin) reports the server under `tci`: enabled, listening, read_only, port, clients,
audio_clients, opened, refused, commands, writes (sets sent to the radio), blocks, dropped and the last error.
Like NET rigctl, TCI is plain and has no password: use it only on a trusted LAN or over a VPN, and preferably with
the allowed clients set.

### Wavelog (instead of WaveLogGate)

The board does what [WaveLogGate](https://github.com/wavelog/WaveLogGate) does on a PC, for the radio on its USB
port, with no PC running. It follows the [Wavelog API reference](https://docs.wavelog.org/developer/api/) (v1
keys) and the [API v2](https://docs.wavelog.org/developer/api-v2/) (`wl2_` tokens, Wavelog 3.1+). Settings →
**Wavelog** (admin):

- **URL** of the Wavelog installation, usually ending in `/index.php` (`https://log.example.com/index.php`), an
  **API key** (Wavelog: account menu → API keys, read/write) or a v2 token (`wl2_…`, scopes `station:read`,
  `qso:write`, `radio:write`), the **station profile** (a list of all your station locations, fetched by the board
  from Wavelog; Wavelog's active one is marked and preselected when none is saved yet) and the **radio name** shown
  in Wavelog (default `WLGate`). **Test connection** checks the saved URL and key, lists the station profiles
  with their ids and, for a v1 key, shows Wavelog's version (`/api/version`, Wavelog 2.0+).
  The key is stored in NVS and never sent back to a browser (the tab shows its last 4 characters only).
- **Check the certificate:** on by default (public CAs, e.g. Let's Encrypt). Off for a Wavelog with a
  self-signed certificate, as WaveLogGate does (then the connection is encrypted but not authenticated).
- **Radio status:** the frequency, mode and power setting go to Wavelog's `/api/radio` on each change (at most
  every 2 s while the VFO turns) and at least every 5 minutes. In split (TX on SUB / VFO-B) the TX frequency is
  sent as `frequency` and the receiver's as `frequency_rx`, as WaveLogGate does. The radio then appears in
  Wavelog's radio list (QSO entry, bandmap).
- **QSOs:** each QSO of the page's FT8 log, the ADIF pasted in the tab (**Log QSOs**) and, with UDP on, the QSOs
  WSJT-X, JTDX, GridTracker or JTAlert send (plain ADIF, or WSJT-X's "Logged ADIF" message; set the program's UDP
  server, or its secondary UDP server for ADIF, to the board's address and port 2333) are uploaded to
  `/api/qso`. One the board could not send (no Wi-Fi, Wavelog down, a 5xx or 429 answer) waits in a queue of
  up to 50 QSOs in RAM (PSRAM) and is tried again after 30 s, then after twice as long each time, up to every 10
  minutes; **Retry now** sends at once. A QSO Wavelog refuses (a duplicate, a wrong station id) is not retried:
  the tab shows why. **The queue is never written to flash** (no flash wear): a restart or power loss empties it.
  The same QSO from two sources within 10 s (ADIF and WSJT-X message) is sent once.
- **Listeners** (off by default, for the **allowed clients** only, IPv4 addresses or CIDR ranges, empty = any;
  LAN / VPN only, do not forward them to the Internet). They start and stop when saved:
  - **QSY** (port **54321**, HTTPS with the board's own certificate): Wavelog's "CAT URL" of a radio. With a v1
    key the board sends it with each radio status (`cat_url`, Wavelog 2.1.1+) as `https://trx-remote.local:54321`
    (your host name and port); with a v2 token (which cannot set it) edit the radio in Wavelog (its radio list,
    under the account menu) and set its CAT URL by hand. A click on a spot or a DX cluster entry then sends
    `GET /{Hz}/{mode}` and the board sets MAIN's frequency and mode (`lsb`, `usb`, `cw`, `fm`, `am`, `rtty`,
    `pkt` / `dig` / `pktusb` = DATA-USB, `pktlsb`, `pktfm`; an unknown mode sets the frequency only). The answer
    carries the CORS and Private Network Access headers a Wavelog page on another host needs. Open
    `https://trx-remote.local:54321/` once in the browser to accept the certificate if it is not trusted (see
    "Trusting the board certificate"). A Wavelog page on `http://` works too (Wavelog tries the other scheme).
    A QSY never keys the radio and is refused (409) while it transmits. It needs the board's own certificate
    (menu `c`), not the embedded fallback.
  - **WebSocket** (port **54322**, plain `ws://`): the radio status as WaveLogGate's hub sends it
    (`{"type":"welcome",…}`, then `{"type":"radio_status","frequency":…,"mode":…,"power":…,"radio":…,
    "timestamp":…}` on every change). Wavelog's own "WebSocket" radio connects to `127.0.0.1` only: forward the
    port from the PC (e.g. `ssh -L 54322:trx-remote.local:54322 …`) or use the QSY URL above instead.
  - **UDP** (port **2333**): logged QSOs, as above.
- The tab shows the state: when the radio status was last accepted, the last QSO and why it failed, how many
  QSOs wait, the QSY and UDP counts, WebSocket clients and the last test.

Memory: the client's buffers and its task's stack are in PSRAM; a connection to Wavelog takes about 4 KB of
internal RAM while open and is closed after 30 s idle. The QSY and WebSocket servers have their stacks in PSRAM.



With an FTDX10, the page can show the radio's own spectrum and waterfall (up to a 1 MHz span) instead of the audio
scope. The radio clocks its scope out of the ACC socket as SPI, 25 frames a second; this board reads it directly.
The frame layout is the one measured on an FTDX10 for the [Yaesu ACC Spectrum](https://github.com/mm5agm/Yaesu_ACC_Spectrum)
project (`docs/protocol.md`); the code here is written from that description.

**Wiring** (the same as that project's board): each signal through **470 ohm**, ground direct.

![FTDX10 ACC socket to ESP32-S3 wiring](docs/acc-wiring.png)

The drawing and a step-by-step note are in [`docs/acc-wiring.md`](docs/acc-wiring.md).

| ACC pin | Signal | GPIO |
|---|---|---|
| 2 | GND | GND |
| 3 | DATA1 | 14 (unused) |
| 4 | DATA2 | 11 |
| 5 | CLOCK | 10 |
| 6 | CS | 13 |
| 11 | CNT RX | 39 |
| 12 | CNT TX | 38 |

Link GPIO38 and GPIO39 (the free ends of the pin 11 and 12 resistors) with a wire: the radio's once-a-second
`alive` then comes back and the radio streams. **Never connect ACC pins 1, 7, 8 (13.8 V), 9 (PTT), 10 and 13
to the board.** Pin 8 may only feed the optional fused 5 V supply described in [`docs/acc-power.md`](docs/acc-power.md).
Plug and unplug only with the radio's power supply off. Read that project's `docs/fuse-risk.md` first.

- The pins are set up after CAT has identified an **FTDX10**, or when no radio at all has answered CAT for 10 s after
  boot (an FTDX10 wired to the ACC socket only, its USB not connected): the waterfall then works from the ACC frames
  alone, checked without CAT's frequency (in split the frames cannot be told apart without CAT and are skipped).
  The pins are only ever inputs. If CAT later identifies another radio, they are released and left alone.
- Each frame is checked (length, FTDX10 layout, both VFO copies, span and placement, and the VFO against CAT's
  frequency); `/status` → `acc` shows frames per second, accepted / rejected per reason.
- `GET /scope.bin` streams the rows (`?fps=1-25`). In the page, the MAIN scope has a **waterfall source** selector:
  **Auto** (the ACC scope when its data arrives, otherwise the audio scope), **Audio**, **ACC**. Click or tap on the
  ACC waterfall to tune MAIN there. The display scale follows the noise floor and the strongest signals.
  **WF BASE**, under each scope, draws the weakest levels black; it starts at 0 on every page load and is not saved.
  On a computer the stream stays open while the page is hidden or covered by another window, so the waterfall
  goes on at once when you come back (on a phone it closes in the background).
- **ACC Scope page on its own port** (serial menu `a`, off by default): `http://<board>:8081/` (the port can be
  changed) shows the radio's scope as the [Yaesu ACC Spectrum](https://github.com/mm5agm/Yaesu_ACC_Spectrum)
  page does: the spectrum and waterfall with the frequency scale and the VFO, the audio scope (AF-FFT) with its
  settings, **Pause** (Space), **Audio** (A) and **Peak** (P). It is meant for a tablet or a second screen:
  **plain HTTP and no password**, view only (it takes no commands), up to two viewers at 25 frames a second
  (about 78 kB/s each). The radio's frames go out as they came (the first 3102 bytes) on a WebSocket at `/ws`;
  `/status` there is one line about the board (with its server's unused stack). Use it only on a trusted
  network. Off, it costs nothing; on but not opened, its server takes about 4 KB of internal RAM (a 3 KB task
  stack) and two sockets.

  ![The ACC Scope page: the FTDX10's spectrum and waterfall over a 20 kHz span on 80 m, beside the audio scope (AF-FFT)](docs/acc-scope-page.jpg)

- Two small see-through arrows **◀ ▶** sit on the left and right edges of every scope (audio MAIN / SUB and
  ACC). Each press moves that receiver by its **STEP** (10 Hz, 100 Hz, …, as the ◀ ▶ buttons by the
  frequency); held, they repeat. They cover only a narrow strip at each edge, so a click elsewhere still tunes.
- While the ACC scope is shown, a **SPAN** selector (1 kHz – 1 MHz) in the MAIN scope header sets the radio's scope
  span over CAT (`SS05…`); it shows the span the radio reports in its scope data, so it also follows the radio's own knob.
  Beside it, a **LEVEL** slider (−30 to +30 dB in 0.5 dB steps) sets the radio's scope LEVEL (`SS04…`) and shows
  the radio's value; about +20 suits the page. A double click on it sets 0 dB. Placement (Center / Cursor / Fix) is set on the radio.

## Pseudo squelch (in the browser)

The USB audio of the Yaesu FTX-1 may ignore the radio's own squelch (noise comes out even with no signal).
So the player page ([`main/web/`](main/web/)) has a pseudo squelch that judges the audio and mutes it.
**It affects only playback in this page; `/stream.pcm` and `/stream.wav` are unchanged.**

### Detection modes

| Mode | Opens when | Use |
| --- | --- | --- |
| Variation (default) | The level swing (max − min) over the last 300 ms exceeds the "variation threshold" (default 8 dB) | AM |
| Level | The level exceeds the "threshold" (default -34 dBFS). "Invert" reverses it | FM / SSB |

- With no signal, AM noise settles at about -27 dBFS because of AGC, and the level can be about the same while a signal is received.
  The level cannot tell them apart, so AM is judged by the swing.
  In measurements, 99% of the 300 ms swings with no signal were 6.4 dB or less (max 7.2 dB), and 10 to 40 dB while receiving.
- After opening it holds for 0.4 s so word endings are not cut. Hysteresis is 3 dB (level mode) and the fade is 10 ms.
- Settings (on/off, mode, thresholds, which audio to judge) are stored in the browser's localStorage.

### L and R are judged separately

The FTX-1 USB audio is 48 kHz stereo: L is MAIN (VFO-A) and R is SUB (VFO-B). This does not change with the frequency band.
By default ("judge L and R separately") each channel has its own gate, so when only one side receives, the other stays closed.
Below the meter, the level, swing, and open/closed state of each channel are shown. If it misbehaves, adjust the thresholds using those numbers.

- Raise the variation threshold: when it opens by mistake with no signal (about 10 to 12 dB)
- Lower the variation threshold: when it does not open while receiving (about 6 dB)
- Choosing something like "judge on R, open and close both" makes one gate open and close both channels together.

### Squelch limitations

- A continuous voice that stays at almost the same level for 300 ms or more can cause it to close (eased by the 0.4 s hold).
- It does not judge by the content of the audio, so noise with large swings (such as lightning) opens it.
- With **"Suspend the DSP squelch while CAT reports BUSY"** ticked, the radio's own squelch (BUSY over CAT) opens it too. Leave it off with the radio's SQL at 0: the radio is then always BUSY.

## Decoder selector

Under the scopes there is one decoder panel per receiver: MAIN, and SUB on the FTX-1. The **DECODER** list in
its header chooses what runs on that receiver: `OFF` (the default), `FT8`, `CW` or `RTTY`. Choosing a decoder starts it,
`OFF` stops it. MAIN and SUB are independent (for example CW on MAIN and FT8 on SUB), and only one decoder runs
per receiver. The panel shows only the parts of the chosen decoder.

- The controls shared by MAIN and SUB stay in the MAIN header and show while either receiver uses that
  decoder: DT corr, med and APPLY for FT8; Model, AUTO, Hz and the status for CW.
- The FT8 transmit controls (shown after TX authorization) do not depend on the list and always stay visible,
  so `Halt` is reachable whatever decoder is chosen.
- FT8 keeps its choice on the board, as before; CW keeps it in this browser. If the board says FT8 for a
  receiver, CW stops there.

## About the FT8 decoder

**The WSJT-X decoder (default).** The page decodes FT8 with [ft8-rs](https://github.com/Eugen68/ft8-rs), a Rust port of
the WSJT-X 3.0.1 decoder (through e04's [ft8ts](https://github.com/e04/ft8ts)), GPL-3.0, built for WebAssembly
([`tools/ft8_wasm`](tools/ft8_wasm), pinned to an ft8-rs commit; the binary is [`main/ft8.wasm`](main/ft8.wasm)) and served by the
board as `/ft8.wasm` (212 KB gzipped, cached like the page). It runs at WSJT-X's "Deep" depth: belief propagation
and OSD, three passes with signal subtraction, "CQ" a priori decoding, the stations heard 30 s earlier (a7), and
**a priori decoding with your QSO's calls** (your call, the partner and which message you send), which finds a weak
reply a few dB lower. On two reference recordings it decoded 36 and 20 messages where the built-in decoder found 19
and 7, about five times faster. The FT8 header badge's tooltip names the decoder in use. To rebuild the binary:
`tools/ft8_wasm/build.sh` (Rust with the `wasm32-unknown-unknown` target).

**The built-in decoder** below runs while `/ft8.wasm` is loading, or if it cannot be loaded.

The built-in real-time FT8 decoder ([`main/web/`](main/web/)) is based on the specifications and implementations of the following open-source projects.

| Project | What was referred to |
| --- | --- |
| **[ft8_lib](https://github.com/kgoba/ft8_lib)** by Karlis Goba (YL3JG) — MIT License | LDPC(174, 91) parity-check matrix, CRC-14 polynomial, 8-FSK Gray mapping, message unpacking specification |
| **[WSJT-X](https://wsjt.sourceforge.io/)** by Joe Taylor (K1JT) et al. — GPLv3 | The FT8 protocol specification in general (Costas array, 77-bit message format, LDPC code parameters) |

It is a full-stack FT8 decoder written only in JavaScript for the browser, using the projects above as reference.
To the best of the author's knowledge the code of those projects was not ported or copied directly,
but the protocol constants (parity-check matrix, Gray code table, CRC polynomial, Costas sequence, and so on)
are the specification values published by WSJT-X / ft8_lib, used as they are.

This project would not exist without the contributions of those who came before. We are deeply grateful to all the developers.

### Decode list

The list is taller (230 px; drag its bottom edge to resize it) and, as in WSJT-X, grouped by 15 s slot, newest on
top: each slot starts with a separator row showing its UTC, and that slot's decodes and your own transmission
are under it.

### Country column

The decode list shows the **Country** (DXCC entity) of the station that sent each message: the caller of a
CQ, otherwise the second call. It comes from `cty.dat` (AD1C / country-files.com), the same verified file CW
and RTTY use: fetched from jsDelivr the first time it is needed, checked against its SHA-256 and cached by
the browser. Rows decoded before it has loaded are filled in when it arrives; the tooltip adds the
continent and the CQ / ITU zones. Without access to jsDelivr the column stays empty.

### Decoding performance settings

- Up to the top 200 sync candidates are tried, over an audio range of about 125 to 3000 Hz (assuming a crowded 40 m slot).
- Candidates whose Costas match ratio is below 3.5 are not decoded (to suppress false detections).
- Decoding runs once per slot in a Web Worker (a separate thread). A crowded slot takes 1.5 to 1.8 seconds on a Mac, but audio playback and the UI do not stop. The Worker is created from a Blob URL, so the CSP allows `worker-src blob:`.
- The second pass (subtracting decoded signals and searching again) is not implemented. For that reason it cannot pick up weak stations hidden behind strong ones as well as WSJT-X or ft8_lib.

### Time synchronization (NTP) and latency considerations

Due to Wi-Fi transmission and browser audio buffering, an unavoidable transmission latency (typically 100 to 300 ms) exists between when the transceiver receives audio and when it arrives at the browser. The system is designed to account for this:

- **Absorption by DT (Time Offset) search**: The FT8 protocol is inherently designed to tolerate propagation delays and clock skews between stations. The decoder searches for timing offsets (DT) during sync detection (Costas array search). The network latency is naturally absorbed as a positive shift in DT (typically +0.1s to +0.4s) and does not affect decoding success.
- **Adjusted decode trigger timing (14.0s)**: In a standard 15-second FT8 slot, transmission takes place between 0.5s and 13.14s (for DT=0). To accommodate transmission delay and buffering of late-arriving symbols, the decoder snapshots 15.0 seconds of audio and triggers the Web Worker at **14.0s** into the cycle rather than the 15.0s slot boundary. This ensures trailing symbols are not cut off.
- **DT corr and its median**: the **DT corr** field in the MAIN decoder header is subtracted from every DT shown, so DTs read as in WSJT-X. Beside it, **med** shows the median raw DT of the stations decoded on MAIN and SUB in the last four slots, and how many (at least five are needed). **APPLY** copies it, rounded to 0.1 s, into DT corr; nothing is applied on its own. It only changes the DTs shown, not decoding or transmit timing.
- **Waveform continuity**: Network jitter in packet arrival does not alter the sample rate timing; audio is placed into the continuous ring buffer at fixed sample rates (48 kHz / 6.4 kHz), preserving the exact relative phase and timing across symbols.

### FT8 world map

![FT8 world map window: stations plotted by grid locator, with the list of decoded stations below (callsigns in the screenshot are dummies)](docs/ft8_map.png)

Choosing `FT8` in a DECODER list opens a world map in a separate window (`/map`) and plots each station at the grid locator (4 characters) contained in the decoded message.

- Call signs are not always shown on the map. Click a marker to see it together with the grid, SNR, distance, and bearing. You can also select a station by clicking a row in the list, and a station that is off screen is moved into view. When several stations overlap at the same grid, each click cycles through them in turn. Click an empty spot or press Esc to deselect.
- The map can be zoomed and dragged (up to ×40). Zoom with the mouse wheel, a double click, or `+` / `−` in the header, and return to the whole view with `FIT`. When zoomed in, grid squares (such as `PM95`) and their names appear.
- Enter your own grid (4 or 6 characters) in `My grid` in the header and press `SET` to enable the distance and bearing display and the great-circle lines. The value is stored in the browser's `localStorage`.
- Station colors are by band (160 m to 6 m), not by MAIN / SUB. The legend lists only the bands currently shown. QSO lines are amber and your own station is red. The list has a BAND column.
- Only messages that contain a grid (CQ and first calls) are plotted. Report exchanges, `RR73`, `73`, and hashed call signs are not.
- Old spots fade and disappear after 15 minutes. Closing and reopening the map window restores the spots so far.
- The coastline is the [Natural Earth](https://www.naturalearthdata.com/) (public domain) 50m land data, thinned at 0.02 degrees and embedded as vectors in [`main/map.html`](main/map.html) (about 220 KB). The outline stays smooth when zoomed in, and it works without an Internet connection.
- If the pop-up is blocked, allow pop-ups for this site from the blocked indicator in the address bar.

## CW decoder

Choose `CW` in the DECODER list of a receiver (see "Decoder selector"). The CW decoder is a port of
[DeepCW](https://github.com/e04/web-deep-cw-decoder) by e04 (MIT License): a neural network trained on
weak, fading and noisy CW, which copies well below the level where classic decoders give up. It only
listens: it never keys the radio and sends no CAT command.

- Text appears word by word; the last word, still uncertain, is shown in grey
  until it is confirmed. A new station or the end of a transmission starts a new line. `CLEAR` empties the panel.
- Callsigns recognized by the HamCallsign rules are marked directly in the confirmed (white) text: green means the callsign is in `MASTER.SCP`, gold means a valid format not found there (possibly a decoding error), and orange means your own callsign. The current sender is additionally **bold**, using the existing `DE` / `CQ` / repeat / recency score over at most the last 400 confirmed characters since QSY, decoder change or `CLEAR`. Provisional grey text is never marked. Tokens such as `599`, `5NN`, `73` and `QTH` remain plain text.
- Hover a marked callsign for its country, continent, CQ / ITU zones and recognition status, plus the click / double-click instructions. Click copies the full callsign and briefly shows `COPIED`; double-click opens QRZ.com by the home call (for example `DL/YO9VA/P` opens `YO9VA`). The board itself never contacts QRZ.com.
- **My call** is optional and saved in this browser as `ftx1.mycall`; matching uses the home call, so `YO9VA/P` matches `YO9VA`.
- On first selection of CW or RTTY, the browser downloads `cty.dat` (AD1C / country-files.com) and `MASTER.SCP` (supercheckpartial.com) from jsDelivr at the pinned HamCallsign source commit, verifies both SHA-256 hashes, and caches the files. If either download fails, recognition falls back to the Android callsign format only: no extended prefixes, country lookup or `Known` status; the tooltip says `Country data not loaded`.
- **Model**: `Narrow` (default) decodes one signal, the tone at the pitch; `Wide` decodes the strongest
  signal between 400 and 1200 Hz, is heavier and needs more CPU (a phone may struggle).
- **Stream**: how the text is confirmed (the same for MAIN and SUB, kept in this browser).
  - `Pauses` (default): every second the decoder re-decodes all the audio not confirmed yet (up to 30 s)
    and confirms the text at the gaps between words.
  - `Rapid` / `Normal` / `Precise`: overlapping windows. A fixed 12 s window is decoded every 2 / 4 / 8 s,
    each piece of audio only once. Where two windows overlap their characters are matched in time and the
    more confident copy is kept, so a character cut by the edge of one window is read from its neighbour.
    The confirmed text is final.

    | Stream | Window every | Text confirmed after (median) |
    |---|---|---|
    | Rapid | 2 s | about 4 s (on weak, noisy signals it may miss a character more) |
    | Normal | 4 s | about 7 s |
    | Precise | 8 s | about 13 s |

    The grey text (the words not confirmed yet) is refreshed every 2 s, from just before the confirmed
    part to the end of the audio. The last word of a transmission is confirmed about 3 s after the signal stops.
    Changing between Rapid, Normal and Precise applies from the next window without losing text; changing
    between Pauses and the windows confirms the pending text and starts afresh.
- **AUTO** (narrow model): follows the strongest CW tone between 300 and 1200 Hz and shows it next to the title.
  With AUTO off, the tone in **Hz** is decoded, normally the radio's CW pitch (700 Hz by default). Narrow the
  radio's filter around the station for the best copy.
- **RIG** (on by default, narrow model with AUTO off): the Hz field follows the radio's own CW pitch, which the
  board reads from the radio (`KP`) every 5 s, so a correctly tuned station is decoded without typing its tone.
  The field then shows the radio's pitch, greyed out; a pitch change on the radio reaches the decoder within
  about 5 s, and the text still pending is kept. Until the pitch has been read, or with RIG off, the manual Hz
  value is used. A tone chosen on the scope still wins over RIG.
- **Click a signal on the audio scope** of a receiver that uses CW: that receiver decodes the CW signal at that
  audio frequency (with the narrow model), whatever AUTO or Hz say. A cyan band marked `CW 720Hz` shows on the
  scope where the decoder listens (dashed while AUTO follows a tone, solid when chosen by a click), and the tone
  badge next to the title is outlined. Click the badge, or AUTO, to go back to AUTO / Hz. On the FTDX10's ACC
  scope a click still tunes the radio.
- Changing frequency (by 150 Hz or more), mode or VFO starts a new line and drops the audio of the old
  frequency; a tone chosen on the scope is released. Fine tuning of a few tens of Hz keeps the line.
- The settings, and which receivers use CW, are kept in this browser (`localStorage`).
- Like FT8, it works on the audio the page is playing: on a phone, when the page goes to the background, it pauses.

**Download from the Internet.** The decoder needs the ONNX runtime (12 MB, about 3 MB compressed on the wire)
and a model (narrow 1.2 MB, wide 15 MB): too large for the firmware. On first use the browser downloads them
from `cdn.jsdelivr.net`, at fixed versions (onnxruntime-web 1.24.3 and the models of
[e04/deepcw-engine](https://github.com/e04/deepcw-engine) at a fixed commit), checks each file against its
SHA-256 written in the page, and refuses a file that does not match (the panel shows `ERROR`, the reason is in
the tooltip). The files are kept in the browser's cache storage, so later visits work without downloading
them again. Only the browser goes to the Internet; the board opens nothing. For this the page's CSP allows
connections to `https://cdn.jsdelivr.net`, `blob:` scripts (the checked runtime is imported from memory) and
`'wasm-unsafe-eval'` (compiling the runtime's WebAssembly).

### Future improvement ideas

For technical evaluations, memory estimations on on-device FT8 decoding on the ESP32-S3, two-pass decoding, and other ideas, see [`docs/future_ideas.md`](docs/future_ideas.md).

## RTTY decoder

Choose `RTTY` in the DECODER list of a receiver. It uses [DeepRTTY](https://github.com/e04/DeepRTTY) by e04
(MIT License), a neural decoder that copies about 4 dB below where fldigi or MMTTY start to fail, with the
front end and the stream of the owner's [RttyDecoder](https://github.com/Eugen68/RttyDecoder). It only listens.

- **45.45 baud, 170 Hz shift** only (what the model was trained on), ITA2 with LTRS / FIGS and USOS.
- Text is confirmed in fixed 12 s windows: grey until then. **Stream** `Rapid` / `Normal` / `Precise`: a window
  every 2 / 4 / 8 s, text confirmed after about 4 / 7 / 13 s (`Normal` gives practically the same text as `Precise`).
- A pause on air of more than 2 s (no character) starts the next text after a space, so a new over does not
  run into the last word (`YO3YX` then `RST 599` no longer gives `YO3YXRST 599`).
- Callsigns recognized by HamCallsign are marked directly in the confirmed (white) text: green means present in `MASTER.SCP`, gold means valid format but not found there (possibly a decoding error), and orange means your own callsign. The current sender is additionally **bold**, scored from the last 400 confirmed characters since QSY, decoder change or `CLEAR`. Provisional grey text is never marked; `599`, `5NN`, `73`, `QTH` and other non-callsign tokens remain plain text.
- Hover a marked callsign for country, continent, CQ / ITU zones, recognition status and interaction instructions. Click copies the full callsign and briefly shows `COPIED`; double-click opens QRZ.com by the home call (for example `DL/YO9VA/P` opens `YO9VA`). The board itself never contacts QRZ.com.
- **My call** is optional and saved in this browser as `ftx1.mycall`; matching uses the home call.
- The first time CW or RTTY is selected, the browser fetches the pinned `cty.dat` (AD1C / country-files.com) and `MASTER.SCP` (supercheckpartial.com) from jsDelivr, checks SHA-256 and stores them in Cache Storage. If download or verification fails, only Android-format recognition remains available; country and `Known` status are unavailable.
- **Mark**: the lower tone of the pair in the audio (Mark in NOR), 2125 Hz by default; the decoder listens at Mark and
  Mark + 170 Hz, shown as **M** (red) and **S** (orange) lines on the receiver's audio scope.
- **RIG** (on by default): the board reads the radio's **MARK FREQUENCY** menu (both radios) and **POLARITY-RX**
  (FTDX10) every 5 s, read only, and the decoder follows them. **REV** reverses the polarity (relative to the
  radio's POLARITY-RX with RIG on). The FTX-1 has no POLARITY-RX menu: use REV if the text makes no sense.
- **A-TUNE** tunes the decoder on the RTTY pair (two tones 170 Hz apart above the noise) nearest to where it listens
  now, in the receiver's audio averaged over about 1 s (lower tone between 500 and 3000 Hz, within the radio's
  filter; `NO PAIR` when there is none, e.g. while only the Mark tone is sent); pressed again while the decoder is already on a pair, it
  steps to the next pair up in frequency (after the highest, back to the lowest), on the audio and the ACC scope; a **click on the audio scope** tunes it on the pair nearest to the click (or takes the click as the Mark).
  The tone badge next to the title is then outlined; click it to go back to RIG / Mark.
- On the FTDX10's **ACC scope** (the radio's RF spectrum) the M / S lines are drawn at their RF frequencies: in RTTY
  the radio shows the Mark frequency, so the MARK FREQUENCY tone is the VFO line and Space is 170 Hz below it in
  RTTY-L (above in RTTY-U). A click on the ACC scope still tunes the radio: click a signal's Mark trace and, in RTTY
  mode, it lands on the decoder's tones. **A-TUNE on the ACC scope** looks for the RTTY pair nearest to the decoder in the
  radio's RF spectrum (the whole span, up to SPAN 20k; averaged over about 1 s) and **tunes the radio** onto it: in RTTY-L
  the VFO goes on the pair's Mark (the upper RF tone), so the pair lands on the decoder's tones (RIG / Mark). On the audio
  scope A-TUNE only moves the decoder and never changes the radio's frequency.
- Changing frequency (150 Hz or more), mode or VFO starts a new line and forgets a tuned pair.
- Like the CW decoder, the model (5.7 MB) and the ONNX runtime are downloaded from `cdn.jsdelivr.net` at fixed
  versions on first use, checked against their SHA-256 and kept in the browser's cache.

## AI noise reduction

**AI NR**, next to MUTE above each receiver's scope, puts that receiver's audio through
[HamNoise](https://github.com/e04/HamNoise) by e04 (MIT License): a small neural network trained on amateur
radio audio that removes the noise and keeps the signal. It runs in this browser on the audio you hear only:
the scope, the FT8 and CW decoders, recordings, the radio and the board get the original audio.

- The settings are in the DSP panel (NOISE SQUELCH GATE section), one **AI NOISE REDUCTION** box per receiver
  under its squelch (on the FTDX10, the one box sits beside MAIN SQUELCH):
  - **Model**: `AUTO` uses HamNoise's CW model in CW and its voice model in every other mode (SSB, AM, FM, DATA);
    `CW`, `VOICE` or `VOICE LITE` chooses one by hand. `VOICE` is the best and the heaviest; `VOICE LITE` (HamNoise's
    first voice model) costs about 1/45 of it. With AI NR on for both receivers, `AUTO` uses `VOICE LITE` for voice:
    all of the page's audio processing runs on one audio thread of the browser, and two `VOICE` models can need more
    than all of it on a slower PC, which stops the audio (it sounds like a mute).
  - **Strength**: how much of the cleaned audio is heard, the rest being the original (100 % = fully cleaned).
    It starts at 70 %; the value you choose is kept in this browser.
- The button is green while it works, amber while the model loads, red on an error (the original audio is
  played then; the reason is in the DSP panel).
- It adds about 0.1 s of delay to what you hear.
- A receiver that plays nothing (below −70 dBFS for half a second, e.g. the FTX-1's receiver that is not
  receiving while MAIN and SUB are both on HF) is not processed: its box says `paused` and it costs no CPU.
  It resumes with the first audio.
- **CPU**: the CW model is very light. The voice model is heavy: about half of one CPU core per receiver on a
  PC. Each box shows its load; above 70 % it suggests `VOICE LITE`, and with both receivers on it warns when
  together they need more than 85 % of the audio thread.
- The settings are kept in this browser.

**Download from the Internet.** Like the CW decoder, the models are too large for the firmware (CW 1.7 MB,
voice 4.3 MB of WebAssembly). On first use the browser downloads them from `cdn.jsdelivr.net` (the files of
[e04/HamNoise](https://github.com/e04/HamNoise) at a fixed commit), checks each against its SHA-256 written in
the page and refuses a file that does not match. They are kept in the browser's cache storage. Only the
browser goes to the Internet; the board opens nothing.

## OTA update

You can rewrite the firmware over the network.

```bash
source ~/esp/esp-idf/export.sh   # not needed inside the Dev Container
idf.py build
read -rs PW   # type the password (it is not kept in the command history)
curl -k -u "ota:$PW" -H "X-Requested-With: ftx1" -X POST --data-binary @build/network_remote.bin https://trx-remote.local/ota
unset PW
```

The `X-Requested-With: ftx1` header is required as CSRF protection (without it the request gets 403).

- Set the password with `4` in the serial menu (stored in NVS, at least 12 characters). Reading it with `read -rs` as above keeps it out of the command history. Keep `ota:` plus the password to 95 characters or fewer.
- An admin account (HTTP Basic with its name and password, an admin's API token, or a logged-in admin) can update too.
- Authentication is HTTP Basic and is sent over HTTPS only. The comparison is constant-time, and a failure is delayed by 1 second.
- The received image is validated by `esp_ota_end()` (magic, chip, checksum, SHA-256). A broken image is rejected with 400 and does not affect the running version.
- There are two 4 MB OTA slots (`ota_0` / `ota_1`, no factory app; see [`partitions.csv`](partitions.csv)). The update is written to the other slot, then the device switches to it and restarts.
- OTA cannot change the partition table. Moving a board from the old table (two 1700 KB slots) to this one needs one write over the cable: `tools/scrie_firmware.bat` option 3 writes the bootloader, the table, otadata and the app and leaves NVS (0x9000) alone, so the Wi-Fi and passwords stay.
- Rollback is enabled. A new version is marked "confirmed" once Wi-Fi is connected and the web server has started.
  A version that keeps failing to boot is restarted without being confirmed, and the bootloader goes back to the previous version.
- A second `POST /ota` during an update returns 409.
- **After changing the partition layout (for example moving from a single-app layout), the first update must be done over serial with `idf.py flash`.**
- Verified: authentication failure (401), broken image (400), a normal update (`ota_0` ↔ `ota_1`), and the state after restart.
  Not verified: actual rollback behavior, and updating while USB audio is being streamed.

## Self-signed certificate

On the first successful Wi-Fi boot, the board creates an EC P-256 key and a self-signed certificate.
It saves the pair in NVS and reuses it after power cycles, OTA and serial updates that preserve settings.
A newly generated certificate covers `<host name>.local`, `<host name>` (the name set with `h` in the serial
menu, `trx-remote` by default) and the station IPv4 address assigned by DHCP at generation time. With two
boards, give each its own name (for example `ftdx10-remote` and `ftx1-remote`): each then has a certificate
with its own name. A stored certificate made for another name (an older one always said `trx-remote`) is
replaced at boot by one for the current name. It is valid for ten years from the firmware build date in UTC.

Reserve the board’s IPv4 address in your router. A DHCP change or a firmware update leaves the
stored certificate in place, including older certificates without an IP entry. The startup log
warns when the current IPv4 address is missing. The authenticated `/status` endpoint reports
`cert_covers_ip` for the current station IPv4 address, `cert_sha256` for the certificate being served and
`cert_source`: `device` (this board's own key, the normal case) or `embedded fallback`. The fallback is used only
when the board cannot load or make its own identity (a damaged stored pair is replaced, with two tries); its key
is the same in every firmware built on the same computer, so the startup log says it in red: use `c` below.

To replace the certificate and key, choose `c` (**Regenerate HTTPS certificate**) in the serial menu,
enter `yes`, then choose `7` to continue boot. This captures the IPv4 address assigned on that boot.
A VPN can route to the same LAN address. Access through a different address requires that address
to be covered by the certificate. The embedded fallback is used if the device has no usable
identity and cannot provision it. Its fingerprint and source appear in the startup log.

### Trusting the board certificate

Export only the public certificate from the browser’s certificate viewer (DER `.cer` or Base64/PEM).
Before importing, compare the full SHA-256 fingerprint in the viewer with the serial line
`Active HTTPS certificate (device NVS) SHA-256`. The new per-board certificate can be installed
as a local CA. Import only your own board’s verified certificate. A trusted CA can authorize other
TLS certificates if someone gets its private key, and raw flash access can expose that key unless
flash/NVS encryption is enabled.

- **Windows (Current User)**. Run `certmgr.msc`. Open **Trusted Root Certification Authorities**
  → **Certificates**, then **All Tasks** → **Import** and select the exported certificate.
  Reopen the browser and check both the IP address and `https://trx-remote.local`.
  [Microsoft certificate store documentation](https://learn.microsoft.com/en-us/windows-server/identity/ad-cs/inspect-certificates-manage-certificate-stores)
- **Android / Samsung**. Copy the exported public certificate to the phone. Open **Settings**
  → **Security and privacy** → **More security settings** → **Install from device storage**
  → **CA certificate**. Confirm and select the file. The labels vary by Android version.
  [Samsung menu example](https://eu.community.samsung.com/t5/seria-galaxy-s25/instalare-certificat/td-p/13421503)

After regenerating, remove the old trusted certificate, export the new one and import it again.

## Security notes

### Authentication

Every endpoint except the login page needs a login. Use them over HTTPS only.

#### User accounts and roles

Up to 8 user accounts are stored on the board (NVS). Each has a role and a TX flag:

| Role | May |
| --- | --- |
| Listener | receive audio, status, scope, the QSO log (read) |
| Operator | also CAT control (frequency, mode, filters, tuner, antenna), FT8 / QSO log writes, the CAT LOG and its console |
| Admin | also Settings → Network, the users, OTA, reboot, the board log |

**TX** lets an operator or admin transmit: the TX panel (PTT, voice, tones, FT8) and TUNE. Transmitting still needs
the TX password, the time limit, the heartbeat and the SWR protection, as before. Users without TX do not see the TX
panel, and the board refuses their TX WebSocket.

- **First start**: while there is no account, the page shows only the form that creates the admin, and the serial
  menu asks for it too. Create it at once. If the stored accounts become unreadable, only the serial menu can create
  the admin (the page does not offer it then).
- **Upgrade**: a board that had the single web password turns it into the first admin account (the same user name and
  password, with TX) at the first start of this firmware, and removes the old password from the settings.
- **Recovery**: serial menu `0` sets a new password for an admin (with no account at all it creates `admin`).
- **Administration**: Settings → Users (admin) lists, adds, edits and deletes users and makes API tokens. The last
  admin cannot be deleted or demoted. Every user changes their own password there.
- Passwords: 6 to 64 characters, stored as salted PBKDF2-HMAC-SHA256 (10 000 iterations, about 0.3 s per login check).
  User names: 1 to 24 of `a-z A-Z 0-9 . _ - @`.
- **Sessions**: the login sets a cookie (`HttpOnly`, `Secure`, `SameSite=Strict`), kept in RAM: 30 minutes without
  a request or 24 hours end it, as do logout, a restart, and any change to the account (role, TX, password, delete).
- **API tokens**: `Authorization: Bearer <token>`, with that user's role. A token is shown once; the board keeps only
  its SHA-256. A new token replaces the old one.
- **HTTP Basic** with an account's name and password also works (curl, ffplay, scripts). A checked header is trusted
  for 5 minutes, so the slow password check is not repeated for each request. A browser that still remembers the old
  Basic login stays logged in that way (logout then only ends the cookie).
- Five failed logins (password, token or Basic) from one address lock it out for 30 seconds (429); each further
  failure locks it again. The TX password keeps its own lock-out (60 s).
- Requests that change state (`POST /cat`, `POST /reboot`, `POST /ota`, `POST /users` …) require the
  `X-Requested-With: ftx1` header and a same-origin `Origin` / `Sec-Fetch-Site` as CSRF protection (not with a Bearer
  token, which a browser never sends on its own).
- Responses carry `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a CSP.

### CAT command restrictions

Every command to the radio passes the allow-list in [`main/cat.c`](main/cat.c).

- The browser does not build CAT commands. `POST /cat` accepts only the JSON keys `target` / `freq` / `mode` / `vol` / `sq` / `notch` / `notch_hz` / `power` / `preamp` / `pa_band` / `att` / `rfg` / `agc` / `nb` / `nb_level` / `dnr` / `dnr_level` / `dnf` / `ifs` / `width` / `roofing` / `scope_span` / `scope_level` / `action`, or `raw` alone (the CAT console, below).
  Unknown keys, duplicate keys, and `cmd` (a raw command) are rejected with 400. `action` is only one of `swap` / `copy_main_to_sub` / `copy_sub_to_main` / `split_on` / `split_off`.
- Commands sent from the ESP32 to the radio use an allow list (`ID` `SV` `AB` `BA` `AI` `RI` `RM` `BY` `TX` `PS` `FA` `FB` `MD` `AG` `SQ` `BP` `PA` `RA` `RG` `GT` `NB` `NL` `NR` `RL` `BC` `IS` `SH` `RF` `SS` `PC` `EX` `ZI`), checked against the profile of the connected radio.
- **STEP** (each receiver) goes back to the mode's default on every mode change, on the page or on the radio:
  CW 10 Hz, SSB and DATA 100 Hz, AM 1 kHz, FM 12.5 kHz. A step chosen by hand holds until the mode changes.
- **ZIN**, next to STEP on each receiver, sends CW AUTO ZERO IN (`ZI0;` MAIN, `ZI1;` SUB): the radio tunes that receiver onto the CW signal, as its own ZIN key does. It is enabled only while that receiver is in CW (CW-U / CW-L). The FTDX10 has one receiver, so only `ZI0;` is allowed there, whichever VFO is active. ZI is set only and cannot key the radio.
  For `SS` only the FTDX10's scope SPAN (`SS05` + 0–9 + `0000`) and LEVEL (`SS04`, read or −30.0 … +30.0 in 0.5 dB steps) items are allowed. For `EX` only the write that sets the DATA-mode audio output level to 100 is allowed (`EX010411` on the FTX-1, `EX010413` on the FTDX10); the other `EX` commands are reads of a fixed list of menus (modulation sources, RTTY MARK FREQUENCY and POLARITY-RX).
  Supported radios also allow modulation menu queries and transmit VFO status (`FT;`). NET rigctl can set the active VFO, transmit VFO selection and filter width through radio-specific allow-listed commands. The page's **SPLIT** button selects the transmit VFO the same way (`FT1;`/`FT0;` on the FTX-1, `FT3;`/`FT2;` on the FTDX10); `FT;` is read every 500 ms so the button also follows the radio's own SPLIT key. These commands cannot key the radio. `TX;` reads TX status. Keying with `TX1;` requires a supported radio, the TX setting and a configured TX password. The allow-list always permits `TX0;` to release PTT.
  The ordinary CAT endpoint has no PTT operation.
- **CAT console** (off by default: enable it with **k** in the serial menu, then save with 6). The CAT LOG
  panel then has a field to type commands and **SEND** them (several per line, e.g. `FA;MD0;`;
  Up / Down recall earlier lines; the radio's answers appear in the log). Each command must pass the same allow-list
  as everything else (refused ones are logged as BLOCKED), **transmit (`TX1` / `TX2`) is always refused there** so
  keying stays with the TX panel (TX password, time limit, heartbeat), and if one command of a line is refused none
  is sent. At most 8 commands and 64 characters per line.
- Frequency settings are range-checked against the radio's profile (FTX-1 30 kHz – 470 MHz, FTDX10 30 kHz – 75 MHz); anything outside it is rejected.
- The allow list and the answer parsers are covered by a host test that runs without the board: `test/host_cat/run.sh`.
- Set `RPTT SELECT` / `PC KEYING` on the radio so that RTS / DTR cannot key it (see "Radio settings: no PTT on RTS / DTR" under Transmit). As a further safeguard, consider `TX INHIBIT` on the radio itself.
- Transmission that does not go through the ESP32 (microphone PTT, front-panel operation) cannot be prevented.

#### Safe CAT startup

CAT waits at least three seconds after USB enumeration or USB bus recovery. It probes each
supported baud rate once per scan, starting with the last rate saved in NVS. Only an
`ID` reply with four digits and a semicolon selects a CAT port. Initial reads go out one at a time.
Startup writes, including TX0 and the DATA USB output level, wait until those reads finish.
Automatic information is enabled when `AI;` reports it off or the radio gives no reply after
a successful write. The serial log reports the duration of the initial reads and the first
`sync_all` refresh on each CAT connection.

The authenticated `/status` counter `cat_rejected_commands` counts radio `?;` replies. An explicitly
rejected periodic read is skipped for that USB connection. The CAT log records the command and
its rejection.

## Transmit

### Radio settings: no PTT on RTS / DTR (do this first)

Both radios have two USB serial ports: the **Enhanced COM Port** (CAT; this board uses it) and the
**Standard COM Port** (PTT, CW keying and digital modes through its **RTS / DTR** lines). This board never
uses RTS / DTR for PTT: it keys with the CAT command `TX1;` and keeps RTS / DTR low while it runs. While
the board restarts or boots (a few seconds, including a reset caused by opening or closing a serial terminal
on its USB-UART port), it is not running, and the radio's USB serial chip can pulse RTS / DTR. Yaesu notes
that a radio connected over USB can transmit briefly when the computer starts; the board is that computer
here. On an FTDX10 with RPTT SELECT on RTS / DTR, an owner saw a short transmission when a closed terminal
reset the board, and **also when the USB cable between the board and the radio was unplugged and when it
was plugged back in**. The pulse comes from the radio's own USB interface while it attaches or detaches,
before (or without) any software on the other end, so no firmware can prevent it: only the radio setting can.
An FTX-1 tested the same way, with RTS / DTR keying on in CW, DATA and RTTY, did **not** transmit, so this
is needed above all on the FTDX10; on the FTX-1 the settings below are a precaution.

Set the radio so that RTS / DTR cannot key it:

| Radio | Menu | Setting |
| --- | --- | --- |
| FTDX10 | **RPTT SELECT** (SSB, AM, FM, DATA, …) | **DAKY** (PTT from the rear DATA jack only; the menu has no OFF) |
| FTDX10 | **PC KEYING** (CW SETTING) | **OFF** |
| FTX-1 (precaution) | **RPTT SELECT** (SSB, AM, FM, DATA, RTTY, PRESET 1–5) | **OFF** (factory default) |
| FTX-1 (precaution) | **PC KEYING** | **OFF** (factory default) |

Remote PTT from this page keeps working: it does not use RTS / DTR.

**If you key the radio through RTS / DTR from a PC** (for example FSK RTTY, or CW through PC KEYING),
the setting is per mode: keep RTS / DTR only where you need it and use DAKY (FTDX10) or OFF (FTX-1) in the
other modes, e.g. RTS / DTR in RTTY only and DAKY in SSB, AM, FM and DATA (FT8). A USB pulse can then
key the radio only while it is in that mode, so do not plug, unplug or restart the board, or the PC, while
the radio is in RTTY (or in CW with PC KEYING on).

Remote PTT is off by default. At the serial menu, use `p` to set a TX password of at least 6
characters, `t` to enable TX, and `m` to set the 10–600 second time limit (default 120). Save with
option 6 to restart. Clearing the TX password also disables remote PTT. The page requires the web login
and the TX password. Five failed TX password attempts from the same IP trigger the 60-second lockout.
One browser can hold PTT at a time. Hold the button or Space while the page has focus. During confirmed TX, the PTT button and the
frequency readout for the radio-selected TX VFO turn red.
The TX panel offers PTT only, a 1,000 Hz test tone, and a 700 + 1,900 Hz two-tone test. Set MAIN to USB, LSB, DATA-USB or DATA-LSB.
Its **Power** slider shows the radio's TX power (CAT `PC`, read every 5 s) and, after **Authorize TX**, sets it:
5–100 W on the FTDX10; on the FTX-1 5–10 W on the field head or 5–100 W with the SPA-1, as the radio reports.
The power is written only over the authorized TX connection and only with remote TX enabled (never from
`/cat`, the CAT console or the network CAT servers), and not while transmitting.

The **TUNE** button starts the tuner selected in the radio. It is shown when TX is enabled in the serial
menu and needs only the authenticated web-page login: it does **not** need **Authorize TX** or the TX
password. The radio and tuner determine the tuning-carrier duration and SWR protection. On the FTX-1,
the selected antenna's tuner type is read from the radio; ATAS is not supported. TUNE is a dedicated
web action and cannot be sent through rigctld / OmniRig or the CAT console.
It sends `AC002;` on the FTDX10 and `AC103;` on the FTX-1 (INT, INT(FAST) or EXT: the radio starts the tuner
set for the antenna). The button is white until a tune, orange while tuning, then **green** with **TUNE OK** or **red** with
**HI-SWR** when the tuner could not match (with the SWR measured at the end of the tune under it). It goes back to white when the TX frequency moves more than
10 kHz (or to another band), when the FTX-1 antenna changes, when the radio is lost, and on a page
reload. **TUNE did not start** means the radio did not begin tuning within 6 s.
The FTX-1 also shows a separate antenna/tuner row, including when TX is disabled. On an **OPTIMA**
(field head + SPA-1), **ANT1 / ANT2** selects the HF antenna; the tuner type shown under each antenna
comes from that antenna's radio menu. The **TUNER ON / OFF** button controls the selected antenna's
tuner. On the **FIELD** head (without SPA-1) there is one antenna: the page shows **ANT1** as a fixed
label, with the tuner type from the general TUNER SELECT menu, and TUNER ON / OFF is still available.
These controls require the authenticated web-page login, not the TX password or **Authorize TX**.
They are disabled during PTT / transmit and while TUNE runs. ATAS is not supported. ANT1 / ANT2 switch
the HF / 50 MHz antenna and can be used on any band (144 / 430 MHz have their own antenna port). TUNE and
TUNER ON / OFF work on HF and 50 MHz only: on 144 / 430 MHz they are disabled, in the page and in the
firmware. A change made on the radio is reflected on the page within about 5 seconds. Neither
antenna selection nor tuner ON / OFF can be sent from the CAT console, rigctld or Yaesu CAT / OmniRig. The FTDX10 gets no antenna/tuner controls; its existing TUNE action is unchanged.

On FTX-1, when SUB is selected for transmit, set SUB to one of those modes too. On FTDX10, select MAIN
for remote PTT. The firmware waits for fresh
CAT confirmation of the mode and the selected transmitter. Select USB modulation on the radio to use the test tones. The firmware leaves the modulation-source and transmit-gain menus under local control.

The device releases PTT on button/key release, a closed connection, 1.5 seconds without the owner's
heartbeat, the transmit time limit, loss of CAT or USB audio, high SWR, or missing or unexpected
transmit status. While keyed, the firmware waits for a CAT poll's replies before issuing the next poll, up to 1.5 seconds on the FTX-1 or 300 ms on
the FTDX10. Telemetry writes have a 1.2-second budget. A write timeout by itself
does not indicate CAT loss, which is reported after three seconds without a valid reply.
It sends TX off when a supported radio is identified, even with remote TX disabled. USB recovery, reboot, and OTA wait for
confirmed receive after a device-controlled transmission. During idle, automatic USB recovery can run
without CAT, but defers if a recent CAT report shows a transmission. If CAT is physically unavailable
while keyed, the firmware retries TX off when the link returns and blocks further PTT and power-cycles in
the meantime. Use the radio's local controls to stop transmission if the CAT connection stays down.

### Browser microphone

Authorize TX, select Microphone, and choose Enable microphone. The browser asks for permission on
that button. The level meter and gain control work in receive, without sending audio to the radio.
Use USB or LSB. Set SSB MOD SOURCE to USB or AUTO on the FTX-1. AUTO selects USB for CAT PTT.
On the FTDX10 use SSB MOD SOURCE REAR and REAR SELECT USB. The companion reads these menus and refuses microphone TX until they are
confirmed. Set the radio's modulation gain locally and use the microphone slider while watching ALC.
**Mic gain** goes from −60 to 0 dB in 5 dB steps. **Mic level** (measured in the browser, after Mic gain, on what is
sent to the radio) shows the peak in dBFS, with its value, rising at once and falling slowly: green below
−45, yellow up to −35, red above −35 (too strong for the radio's USB input at its default gain, e.g. FTDX10 RPORT GAIN 50).
On the FTDX10, a PRESET mode overrides the modulation source: with Po and ALC at 0 in TX, check that PRESET is off.
**Compressed uplink** (off by default, remembered per browser) sends the microphone as IMA ADPCM: 8 kB/s
instead of 32 kB/s, for a slow upload (mobile data, VPN), with slightly more noise in the transmitted audio.

Options under the meters (remembered per browser, except Monitor):
- **SSB processing** (off by default): 150 Hz high-pass, 2.8 kHz low-pass, a speech compressor
  (−30 dB, 4:1) and a limiter (−3 dB), before Mic gain. It raises the average level by about 10 dB:
  after turning it on, lower Mic gain and check Mic level and ALC. Takes effect at once, also during TX.
- **Echo cancel** (on by default): the browser's echo canceller. Turn it off with headphones for a
  cleaner voice; keep it on with speakers.
- **Noise suppr.** (off by default): the browser's noise suppression (fan, keyboard, room noise).
- **Monitor**: plays the processed microphone in this browser (before Mic gain), to hear the processing.
  Use headphones. Off on every page load.

Echo cancel and Noise suppr. reopen the microphone; during TX the change waits until TX ends.

Hold PTT or Space on the focused page. Touch-and-hold PTT is supported on mobile. **PTT key** adds one more key that keys PTT
while held (PageDown, PageUp, an arrow or Enter): a Bluetooth / USB clicker or foot switch reaches the page as
that key, on a phone too (phone volume keys never reach a web page). On a phone the **Hold to talk** button
spans the panel and is taller. The keys and the button are the same PTT, with the same protections. The button turns
**green** while the radio is being keyed (wait), **red** once the radio is confirmed on the air (speak), and **orange**
for a short tail after you let go: TX stays on for the delay measured at the start (0.15–0.5 s), so the last words
still reach the radio. Pressing again during the tail just goes on transmitting. Words spoken while the button is still
green are not lost: the page keeps up to 0.4 s of speech captured from the press and sends it once the radio
is keyed (leading silence is dropped, so waiting for red adds nothing). The short delay this adds is caught up
in the next pause between words. Next to TUNE, a
phone or tablet also shows **Screen on**: ticked, the page keeps the screen awake (Screen Wake Lock) while it is
open and in front; the browser drops it when the page is hidden and the page takes it again on return. The
choice is saved in this browser. The browser sends
microphone audio only while it holds PTT and the firmware confirms it is the keyed owner. RX playback
is muted during remote TX and resumes after confirmed RX or after USB input restarts if it was paused. A release, focus loss, or ended microphone track releases PTT. Audio
packets never refresh the control heartbeat. The other automatic stops described above apply to voice.

`/status.tx_voice` reports the buffered milliseconds, the adaptive prefill target, underruns, discarded
frames and clock adjustment in parts per million. The adjustment uses an approximately one-second
exponential average of the buffer error. Empty playback produces silence. Enable microphone
only on the trusted HTTPS page. Stop the microphone with Disable microphone or by leaving the tab.

### USB test tone and SWR protection

The test tone defaults to −24 dBFS, with an adjustable range of −60 to −6 dBFS. The level of the two-tone
signal is bounded by the combined peak. Select DATA-USB with the radio's modulation source set to USB
for the phase 2 bench test. The firmware preserves the radio's modulation source and input gain settings.
Use a dummy load and minimum power.

The serial menu option `s` sets the SWR limit from 1.5:1 to 3.0:1 (default 3.0:1). While keyed, the
device reads RM5 (power) and RM6 (SWR). When PO reaches 3 on its raw 0–255 scale, the device checks the
absolute limit and stops on an increase of at least 0.5:1 over a three-sample reference taken after
one second of steady power. The rise also uses a three-sample average. Stale metering stops TX when
power is high or cannot be confirmed. The startup grace and maximum meter age are 2 seconds on the
FTX-1 and 1.1 seconds on the FTDX10. A radio Hi-SWR report requests an immediate stop after startup.
During the first 300 ms on FTDX10, an early Hi-SWR report is rechecked. A fresh normal report in that
window clears the transient flag. A persistent flag or missing confirmation stops TX at the end of
the window. The measured SWR limit and rise detector stay active throughout. After RX is confirmed,
the TX state remains stopping until the USB audio output finishes cleanup.

The panel and `/status` show both raw meters. SWR conversions use provisional, model-specific
[FTX-1](https://github.com/Hamlib/Hamlib/blob/master/rigs/yaesu/ftx1/ftx1.h)
and [FTDX10](https://github.com/Hamlib/Hamlib/blob/master/rigs/yaesu/ftdx10.h) Hamlib reference points.
Check these against the radio and known loads on the bench before relying on the numeric ratio.
In `/status`, the TX audio counters show the output sample rate, missed audio task deadlines and
bytes accepted by the USB driver. The `pcm_peak` value is the maximum absolute sample in
successfully completed USB packets since the audio output started. FTDX10 scope frames with an
out-of-range VFO during CAT TX are discarded and counted in `acc.vfo_range_tx`. In receive, the
same validation error is counted in `acc.rej.vfo_range`. The 16 KiB TX staging ring uses PSRAM, with its control block in internal RAM.
The UAC driver allocates USB transfer buffers when the output stream starts.

`/status.cat_write` reports write counts, timeouts, maximum elapsed microseconds and calls exceeding the
200 ms driver budget. It reports these since boot for all writes, writes while keyed, and RM5/RM6 batches.
Failed queued commands are visible in the page and CAT LOG. Compare `int_min` after identical runs with
ACC enabled, because it tracks the lowest free internal memory since the end of the boot.

### USB audio discovery

The firmware opens the radio's USB audio output interface to read its descriptors, with the output stream
stopped. The serial log lists the advertised formats. The authenticated `/status` endpoint reports
`tx_audio.present` and summarizes the first advertised format in `rates`, `channels`, and `bits`.
A continuous rate range uses `rate_min` and `rate_max` with an empty `rates` array.
During playback, `stream.active` indicates an open audio stream. The measured `stream.usb_in_hz` covers
the USB reads in that stream and remains available after playback ends. The serial log prints the final
rate and USB bus reset count when the stream ends.

Automatic USB recovery monitors the input stream. Discovery leaves the output stream stopped.

### FT8 transmit (phase 4)

Use the authenticated TX panel to enable FT8. Select USB with the station’s USB modulation source
or DATA-USB with USB modulation confirmed by CAT. On FTDX10 set **DATA MOD SOURCE = REAR** and
**REAR SELECT = USB** in MODE PSK/DATA. On FTX-1 set **MODE DATA → MOD SOURCE = USB**.
Set a TX time limit of at least 15 seconds.
**Late start (as WSJT-X):** armed after your slot has begun, the frame still goes out in that slot, shifted by
up to 2.5 s (keyed at once, audio 0.8 s later on the FTDX10, 1.0 s on the FTX-1). With the ~0.3 s the board
takes to prepare the frame, **Enable TX up to about 1.9 s into the slot** (FTDX10; FTX-1 1.7 s) still transmits
in it; the other station sees a DT up to +2.5 s. Later, the info line says "Waiting for FT8 slot: armed too
late in this one" and it goes in the next slot of that parity. A late
frame **stops at the end of its slot** (14.85 s), as in WSJT-X: at most the tail of the last sync block is cut,
the message itself has gone out.
Enter a message, audio frequency, level and the even/odd UTC slot. **Enable TX** sends the message
in every slot of that parity until **Halt** (there is no repeat limit; the info line counts the frames
sent; with Auto seq see "Automatic FT8 QSO"). Each frame is still keyed separately, inside the radio TX
time limit, the heartbeat and SWR protection. Adjust **Level** while FT8 is armed or transmitting and use
the **ALC** meter to monitor the radio. **Halt**, closing the page or losing its heartbeat disarms TX (FT8
goes on while another window has the focus). A decoded CQ can fill
a reply with your callsign and locator. It does not key the radio until you arm it.

The board prioritizes SNTP. The authenticated browser supplies a short-lived UTC estimate when
SNTP is unavailable. Keep the phone or PC clock synchronized, and check `ft8_tx` in `/status` for
the clock source, sample age and RTT. Browser RTT above 160 ms is discarded. When the current
estimate expires (15 s without a usable browser sample), or the selected clock offset changes by
more than 80 ms during a scheduled slot, FT8 disarms. Prefer SNTP on a high-latency VPN.
Keep the page foreground and focused while armed.

Use a dummy load at low power for initial tests. Decode the frame in WSJT-X using a second
receiver connected directly to the PC. Verify the decoded DT is within ±0.2 s and RX returns
after release. The serial log records the UTC slot, the RF audio target at slot +0.500 s,
the target for queuing PCM and when the first block was queued. This last timestamp is a
firmware reference for the measurement. Measure RF onset with a second receiver recording IQ
or audio against a synchronized UTC clock.

With the controlling PC clock synchronized, `schedule_minus_browser_ms` and
`browser_rtt_ms` help identify clock error before calibrating RF timing. Use low-RTT LAN
samples and confirm the result across several frames. Measure the demodulated FT8 signal,
and account for delay introduced by the receiver or recording path. Increase the radio's
playback lead by the repeatable RF lateness relative to `rf_target_utc`, in milliseconds.
`CONFIG_FT8_FTX1_AUDIO_LEAD_MS` and `CONFIG_FT8_FTDX10_AUDIO_LEAD_MS` are independent and
default to 20 ms. `CONFIG_FT8_NTP_SERVER` configures the SNTP server.

### Automatic FT8 QSO (Auto seq)

With **Auto seq** on (the default) the QSO runs by itself, as in WSJT-X. Press **Enable TX** once on your
CQ, or click a decoded CQ (that answers at once), and the page then arms each next message itself:

| They send | Next message |
| --- | --- |
| their locator (answering your CQ) | `DX YOURCALL -07` (their SNR as you decoded it) |
| a report `-07` | `DX YOURCALL R-12` |
| `R-07` | `DX YOURCALL RR73` |
| `RR73` or `RRR` | `DX YOURCALL 73` |
| `73` | nothing: the QSO is over |

- **Slot** is set opposite to the other station.
- A message armed but not yet on the air is replaced in place on the board (the transmitter stays acquired),
  so the next message is ready for your very next slot.
- **Reply decoded after your frame was keyed:** as WSJT-X, the board restarts that frame with the new message,
  late in the same slot (the new frame is prepared in a second buffer while the old one plays; the radio stays
  keyed), when it can still start within 2.5 s of the normal audio start, about 1.9 s into the slot. The other
  station decodes it with a later DT. Later than that, the old frame finishes and the new message goes in the
  next slot; the page then does not take the old frame for the new one (an RR73 still goes out once).
- **Quick decode, as WSJT-X:** in the other station's slots the page decodes its frequency (± 80 Hz; while
  your CQ waits, the whole band with fewer candidates) as soon as its last data symbol has arrived, about
  12.2 s + the audio delay (its DT), instead of waiting for the full decode at 14 s. The reply is then known
  around 13 s and your next message goes out in your very next slot, not 30 s later. If the quick pass misses
  it (a very late DT), the full decode still finds it, and the message goes out one slot later as before.
- **No answer:** a QSO message is sent at most **5 times**; then FT8 stops ("no answer from …"). The
  automatic QSO still listens through the other station's next slot: an answer to that last try (often
  decoded just after it) continues the QSO; otherwise it ends about 20 s later.
  A CQ repeats until someone answers or you press **Halt**.
- RR73 and 73 are sent once. After RR73 the page waits for the other station's 73, or sends RR73 again
  if it repeats its report. After 73, or 90 s with nothing to send, the automatic QSO ends.
- The finished QSO is **logged by itself** (see "FT8 QSO log").
- Each of your transmissions appears **in red** at the top of the decode list (slot UTC, `TX`, audio Hz,
  message), on the receiver you transmit on.
- Stations **calling you** (messages that start with your call) are marked in yellow on an amber background.
- Another station calling during the QSO is not answered.
- **Halt** stops everything. **Clear QSO** forgets the current QSO: it stops a message armed for that
  station (not a CQ), empties the QSO and log fields and puts your CQ back in the message.
- Without Enable TX (nothing transmitting) a caller only fills the message field; untick **Auto seq**
  to type and arm every message yourself, and log with **Log QSO**.

FT8 does not need the page in front: it keeps going while another window (a logger) has the focus or the
page is hidden. Closing the page, losing the connection (heartbeat) or a TX safety stop still halts it.
Browsers slow a hidden page's timers (to once a second, in Chrome after a few minutes to once a minute), so
the FT8 slot clock (quick pass and decode) and the TX heartbeat are paced by a small worker, which keeps its
pace in the background.

### FT8 QSO log (ADIF)

The page follows the QSO in progress, as WSJT-X does: the station you answer or that answers your
CQ, its locator, the report you send (from the message you arm) and the report you receive (from
the decodes addressed to your call). Another station calling you does not replace a QSO under way
(one with reports, with news in the last 3 minutes) or a finished one for a minute, the time to press
**Log QSO**; after that a new caller takes over ("QSO with … was not logged"). Arming a new CQ gives up
an unfinished QSO.
When the reports have been exchanged and an RR73, RRR or 73 has gone either way, **Log QSO** turns
green. Check or edit the call, locator and reports, then press **Log QSO**: the board stores the QSO
as an ADIF record (FT8, band, the frequency you transmitted on, UTC start and end, your call and
locator). Nothing is logged without that click. **New** clears the fields; you can also fill them by
hand for a QSO the page did not follow. The fields show after TX authorization, with an FT8 decoder
chosen.

The log is kept on the board's `storage` partition (FAT), so it survives reboots and OTA updates; the
first boot with this firmware formats that partition (it was unused; Wi-Fi and passwords stay, they
are in NVS). **ADIF log (n)** downloads the whole log as `network_remote_ft8.adi`, ready to import
into Log4OM or any other logger. The log holds up to 1 MB (about 4000 QSOs); beyond that **Log QSO**
reports that it is full.

**Log4OM over UDP** (off by default). The board can also send each logged QSO to Log4OM on a PC, as
GridTracker or JTAlert do. Set it in the serial menu with **l**: the PC's IPv4 address (CLEAR turns it
off), then the port (default 2241), then save with 6. In Log4OM: Settings → Program configuration →
Software integration → Connections, add an inbound connection of type **UDP INBOUND**, service
**ADIF_MESSAGE**, port 2241 (the "ADIF from GT / JTAlert" preset, with its port changed), and save. When
**Log QSO** stores a QSO on the board, the board sends its ADIF record to that address as one UDP datagram
and Log4OM adds it to its log. It is send-only: the board opens no listening port, and a QSO that Log4OM
did not receive (PC off, firewall) stays in the board's log, to import later from **ADIF log**. Edits and
deletions in the FT8 LOG panel are not sent. Give the PC a fixed address in your router; let UDP port
2241 through the PC's firewall.

The **FT8 LOG** section under the FT8 decoder lists the last 100 QSOs on the board, newest on top
(date, UTC, call, grid, country, band, MHz, reports sent / received). It opens and closes like the other
sections and remembers its state; it reloads when opened and after each **Log QSO**. On a phone each
QSO takes two short lines. While the radio transmits the board does not read the log (flash access
would interrupt the USB audio), so the list fills in a few seconds later.

**Worked today.** In the FT8 decode list, a station you have logged a QSO with today (UTC day) on the same
band is greyed out and struck through, as in WSJT-X. Only logged (completed) QSOs count, and only on that
band: the same call on another band, or worked on an earlier day, is shown normally. The page reads the
board's newest 200 QSOs a few seconds after it loads (even with the FT8 LOG section closed) and marks a QSO
as soon as **Log QSO** stores it.

After **Authorize TX** a tap on a QSO opens a card under it: correct the call, locator or reports and press
**Save**, or press **Delete** and then tap it again within 4 s to delete the QSO. The board rewrites the log
to a temporary file and swaps it in only when it is complete, so a reset during an edit leaves the old or
the new log, never a broken one. If the log changed meanwhile (another browser), the edit is refused and
the list reloads.


### CW keyer (board side)

The page's CW keyer (paddles and macros, below) keys the radio through the **DTR or
RTS line of the radio's Standard COM Port**, the second port of the radio's USB serial chip. The page's keyer times each
element (dot or dash) and sends whole elements over the authenticated TX WebSocket; the board plays them 200 ms
(100–450 ms) after the first one arrives, so Wi-Fi or mobile network jitter below that delay does not change the
sent CW. It needs, on the radio:

| Radio | Menu | Setting |
| --- | --- | --- |
| FTDX10 | **PC KEYING** (CW SETTING, `EX020116`) | **DTR** or **RTS** |
| FTX-1 | **PC KEYING** (CW SETTING, `EX020114`) | **DTR** or **RTS** |
| both | **BK-IN** | **ON** (semi break-in: the line keys the radio, no `TX1;`) |
| both | MAIN mode (SUB when it transmits) | **CW-U** or **CW-L** |

The board only reads these (`EX` read and `BI;`); it never changes them. With TX enabled in the serial menu it
opens the Standard COM Port (interface 1 of the radio's CP2105 USB serial chip, the same USB device as the CAT
port on interface 0) and keeps DTR and RTS low. It drives that port with USB control requests only (enable, DTR,
RTS), through the device already open for CAT, without reading it: the ESP32-S3 has no USB host channels left to
open the port's data endpoints next to the radio's audio and CAT. On the FTDX10, keep
in mind the warning above: with PC KEYING on DTR / RTS, unplugging or plugging the radio's USB cable can key the
radio briefly. Set PC KEYING back to OFF when the keyer is not used.

Every over is a TX session, opened by its first element (TX password, TX enabled) and closed 1 s after its last
element, with TX0 and the RX confirmation as for PTT. Every TX stop applies and **first raises the line and empties
the queue**: heartbeat lost, the TX time limit (per over), the WebSocket closed, SWR above the limit or rising,
SWR / power readings missing, CAT or USB lost, mode no longer CW. PC KEYING and BK-IN are read every 5 s
between overs and checked when an over starts. A key-down
longer than 400 ms is refused (no carrier from the keyer; TUNE is for that), and so is a queue longer than the
TX time left or than 512 elements.

### CW keyer panel (paddles and macros)

Turn it on in **Settings → TX / CW → CW keyer panel** (the first check box there); it appears under the decoders while TX is enabled on the
board. Set it up in **Settings → TX / CW** (kept on the board, the same on a phone and a PC): speed 10–35 WPM,
Iambic A / Iambic B (the paddle engine of the YO9VA Android app: a latch per paddle, Iambic B decided at the
middle of each element, so a finger lifted late does not turn A into R) / Straight key, paddles reversed, keying line (Auto follows the radio's PC KEYING), the delay
(200 ms by default; more on a slow link or for a straight key), the sidetone pitch and volume, and the macros
M1–M8 (title up to 8 characters, text up to 120). In a macro, `{call}` is the **To** field of the panel (a call
clicked in a CW or RTTY decoder's text fills it), `{mycall}` is My call, `{qth}` the QTH (both Settings → Station)
and `{rig}` the radio. A prosign in angle brackets, in a macro or the free text (`<AR>`, `<SK>`, `<BT>`, `<KN>`, or
any letters such as `<SOS>`), is sent as one character: its letters run together, without the letter space.
A macro button's tooltip shows its text with these filled in where they are known.

```
[ M1 ] [ M2 ] [ M3 ] [ M4 ]
[    DIT     ] [    DAH    ]
[ M5 ] [ M6 ] [ M7 ] [ M8 ]
[ free text ........ ][SEND]
[ ] Training  [STOP]  [-] 20 WPM [+]  To [     ]
```

- Transmitting needs **Authorize TX** in the TX panel (TX password), as voice and FT8 do. **Training** runs the
  keyer, macros and sidetone without transmitting.
- Paddles: touch (several fingers for a squeeze), the mouse, or **Ctrl left / Ctrl right** on a PC (USB paddle
  adapters send these). Touching a paddle during a macro stops the macro.
- The on-screen paddles show by default on a touch screen (phone, tablet) and are hidden on a PC, where Ctrl left /
  Ctrl right key. **On-screen paddles (this browser)** in Settings → TX / CW shows or hides them; the choice is kept
  in that browser only.
- **STOP** empties the board's queue and raises the keying line at once.
- On a phone the buttons are taller for a finger and the **To** field takes its own line across the panel.
- The sidetone plays at once in this browser; the radio's own monitor arrives the delay later.
- The panel's title shows PC KEYING and BK-IN as read from the radio, and while keying the line, the TX time
  left, elements that arrived late, and SWR. A refusal from the board (BK-IN off, not in CW, PC KEYING OFF, …)
  is shown under the panel and stops a macro.

## Input validation and build settings

- The request body length, the JSON, and the USB audio format (channels, sample size, sample rate) are validated, and values outside the limits are rejected.
- FT8 decode results and similar text are HTML-escaped before display (XSS protection).
- Stack protection (`CONFIG_COMPILER_STACK_CHECK_MODE_STRONG`) and heap poisoning (`CONFIG_HEAP_POISONING_LIGHT`) are enabled.

### Remaining risks

- Secure Boot, flash encryption, and NVS encryption are not supported. Someone who gets the device physically may be able to read the passwords in NVS.
- The board stores its private HTTPS key in NVS. The firmware embeds a fallback certificate and key for boot failures.
- Consider replacing it with a certificate from a trusted CA before real use.
- **Do not expose it to the Internet.** Do not make this device reachable from outside, for example by port forwarding on your router. The firmware takes a reasonable level of security into account, but it is not designed on the assumption that it faces the Internet. Use it only on a trusted LAN.
- If you want to use it away from home, do not open a port; use a way into your LAN that is safe, such as a VPN.

## Limitations

- At most `CONFIG_RX_STREAM_MAX_LISTENERS` clients (default 6) receive the stream at once; see "Several listeners".
- Only one audio input device is used (a second and later ones are ignored).
- Only UAC 1.0 devices are supported.
- Browser playback has a delay of a few hundred milliseconds.
- Phones: the page has a one-column phone layout. On Android / iOS, when the page goes to the background (screen off, another app in front) it closes its own stream and plays `/stream.wav` through an `<audio>` element, which phones keep playing like internet radio; it switches back when the page is visible again. The scope and FT8 pause while it is in the background. Lock-screen controls through Media Session. Whether a given phone keeps it running is up to its power settings; Wi-Fi power saving with the screen off can add gaps.

## Troubleshooting

### Flashing and the serial menu

- The serial port is not found, or `Failed to connect` is shown: check that the cable is not charge-only, and that the PC is connected to the **USB-UART port** (not the USB-OTG one).
- `Permission denied` on Linux: on Ubuntu and similar, run `sudo usermod -aG dialout $USER` and log in again (the group name differs between distributions).
- The log stops at `waiting for download`: the board entered flashing mode because **BOOT was held down** during a reset or power-up. Release BOOT and press the RST (reset) button, and it starts normally.
- The boot log stops at `Wi-Fi connection failed`: the board could not join Wi-Fi within 30 seconds. Press the RST button to restart, press `Enter` during the 3-second countdown to open the menu, and fix the SSID (`1`) and password (`2`). It cannot join a 5 GHz-only SSID.

### Browser

- The page asks to create the admin: the board has no user account yet. Create it there or with `9` in the serial menu.
- You cannot log in, or `Too many failed attempts` (429) is shown: check the user name and password. After 5 failures in a row from the same device (IP address), logins are refused for 30 seconds. A forgotten admin password: `0` in the serial menu.
- A control is greyed out or missing (TX panel, Settings → Network, reboot): your account's role or TX flag does not allow it; an admin changes it in Settings → Users.

### Audio / TX panel

The browser page lets you choose **Audio out** (receive audio, including MAIN, SUB and AI NR) and **Microphone** (the voice source selected by **TX audio → Microphone**). Choices are saved in this browser only. Use the refresh button after connecting a device. Device names may require microphone permission; the page requests it once and immediately stops the permission stream.

- **Chrome / Edge on a PC:** microphone and output-device selection are supported.
- **Firefox:** microphone and output selection (recent versions).
- **Safari / iOS:** microphone selection only; output follows the system.
- **Android:** microphone selection is supported; output follows the USB sound card automatically when plugged in.

In Chrome and Edge the page's audio is opened on the chosen **Audio out** device; in Firefox it plays through an audio element set to that device. Changing it while playing restarts the audio stream (a short gap). If the sound plays on the chosen device and on the PC speakers at the same time, check for an audio mixer program on the PC (for example a Logitech mixer utility): it can copy the browser's sound to other outputs. If an output device is disconnected, playback falls back to the system default and switches back when the same device is found again. If the selected microphone is disconnected, capture falls back to the default microphone; it is not changed while PTT is active.

### Audio and connection

- Beside LATENCY the page shows the receive audio format: while it plays, what the board sends (for example
  `16.0 kHz 1ch ADPCM`); stopped, the rate and format selected.
- **LATENCY → Auto** (the default): the page measures how irregularly the audio arrived over the last 20 s and
  sets its cushion from that, 0.15 to 2 s: small on a steady Wi-Fi, larger on a VPN that stutters; it grows at
  once and shrinks slowly. Low / Normal / Safe keep fixed ranges. After a gap the audio restarts with a 5 ms rise
  instead of a click.
- **Playout engine:** the receive audio is played by an AudioWorklet on the browser's audio thread, from its own
  4 s buffer, instead of one scheduled buffer per block. It keeps the cushion without changing the pitch: after a
  burst it catches up by leaving out a few milliseconds at a time where the waveform repeats (WSOLA), crossfaded,
  instead of playing 2 % faster; a burst far beyond the cushion is cut at once with a 5 ms crossfade, keeping the
  newest audio; a sound card whose clock runs faster than the stream (common on phones) is slowed the same way by
  repeating a few milliseconds, instead of running dry and leaving a gap. A gap still fades out and in. Settings →
  Audio shows **Playout** and the count of cuts, catch-ups and slow-downs. A browser without AudioWorklet falls
  back to the old scheduling. The decoders (FT8, CW, RTTY), the recorder and the squelch still get every sample.
- **AUDIO → Compressed (¼ data):** the board sends the receive audio as IMA ADPCM (4 bits a sample instead of 16),
  a quarter of the data, for a VPN or mobile data; on the FTDX10 (one receiver) also one channel instead of two,
  an eighth in all (16 kHz: 8 KB/s instead of 64 KB/s). The quality stays fine for SSB, CW, RTTY and FT8 (the
  quantisation noise is far below the band noise). **PCM** sends the audio as it is. Saved in this browser.
- **AUDIO → Opus (16 kHz, ~1/20 data, MAIN only)** and **Opus stereo (MAIN + SUB)**: the board encodes the
  receive audio with Opus (speech mode, 20 ms packets): 16 kHz, 24 kbit/s for MAIN alone, 32 kbit/s for two
  channels (MAIN left, SUB right), about 3-4 KB/s instead of 64 KB/s of 16 kHz stereo PCM. The stereo encoder
  runs on the second core (away from Wi-Fi and TLS) at the lowest priority, at complexity 0. A minute after boot
  (later, once no audio streams) the board measures its own Opus speed once (SILK and CELT, mono and stereo,
  1 s of a test signal each) and shows it in Settings → Audio ("Board: Opus bench") and in `/status` under `opus_bench`; it has to stay well
  under 20 ms per frame. Opus is a build option, `CONFIG_RX_OPUS_ENABLE`
  (menuconfig → the project's menu, on by default): off, the firmware is about 160 KB smaller, a page that asks
  for Opus gets Compressed and the page offers no Opus choice (it reads `opus_available` from `/status`). The
  larger CPU caches in `sdkconfig.defaults` are there for the encoder; a build without Opus can drop those three
  lines and keep 48 KB more internal RAM. The browser decodes it itself (WebCodecs), so the choice appears only in
  browsers that can (current Chrome, Edge, Firefox and Safari); if decoding fails, the page goes on with
  Compressed until it is reloaded. The stream rate is always 16 kHz with Opus. The encoder runs once per channel
  mode however many listeners use Opus, and takes several ms of the board's CPU per 20 ms (Settings → Audio shows it, and `/status` under `opus`). Opus is lossy: check FT8,
  RTTY and CW decoding on your band before relying on it.
- **MOBILE MODE** (header button, off by default, remembered in this browser): less data for a phone on mobile data.
  It sets the receive audio to 16 kHz, Opus (MAIN only, about 3 KB/s) where the browser decodes it, else Compressed, LATENCY Auto with a cushion of at least 0.3 s instead of 0.15 s
  (on 4G single chunks came up to 0.25 s late; 8 KB/s on one receiver), asks the ACC scope for
  5 frames a second instead of 25 (about 4.4 KB/s instead of 22 KB/s) and reads the radio's state (`/cat`) once a
  second instead of every 0.4 s, with the S meter alone (`GET /sm`, about 60 bytes) 4 times a second between, so
  the needle keeps moving: about 15 KB/s in all instead of about 35 KB/s. Turned off, it restores the audio
  settings that were in use before. Settings → Audio shows "Mobile mode" on the Settings line.
- **Data received** (Settings → Audio statistics): what this page has received, in total and on average since the
  tab started counting, and the rate over the last 10-15 s, each split into the receive audio, the ACC scope, the
  radio's state (`/cat`) and everything else (the page, `/status`, the logs). The two streams are counted as they
  are read; the other requests with their headers, from the browser's Resource Timing. TLS and TCP add about 5-15 %
  on the wire, so a phone's own data counter shows a little more. Kept in the tab over a reload (Chrome on a phone
  reloads a page it closed while the screen was off) for at most an hour after the last update.

- The receive audio leaves the board in one TLS record per chunk, without Nagle's wait for an ACK
  (`TCP_NODELAY`, also on the TX WebSocket), a chunk every 20 ms for PCM, every 40 ms for Compressed and every 60 ms for Opus. About
  90 small chunks a second used to cost more in TLS, TCP and VPN headers than the compressed audio itself, and
  Nagle tied the audio's timing to the network's round trip (worst on mobile data and a VPN).
- After a network stall (mobile data often stops for several seconds) the board no longer lets up to 8 s of
  compressed audio pile up in its TCP send buffer, which then arrived in a burst the browser could only throw away:
  while more than 0.8 s of audio is waiting there, it skips the audio and goes on with fresh audio once the link
  moves. The same goes for its own audio buffer: when a send has blocked (its Wi-Fi link stalled) and more than
  0.8 s has gathered, only the last 0.2 s is kept. With LATENCY **Auto**, a gap longer than 1 s no longer holds the cushion near its maximum for the next
  20 s: the jitter history starts again after the burst. Settings → Audio shows the most audio seen waiting in
  TCP and how much was skipped.
- When the link stays stuck for 4 s (for example a phone that changed its mobile or VPN address: the old connection
  is dead but TCP would retry for minutes), the board ends that stream instead of refusing every new one as
  "another client", and the page aborts a stream that brings no audio for 4 s and reconnects. Audio comes back a
  few seconds after the network does, instead of after about a minute. Settings → Audio counts the reconnects and
  the streams the board ended. Its page rows (time, gaps, late reads, cuts / catch-ups / slow-downs) add up over the
  automatic reconnects since Play, and the Stream row also shows how long the current connection has run; the
  board's rows cover its current stream. Stop / Play or a change of the audio settings starts them again. Chrome
  on a phone may close the page while the screen is off and load it again when the screen comes on: the
  statistics of the stream that was playing are kept in that tab, the first Play after the reload goes on with
  them (within an hour), and a **Page reloads** row counts these reloads.
- The page and the FT8 map are sent gzipped (about 129 KB and 87 KB instead of 465 KB and 243 KB). The browser
  keeps a copy and asks the board each time; while the firmware is the same, the board answers "304 Not
  Modified" and nothing is downloaded. After a firmware update the new page loads on its own (no Ctrl+F5).

- `No USB audio device streaming` (HTTP 503): no USB audio input device is connected or recognized. Check `usb_audio` in the serial log.
- Audio drops out: open `/status` and check the following.
  - `heap_min` has fallen to a few KB: internal RAM is short. The setting that allocates TLS buffers only when needed (`CONFIG_MBEDTLS_DYNAMIC_BUFFER`) is enabled by default.
  - `stream.max_send_ms` is above about 330 ms (the 64 KB ring buffer), or `rssi` is worse than -75 dBm: check the Wi-Fi signal.
  - Running `audioDiag` in the browser console shows the receive wait (`maxReadMs`) and the browser processing time (`maxProcMs`).
- `trx-remote.local` does not open: check that it is on the same LAN / subnet, and try opening the IP address from the log directly.
- The browser refuses the connection: check that you opened `https://`, not `http://`.
- The device is not recognized: it may not be UAC 1.0, or a hub may not supply enough power.
- The scope (waterfall) does not match the frequency shown for VFO A / VFO B: this rarely happens. Please be kind to the rig and double-click the **A→B (A=B)** button to set the frequencies again.

## Source layout

| File | Role |
| --- | --- |
| [`main/main.c`](main/main.c) | Boot sequence (NVS → config check / serial menu → USB audio → Wi-Fi → web server → mDNS) |
| [`main/app_config.c`](main/app_config.c) | Wi-Fi / OTA / web credentials kept in NVS (non-volatile storage) |
| [`main/console_menu.c`](main/console_menu.c) | Interactive configuration menu on the USB UART serial console (SSID, passwords, OTA settings) |
| [`main/usb_audio.c`](main/usb_audio.c) | USB Host and [`espressif/usb_host_uac`](https://components.espressif.com/components/espressif/usb_host_uac): detects the input device, starts and reads the stream |
| [`main/wifi_sta.c`](main/wifi_sta.c) | Wi-Fi station connection (DHCP host name `trx-remote` by default); joins the best saved network in range |
| [`main/net_eth.c`](main/net_eth.c) | Optional W5500 Ethernet (menuconfig), preferred over Wi-Fi while its cable is in |
| [`main/wifi_nets.c`](main/wifi_nets.c), [`main/wifi_select.c`](main/wifi_select.c) | The saved Wi-Fi networks (serial menu `v`) and the choice among them (priority, then signal) |
| [`main/web_server.c`](main/web_server.c) | HTTPS server (player page, status, PCM / WAV streams). The server and the stream task run on core 1, away from Wi-Fi and USB on core 0 |
| [`main/ota.c`](main/ota.c) | OTA update (`POST /ota`, Basic authentication, rollback) |
| [`main/cat.c`](main/cat.c) | CAT control (over the CP210x USB serial port: detects the radio from `ID;`, then reads and sets BUSY / S-meter / frequency / mode / volume / squelch with that radio's profile) |
| [`main/web/`](main/web/) | The web page, in parts: `index.html` (the page, with `<!-- #include … -->` lines), `style.css`, `js/` (audio, scope, rx, vfo, controls, tx, ft8, cw, rtty, decoders, hamnoise) and `workers/` (FT8, CW, RTTY, HamNoise). [`tools/build_page.py`](tools/build_page.py) assembles them at build into the one `index.html` the board serves (and gzips); the host tests use the same assembly ([`test/page.cjs`](test/page.cjs)) |
| [`main/map.html`](main/map.html) | FT8 world map window (`/map`). The coastline data is embedded, so it works offline |

### Using it with another radio (a hint)

This fork supports the FTX-1 and the FTDX10. To add another radio, start from the comment at the top of [`main/cat.c`](main/cat.c): it lists every CAT command the firmware sends, with its parameters and the answers it reads, so you can compare it with that radio's CAT manual. Then add an entry to `s_profiles[]` (ID, frequency range, receivers, squelch range, the `EX` menu item, the polled commands) and, if the radio answers in another format, a parser. Whatever you change, extend `test/host_cat/test_cat.c` and re-check that no command that could make the radio transmit can pass the allow-list.

## Glossary

Short explanations of the technical terms used in this document.

### USB and the board

- **USB-OTG port**: the ESP32-S3 port that goes to the FTX-1. The ESP32-S3 acts as the USB host (the parent side).
- **USB-UART port**: the port for a PC (flashing, the serial menu) and for power.
- **UAC (USB Audio Class)**: the standard USB audio specification. The FTX-1 appears to a computer as a "USB microphone" in this way.
- **CDC**: a standard USB class for serial communication.
- **CP210x**: a USB-to-serial chip from Silicon Labs. The FTX-1's CAT port uses it. Some boards also use it for their USB-UART port, and a PC may then need its driver.
- **CAT (Computer Aided Transceiver)**: the way to control a radio from a computer. This project uses it to read and set the frequency, mode and so on.

### Network

- **mDNS**: lets you reach the device by a name such as `trx-remote.local` instead of an IP address.
- **DHCP**: the router's function that hands out IP addresses automatically.
- **LAN**: the network inside your home.
- **TLS / HTTPS**: encrypts the communication between the browser and the device.
- **SAN (Subject Alternative Name)**: the list of host names written in a certificate. If the name you open is not in it, the browser shows a warning.

### Security

- **CSRF**: an attack that makes your browser send a request you did not intend, from another web page. The `X-Requested-With` header blocks it.
- **XSS**: an attack that makes a web page run injected script. Displayed text is escaped to prevent it.
- **CSP (Content Security Policy)**: a rule the page gives the browser about what it may load and run.
- **Basic authentication**: a simple login method using an ID and a password. It is used together with HTTPS.

### Firmware and development

- **NVS (Non-Volatile Storage)**: an area in the microcontroller that keeps its contents when the power is off. Wi-Fi settings and passwords are stored here.
- **OTA (Over-The-Air)**: updating the firmware over the network, without a cable.
- **ESP-IDF**: the official development environment (SDK) for the ESP32.
- **Dev Container**: a development environment packaged in a Docker container.
- **FT8**: a digital mode for weak-signal contacts. The browser decodes it from the receive audio.
