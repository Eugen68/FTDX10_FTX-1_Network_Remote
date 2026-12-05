// SPDX-License-Identifier: GPL-3.0-only
let rebooting = false;
let devicePoll = Promise.resolve();
let txNetworkQuiet = false;
const uiPrefValues = Object.create(null);
const uiPrefPending = Object.create(null);
let uiPrefsReady = false, uiPrefsResetting = false, uiPrefsApplying = false;
let uiPrefsTimer = null, uiPrefsWrite = null;


function pollDeviceJson(uri) {
  const request = devicePoll.then(async () => {
    if (txNetworkQuiet) return null;
    const res = await fetch(uri, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  });
  devicePoll = request.catch(() => {});
  return request;
}
// Headers for every state changing request. The firmware refuses POST /cat without the marker header:
// a browser adds a custom header to a cross-site request only after a CORS preflight, which the
// firmware never allows, so other web sites cannot drive the radio through this page's login.
// Timers that keep their pace with the page in the background. Browsers slow a hidden page's own timers to
// once a second (and Chrome, after a few minutes, to once a minute), which made the FT8 quick pass run too late
// and the next message miss its slot. A dedicated worker's timer is not slowed: its ticks drive these.
const pageTicks = new Set();
let pageTickWorker = null;
function pageTickRun() {
  const now = performance.now();
  for (const t of [...pageTicks]) {
    if (now < t.next || !pageTicks.has(t)) continue;
    t.next += t.ms;
    if (t.next <= now) t.next = now + t.ms;   // after a stall: one call, not a burst
    try { t.fn(); } catch (e) { console.error(e); }
  }
}
function pageInterval(fn, ms) {
  const t = { fn, ms, next: performance.now() + ms };
  pageTicks.add(t);
  if (pageTickWorker === null) {
    try {
      pageTickWorker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 25);'],
                                                               { type: 'text/javascript' })));
      pageTickWorker.onmessage = pageTickRun;
    } catch (e) {
      pageTickWorker = false;
      setInterval(pageTickRun, 25);   // no workers: the page's own timer, slowed in the background
    }
  }
  return t;
}
function clearPageInterval(t) {
  if (t) pageTicks.delete(t);
}

const CAT_POST_HEADERS = { 'Content-Type': 'application/json', 'X-Requested-With': 'ftx1' };


const btnPlay = document.getElementById('btnPlay');
const ledCat = document.getElementById('ledCat');
const ledBusy = document.getElementById('ledBusy');
const ledRx = document.getElementById('ledRx');

const BUFFER_SEC = 0.08;
const PREBUFFER_SEC = 0.25;
// Adaptive playout delay: how far ahead of "now" the audio is scheduled. It starts small, grows after
// each underrun (a Wi-Fi stall), and shrinks back slowly while the network is steady. Audio that
// arrives in a burst after a stall is played a little faster (CATCHUP_RATE) to get back to the target,
// and whatever is far beyond it is dropped instead of being played late.
// The range comes from the LATENCY selector (see LATENCY_PROFILES): Normal starts at 0.5 s (on the bench
// Wi-Fi a 0.25 s start still gave one or two gaps before it grew), Low trades gaps for less delay (voice,
// a steady link), Safe gives a shaky link (mobile data over a VPN) up to 2 s.
const LATENCY_PROFILES = {
  low:    { min: 0.25, max: 0.6, step: 0.10, drop: 0.25, enter: 0.12 },
  normal: { min: 0.50, max: 1.2, step: 0.15, drop: 0.35, enter: 0.20 },
  safe:   { min: 1.00, max: 2.0, step: 0.25, drop: 0.60, enter: 0.30 },
  // Auto: the delay follows the measured jitter of the last AUTO_WINDOW_MS (see autoLatency), 0.15 - 2 s
  auto:   { min: 0.15, max: 2.0, step: 0.15, drop: 0.35, enter: 0.15, auto: true },
};
const AUTO_WINDOW_MS = 20000, AUTO_MARGIN = 0.06, AUTO_FALL_PER_S = 0.02;
// Arrival jitter: how far behind the audio's own clock the chunks came, over the window (seconds)
function autoLatency(history) {
  let lo = Infinity, hi = -Infinity;
  for (const [, late] of history) { if (late < lo) lo = late; if (late > hi) hi = late; }
  return hi > lo ? hi - lo : 0;
}
// Arrival jitter for LATENCY Auto. Each chunk's lateness against the audio's own clock is kept for AUTO_WINDOW_MS;
// the spread is the cushion needed. A gap longer than STALL_RESET_S (a mobile network stall) cannot be covered by any
// cushion, and the burst after it (or the audio the board skipped meanwhile) would hold the cushion near its maximum
// for the whole window: the history starts again once STALL_SETTLE_MS of the burst has passed.
const STALL_RESET_S = 1.0, STALL_SETTLE_MS = 1000;
function makeJitter() {
  let history = [], start = 0, audio = 0, lastGot = 0, settleUntil = 0;
  return {
    // tGot: arrival time (ms); dur: seconds of audio in the chunk. Returns the jitter (seconds) to cover.
    add(tGot, dur) {
      if (lastGot && tGot - lastGot > STALL_RESET_S * 1000) settleUntil = tGot + STALL_SETTLE_MS;
      lastGot = tGot;
      if (tGot < settleUntil) {
        history = [];
        start = 0;
        return 0;
      }
      if (!start) { start = tGot; audio = 0; }
      history.push([tGot, (tGot - start) / 1000 - audio]);
      while (history.length && tGot - history[0][0] > AUTO_WINDOW_MS) history.shift();
      audio += dur;
      return autoLatency(history);
    },
  };
}
// After a gap the audio restarts from silence: a 5 ms rise instead of a click
function fadeIn(buf, rate) {
  const n = Math.min(buf.length, Math.round(rate * 0.005));
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c);
    for (let i = 0; i < n; i++) x[i] *= i / n;
  }
}
let LAT = LATENCY_PROFILES.normal;
const TARGET_DECAY_MS = 30000, TARGET_DECAY = 0.05;
let playLead = null;       // seconds of audio scheduled ahead of now (for the delay readout), null = idle
// Catch-up: 2 % faster, entered only well above the target and left only back at it. A single threshold
// made the rate flip on every other block with the normal arrival jitter, which was heard as a warble.
const CATCHUP_RATE = 1.02;
const CATCHUP_EXIT = 0.02;   // seconds above the target where catching up stops (it starts at LAT.enter)
// LAT.drop: seconds beyond the target; later than this, a block is skipped

let abort = null;
let ctx = null;
let scopeAnalysers = [null, null]; // [MAIN(left), SUB(right)]
let speakerGains = [null, null];   // per-channel speaker gain nodes (mute switches)
const speakerMuted = [false, false];
let remoteTxMuted = false;
const speakerVolume = [1, 1];        // PC playback volume per channel, 0 - 4 (the sliders; a limiter stops clipping)
const SPEAKER_VOL_KEYS = ['ftx1.volMain', 'ftx1.volSub'];

function applySpeakerMute(i) {
  if (speakerGains[i]) speakerGains[i].gain.value = remoteTxMuted || speakerMuted[i] ? 0 : speakerVolume[i];
}

['Main', 'Sub'].forEach((name, i) => {
  const slider = document.getElementById('vol' + name);
  try { const v = parseInt(localStorage.getItem(SPEAKER_VOL_KEYS[i]), 10); if (v >= 0 && v <= 400) slider.value = v; } catch (e) {}
  const set = () => {
    speakerVolume[i] = slider.value / 100;
    slider.title = (i ? 'SUB' : 'MAIN') + ' volume on this PC: ' + slider.value + ' %';
    applySpeakerMute(i);
    try { localStorage.setItem(SPEAKER_VOL_KEYS[i], slider.value); } catch (e) {}
  };
  slider.addEventListener('input', set);
  set();
});

['Main', 'Sub'].forEach((name, i) => {
  const btn = document.getElementById('btnMute' + name);
  btn.addEventListener('click', () => {
    speakerMuted[i] = !speakerMuted[i];
    btn.classList.toggle('muted', speakerMuted[i]);
    btn.setAttribute('aria-pressed', speakerMuted[i] ? 'true' : 'false');
    btn.textContent = speakerMuted[i] ? 'MUTED' : 'MUTE';
    applySpeakerMute(i);
  });
});

// <squelch>
function makeSquelch(rate) {
  const HYST_DB = 3;
  const HOLD_SEC = 0.4;
  const FADE_SEC = 0.01;
  const FRAME_SEC = 0.01;
  const WIN_FRAMES = 30;
  const hist = [];
  const gates = [];

  function measure(ci, a) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    const db = 20 * Math.log10(Math.max(Math.sqrt(s / a.length), 1e-6));
    const n = Math.max(1, Math.round(rate * FRAME_SEC));
    const h = hist[ci] || (hist[ci] = []);
    for (let i = 0; i + n <= a.length; i += n) {
      let f = 0;
      for (let j = i; j < i + n; j++) f += a[j] * a[j];
      h.push(20 * Math.log10(Math.max(Math.sqrt(f / n), 1e-6)));
      if (h.length > WIN_FRAMES) h.shift();
    }
    return { db, range: h.length ? Math.max(...h) - Math.min(...h) : 0 };
  }

  function step(g, m, frames, cfg, forceOpen) {
    if (!cfg.enabled || forceOpen) {
      g.open = true;
      g.holdLeft = HOLD_SEC;
      return;
    }
    const byVar = cfg.mode === 'var';
    const openCond = byVar ? m.range > cfg.varThr : cfg.invert ? m.db < cfg.threshold : m.db > cfg.threshold;
    const keepCond = byVar ? m.range > cfg.varThr : cfg.invert ? m.db < cfg.threshold + HYST_DB : m.db > cfg.threshold - HYST_DB;
    if (!g.open) {
      if (openCond) { g.open = true; g.holdLeft = HOLD_SEC; }
    } else if (keepCond) {
      g.holdLeft = HOLD_SEC;
    } else {
      g.holdLeft -= frames / rate;
      if (g.holdLeft <= 0) g.open = false;
    }
  }

  function fade(g, arrays, frames) {
    const target = g.open ? 1 : 0;
    if (g.gain === target && target === 1) return;
    const n = Math.min(frames, Math.max(1, Math.ceil(rate * FADE_SEC)));
    const g0 = g.gain;
    for (const a of arrays) {
      for (let i = 0; i < frames; i++) a[i] *= i < n ? g0 + (target - g0) * ((i + 1) / n) : target;
    }
    g.gain = target;
  }

  function process(chans, cfgs, forceOpen) {
    const frames = chans[0].length;
    chans.forEach((_, c) => { if (!gates[c]) gates[c] = { open: false, holdLeft: 0, gain: 0 }; });
    const ms = chans.map((a, c) => measure(c, a));

    chans.forEach((a, c) => {
      const cfg = cfgs[c] || cfgs[0];
      step(gates[c], ms[c], frames, cfg, forceOpen);
      fade(gates[c], [a], frames);
    });
    return ms.map((m, c) => ({ db: m.db, range: m.range, open: gates[c].open }));
  }
  return { process };
}
// </squelch>


const SQ_KEYS = ['squelch_main_v3', 'squelch_sub_v3'];
const sqCfgs = [
  { enabled: false, mode: 'var', threshold: -34, varThr: 8, invert: false },
  { enabled: false, mode: 'var', threshold: -34, varThr: 8, invert: false }
];
sqCfgs.forEach((cfg, idx) => {
  try { Object.assign(cfg, JSON.parse(localStorage.getItem(SQ_KEYS[idx]) || '{}')); } catch (e) {}
});

const dbToPct = (db) => Math.max(0, Math.min(100, (db + 80) / 80 * 100));

const sqChannels = ['Main', 'Sub'].map((name, idx) => {
  const m = document.getElementById('meter' + name);
  return {
    name: name === 'Main' ? 'MAIN' : 'SUB',
    idx: idx,
    cfg: sqCfgs[idx],
    key: SQ_KEYS[idx],
    on: document.getElementById('sqOn' + name),
    mode: document.getElementById('sqMode' + name),
    vthr: document.getElementById('sqVar' + name),
    vthrVal: document.getElementById('sqVarVal' + name),
    rowVar: document.getElementById('rowVar' + name),
    thr: document.getElementById('sqThr' + name),
    thrVal: document.getElementById('sqThrVal' + name),
    rowThr: document.getElementById('rowThr' + name),
    inv: document.getElementById('sqInv' + name),
    rowInv: document.getElementById('rowInv' + name),
    meter: m,
    lvl: m.querySelector('.lvl'),
    mark: m.querySelector('.thr'),
    state: document.getElementById('state' + name)
  };
});

function sqRefreshChannel(ch) {
  ch.on.checked = ch.cfg.enabled;
  ch.mode.value = ch.cfg.mode;
  ch.vthr.value = ch.cfg.varThr;
  ch.vthrVal.textContent = ch.cfg.varThr + ' dB';
  ch.rowVar.classList.toggle('hidden', ch.cfg.mode !== 'var');
  ch.rowThr.classList.toggle('hidden', ch.cfg.mode === 'var');
  ch.rowInv.classList.toggle('hidden', ch.cfg.mode === 'var');
  ch.thr.value = ch.cfg.threshold;
  ch.thrVal.textContent = ch.cfg.threshold + ' dBFS';
  ch.inv.checked = ch.cfg.invert;
  ch.mark.style.left = 'calc(' + dbToPct(ch.cfg.threshold) + '% - 1px)';
}

function sqSaveChannel(ch) {
  ch.cfg.enabled = ch.on.checked;
  ch.cfg.mode = ch.mode.value;
  ch.cfg.varThr = +ch.vthr.value;
  ch.cfg.threshold = +ch.thr.value;
  ch.cfg.invert = ch.inv.checked;
  try { localStorage.setItem(ch.key, JSON.stringify(ch.cfg)); } catch (e) {}
  sqRefreshChannel(ch);
}

sqChannels.forEach((ch) => {
  [ch.on, ch.mode, ch.vthr, ch.thr, ch.inv].forEach((el) => {
    el.addEventListener('input', () => sqSaveChannel(ch));
  });
  sqRefreshChannel(ch);
});

// Temporarily open the DSP squelch while the radio reports BUSY (CAT RI P8 = 1).
// Opt-in: with the radio SQL at 0 the radio is always BUSY, which would defeat the DSP squelch.
const SQ_BUSY_KEY = 'squelch_busy_bypass_v1';
const sqBusyBypass = document.getElementById('sqBusyBypass');
let radioBusy = false;
try { sqBusyBypass.checked = localStorage.getItem(SQ_BUSY_KEY) === '1'; } catch (e) {}
sqBusyBypass.addEventListener('input', () => {
  try { localStorage.setItem(SQ_BUSY_KEY, sqBusyBypass.checked ? '1' : '0'); } catch (e) {}
});

function sqShowLevel(rs) {
  let anyOpen = false;
  sqChannels.forEach((ch, c) => {
    const r = rs[Math.min(c, rs.length - 1)];
    ch.lvl.style.width = dbToPct(r.db) + '%';
    ch.meter.classList.toggle('open', r.open);
    if (r.open) anyOpen = true;
    ch.state.textContent = ch.name + ': ' + r.db.toFixed(1) + ' dBFS  var ' + r.range.toFixed(1) + ' dB  ' +
      (!ch.cfg.enabled ? '(disabled)' : r.open ? 'OPEN' : 'CLOSED');
  });
  ledRx.classList.toggle('on-green', anyOpen);
}

function concat(a, b) {
  if (a.length === 0) return b;
  const r = new Uint8Array(a.length + b.length);
  r.set(a, 0);
  r.set(b, a.length);
  return r;
}

// IMA ADPCM stream (?codec=adpcm, main/adpcm.h): self-contained blocks
//   'A', channels, frames (LE16), per channel predictor (int16 LE) + step index + 0, then 4-bit codes,
//   frame by frame, channel by channel, low nibble first.
// push() takes the bytes as they arrive and returns 16-bit little-endian PCM, interleaved, for decode().
const ADPCM_STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
  73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598,
  658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660,
  4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500,
  20350, 22385, 24623, 27086, 29794, 32767];
const ADPCM_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
// The board's encoder (main/adpcm.c) in JS, for the microphone uplink: sample i of the block goes to
// nibble i (low nibble first) after `offset`. The output must start zeroed.
function adpcmEncodeMono(state, pcm, out, offset, first) {
  let pred = state.predictor, idx = state.index;
  for (let i = 0; i < pcm.length; ++i) {
    const step = ADPCM_STEPS[idx];
    let diff = pcm[i] - pred, code = 0;
    if (diff < 0) { code = 8; diff = -diff; }
    let delta = step >> 3;
    if (diff >= step) { code |= 4; diff -= step; delta += step; }
    if (diff >= step >> 1) { code |= 2; diff -= step >> 1; delta += step >> 1; }
    if (diff >= step >> 2) { code |= 1; delta += step >> 2; }
    pred += (code & 8) ? -delta : delta;
    pred = pred > 32767 ? 32767 : pred < -32768 ? -32768 : pred;
    idx = Math.min(88, Math.max(0, idx + ADPCM_INDEX[code]));
    const k = first + i;
    out[offset + (k >> 1)] |= (k & 1) ? code << 4 : code;
  }
  state.predictor = pred;
  state.index = idx;
}
// Opus receive stream (?codec=opus, main/opus_pack.h): packets of 20 ms, each after its length (LE16).
// Returns the whole packets in buf and what is left of a packet that has not fully arrived.
function opusSplit(buf) {
  const packets = [];
  let o = 0;
  while (buf.length - o >= 2) {
    const len = buf[o] | (buf[o + 1] << 8);
    if (len < 1 || len > 1275) return { packets, rest: new Uint8Array(0), bad: true };   // not this format: drop
    if (buf.length - o - 2 < len) break;
    packets.push(buf.subarray(o + 2, o + 2 + len));
    o += 2 + len;
  }
  return { packets, rest: buf.slice(o) };
}

// 48 kHz down to the stream's rate (48000 / factor), per channel: a windowed-sinc low pass below the
// new Nyquist, then every factor-th sample. The state carries from block to block.
function makeDecimator(factor, ch) {
  const TAPS = 24 * factor + 1, mid = (TAPS - 1) / 2, fc = 0.45 / factor;
  const h = new Float32Array(TAPS);
  let sum = 0;
  for (let i = 0; i < TAPS; i++) {
    const x = i - mid;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    h[i] = sinc * (0.42 - 0.5 * Math.cos(2 * Math.PI * i / (TAPS - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (TAPS - 1)));
    sum += h[i];
  }
  for (let i = 0; i < TAPS; i++) h[i] /= sum;
  const hist = [];
  for (let c = 0; c < ch; c++) hist.push(new Float32Array(TAPS - 1));
  let phase = 0;   // input samples to skip before the next output
  return (planes) => {
    const n = planes[0].length;
    const outN = n > phase ? Math.ceil((n - phase) / factor) : 0;
    const out = [];
    for (let c = 0; c < ch; c++) {
      const x = planes[Math.min(c, planes.length - 1)], hs = hist[c];
      const y = new Float32Array(outN);
      for (let k = 0, i = phase; k < outN; k++, i += factor) {
        let acc = 0;
        for (let t = 0; t < TAPS; t++) {
          const j = i - t;
          acc += h[t] * (j >= 0 ? x[j] : hs[TAPS - 1 + j]);
        }
        y[k] = acc;
      }
      // Keep the last TAPS - 1 input samples
      if (n >= TAPS - 1) hs.set(x.subarray(n - (TAPS - 1)));
      else { hs.copyWithin(0, n); hs.set(x, TAPS - 1 - n); }
      out.push(y);
    }
    phase = phase + outN * factor - n;
    return out;
  };
}

// Whether this browser decodes Opus (WebCodecs); the codec selector offers it only then
const opusSupported = (async () => {
  try {
    if (typeof AudioDecoder !== 'function' || typeof EncodedAudioChunk !== 'function') return false;
    for (const numberOfChannels of [1, 2]) {
      const r = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels });
      if (!r.supported) return false;
    }
    return true;
  } catch (e) { return false; }
})();

// Opus stream decoder: push(bytes) resolves to 16-bit PCM at the stream's rate, interleaved, like the ADPCM
// decoder's. Browsers decode Opus at 48 kHz, asynchronously: push waits (at most OPUS_WAIT_MS) for the packets it
// gave the decoder, so the audio is not held back by one chunk.
const OPUS_WAIT_MS = 250;
function makeOpusDecoder(rate, ch) {
  const factor = Math.max(1, Math.round(48000 / rate));
  const decimate = makeDecimator(factor, ch);
  let buf = new Uint8Array(0), ts = 0, waiting = 0, wake = null, failed = null;
  let ready = [];
  const dec = new AudioDecoder({
    output: (a) => {
      try {
        const planes = [];
        for (let c = 0; c < a.numberOfChannels; c++) {
          const p = new Float32Array(a.numberOfFrames);
          a.copyTo(p, { planeIndex: c, format: 'f32-planar' });
          planes.push(p);
        }
        ready.push(decimate(planes));
      } finally {
        a.close();
        if (--waiting <= 0 && wake) { wake(); wake = null; }
      }
    },
    error: (e) => { failed = e; if (wake) { wake(); wake = null; } },
  });
  dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: ch });
  return {
    async push(bytes) {
      if (failed) throw failed;
      const s = opusSplit(concat(buf, bytes));
      buf = s.rest;
      for (const p of s.packets) {
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts, data: p }));
        ts += 20000;
        waiting++;
      }
      if (waiting > 0) {
        await new Promise((resolve) => {
          wake = resolve;
          setTimeout(() => { if (wake === resolve) { wake = null; resolve(); } }, OPUS_WAIT_MS);
        });
      }
      if (failed) throw failed;
      let frames = 0;
      for (const b of ready) frames += b[0].length;
      const pcm = new Uint8Array(frames * ch * 2);
      const view = new DataView(pcm.buffer);
      let o = 0;
      for (const b of ready) {
        for (let i = 0; i < b[0].length; i++) {
          for (let c = 0; c < ch; c++, o += 2) {
            const v = Math.max(-1, Math.min(1, b[c][i]));
            view.setInt16(o, Math.round(v * 32767), true);
          }
        }
      }
      ready = [];
      return pcm;
    },
    close() { try { dec.close(); } catch (e) {} },
  };
}

function makeAdpcmDecoder() {
  let buf = new Uint8Array(0);
  return {
    push(bytes) {
      buf = concat(buf, bytes);
      const outs = [];
      let total = 0;
      for (;;) {
        if (buf.length < 4) break;
        if (buf[0] !== 0x41 || buf[1] < 1 || buf[1] > 2) { buf = buf.slice(1); continue; }   // resync on 'A'
        const ch = buf[1], frames = buf[2] | (buf[3] << 8), hdr = 4 + 4 * ch, n = frames * ch;
        const size = hdr + ((n + 1) >> 1);
        if (buf.length < size) break;
        const pred = [], idx = [];
        for (let c = 0; c < ch; c++) {
          const o = 4 + 4 * c;
          pred.push(((buf[o] | (buf[o + 1] << 8)) << 16) >> 16);
          idx.push(Math.min(88, buf[o + 2]));
        }
        const out = new Int16Array(n);
        for (let i = 0; i < n; i++) {
          const c = i % ch, b = buf[hdr + (i >> 1)], code = (i & 1) ? b >> 4 : b & 15;
          const step = ADPCM_STEPS[idx[c]];
          let delta = step >> 3;
          if (code & 4) delta += step;
          if (code & 2) delta += step >> 1;
          if (code & 1) delta += step >> 2;
          let p = pred[c] + ((code & 8) ? -delta : delta);
          p = p > 32767 ? 32767 : p < -32768 ? -32768 : p;
          pred[c] = p;
          idx[c] = Math.min(88, Math.max(0, idx[c] + ADPCM_INDEX[code]));
          out[i] = p;
        }
        outs.push(out);
        total += n;
        buf = buf.slice(size);
      }
      const pcm = new Uint8Array(total * 2);
      const view = new DataView(pcm.buffer);
      let o = 0;
      for (const out of outs) for (let i = 0; i < out.length; i++, o += 2) view.setInt16(o, out[i], true);
      return pcm;
    }
  };
}

function decode(bytes, ch, width) {
  const frames = Math.floor(bytes.length / (ch * width));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  for (let c = 0; c < ch; c++) out.push(new Float32Array(frames));
  let o = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      let v;
      if (width === 2) v = view.getInt16(o, true) / 32768;
      else if (width === 3) {
        let s = (bytes[o + 2] << 16) | (bytes[o + 1] << 8) | bytes[o];
        if (s & 0x800000) s -= 0x1000000;
        v = s / 8388608;
      } else if (width === 4) v = view.getInt32(o, true) / 2147483648;
      else v = (bytes[o] - 128) / 128;
      out[c][i] = v;
      o += width;
    }
  }
  return { frames, channels: out, used: o };
}

// Spectrum Scope & Waterfall renderer (one per channel: left = MAIN, right = SUB)
let currentAudioRate = 48000;

const PEAK_FALL_PER_MS = 5 / 1000; // 5 levels per second, independent of the display's refresh rate.
const SCOPE_PEAK_KEY = 'ftx1.scopePeak';
let scopePeakEnabled = false;
try { scopePeakEnabled = localStorage.getItem(SCOPE_PEAK_KEY) === '1'; } catch (e) {}

// Manual notch position per receiver, drawn over the scope: { on, hz } (hz = audio frequency, 0 = unknown)
const notchMarks = [{ on: false, hz: 0 }, { on: false, hz: 0 }];

