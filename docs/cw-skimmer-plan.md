# CW skimmer in the receiver's passband: plan

Status: plan only (owner, 2026-12-24). Nothing here is built yet. One small PR per phase, each with its tests.

## Idea

Today the CW decoder decodes **one** signal per receiver: the tone at the pitch (Narrow model, by hand, from the
radio or AUTO on the strongest tone) or the strongest one between 400 and 1200 Hz (Wide model). With the radio's
filter open (SSB / WIDE, about 2.4–3 kHz), the passband often holds several CW stations at once. A skimmer would
find all of them and decode each one, like CW Skimmer does over an SDR's band, but over the audio the board
already streams, without any new hardware or board code.

Studied for this (2026-12-24, no code taken; neither repository has a license):

- [jmeloranta/skimmer](https://github.com/jmeloranta/skimmer): classical DSP over 48 kHz sound-card audio
  (175 Hz–5 kHz), FFT 4096 (11.7 Hz per bin), 5 ms hop, up to 48 tracked stations with a guard of ±105 Hz around
  each, adjacent-station QRM detection, Viterbi decoding, automatic squelch.
- [jmeloranta/cw-nn](https://github.com/jmeloranta/cw-nn), its successor: an acquisition CNN that rejects key
  clicks, carriers and sidelobes before giving a signal a decoder, a CTC BiGRU decoder, neural WPM estimation,
  MASTER.SCP checks and per-profile post-processing (contest / general).

What we take is the shape, not the code: **find signals in the passband → one decoder per signal → one text
line per signal → callsigns repaired and checked**. Our decoder stays DeepCW (e04, MIT) and our repair is
CwTextRepair (the owner's CwDecoder, already in the page as FIX, PR 258).

## What the page already has

- The CW worker gets each receiver's audio at 9600 Hz and computes an STFT (768 points, 12.5 Hz bins, hop 144).
- The Narrow model takes only **3 bins around the tone**. So several signals can share one STFT: each signal
  is one more model run on its own 3 bins, not one more FFT.
- `cwStrongestTone` already finds the strongest keyed tone (12 dB lock, 9 dB release, over 6 s).
- Streaming (Pauses / Rapid / Normal / Precise), the confirmed and grey text, the QSY line break.
- HamCallsign (MASTER.SCP, cty.dat) marks callsigns; FIX repairs the text.

## Phases

### Phase 0: measure (no user-visible change)

The only real unknown is the cost. Measure, in the page's own worker, the time of one Narrow model run on a 12 s
window (the `perf` message already reports it), on a PC and on a mid-range phone, and how it scales with 2, 4
and 8 runs per window. Output: a short table in this file and the limit we choose (e.g. at most 4 signals on a
phone, 8 on a PC), and whether Rapid / Normal must be forced in skimmer mode (Pauses re-decodes up to 30 s every
second, too heavy for many signals).

### Phase 1: find the signals

In the worker, over the receiver's passband (at most 300–2700 Hz, inside the radio's filter):

- a smoothed noise floor per bin, a signal is a bin keyed at least N dB over it (on / off contrast, so an
  unkeyed carrier is not a CW signal);
- peaks closer than a guard (about 60–80 Hz at our 12.5 Hz bins) belong to one station;
- a station is kept a few seconds through QSB, and dropped after a longer silence;
- a stable id per station (its frequency may drift a few Hz).

Host test with synthetic audio: 1, 3 and 6 keyed tones, a carrier, noise only; the detector must find exactly
the keyed ones.

### Phase 2: decode each signal

For each found station (up to the phase 0 limit, strongest first), the Narrow model on its 3 bins with the
existing windowed stream; the text and the grey text per station. The existing one-signal decoder stays as it
is; the skimmer is a new mode of the CW panel (a **SKIM** button), off by default.

### Phase 3: show it

In skimmer mode, the CW panel shows one row per station: audio offset (and the RF frequency it means, from the
VFO and mode), the last line of text, callsigns marked and repaired (FIX), the sender in bold. A click on a row
decodes that station in the normal one-signal mode (as a click on the scope does today); a double-click also
tunes the VFO so the station falls on the radio's CW pitch. Markers on the audio scope show where the stations
are.

### Phase 4 (later, optional)

- Spots: a list of the callsigns heard (with time, frequency, CQ or not), as a skimmer would send to a cluster;
  in the page only, nothing opened to the network (safety rule 4).
- The Wide model as a second opinion on the strongest station.

## Limits and safety

- Receive only: the skimmer never keys the radio and sends no CAT command except the VFO change of phase 3,
  which goes through the CAT allow-list like any page tuning.
- No board change: everything runs in the browser's CW worker. Internal RAM on the board is not touched.
- A phone may manage only a few stations; the limit from phase 0 is enforced, and the page says when stations
  were left out.
- With a narrow CW filter (500 Hz or less) there is usually one station: the skimmer is useful with the filter
  open.
