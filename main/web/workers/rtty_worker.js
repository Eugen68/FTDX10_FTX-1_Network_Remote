// SPDX-License-Identifier: MIT
// ---- RTTY decoder: the DeepRTTY neural decoder (e04/DeepRTTY, https://github.com/e04/DeepRTTY, MIT License,
// Copyright (c) 2026 e04; see NOTICE), run in a Web Worker on the receiver audio. The page builds this
// worker from the CW decoder's constants and runtime section (onnxruntime-web, checked downloads, Cache
// Storage) plus this script. The front end, the stream with its preview and the 4 s step are a port of
// the owner's RttyDecoder (C#, MIT, github.com/Eugen68/RttyDecoder: RttyFrontEnd, DeepRttyStream); the
// spectrogram, CTC tokens, OverlapMerger and ITA2 come from DeepRTTY's examples/nodejs/rtty_stream.mjs.
// The model is trained for 45.45 baud, 170 Hz shift, centred on 800 Hz at 3200 samples/s, mark low.

// The 12 Dec 2026 model: 6 s windows, FFT 256 (25 bins), about 3 dB better than the November one on RTTY macros
CW_ASSETS.rtty = { path: '/gh/e04/DeepRTTY@9cc243b730f96ac1804386e21b8fc96b869c4df9/model.onnx',
                   sha: '84b80f2cdea5b8bc21564ab2aa42839ee81d25b614a98309d9bef0ef1230bfa7' };

const RT_IN_RATE = 9600;          // what the page sends
const RT_RATE = 3200, RT_DECIM = RT_IN_RATE / RT_RATE, RT_CENTER = 800;
const RT_FFT = 256, RT_WIN = 96, RT_HOP = 24, RT_OUT_HOP = 48;
const RT_START_BIN = 52, RT_BINS = 25;   // 650 - 950 Hz in 12.5 Hz bins
const RT_BLANK = 32;
const RT_NOISE_Q = 0.25, RT_SILENT_REF_Q = 0.9, RT_SILENT_REL = 0.01, RT_RAYLEIGH = 0.7585276164409321;
const RT_NOISE_MIN_REL_PEAK = 0.001, RT_NOISE_MIN = 0.00001;
const RT_WINDOW = 6 * RT_RATE;                      // 6 s windows
const RT_EDGE = RT_RATE / 2;                        // 0.5 s unreliable edge
const RT_TOL = 0.45 * 7.5 / 45.45 * RT_RATE;        // 0.45 of a character
// Window step (RttyDecoder: Turbo / Rapid / Normal; with this model the step changes only the delay).
// Precise, saved by the 12 s model's pages, is Normal
const RT_STEP_S = { turbo: 0.5, fast: 2, normal: 4, precise: 4 };
const RT_PREVIEW_MS = 2000;
const RT_BUF = RT_WINDOW + 20 * RT_RATE;            // kept audio: a window and the steps behind it
const RT_RETUNE_HZ = 20;                            // a larger move of the tones restarts the stream
const RT_GAP = 2 * RT_RATE;                         // no character for 2 s: the next text starts after a space
// The overlap of two windows less both edges must hold two characters: at most 4.665 s with 6 s windows
const RT_MAX_HOP = Math.floor((RT_WINDOW - 2 * RT_EDGE - 15 / 45.45 * RT_RATE) / RT_OUT_HOP) * RT_OUT_HOP;
const rtHop = (s) => Math.min(Math.max(Math.round(s * RT_RATE / RT_OUT_HOP), 1) * RT_OUT_HOP, RT_MAX_HOP);
// The grey text every 2 s, or every step when the step is shorter (Turbo)
const rtPreviewMs = () => Math.min(RT_PREVIEW_MS, rtHop(RT_STEP_S[rtCfg.stream] || RT_STEP_S.normal) * 1000 / RT_RATE);

// ---- Front end (port of RttyFrontEnd.cs): the pair centred on `centre` Hz -> complex baseband, low-pass
// ~1000 Hz and decimate 9600 -> 3200 in one FIR, then up to 800 Hz. REV (mark high) conjugates the baseband.
class RtFrontEnd {
  constructor() {
    const fc = 1000 / RT_IN_RATE;
    this.n = Math.floor(3.3 * RT_IN_RATE / 600) | 1;
    this.h = new Float64Array(this.n);
    for (let i = 0; i < this.n; i++) {
      const m = i - (this.n >> 1);
      const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
      this.h[i] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (this.n - 1)));
    }
    this.re = new Float64Array(this.n); this.im = new Float64Array(this.n);
    this.pos = 0; this.count = 0;
    this.oRe = 1; this.oIm = 0; this.uRe = 1; this.uIm = 0;
    this.upRe = Math.cos(2 * Math.PI * RT_CENTER / RT_RATE); this.upIm = Math.sin(2 * Math.PI * RT_CENTER / RT_RATE);
  }

  process(x, centre, reverse) {
    const w = 2 * Math.PI * centre / RT_IN_RATE, pRe = Math.cos(w), pIm = -Math.sin(w);
    const out = new Float32Array(Math.ceil(x.length / RT_DECIM) + 1);
    let k = 0;
    for (let i = 0; i < x.length; i++) {
      this.re[this.pos] = x[i] * this.oRe;
      this.im[this.pos] = x[i] * this.oIm;
      this.pos = (this.pos + 1) % this.n;
      const nr = this.oRe * pRe - this.oIm * pIm;
      this.oIm = this.oRe * pIm + this.oIm * pRe;
      this.oRe = nr;
      if (++this.count < RT_DECIM) continue;
      this.count = 0;
      let yr = 0, yi = 0;
      for (let j = 0, idx = this.pos; j < this.n; j++) {
        yr += this.h[j] * this.re[idx];
        yi += this.h[j] * this.im[idx];
        if (++idx === this.n) idx = 0;
      }
      if (reverse) yi = -yi;
      out[k++] = yr * this.uRe - yi * this.uIm;
      const ur = this.uRe * this.upRe - this.uIm * this.upIm;
      this.uIm = this.uRe * this.upIm + this.uIm * this.upRe;
      this.uRe = ur;
    }
    const n1 = Math.hypot(this.oRe, this.oIm), n2 = Math.hypot(this.uRe, this.uIm);
    this.oRe /= n1; this.oIm /= n1; this.uRe /= n2; this.uIm /= n2;
    return out.subarray(0, k);
  }
}

// ---- Spectrogram (DeepRTTY's spectrogramData: centred STFT, periodic Hann 96 in 256, hop 24, bins 52..76,
// "noise_q25_active_log1p" normalization). The Hann window is zero outside its 96 centred samples, so (as in
// RttyDecoder) only those are summed, with the window folded into the tables: the same values, 2.7x less work
const RT_WIN_OFF = (RT_FFT - RT_WIN) >> 1;
const rtWindowTab = (() => {
  const cos = new Float64Array(RT_BINS * RT_WIN), sin = new Float64Array(RT_BINS * RT_WIN);
  for (let b = 0; b < RT_BINS; b++) for (let i = 0; i < RT_WIN; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / RT_WIN), a = -2 * Math.PI * (RT_START_BIN + b) * (RT_WIN_OFF + i) / RT_FFT;
    cos[b * RT_WIN + i] = w * Math.cos(a); sin[b * RT_WIN + i] = w * Math.sin(a);
  }
  return { cos, sin };
})();

function rtSpectrogram(audio) {
  const pad = RT_FFT >> 1;
  if (audio.length <= pad + 1) return null;
  const p = new Float32Array(audio.length + 2 * pad);
  p.set(audio, pad);
  for (let i = 0; i < pad; i++) { p[i] = audio[pad - i]; p[pad + audio.length + i] = audio[audio.length - 2 - i]; }
  const frames = 1 + Math.floor((p.length - RT_FFT) / RT_HOP), mag = new Float32Array(frames * RT_BINS);
  const { cos, sin } = rtWindowTab;
  for (let t = 0; t < frames; t++) {
    const o = t * RT_HOP + RT_WIN_OFF;
    for (let b = 0; b < RT_BINS; b++) {
      let re = 0, im = 0;
      for (let i = 0, k = b * RT_WIN; i < RT_WIN; i++, k++) { re += p[o + i] * cos[k]; im += p[o + i] * sin[k]; }
      mag[t * RT_BINS + b] = Math.hypot(re, im);
    }
  }
  const frameRank = Math.floor(RT_NOISE_Q * (RT_BINS - 1)), levels = new Float32Array(frames);
  for (let t = 0; t < frames; t++) levels[t] = mag.slice(t * RT_BINS, (t + 1) * RT_BINS).sort()[frameRank];
  const sortedLevels = levels.slice().sort();
  const threshold = sortedLevels[Math.floor(RT_SILENT_REF_Q * (frames - 1))] * RT_SILENT_REL;
  let active = 0;
  for (const x of levels) if (x >= threshold) active++;
  const noiseValues = new Float32Array(active * RT_BINS);
  for (let t = 0, o = 0; t < frames; t++) if (levels[t] >= threshold) { noiseValues.set(mag.subarray(t * RT_BINS, (t + 1) * RT_BINS), o); o += RT_BINS; }
  const sorted = noiseValues.sort();
  let peak = 0;
  for (const x of mag) if (x > peak) peak = x;
  const q = sorted.length ? sorted[Math.floor(RT_NOISE_Q * (sorted.length - 1))] : 0;
  const noise = Math.max(q / RT_RAYLEIGH, peak * RT_NOISE_MIN_REL_PEAK, RT_NOISE_MIN);
  for (let i = 0; i < mag.length; i++) mag[i] = Math.log1p(mag[i] / noise);
  return { data: mag, dims: [1, 1, frames, RT_BINS] };
}

// Greedy CTC with positions (DeepRTTY's ctcGreedyTokens): one token per run, at the run's middle frame,
// with the run's peak posterior
function rtTokens(data, dims, start) {
  const frames = dims[1], classes = dims[2], tokens = [];
  let runCode = -1, runStart = 0, runPeak = -Infinity;
  const close = (stop) => {
    if (runCode >= 0 && runCode !== RT_BLANK) {
      tokens.push({ sample: start + Math.round((runStart + stop - 1) / 2 * RT_OUT_HOP), code: runCode, score: Math.exp(runPeak) });
    }
  };
  for (let f = 0; f < frames; f++) {
    let best = 0, value = -Infinity;
    for (let c = 0; c < classes; c++) if (data[f * classes + c] > value) { value = data[f * classes + c]; best = c; }
    if (best !== runCode) { close(f); runCode = best; runStart = f; runPeak = value; }
    else if (value > runPeak) runPeak = value;
  }
  close(frames);
  return tokens;
}

// Time-constrained alignment and OverlapMerger (DeepRTTY's, the same algorithm as the CW decoder's windows)
function rtAlign(a, b, tolerance) {
  const n = a.length, m = b.length, width = m + 1, gap = 1;
  const cost = new Float64Array((n + 1) * width), move = new Uint8Array((n + 1) * width);
  for (let i = 1; i <= n; i++) { cost[i * width] = i * gap; move[i * width] = 1; }
  for (let j = 1; j <= m; j++) { cost[j] = j * gap; move[j] = 2; }
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    let best = cost[(i - 1) * width + j] + gap, step = 1;
    if (cost[i * width + j - 1] + gap < best) { best = cost[i * width + j - 1] + gap; step = 2; }
    const dt = Math.abs(a[i - 1].sample - b[j - 1].sample);
    if (dt <= tolerance) {
      const pair = cost[(i - 1) * width + j - 1] + 0.5 * dt / tolerance + (a[i - 1].code === b[j - 1].code ? 0 : 0.9);
      if (pair <= best) { best = pair; step = 0; }
    }
    cost[i * width + j] = best; move[i * width + j] = step;
  }
  const pairs = [];
  for (let i = n, j = m; i || j;) {
    const step = move[i * width + j];
    if (step === 0) { pairs.push([a[i - 1], b[j - 1]]); i--; j--; }
    else if (step === 1) { pairs.push([a[i - 1], null]); i--; }
    else { pairs.push([null, b[j - 1]]); j--; }
  }
  return pairs.reverse();
}

class RtMerger {
  constructor(edgeGuard, tolerance) {
    this.edgeGuard = Math.round(edgeGuard); this.tolerance = tolerance;
    this.pending = []; this.pendingReliableEnd = -Infinity; this.cutoff = -Infinity; this.windows = 0;
  }

  push(windowStart, windowLength, tokens) {
    const reliableStart = windowStart + (this.windows ? this.edgeGuard : 0);
    tokens = tokens.filter((t) => t.sample >= reliableStart);
    this.windows++;
    if (this.windows === 1) {
      this.pending = tokens; this.pendingReliableEnd = windowStart + windowLength - this.edgeGuard;
      return [];
    }
    let zoneStart = Math.max(reliableStart, this.cutoff), zoneEnd = this.pendingReliableEnd;
    if (zoneEnd < zoneStart) zoneStart = zoneEnd = (zoneStart + zoneEnd) / 2;   // no reliable overlap
    const middle = (zoneStart + zoneEnd) / 2, inZone = (t) => t.sample >= zoneStart && t.sample <= zoneEnd;
    const committed = this.pending.filter((t) => t.sample < zoneStart), merged = [];
    for (const [previous, current] of rtAlign(this.pending.filter(inZone), tokens.filter(inZone), this.tolerance)) {
      if (previous && current) merged.push(previous.score >= current.score ? previous : current);
      else if (previous && previous.sample < middle) merged.push(previous);
      else if (current && current.sample >= middle) merged.push(current);
    }
    merged.sort((x, y) => x.sample - y.sample);
    this.cutoff = zoneEnd;
    this.pending = tokens.filter((t) => t.sample > zoneEnd);
    this.pendingReliableEnd = windowStart + windowLength - this.edgeGuard;
    return committed.concat(merged);
  }
}

// ITA2 (DeepRTTY's tables); the LTRS / FIGS shift persists across calls
const RT_LETTERS = {1:'E',3:'A',5:'S',6:'I',7:'U',9:'D',10:'R',11:'J',12:'N',13:'F',14:'C',15:'K',16:'T',17:'Z',18:'L',19:'W',20:'H',21:'Y',22:'P',23:'Q',24:'O',25:'B',26:'G',28:'M',29:'X',30:'V'};
const RT_FIGURES = {1:'3',3:'-',5:'\x07',6:'8',7:'7',9:'$',10:'4',11:"'",12:',',13:'!',14:':',15:'(',16:'5',17:'"',18:')',19:'2',20:'#',21:'6',22:'0',23:'1',24:'9',25:'?',26:'&',28:'.',29:'/',30:';'};
const RT_BOTH = {2:'\n',4:' ',8:'\r'};
function rtIta2(state, codes) {
  let figures = state.figures, text = '';
  for (const code of codes) {
    if (code === 31) figures = false;
    else if (code === 27) figures = true;
    else if (code === 0) continue;
    else if (RT_BOTH[code] !== undefined) { text += RT_BOTH[code]; if (code === 4 && state.usos) figures = false; }
    else text += (figures ? RT_FIGURES : RT_LETTERS)[code] || '';
  }
  state.figures = figures;
  return text.replace(/\x07/g, '').replace(/\r/g, '');
}

// ITA2 for confirmed tokens. A pause on air (no printed character for `gap` samples) becomes a space, so
// the next over does not run into the last word ("YO3YX" then "RST 599" gave "YO3YXRST 599").
// state.lastSample / state.lastChar carry across calls.
function rtIta2Gaps(state, tokens, gap) {
  let text = '';
  for (const t of tokens) {
    const ch = rtIta2(state, [t.code]);
    if (!ch) continue;
    if (state.lastSample !== undefined && t.sample - state.lastSample > gap &&
        !/\s/.test(state.lastChar) && !/^\s/.test(ch)) text += ' ';
    text += ch;
    state.lastSample = t.sample; state.lastChar = ch.slice(-1);
  }
  return text;
}

// Mirror-pad to `length` (numpy "symmetric"), for the preview of a tail shorter than a window
function rtMirror(x, length) {
  if (x.length >= length) return x.subarray(x.length - length);
  const out = new Float32Array(length);
  out.set(x);
  for (let i = x.length, period = 2 * x.length; i < length; i++) {
    const k = i % period;
    out[i] = x[k < x.length ? k : period - 1 - k];
  }
  return out;
}

// ---- One stream per receiver
const rtCfg = { stream: 'fast', usos: true };
const rtChans = [0, 1].map((idx) => ({ idx, enabled: false, centre: 2210, rev: false, gen: 0,
  buf: new Float32Array(RT_BUF), len: 0, lastRun: 0, lastPreview: 0 }));
let rtBusy = false;

function rtClear(c) {
  c.fe = new RtFrontEnd();
  c.base = (c.base || 0) + c.len; c.len = 0;
  c.nextWin = c.base; c.lastWin = -1;
  c.merger = new RtMerger(RT_EDGE, RT_TOL);
  c.lastCommitted = -Infinity;
  c.ita2 = { figures: false, usos: rtCfg.usos };
  c.pending = ''; c.gen++;
}
rtChans.forEach(rtClear);

// Start over (new tuning, QSY, settings): what was pending ends its line
function rtRestart(c) {
  if (c.pending) self.postMessage({ type: 'text', ch: c.idx, commit: c.pending, pending: '' });
  self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: '', brk: true });
  rtClear(c);
}

function rtAppend(c, x) {
  if (c.len + x.length > c.buf.length) {
    // Decoding fell behind: keep the newest audio; the windows restart from there (on a new line)
    const drop = c.len + x.length - c.buf.length;
    c.buf.copyWithin(0, drop, c.len); c.len -= drop; c.base += drop;
  }
  c.buf.set(x, c.len); c.len += x.length;
}

function rtDrop(c, until) {   // drop the audio before absolute sample `until`
  const n = Math.min(c.len, Math.max(0, until - c.base));
  if (!n) return;
  c.buf.copyWithin(0, n, c.len); c.len -= n; c.base += n;
}

async function rtDecode(audio, start) {
  const spec = rtSpectrogram(audio);
  if (!spec) return [];
  const t = await cwRun('rtty', spec);
  return rtTokens(t.data, t.dims, start);
}

async function rtProcess(c) {
  const gen = c.gen, total = c.base + c.len;
  if (c.nextWin < c.base) { rtRestart(c); return; }   // audio was dropped under the next window
  if (c.nextWin + RT_WINDOW <= total) {
    const start = c.nextWin, off = start - c.base;
    const tokens = await rtDecode(c.buf.slice(off, off + RT_WINDOW), start);
    if (gen !== c.gen) return;
    const committed = c.merger.push(start, RT_WINDOW, tokens);
    c.lastWin = start;
    c.nextWin = start + rtHop(RT_STEP_S[rtCfg.stream] || RT_STEP_S.normal);
    if (committed.length) c.lastCommitted = committed[committed.length - 1].sample;
    rtDrop(c, c.lastWin);
    const commit = rtIta2Gaps(c.ita2, committed, RT_GAP);
    // The grey text shown so far may hold what was just confirmed: until the next preview, show only the
    // merger's tokens still waiting
    const after = Math.max(c.merger.cutoff, c.lastCommitted + RT_TOL);
    c.pending = rtIta2({ figures: c.ita2.figures, usos: c.ita2.usos },
                       c.merger.pending.filter((t) => t.sample > after).map((t) => t.code)).trimStart();
    self.postMessage({ type: 'text', ch: c.idx, commit: commit || null, pending: c.pending });
    return;
  }
  // Preview (port of DeepRttyStream.Preview): the merger's tokens not confirmed yet, then a window
  // mirror-padded to a whole window over the tail
  c.lastPreview = Date.now();
  const start = Math.max(c.lastWin >= 0 ? c.lastWin : c.base, total - RT_WINDOW, c.base);
  const after = Math.max(c.merger.cutoff, c.lastCommitted + RT_TOL);
  const border = Math.max(c.lastWin >= 0 ? start + RT_EDGE : start, after);
  let tokens = c.merger.pending.filter((t) => t.sample > after && t.sample < border);
  if (total - start >= RT_RATE) {
    const tail = await rtDecode(rtMirror(c.buf.subarray(start - c.base, c.len), RT_WINDOW), start);
    if (gen !== c.gen) return;
    tokens = tokens.concat(tail.filter((t) => t.sample >= border && t.sample > after && t.sample < total));
  }
  c.pending = rtIta2({ figures: c.ita2.figures, usos: c.ita2.usos }, tokens.map((t) => t.code)).trimStart();
  self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: c.pending });
}

async function rtPump() {
  if (rtBusy || !cwSessions.rtty) return;
  const now = Date.now();
  const due = rtChans.filter((c) => c.enabled && (c.nextWin + RT_WINDOW <= c.base + c.len || c.nextWin < c.base ||
                                   (c.len >= RT_RATE && now - c.lastPreview >= rtPreviewMs())))
                    .sort((a, b) => a.lastRun - b.lastRun)[0];
  if (!due) return;
  rtBusy = true;
  due.lastRun = now;
  const t0 = Date.now();
  try { await rtProcess(due); }
  catch (e) { self.postMessage({ type: 'status', model: 'rtty', state: 'error', progress: 0, error: String(e && e.message || e) }); }
  rtBusy = false;
  self.postMessage({ type: 'perf', ch: due.idx, ms: Date.now() - t0 });
  setTimeout(rtPump, 0);
}
function cwPump() { rtPump(); }   // the shared runtime calls cwPump() once a model has loaded
setInterval(rtPump, 250);

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'audio') {
    const c = rtChans[m.ch];
    if (c && c.enabled) rtAppend(c, c.fe.process(m.samples, c.centre, c.rev));
  } else if (m.type === 'config') {
    if (m.cdn) CW_CDN = m.cdn;
    if (RT_STEP_S[m.stream]) rtCfg.stream = m.stream;   // a new step applies from the next window
    rtCfg.usos = m.usos !== false;
    m.chans.forEach((s, i) => {
      const c = rtChans[i];
      if (c.enabled !== !!s.enabled) { c.enabled = !!s.enabled; rtClear(c); }
      const moved = Math.abs(s.centre - c.centre) > RT_RETUNE_HZ || !!s.rev !== c.rev;
      c.centre = s.centre; c.rev = !!s.rev;
      c.ita2.usos = rtCfg.usos;
      if (moved && c.enabled) rtRestart(c);
    });
    if (m.chans.some((s) => s.enabled)) cwLoadModel('rtty');
  } else if (m.type === 'qsy') {
    const c = rtChans[m.ch];
    if (c && c.enabled) rtRestart(c);
  }
};
