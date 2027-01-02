# Instructions for coding agents

ESP-IDF v6.1 firmware for an ESP32-S3 N16R8 that remotes a Yaesu FTDX10 or FTX-1 over Wi-Fi:
USB audio and CAT (CP210x), web UI over HTTPS (`main/web/`, assembled into one page at build), FT8 decode and transmit,
Hamlib NET rigctl (`main/rigctld.c`), Yaesu CAT over TCP for OmniRig (`main/yaesu_catd.c`),
the FTDX10 ACC scope (`main/acc_frame.c`). Read `README.md` before changing behavior.

## Safety rules (never break these)

1. **Transmit.** Nothing reachable from the network CAT servers (rigctld, Yaesu CAT) may key the
   radio. Do not add `TX1`/`TX2`, PTT or any transmit path to them. Transmit is only allowed from
   the authenticated web TX panel, behind the TX password, the time limit and the heartbeat.
   Exception: AC tuner start is allowed only from the authenticated web page with TX enabled; approved by the owner (2026-11-29).
   Exception (owner's decision, 2026-12-03): the Yaesu CAT server's "full access" (serial menu `f`, off by default)
   passes every command to the radio, TX included. The board then still sends TX0 after the TX time limit and when
   the client that keyed the radio disconnects. Keep it opt-in and off by default. It covers the COM port too when that
   port answers Yaesu CAT (serial menu `o`, owner 2026-12-04).
   Exception (owner, 2026-12-06): CW keying from the web page's CW keyer panel (paddles and macros) through the
   DTR / RTS line of the radio's Standard COM Port (`main/cw_key.c`), only behind the TX password, the heartbeat,
   the TX time limit and SWR protection; the keying line is low whenever no CW session runs.
   Exception (owner, 2026-12-20): the FTDX10's own keyer over CAT (`KM` write, `KS`, `KY` for CW; `EM` write, `EN`
   for RTTY, owner 2026-12-21) for the CW and RTTY keyer panels' macros and free text, only from the authenticated web
   TX / CW panel, behind the TX password, the heartbeat, the TX time limit and SWR protection (`CAT_AUTH_KEYER`, `KY` /
   `EN` only inside the web keyer session); TX0 on every stop; the memory's own message is read first and put back after.
   The same CW radio keyer on the FTX-1 (owner, 2026-12-25): `KM` write, `KS`, `KY0{1-5}`; RTTY stays FTDX10 only.
   Exception (owner, 2026-12-21): RTTY FSK from the web RTTY keyer panel: the board keys the text on the Standard COM
   Port, the shift on the RTTY SHIFT PORT line and PTT on the other line, only behind the TX password, the heartbeat,
   the TX time limit and SWR protection, MAIN in RTTY; both lines low whenever no RTTY FSK session runs, then TX0.
   Exception (owner, 2027-01-02): TCI transmit (`main/tci.c`: TRX, TUNE, DRIVE, TX audio), only with the serial
   menu's TCI `TX` on (off by default), never read-only, only with an allowed client IPv4 set (never "any"), remote TX
   on and the TX password set; one client keys through `tx.c` with the TX time limit, SWR protection and the
   heartbeat (its TX audio blocks, or its PONGs for PTT / TUNE); TX0 when it says so, disconnects or its socket fails.
2. **SWR protection, the TX time limit, the heartbeat release and the "TX off" on CAT loss or
   disconnect stay as they are.** Do not weaken, bypass or remove them.
   Exception (owner's decision, 2026-12-16): the heartbeat timeout may be raised from 1.5 s up to 4.0 s, only from
   the serial menu (`e`, default 1.5 s), for mobile data links whose stalls stopped TX. Do not go beyond 4.0 s or
   make it settable from the network.
3. **CAT allow-list.** Every CAT command sent to the radio goes through the allow-list in
   `main/cat.c`. Do not add commands that could transmit, change menus (`EX`) or power (`PS`).
   Exception: allow only the model-specific AC tuner-start command through the web-only TUNE action; all other AC writes remain refused.
   Exception: allow FTX-1 OPTIMA HF ANT SELECT (`EX0307040;` / `EX0307041;`) only through its authenticated web action.
   Exception: allow FTX-1 tuner ON/OFF (`AC100;` / `AC101;`) only through its authenticated web action; all other EX/AC writes remain refused.
   Exception (owner, 2026-12-11): RIG ON may send `PS1;` to an FTDX10 that is off (`CAT_AUTH_POWER_ON`), only from the
   page's RIG ON button (no TX password, as RIG OFF), only while CAT is down (no radio identified); any model, the FTX-1
   ignores it (owner, 2026-12-13).
   The page's CAT console may send `ID;` / `PS1;` by hand in that same state (owner, 2026-12-13); nothing else changes.
   Exception (owner, 2026-12-20): the web radio keyer's `KM{1-5}{text}};` / `KM{1-5}{saved};`, `KS{004-060};` and
   `KY{6-A};` (FTDX10, `CAT_AUTH_KEYER`, see rule 1), on the FTX-1 `KY0{1-5};` (owner, 2026-12-25);
   `KM{1-5};` reads for anyone who may control the radio.
   The same for RTTY (owner, 2026-12-21): `EM0{1-5}{text};` / `EM0{1-5}{saved};` and `EN0{1-5};` with
   `CAT_AUTH_KEYER`; `EM0{1-5};` reads for anyone who may control the radio.
   Exception (owner, 2026-12-03): with Yaesu CAT full access on, that server's commands bypass the allow-list
   (`CAT_AUTH_PASSTHROUGH`); every other path keeps it.
4. **Network servers are off by default**, configured from the serial menu, LAN/VPN only.
   Do not open anything to the Internet or add new listening ports without being asked.
   Exception (owner's decision, 2026-12-04): the page's Settings → Network tab (POST /netcfg) may change NET rigctl,
   Yaesu CAT (not its full access), the allowed client IPv4, the CAT console, Log4OM UDP and the ACC Scope page, only
   with the TX password checked on the board; applied at the next restart. Wi-Fi, passwords, TX, the TX / SWR limits,
   the host name and Yaesu CAT full access stay serial-menu only.
   TCI server (owner, 2026-12-30): `main/tci.c`, a plain WebSocket on port 40001, off by default, serial menu `x`
   only (on / read-only / TX / port), NET rigctl's allowed client IPv4; transmit only as rule 1's exception allows.
5. Never commit passwords, keys, certificates or personal data.
6. License: GPL-3.0-only (since 2026-12-01, the owner's decision; earlier releases were MIT). Keep the
   `SPDX-License-Identifier: GPL-3.0-only` line in new files (ports of third-party MIT code keep `MIT`, see
   `NOTICE`) and keep the copyright lines and pizzamax's MIT notice in `LICENSE` (a condition of his permission).

## How to work

- One small task per branch and pull request. Do not mix unrelated changes. Do not reformat
  files you did not need to change.
- Branch from an up-to-date `main` (`git pull` first). Never push to `main`.
- Keep the existing C style: C11, 4-space indent, `static` for file-local functions, short
  comments that say why. Memory: internal RAM is tight (low watermark ~25–40 KB). Avoid large
  stack buffers and new tasks; prefer PSRAM for big buffers.
- Do not change the version in `main/build_info.h`; the maintainer bumps it.
- Update `README.md` when user-visible behavior changes.

## Build and tests

- Build (ESP-IDF v6.1 shell): `idf.py build`
- Host tests (bash + gcc, e.g. Linux, WSL or the Dev Container): `bash test/<name>/run.sh` for
  `host_cat`, `host_ft8`, `host_tx`, `host_tx_ws`, `host_rigctl`, `host_yaesu_cat`,
  `host_ui_prefs`, `host_acc`, `host_cw`, `host_hn`, `host_rtty`, `host_audio`, `host_calls`, `host_adpcm`, `host_rx_ring`, `host_tci`, `host_http_chunk`, `host_stream_fifo`, `host_qso_log`, `host_log_udp`, `host_net_cfg`, `host_conn_list`, `host_tls_gate`, `host_ft8_js`, `host_cw_keyer`. Add or extend a host test for new logic.
- Browser regression (Node + Playwright/Chromium): `bash test/host_browser/run.sh`.
- CI (`.github/workflows/ci.yml`) runs all the host tests above and `idf.py build` on every pull request;
  a red CI blocks the merge. It needs no secrets.
- If you could not build or run the tests, say so plainly in the pull request. Do not claim a
  check you did not run.

## Pull request

Open it with `gh pr create --base main`. In the description: what changed, why, which files,
which checks you ran and their result, and how to test it on the radio.

## Test firmware for the owner

After a PR builds, make a test firmware: `tools/make_test_zip.sh <next version>` (current version:
see `FTX1_VERSION` in `main/build_info.h`; use the next patch number). It produces
`dist/fw-<version>.zip` with `network_remote_ota.bin`, `ota_data_initial.bin` and
`tools/scrie_firmware.bat`. The owner flashes it on Windows with option 1 (settings kept) and
tests on the radio. Merge only after the owner confirms.

## Where the work stands

- Transmit plan and its phases: `docs/tx-plan.md`. Phases 0–4 are done (PTT, tones, voice, FT8
  transmit). Also done: Hamlib rigctld (Log4OM), Yaesu CAT over TCP for OmniRig (SDRuno,
  CW Skimmer), ACC scope in split with the TX marker, FT8 median DT beside DT corr.
- Phase 5, next, one small PR each: (a) ADIF log of completed FT8 QSOs, stored on the board and
  downloadable from the page; (b) logged QSO sent to Log4OM over UDP, as WSJT-X does;
  (c) automatic FT8 QSO (Auto seq, as WSJT-X): the operator starts it with Enable TX or a click on a CQ,
  the page arms each next message (owner's decision, 2026-12-01), a QSO message at most 5 times without
  an answer; FT8 runs without the page focused, behind the TX password, heartbeat and TX safety stops.
- The owner (YO9VA) writes in Romanian: answer in Romanian.
