# CW keyer from the web page: implementation plan

The operator sends CW from the page: on-screen paddles and CW macros (M1–M8, free text). The page runs the
keyer and the sidetone. The board keys the radio by the DTR or RTS line of the radio's Standard COM port, at the
times the page chose, behind every TX safety stop. Read all of it before changing anything. One pull request per
phase; each phase ends with the host tests, `idf.py build`, a test firmware and the owner's (YO9VA) test on the
radio, on a dummy load first.

Owner's decisions so far (2026-12-06): option 2 (paddles on the phone, the board drives DTR / RTS) and CW macros on
the same path; the layout of section 4; this plan.

---

## 1. Why the keyer runs in the page

Over Wi-Fi, 4G or a VPN, messages arrive 50–250 ms late, and not by the same amount each time. A keyer on the
board fed with raw paddle presses would turn that jitter into wrong elements (a late release adds a dot, a late
squeeze changes the letter) and the operator would hear the sidetone only from the radio, 0.3–0.5 s late, which
makes sending impossible.

So:

- **The page** runs the iambic keyer (a port of `CwKeyer.java` from the owner's Android app
  Yaesu-FTX1-CAT-Control, MIT): Iambic A / B, REV, the dot / dash memory for squeezes, the "sticky" dot / dash
  intents so a short tap is never lost, 10–35 WPM, dot = 1200 / WPM ms. The sidetone is generated in the page at
  once (Web Audio, scheduled on the audio clock).
- **The page sends whole elements**, not key edges: "key down at t ms for d ms". Element times come from the
  keyer's own arithmetic (previous end + spacing), not from JavaScript timers, so timer jitter on the phone
  changes nothing in the sent CW.
- **The board replays** them with a fixed delay D (default 200 ms, Auto measures the arrival jitter like the
  audio's LATENCY Auto): the first element of a burst is played at its arrival + D, each next one at its own
  offset from the first. If an element arrives after its time, the rest of the burst moves later by that much:
  the lengths stay exact, one gap grows. A burst ends after 1 s without elements; the next one starts a new
  timeline.

The CW leaves the radio exactly as the page's keyer made it, D later. No full break-in (QSK) over a network: the
radio works in semi break-in.

Macros use the same path: the page turns the text into elements with the same timing rules (letter space 3 dots,
word space 7) and sends the whole message at once, so the network cannot change it either. A paddle touch
during a macro stops the macro and goes on with the paddles, as on a keyer.

`KY <text>;` (radio's own keyer over CAT) is not used: it is documented only for memory playback, it works with
text on the FTX-1 (tested in the Android app) but is unknown on the FTDX10, and it would need a new CAT allow-list
exception. It can be added later as an option.

## 2. The radio side

Both radios have two CP210x USB serial devices, at different USB addresses: the **Enhanced COM Port** (CAT; the
board already finds it as the one that answers `ID;`) and the **Standard COM Port** (PTT, CW keying, FSK by its
RTS / DTR lines). The board already probes both and keeps DTR / RTS low on them.

- The board opens the Standard COM Port (the CP210x that is not the CAT one) and only sends the CP210x vendor
  request `SET_MHS` to raise or lower DTR or RTS; no UART data. Kept open while CAT is connected, lines low.
- **Keying line:** read from the radio's PC KEYING menu, read only, added to the profile's `ex_read` list:
  FTDX10 `EX020116` (CW SETTING / MODE CW / PC KEYING: 0 OFF, 1 DAKY, 2 RTS, 3 DTR), FTX-1 `EX020114` (0 OFF,
  1 RTS, 2 DTR). Settings → TX / CW
  offers Auto (this value) or DTR / RTS by hand; a hand choice that differs from the radio's menu is shown as a
  warning. PC KEYING OFF (or DAKY) refuses CW keying with "Set PC KEYING to DTR or RTS (CW SETTING menu)".
- **BK-IN** must be on (read with `BI;`, added to the allow-list as a read only); the radio then goes to TX with the first element and back to RX after
  its semi break-in delay. The board does not send `TX1` for CW.
- **Mode:** MAIN (or the TX VFO) in CW-U or CW-L (`MD` 3 or 7), checked at the start and all the time.
- **Warning kept in the README:** with PC KEYING on, an FTDX10 in CW can transmit briefly when the USB cable is
  plugged or unplugged or the board restarts (the radio's own USB interface pulses the line). Keep PC KEYING on
  only while you use the keyer, or keep the radio out of CW when you restart the board.

## 3. Protocol (TX WebSocket, already authenticated by the TX password)

Binary frame, type 5 (types 3 and 4 are voice):

```
[0]    5
[1]    flags: bit0 = first frame of a burst, bit1 = last frame of a burst (a macro), bit2 = STOP
[2..3] burst id (uint16 LE)
[4]    n, number of elements (0..64)
[5..]  n × { start_ms uint32 LE from the burst's first element, down_ms uint16 LE }
```

- `STOP` (flags bit2, n = 0) empties the queue and raises the line at once.
- Board limits: `down_ms` 10–400 (a dash at 10 WPM is 360 ms; a longer key-down is refused, so the paddles can
  never hold a carrier; TUNE stays for that), at most 512 queued elements, the queue no longer than the TX time
  left. Anything outside: the frame is refused and the session stops.
- The first element when no TX session is open acquires one (like PTT on), with every check of section 5. After
  1 s with an empty queue the session ends by itself (TX0 as a safety, line low): every over is a session, and
  the TX time limit counts per over.
- Status back to the page: the existing TX JSON gains `cw` (`"idle" | "keying" | "refused"`), `cw_line`
  (`"DTR" | "RTS" | ""`), `cw_delay_ms` and `cw_late` (elements that came after their time).

## 4. Page

**Settings → TX / mic:** a check box "CW keyer panel (under the decoders)", off by default, shown only when TX is
enabled on the board.

**Settings → new tab "TX / CW"** (kept on the board, so the same on the phone and the PC):
- Speed 10–35 WPM; keyer Iambic A / Iambic B; REV.
- Keying line: Auto (from the radio) / DTR / RTS, with the value read from the radio shown next to it.
- Sidetone: pitch (default the radio's KEY PITCH, read already by `/cat`), volume.
- Network delay D: Auto / 100–500 ms.
- Macro editor M1–M8: title and text (up to 120 characters). `{call}` = the call clicked in the CW decoder,
  `{mycall}` = My call (Settings → Station). Defaults from the Android app, with My call in place of a fixed call.
  Stored on the board in their own NVS entry and endpoint (`GET / POST /cwcfg`, authenticated, `X-Requested-With:
  ftx1`): the 1 KB UI preferences have no room for them.

**Keyer panel, under the decoders:**

```
[ M1 ] [ M2 ] [ M3 ] [ M4 ]
┌───────────┐ ┌───────────┐
│    DIT    │ │    DAH    │
└───────────┘ └───────────┘
[ M5 ] [ M6 ] [ M7 ] [ M8 ]
[ free text ........ ][SEND]
[ TRAINING ]  [ STOP ]  20 WPM [-][+]   to: {call}
```

- Paddles: two large areas, multi-touch for squeezes, no scroll or zoom on them; mouse and the keyboard (Ctrl
  left / right, as USB paddle adapters send) on a PC.
- TRAINING: keyer, macros and sidetone without transmitting (as the Android app's training mode).
- STOP: empties the board's queue and raises the line.
- Transmitting needs Authorize TX (TX password) as voice and FT8 do; the panel shows the TX state, SWR and the
  time left like the TX panel.
- While keying, the receive audio is lowered (the radio's own monitor arrives 0.3–0.5 s late over the sidetone)
  and comes back after the burst.
- The CW decoder can show the sent text.

## 5. Safety (rules 1–3 of GEMINI.md)

- CW keying is a **new transmit path**: only from the authenticated web page, after the TX password, with TX
  enabled in the serial menu. Nothing from rigctld, the Yaesu CAT server or the COM port can reach it.
- Every stop that ends voice and FT8 TX ends CW keying too, and **first** raises the keying line and empties the
  queue: heartbeat lost (1.5 s), TX time limit, WebSocket closed, STOP, Halt, SWR above the limit or rising, SWR or
  power readings missing while keying, mode no longer CW, BK-IN off, PC KEYING changed, CAT or USB lost, USB
  recovery, reboot / OTA.
- Element length capped (400 ms), queue capped: no continuous carrier from the keyer.
- The keying line is low whenever the board has no CW session: at start, after every stop, when the Standard COM
  Port is opened.
- CAT allow-list: only reads are added: the PC KEYING menu (`ex_read`) and `BI;`. No new write, no `TX1`.
- No new port; one new endpoint for the CW settings (`/cwcfg`), with the web login and the CSRF header.

Exception to add to GEMINI.md rule 1 when the board phase is merged (owner's approval needed):
"Exception (owner, 2026-12-xx): CW keying from the web page's CW keyer panel (paddles and macros) through the
DTR / RTS line of the radio's Standard COM Port, only behind the TX password, the heartbeat, the TX time limit and
SWR protection; the keying line is low whenever no CW session runs."

## 6. Phases (one pull request each)

1. **Board.** Open the Standard COM Port; `SET_MHS` keying; PC KEYING and BK-IN reads; the element queue and its
   player (a small task woken by an `esp_timer` one-shot at each edge, stack in internal RAM about 3 KB, queue in
   PSRAM); the CW session in `tx.c` (no `TX1`, the checks of section 5, SWR from the meters read while keyed);
   the type 5 frame; the status fields. Host tests: the frame parser and the burst / late-element timeline
   (`test/host_cw_keyer`), the session's stops. README and GEMINI.md exception.
2. **Page: paddles.** `main/web/js/cwkeyer.js` (keyer port, element times, sidetone), the panel, the TX / mic
   check box and the TX / CW tab (speed, keyer, REV, line, sidetone, delay). Browser tests: element times of
   known letters (dot, dash, `C`, `R`, a squeeze in A and B), TRAINING sends nothing, STOP, the frame bytes.
3. **Page: macros.** Text to elements (letters, figures, punctuation, prosigns `<AR>` `<SK>` `<BT>` `<KN>`),
   `{call}` / `{mycall}`, M1–M8, free text, the editor and `/cwcfg` on the board.

Owner's test after each phase: dummy load, a second receiver or the page's own CW decoder on the radio's monitor;
check the speed, the letter and word spaces, STOP, the heartbeat stop (close the page while keying), the TX time
limit, and SWR protection (a bad load, at low power).
