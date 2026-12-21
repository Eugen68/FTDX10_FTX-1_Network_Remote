# FTDX10 ACC socket to ESP32-S3: wiring for the scope

How to wire the FTDX10's ACC socket to the ESP32-S3 board so the page can show the radio's own spectrum and
waterfall (see "The FTDX10's own scope from the ACC socket" in the [README](../README.md)). The wiring is the
same as the board of the [Yaesu ACC Spectrum](https://github.com/mm5agm/Yaesu_ACC_Spectrum) project.

![FTDX10 ACC socket to ESP32-S3 wiring: pins 4, 5, 6, 11 and 12 through 470 ohm to GPIO11, 10, 13, 39 and 38, pin 2 to GND, GPIO38 and GPIO39 linked](acc-wiring.png)

The drawing is also in [`acc-wiring.svg`](acc-wiring.svg) (for printing). It is made by
[`tools/acc_wiring_svg.py`](../tools/acc_wiring_svg.py).

## Connections

| ACC pin | Signal | ESP32-S3 | Through |
|---|---|---|---|
| 2 | GND | GND | direct |
| 3 | DATA1 | GPIO14 | 470 ohm (optional, the firmware does not use it) |
| 4 | DATA2 | GPIO11 | 470 ohm (SPI data) |
| 5 | CLOCK | GPIO10 | 470 ohm (SPI clock) |
| 6 | CS | GPIO13 | 470 ohm (SPI chip select) |
| 11 | CNT RX | GPIO39 | 470 ohm |
| 12 | CNT TX | GPIO38 | 470 ohm |

- **Link GPIO38 and GPIO39** (the free ends of the pin 11 and 12 resistors) with a wire. The radio's
  once-a-second `alive` then comes back and the radio streams its scope. The firmware does not use these two GPIOs.
- **Never connect ACC pins 1, 7, 9 (PTT), 10 and 13 to the board.**
- **Pin 8 (+13.8 V) never goes to the board directly.** It may only feed the optional fused 5 V supply in
  [`acc-power.md`](acc-power.md) (not tested yet).
- The board's GPIOs are only ever inputs. The pins are set up after CAT has identified an FTDX10, or when no radio
  has answered CAT for 10 s after boot.
- The resistors protect both sides if a pin is wired wrong. 1/4 W resistors are fine.

## Before you build it

- **The connector** is a **13-pin DIN of normal (full) size**, not a mini-DIN: the same as the Icom IC-7300's
  ACC socket. A 13-pin DIN plug with wires (an IC-7300 ACC lead) or a 13-pin DIN extension cable fits; the author
  soldered a shielded 4-wire cable directly to a 13-pin DIN plug, the shield to ground (pin 2).
- **Check the pin positions** on the socket against the ACC drawing in the FTDX10 operating manual. The drawing
  above shows the signals, not where each pin sits on the plug.
- Plug and unplug the ACC connector only with the radio's power supply off.
- Read the Yaesu ACC Spectrum project's `docs/fuse-risk.md` first.
- Keep the wires short and use a shielded cable if you can; join its shield to GND at the board end.
- USB stays as before: the board's USB-OTG port to the radio's USB (CAT and audio), the USB-UART port to a 5 V USB
  charger for power.

Use at your own risk: the author accepts no liability for damage to the radio or other equipment.
