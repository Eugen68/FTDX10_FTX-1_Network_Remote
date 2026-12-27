// SPDX-License-Identifier: MIT
// ---- CW decoder: the DeepCW neural Morse decoder, run in a Web Worker on the receiver audio.
// Signal processing, model input and CTC decoding are a port of e04/web-deep-cw-decoder
// (https://github.com/e04/web-deep-cw-decoder) and its models from e04/deepcw-engine,
// MIT License, Copyright (c) 2026 e04. See NOTICE.
//
// The ONNX runtime and the models are too large for the firmware, so they are fetched from jsDelivr
// at pinned versions and checked against the SHA-256 below before use: a changed file is refused.
// They are kept in the browser's Cache Storage, so later visits do not download them again.

const CW_RATE = 9600;               // input rate: the models' STFT (256/48 @ 3200 Hz) scaled by 3
const CW_FFT = 768, CW_HOP = 144, CW_DETECT_HOP = 192;
const CW_OUT_HOP = CW_HOP * 2;      // the model halves the time resolution
const CW_BIN_HZ = CW_RATE / CW_FFT; // 12.5 Hz
const CW_TOTAL_BINS = CW_FFT / 2 + 1;
const CW_START_BIN = 32, CW_END_BIN = 97;            // 400-1200 Hz: the wide model's 65 input bins
const CW_CROPPED_BINS = CW_END_BIN - CW_START_BIN;
const CW_NARROW_BINS = 3;
const CW_PAD = CW_FFT / 2;
const CW_VOCAB = ',./0123456789?ABCDEFGHIJKLMNOPQRSTUVWXYZ ';
const CW_BLANK = 41;
const CW_SPACE = CW_VOCAB.indexOf(' ');

// Streaming: decode the pending audio at most once a second and commit the text up to the last
// word space that is not too close to the end, as the original does.
const CW_MAX_SEG = 30 * CW_RATE;
const CW_TAIL_GUARD = 1.25 * CW_RATE;
const CW_MIN_PENDING = 2 * CW_RATE;
const CW_MIN_CONFIRMED = 2 * CW_RATE;
const CW_INTERVAL_MS = 1000;
// The last word of an over has no word space after it: commit it once the tail has been quiet this long
const CW_QUIET = 3 * CW_RATE;
// Automatic pitch: the strongest keyed tone between these, with hysteresis (pure noise ~5 dB)
const CW_AUTO_MIN_HZ = 300, CW_AUTO_MAX_HZ = 1200;
const CW_LOCK_DB = 12, CW_RELEASE_DB = 9, CW_DETECT_SEC = 6;
// A keyed tone is off part of the time; a steady carrier (a birdie) is not and is never followed
const CW_KEYED_DB = 8;

let CW_CDN = 'https://cdn.jsdelivr.net';
const CW_ASSETS = {
  ort:    { path: '/npm/onnxruntime-web@1.24.3/dist/ort.wasm.bundle.min.mjs',
            sha: '9f716d6e3c4280dcced6f0fcb9814c1d7630de83d8177880a2ef445fe48ca913' },
  wasm:   { path: '/npm/onnxruntime-web@1.24.3/dist/ort-wasm-simd-threaded.wasm',
            sha: 'be0e129949062ad50290ef94683fac8be5bb6156f709e030b7a5f1661a2f6c17' },
  narrow: { path: '/gh/e04/deepcw-engine@79104fbe1ea0abd09eb27c6ebf9c6bab364d0d7f/model_narrow.onnx',
            sha: 'fc80c4baec72d756af1dbce9b70357a731b0b1a6b8306815bcfc61b6403c46e5' },
  wide:   { path: '/gh/e04/deepcw-engine@79104fbe1ea0abd09eb27c6ebf9c6bab364d0d7f/model.onnx',
            sha: 'cd5ee38106348ad86a8f2d40ef1ce7dccea0d7f7fbfd0f2dee0fd1a8a28773ae' }
};
const CW_CACHE = 'deepcw-v1';

// ---- FFT (radix-2, and Bluestein for the 768-point size) ----
class CwFFT {
  constructor(n) {
    this.n = n;
    if ((n & (n - 1)) === 0) {
      this.rev = new Uint32Array(n); this.sin = new Float32Array(n); this.cos = new Float32Array(n);
      for (let limit = 1, bit = n >> 1; limit < n; limit <<= 1, bit >>= 1) {
        for (let i = 0; i < limit; i++) this.rev[i + limit] = this.rev[i] + bit;
      }
      for (let i = 0; i < n; i++) { const a = -2 * Math.PI * i / n; this.sin[i] = Math.sin(a); this.cos[i] = Math.cos(a); }
      return;
    }
    let m = 1; while (m < 2 * n - 1) m <<= 1;
    this.m = m; this.inner = new CwFFT(m);
    this.chirp = new Float32Array(2 * n);
    this.kernel = new Float32Array(2 * m);
    for (let i = 0; i < n; i++) {
      const a = Math.PI * ((i * i) % (2 * n)) / n, c = Math.cos(a), s = Math.sin(a);
      this.chirp[2 * i] = c; this.chirp[2 * i + 1] = s;
      this.kernel[2 * i] = c; this.kernel[2 * i + 1] = s;
      if (i) { this.kernel[2 * (m - i)] = c; this.kernel[2 * (m - i) + 1] = s; }
    }
    this.inner.transform(this.kernel);
    this.work = new Float32Array(2 * m);
  }
  transform(x) {
    if (this.rev) { this.radix2(x); return; }
    const n = this.n, m = this.m, w = this.work, ch = this.chirp, k = this.kernel;
    w.fill(0);
    for (let i = 0; i < n; i++) {
      const re = x[2 * i], im = x[2 * i + 1], cr = ch[2 * i], ci = ch[2 * i + 1];
      w[2 * i] = re * cr + im * ci; w[2 * i + 1] = im * cr - re * ci;
    }
    this.inner.transform(w);
    for (let i = 0; i < m; i++) {
      const wr = w[2 * i], wi = w[2 * i + 1], kr = k[2 * i], ki = k[2 * i + 1];
      w[2 * i] = wr * kr - wi * ki; w[2 * i + 1] = wr * ki + wi * kr;
    }
    for (let i = 0; i < m; i++) w[2 * i + 1] = -w[2 * i + 1];      // inverse FFT by conjugation
    this.inner.transform(w);
    for (let i = 0; i < m; i++) { w[2 * i] /= m; w[2 * i + 1] = -w[2 * i + 1] / m; }
    for (let i = 0; i < n; i++) {
      const wr = w[2 * i], wi = w[2 * i + 1], cr = ch[2 * i], ci = ch[2 * i + 1];
      x[2 * i] = wr * cr + wi * ci; x[2 * i + 1] = wi * cr - wr * ci;
    }
  }
  radix2(x) {
    const n = this.n, rev = this.rev, sin = this.sin, cos = this.cos;
    for (let i = 0; i < n; i++) {
      const r = rev[i];
      if (i < r) {
        let t = x[2 * i]; x[2 * i] = x[2 * r]; x[2 * r] = t;
        t = x[2 * i + 1]; x[2 * i + 1] = x[2 * r + 1]; x[2 * r + 1] = t;
      }
    }
    for (let half = 1; half < n; half *= 2) {
      const step = 2 * half, aStep = n / step;
      for (let i = 0; i < n; i += step) {
        for (let j = 0; j < half; j++) {
          const wr = cos[j * aStep], wi = sin[j * aStep];
          const a = 2 * (i + j), b = 2 * (i + j + half);
          const tr = wr * x[b] - wi * x[b + 1], ti = wr * x[b + 1] + wi * x[b];
          const ur = x[a], ui = x[a + 1];
          x[a] = ur + tr; x[a + 1] = ui + ti; x[b] = ur - tr; x[b + 1] = ui - ti;
        }
      }
    }
  }
}

class CwSTFT {
  constructor(size, hop) {
    this.size = size; this.hop = hop; this.fft = new CwFFT(size);
    this.win = new Float32Array(size);
    for (let i = 0; i < size; i++) this.win[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / size));
    this.frame = new Float32Array(2 * size);
  }
  frames(len) { return len < this.size ? 0 : Math.floor((len - this.size) / this.hop) + 1; }
  forEach(sig, fn) {
    const n = this.size, f = this.frame, win = this.win;
    let t = 0;
    for (let i = 0; i + n <= sig.length; i += this.hop) {
      for (let j = 0; j < n; j++) { f[2 * j] = sig[i + j] * win[j]; f[2 * j + 1] = 0; }
      this.fft.transform(f);
      fn(f, t++);
    }
  }
}
const cwStft = new CwSTFT(CW_FFT, CW_HOP);
const cwDetectStft = new CwSTFT(CW_FFT, CW_DETECT_HOP);

// The models' "noise_q90_log1p" normalization; `source` leaves zero-filled bins out of the estimate
function cwNormalize(spec, source) {
  const s = Float32Array.from(source || spec).sort();
  if (!s.length) return;
  const rayleigh = Math.sqrt(-2 * Math.log(1 - 0.9));
  const noise = Math.max(s[Math.floor(0.9 * (s.length - 1))] / rayleigh, s[s.length - 1] * 1e-3, 1e-5);
  for (let i = 0; i < spec.length; i++) spec[i] = Math.log1p(spec[i] / noise);
}

// Reflect padding, like a centered STFT: frame t is centered on sample t * CW_HOP
function cwCenterPad(a) {
  if (a.length <= CW_PAD + 1) return null;
  const p = new Float32Array(a.length + 2 * CW_PAD);
  for (let i = 0; i < CW_PAD; i++) { p[i] = a[CW_PAD - i]; p[CW_PAD + a.length + i] = a[a.length - 2 - i]; }
  p.set(a, CW_PAD);
  return p;
}

const cwMag = (f, bin) => Math.hypot(f[2 * bin], f[2 * bin + 1]);

// Wide model: the whole 400-1200 Hz band
function cwWideInput(audio) {
  const p = cwCenterPad(audio);
  if (!p) return null;
  const T = cwStft.frames(p.length), spec = new Float32Array(T * CW_CROPPED_BINS);
  cwStft.forEach(p, (f, t) => {
    for (let b = CW_START_BIN; b < CW_END_BIN; b++) spec[t * CW_CROPPED_BINS + b - CW_START_BIN] = cwMag(f, b);
  });
  cwNormalize(spec);
  return { data: spec, dims: [1, 1, T, CW_CROPPED_BINS] };
}

// Narrow model: the three bins around the tone
function cwNarrowInput(audio, hz) {
  const p = cwCenterPad(audio);
  if (!p) return null;
  const T = cwStft.frames(p.length), spec = new Float32Array(T * CW_NARROW_BINS);
  const center = Math.round(hz / CW_BIN_HZ), half = CW_NARROW_BINS >> 1;
  cwStft.forEach(p, (f, t) => {
    for (let d = -half; d <= half; d++) {
      const b = center + d;
      if (b >= 0 && b < CW_TOTAL_BINS) spec[t * CW_NARROW_BINS + half + d] = cwMag(f, b);
    }
  });
  cwNormalize(spec);
  return { data: spec, dims: [1, 1, T, CW_NARROW_BINS] };
}

// The strongest keyed tone: per bin, the keyed-on power (90th percentile over time) against the
// median power of the band. Bins far weaker than a strong neighbour are its keying sidebands, and
// bins that are never off (keyed-on vs 20th percentile below CW_KEYED_DB) are steady carriers.
function cwStrongestTone(audio, lockedHz) {
  const T = cwDetectStft.frames(audio.length);
  if (!T) return null;
  const lo = Math.ceil(CW_AUTO_MIN_HZ / CW_BIN_HZ), hi = Math.floor(CW_AUTO_MAX_HZ / CW_BIN_HZ);
  const nb = hi - lo + 1, pw = new Float32Array(nb * T);
  cwDetectStft.forEach(audio, (f, t) => {
    for (let b = lo; b <= hi; b++) pw[(b - lo) * T + t] = f[2 * b] * f[2 * b] + f[2 * b + 1] * f[2 * b + 1];
  });
  const noise = Math.max(Float32Array.from(pw).sort()[pw.length >> 1], 1e-12);
  const db = new Float32Array(nb);
  for (let i = 0; i < nb; i++) {
    const s = pw.slice(i * T, (i + 1) * T).sort();
    const on = Math.max(s[Math.floor(0.9 * (T - 1))], 1e-12), off = Math.max(s[Math.floor(0.2 * (T - 1))], 1e-12);
    db[i] = 10 * Math.log10(on / off) < CW_KEYED_DB ? 0 : 10 * Math.log10(on / noise);
  }
  const mask = Math.round(150 / CW_BIN_HZ);
  let best = -1;
  for (let i = 0; i < nb; i++) {
    let sideband = false;
    for (let o = Math.max(0, i - mask); o <= Math.min(nb - 1, i + mask) && !sideband; o++) sideband = db[o] - db[i] > 18;
    if (!sideband && (best < 0 || db[i] > db[best])) best = i;
  }
  if (lockedHz != null) {
    const li = Math.round(lockedHz / CW_BIN_HZ) - lo;
    if (li >= 0 && li < nb) {
      // Stay on the locked tone while it is still there, unless another is clearly stronger
      let near = li;
      for (let o = Math.max(0, li - 1); o <= Math.min(nb - 1, li + 1); o++) if (db[o] > db[near]) near = o;
      if (db[near] >= CW_RELEASE_DB && !(best >= 0 && db[best] - db[near] > 6)) return { hz: (near + lo) * CW_BIN_HZ, db: db[near] };
    }
  }
  return best >= 0 && db[best] >= CW_LOCK_DB ? { hz: (best + lo) * CW_BIN_HZ, db: db[best] } : null;
}

// Greedy CTC decoding with the frame span of every character (for the word-space split points)
function cwCtc(data, dims) {
  const T = dims[1], C = dims[2], chars = [], spaces = [];
  let prev = -1, spaceStart = -1;
  for (let t = 0; t < T; t++) {
    let best = 0, bestP = -Infinity;
    for (let c = 0; c < C; c++) { const p = data[t * C + c]; if (p > bestP) { bestP = p; best = c; } }
    if (best === CW_SPACE) { if (spaceStart < 0) spaceStart = t; }
    else if (spaceStart >= 0) { spaces.push([spaceStart, t - 1]); spaceStart = -1; }
    if (best === CW_BLANK) { prev = -1; continue; }
    if (best === prev) { chars[chars.length - 1].end = t; continue; }
    prev = best;
    chars.push({ ch: CW_VOCAB[best], start: t, end: t });
  }
  if (spaceStart >= 0) spaces.push([spaceStart, T - 1]);
  return { chars, spaces };
}

function cwText(chars, endFrame) {
  let s = '';
  for (const c of chars) { if (endFrame != null && c.end > endFrame) break; s += c.ch; }
  return s.replace(/\s+/g, ' ').trim();
}

// ---- Overlapping windows (Stream = Rapid / Normal / Precise), a port of OverlapMerger and
// OverlapWindows from the owner's CwDecoder. Fixed 12 s windows, one every 2 / 4 / 8 s, each decoded
// once; in the part two consecutive windows share, their characters are aligned in time and of a pair
// the more confident one is kept, so a character cut by one window's edge is read from its neighbour.
// What the merger returns is final. (Stream = Pauses re-decodes the pending audio every second.)
const CW_WIN = 12 * CW_RATE;            // length of every window
const CW_EDGE_GUARD = 1 * CW_RATE;      // unreliable margin at a window's interior edges
const CW_TOLERANCE = CW_RATE / 10;      // 100 ms: how far apart two copies of one character may be
const CW_MAX_CARRY = 30;                // characters without a space after which they are confirmed anyway
const CW_PREVIEW_MS = 2000;             // the grey text: at most this often (1 s doubled the cost)
const CW_STEP_S = { fast: 2, normal: 4, precise: 8 };
// The step rounded to the model's output frame, so every window's characters land on the same grid
const cwHop = (s) => Math.min(Math.max(Math.round(s * CW_RATE / CW_OUT_HOP), 1), Math.floor(CW_WIN / CW_OUT_HOP)) * CW_OUT_HOP;

// Greedy CTC with the position and confidence of every character (port of CtcDecoder.GreedyTokens):
// one token per run of equal non-blank frames, at the run's middle (frame t is centered on t * CW_OUT_HOP),
// with the run's highest softmax probability. The word space is a token like any character.
function cwTokens(data, dims) {
  const T = dims[1], C = dims[2], tokens = [];
  let runIndex = -1, runStart = 0, runPeak = 0;
  for (let t = 0; t <= T; t++) {
    let best = -1, prob = 0;
    if (t < T) {
      let bestV = -Infinity, sum = 0;
      for (let c = 0; c < C; c++) { const v = data[t * C + c]; if (v > bestV) { bestV = v; best = c; } }
      for (let c = 0; c < C; c++) sum += Math.exp(data[t * C + c] - bestV);
      prob = 1 / sum;
    }
    if (best !== runIndex) {
      if (runIndex >= 0 && runIndex !== CW_BLANK) {
        tokens.push({ s: Math.round((runStart + t - 1) * 0.5 * CW_OUT_HOP), i: runIndex, p: runPeak });
      }
      runIndex = best; runStart = t; runPeak = prob;
    } else if (prob > runPeak) {
      runPeak = prob;
    }
  }
  return tokens;
}

const cwTokText = (tokens) => tokens.map((t) => CW_VOCAB[t.i]).join('').replace(/\s+/g, ' ').trim();

// Windows are pushed in increasing start order, with their tokens' samples already absolute
class CwMerger {
  constructor(edgeGuard, tolerance) {
    this.edgeGuard = edgeGuard; this.tolerance = tolerance;
    this.pending = []; this.pendingReliableEnd = -Infinity; this.windows = 0;
    this.committedUntil = -Infinity;   // everything before this sample has been returned by push
  }

  push(windowStart, windowLength, windowTokens) {
    const reliableStart = windowStart + (this.windows > 0 ? this.edgeGuard : 0);
    const tokens = windowTokens.filter((t) => t.s >= reliableStart);
    this.windows++;
    if (this.windows === 1) {
      this.pending = tokens;
      this.pendingReliableEnd = windowStart + windowLength - this.edgeGuard;
      return [];
    }
    let zoneStart = Math.max(reliableStart, this.committedUntil), zoneEnd = this.pendingReliableEnd;
    if (zoneEnd < zoneStart) {
      // No reliable overlap: each window is trusted up to the middle of the gap
      zoneStart = 0.5 * (zoneStart + zoneEnd);
      zoneEnd = zoneStart;
    }
    const middle = 0.5 * (zoneStart + zoneEnd);
    const inZone = (t) => t.s >= zoneStart && t.s <= zoneEnd;
    const committed = this.pending.filter((t) => t.s < zoneStart), merged = [];
    for (const [older, newer] of this.align(this.pending.filter(inZone), tokens.filter(inZone))) {
      if (older && newer) merged.push(older.p >= newer.p ? older : newer);
      else if (older && older.s < middle) merged.push(older);
      else if (newer && newer.s >= middle) merged.push(newer);
    }
    // Unmatched tokens between two pairs can come out in any older / newer order (sort is stable)
    committed.push(...merged.sort((a, b) => a.s - b.s));
    this.committedUntil = zoneEnd;
    this.pending = tokens.filter((t) => t.s > zoneEnd);
    this.pendingReliableEnd = windowStart + windowLength - this.edgeGuard;
    return committed;
  }

  // Time alignment of two short token sequences. Pairs only within the tolerance; equal characters
  // cost less than substitutions and both less than two unmatched tokens, so a spurious token cannot
  // steal a real one's partner.
  align(a, b) {
    const n = a.length, m = b.length, gap = 1.0;
    const cost = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    const move = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));   // 0 pair, 1 only a, 2 only b
    for (let i = 0; i <= n; i++) { cost[i][0] = i * gap; move[i][0] = 1; }
    for (let j = 0; j <= m; j++) { cost[0][j] = j * gap; move[0][j] = 2; }
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        let best = cost[i - 1][j] + gap, step = 1;
        if (cost[i][j - 1] + gap < best) { best = cost[i][j - 1] + gap; step = 2; }
        const dt = Math.abs(a[i - 1].s - b[j - 1].s);
        if (dt <= this.tolerance) {
          const pair = cost[i - 1][j - 1] + 0.5 * dt / this.tolerance + (a[i - 1].i === b[j - 1].i ? 0 : 0.9);
          if (pair <= best) { best = pair; step = 0; }
        }
        cost[i][j] = best; move[i][j] = step;
      }
    }
    const pairs = [];
    for (let x = n, y = m; x > 0 || y > 0;) {
      if (move[x][y] === 0) { pairs.push([a[x - 1], b[y - 1]]); x--; y--; }
      else if (move[x][y] === 1) { pairs.push([a[x - 1], null]); x--; }
      else { pairs.push([null, b[y - 1]]); y--; }
    }
    return pairs.reverse();
  }
}
// ---- end of overlapping windows

// ---- Stitch (Stream = Stitch): a port of PosteriorStitcher from e04/deepcw-engine
// (examples/python/decode_morse.py, MIT, see NOTICE), as CWKey-for-Yaesu-FTDX-10 also uses it. A window of at
// most 12 s, with 4 s of context before what is frozen, is decoded every second; the per-frame log
// probabilities of all the windows that saw a frame are averaged, each weighted down near its edges, and
// the characters are confirmed one by one once they are CW_ST_GUARD_S behind the newest audio.
// A blank run of WORD_BOUNDARY_BLANK_HOPS model hops (about 2 s) between two characters is a word space.
const CW_ST_FPS = CW_RATE / CW_OUT_HOP;          // 33.3 output frames a second, as the reference
const CW_ST_MAX = 12 * CW_RATE;                  // MAX_SEGMENT_SECONDS
const CW_ST_STEP = 1 * CW_RATE;                  // STEP_SECONDS
const CW_ST_LEFT_S = 4, CW_ST_GUARD_S = 2;       // STITCH_LEFT_CONTEXT_SECONDS, STITCH_FREEZE_GUARD_SECONDS
const CW_ST_LEFT_RAMP_S = 2, CW_ST_RIGHT_RAMP_S = 1;
const CW_ST_WORD_FRAMES = Math.ceil(134 / 2);    // WORD_BOUNDARY_BLANK_HOPS / output_time_stride
const CW_ST_MIN_WEIGHT = 1e-3, CW_ST_UNCOVERED = -30;

const cwSmooth = (v) => { const t = Math.min(Math.max(v, 0), 1); return t * t * (3 - 2 * t); };

function cwLogSoftmaxRow(src, so, dst, d0, C) {
  let peak = -Infinity;
  for (let k = 0; k < C; k++) if (src[so + k] > peak) peak = src[so + k];
  let sum = 0;
  for (let k = 0; k < C; k++) sum += Math.exp(src[so + k] - peak);
  const z = peak + Math.log(sum);
  for (let k = 0; k < C; k++) dst[d0 + k] = src[so + k] - z;
}

// to_dilated_log_probs: every character class takes its best of the frame and its two neighbours (the blank
// stays), so a character two windows place a frame apart still adds up
function cwDilatedLogProbs(logits, T, C, blank) {
  const lp = new Float32Array(T * C), dil = new Float32Array(T * C), out = new Float32Array(T * C);
  for (let t = 0; t < T; t++) cwLogSoftmaxRow(logits, t * C, lp, t * C, C);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < C; k++) {
      let v = lp[t * C + k];
      if (k !== blank) {
        if (t > 0 && lp[(t - 1) * C + k] > v) v = lp[(t - 1) * C + k];
        if (t + 1 < T && lp[(t + 1) * C + k] > v) v = lp[(t + 1) * C + k];
      }
      dil[t * C + k] = v;
    }
    cwLogSoftmaxRow(dil, t * C, out, t * C, C);
  }
  return out;
}

// decode_ctc_greedy: the characters' frame spans; a long blank run between two characters becomes a space
function cwStitchCtc(scores, T, C, prevSym, blankFrames) {
  const argmax = new Int32Array(T);
  for (let t = 0; t < T; t++) {
    let best = 0, bv = -Infinity;
    for (let k = 0; k < C; k++) if (scores[t * C + k] > bv) { bv = scores[t * C + k]; best = k; }
    argmax[t] = best;
  }
  const idx = Int32Array.from(argmax);
  let previous = prevSym === 'char' ? -2 : prevSym === 'space' ? CW_SPACE : -1;
  for (let f = 0; f < T;) {
    if (idx[f] !== CW_BLANK) { previous = idx[f]; f++; continue; }
    const runStart = f;
    while (f < T && idx[f] === CW_BLANK) f++;
    const following = f < T ? idx[f] : -1;
    const runLength = f - runStart + (runStart === 0 ? blankFrames : 0);
    if (runLength >= CW_ST_WORD_FRAMES && previous !== -1 && previous !== CW_SPACE && following >= 0 && following !== CW_SPACE) {
      idx.fill(CW_SPACE, runStart, f);
    }
  }
  const spans = [];
  let prevIdx = -1, active = null;
  for (let f = 0; f < T; f++) {
    const i = idx[f];
    if (i === CW_BLANK) { prevIdx = -1; active = null; continue; }
    if (i === prevIdx) { if (active) active.end = f; continue; }
    prevIdx = i;
    if (i >= CW_VOCAB.length) { active = null; continue; }
    active = { ch: CW_VOCAB[i], start: f, end: f };
    spans.push(active);
  }
  return { spans, argmax };
}

// to_lane_text: single spaces inside, and whether a space comes before the text
function cwLaneText(spans, prependSpace) {
  let text = '', lead = prependSpace, pendingSpace = false;
  for (const s of spans) {
    if (s.ch === ' ') { if (!text) lead = true; else pendingSpace = true; continue; }
    if (pendingSpace) { text += ' '; pendingSpace = false; }
    text += s.ch;
  }
  return { text, lead };
}

// Frames count from the receiver's stitch origin (sample c.stOrigin)
class CwStitcher {
  constructor(C) {
    this.C = C;
    this.leftContext = Math.round(CW_ST_LEFT_S * CW_ST_FPS);
    this.freezeGuard = Math.round(CW_ST_GUARD_S * CW_ST_FPS);
    this.rowBase = 0; this.sums = new Float32Array(0); this.weights = new Float32Array(0);
    this.coveredEnd = 0; this.frozenEnd = 0; this.committedEnd = 0;
    this.prevSym = 'none'; this.blankFrames = 0; this.hasText = false;
  }
  get contextStart() { return Math.max(0, this.frozenEnd - this.leftContext); }
  windowStart(endSample) { return Math.max(this.contextStart, Math.ceil((endSample - CW_ST_MAX) / CW_OUT_HOP)); }

  addWindow(start, logits, T, isFinal) {
    if (T <= 0) { if (isFinal) this.frozenEnd = this.coveredEnd; return; }
    const C = this.C, end = start + T;
    this.ensureRows(end);
    const lp = cwDilatedLogProbs(logits, T, C, CW_BLANK);
    for (let f = Math.max(0, this.frozenEnd - start); f < T; f++) {
      const left = start === 0 ? Infinity : f / CW_ST_FPS, right = isFinal ? Infinity : (T - 1 - f) / CW_ST_FPS;
      const w = Math.max(CW_ST_MIN_WEIGHT, cwSmooth(left / CW_ST_LEFT_RAMP_S) * cwSmooth(right / CW_ST_RIGHT_RAMP_S));
      const r = start + f - this.rowBase;
      for (let k = 0; k < C; k++) this.sums[r * C + k] += w * lp[f * C + k];
      this.weights[r] += w;
    }
    this.coveredEnd = Math.max(this.coveredEnd, end);
    this.frozenEnd = isFinal ? this.coveredEnd : Math.max(this.frozenEnd, end - this.freezeGuard);
  }

  // The characters frozen since the last call (spans in frames, spaces included) and whether they start a
  // word, and the text after them (the grey text)
  take(final) {
    const start = this.committedEnd;
    if (this.coveredEnd - start <= 0) return { spans: [], startsWord: false, pending: { text: '', lead: false } };
    const startsWord = !this.hasText || this.prevSym === 'space';
    const T = this.coveredEnd - start;
    const { spans, argmax } = cwStitchCtc(this.readScores(start, this.coveredEnd), T, this.C, this.prevSym, this.blankFrames);
    for (const s of spans) { s.start += start; s.end += start; }
    const limit = final ? Infinity : this.frozenEnd;
    let count = 0;
    for (let i = 0; i < spans.length; i++) {
      if (spans[i].end + 1 >= limit) break;
      if (spans[i].ch !== ' ') count = i + 1;
    }
    const committed = spans.slice(0, count);
    if (count > 0) {
      this.hasText = true;
      this.committedEnd = spans[count - 1].end + 1;
      this.prevSym = 'char'; this.blankFrames = 0;
    }
    const remaining = spans.slice(count), next = remaining.find((s) => s.ch !== ' ');
    const releaseEnd = Math.min(final ? this.coveredEnd : this.frozenEnd, next ? next.start : Infinity) - 1;
    let prevSym = this.prevSym, blankFrames = this.blankFrames;
    for (let f = this.committedEnd; f < releaseEnd; f++) {
      if (argmax[f - start] === CW_SPACE) { prevSym = 'space'; blankFrames = 0; } else blankFrames++;
    }
    if (releaseEnd > this.committedEnd) {
      this.prevSym = prevSym; this.blankFrames = blankFrames;
      this.committedEnd = releaseEnd;
    }
    this.dropRowsBefore(this.committedEnd);
    const pending = cwLaneText(remaining.filter((s) => s.end >= this.committedEnd), !this.hasText || this.prevSym === 'space');
    return { spans: committed, startsWord, pending };
  }

  ensureRows(endFrame) {
    const need = endFrame - this.rowBase;
    if (need <= this.weights.length) return;
    const sums = new Float32Array(need * this.C), weights = new Float32Array(need);
    sums.set(this.sums); weights.set(this.weights);
    this.sums = sums; this.weights = weights;
  }

  dropRowsBefore(frame) {
    const n = Math.min(frame - this.rowBase, this.weights.length);
    if (n <= 0) return;
    this.sums = this.sums.slice(n * this.C); this.weights = this.weights.slice(n);
    this.rowBase += n;
  }

  readScores(start, end) {
    const C = this.C, T = end - start, out = new Float32Array(T * C);
    for (let t = 0; t < T; t++) {
      const r = start + t - this.rowBase, w = r >= 0 && r < this.weights.length ? this.weights[r] : 0;
      if (w > 0) for (let k = 0; k < C; k++) out[t * C + k] = this.sums[r * C + k] / w;
      else { out.fill(CW_ST_UNCOVERED, t * C, (t + 1) * C); out[t * C + CW_BLANK] = 0; }
    }
    return out;
  }
}
// ---- end of Stitch

// ---- Runtime and models ----
async function cwSha256(buf) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function cwFetchAsset(key, onProgress) {
  const a = CW_ASSETS[key], url = CW_CDN + a.path;
  let cache = null;
  try { cache = await caches.open(CW_CACHE); } catch (e) { /* no Cache Storage: download every time */ }
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        if (await cwSha256(buf) === a.sha) { onProgress(1); return buf; }
        await cache.delete(url);
      }
    } catch (e) { /* fall back to the network */ }
  }
  const r = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!r.ok) throw new Error('download failed (' + r.status + ')');
  const total = Number(r.headers.get('content-length') || 0);
  const reader = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.byteLength;
    if (total) onProgress(Math.min(1, got / total));
  }
  const bytes = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.byteLength; }
  if (await cwSha256(bytes.buffer) !== a.sha) throw new Error(key + ': checksum mismatch, file refused');
  if (cache) {
    try { await cache.put(url, new Response(bytes.slice().buffer, { headers: { 'Content-Type': 'application/octet-stream' } })); }
    catch (e) { /* cache full: still usable now */ }
  }
  onProgress(1);
  return bytes.buffer;
}

let cwOrtPromise = null;
const cwSessions = {};
const cwLoadState = {};   // model -> 'loading' | 'ready' | 'error'

function cwStatus(model, state, progress, error) {
  self.postMessage({ type: 'status', model, state, progress, error: error || '' });
}

function cwGetOrt(progress) {
  if (!cwOrtPromise) {
    cwOrtPromise = (async () => {
      const [js, wasm] = await Promise.all([
        cwFetchAsset('ort', (p) => progress('ort', p)),
        cwFetchAsset('wasm', (p) => progress('wasm', p))
      ]);
      // The verified bytes are imported from a blob: URL, never straight from the CDN
      const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
      const ort = await import(url);
      URL.revokeObjectURL(url);
      ort.env.wasm.wasmBinary = new Uint8Array(wasm);
      ort.env.wasm.numThreads = 1;    // threads need a cross-origin isolated page
      ort.env.wasm.proxy = false;
      return ort;
    })();
    cwOrtPromise.catch(() => { cwOrtPromise = null; });
  }
  return cwOrtPromise;
}

async function cwLoadModel(model) {
  if (cwSessions[model] || cwLoadState[model] === 'loading') return;
  cwLoadState[model] = 'loading';
  const parts = { ort: 0, wasm: 0, model: 0 };
  const weight = { ort: 0.01, wasm: model === 'wide' ? 0.45 : 0.9, model: model === 'wide' ? 0.54 : 0.09 };
  const progress = (k, p) => {
    if (cwLoadState[model] !== 'loading') return;   // a late download after a failure
    parts[k] = p;
    cwStatus(model, 'loading', parts.ort * weight.ort + parts.wasm * weight.wasm + parts.model * weight.model);
  };
  try {
    progress('ort', 0);
    const [ort, bytes] = await Promise.all([cwGetOrt(progress), cwFetchAsset(model, (p) => progress('model', p))]);
    cwSessions[model] = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ['wasm'] });
    cwSessions[model].ort = ort;
    cwLoadState[model] = 'ready';
    cwStatus(model, 'ready', 1);
    cwPump();
  } catch (e) {
    cwLoadState[model] = 'error';
    cwStatus(model, 'error', 0, String(e && e.message || e));
  }
}

async function cwRun(model, input) {
  const s = cwSessions[model];
  const out = await s.run({ [s.inputNames[0]]: new s.ort.Tensor('float32', input.data, input.dims) });
  return out[s.outputNames[0]];
}

async function cwInfer(model, input) {
  const t = await cwRun(model, input);
  return cwCtc(t.data, t.dims);
}

// Tokens of one stretch of audio, with samples relative to its start
async function cwInferTokens(model, audio, hz) {
  const input = model === 'narrow' ? cwNarrowInput(audio, hz) : cwWideInput(audio);
  if (!input) return [];
  const t = await cwRun(model, input);
  return cwTokens(t.data, t.dims);
}

// ---- Streaming, one state per receiver ----
const cwCfg = { model: 'narrow', auto: true, pitch: 700, stream: 'gap' };
const cwWindows = () => Object.prototype.hasOwnProperty.call(CW_STEP_S, cwCfg.stream);
const cwStitching = () => cwCfg.stream === 'stitch';
// Pauses, the overlapping windows and Stitch keep different state: a change between them starts afresh
const cwFamily = (stream) => (stream === 'gap' || stream === 'stitch' ? stream : 'windows');
const cwChans = [0, 1].map((idx) => ({
  idx, enabled: false, buf: new Float32Array(CW_MAX_SEG + 2 * CW_RATE), len: 0,
  lastRun: 0, lockHz: null, gen: 0, pending: '',
  fixedHz: null,  // tone chosen on the scope for this receiver (narrow model), overrides AUTO and the Hz field
  base: 0         // absolute sample of buf[0] (the overlapping windows count in absolute samples)
}));
let cwBusy = false;

// Overlapping windows: the merger, where the next window starts (-1: at the buffer start), the last
// decoded window, the characters the merger confirmed after the last word space (carry), the last of
// them, and the latest preview's characters (the grey text)
function cwOverlapClear(c) {
  c.merger = new CwMerger(CW_EDGE_GUARD, CW_TOLERANCE);
  c.nextWin = -1; c.lastWin = -1; c.carry = []; c.lastCommitted = -Infinity; c.previewTok = []; c.lastPreview = 0;
  c.skipUntil = -Infinity;
  c.lastChar = -Infinity; c.overEnded = false;   // the last confirmed character (not a space); its over ended
  cwStitchClear(c, c.base);
}

// Stitch: a new stitcher whose frame 0 is at sample `origin`; the last confirmed character's end frame; the
// end sample of the next step; whether the grey text continues the last confirmed word
function cwStitchClear(c, origin) {
  c.stitch = new CwStitcher(CW_BLANK + 1);
  c.stOrigin = origin; c.stLastChar = -Infinity; c.stNext = origin + CW_MIN_PENDING; c.pendJoin = false;
}
cwChans.forEach(cwOverlapClear);

// The grey text with overlapping windows: the carry, then the preview's characters the merger has not passed
function cwOverlapPending(c) {
  const after = Math.max(c.merger.committedUntil, c.lastCommitted + CW_TOLERANCE);
  c.pending = cwTokText(c.carry.concat(c.previewTok.filter((t) => t.s > after)));
  return c.pending;
}

function cwReset(c) { c.base += c.len; c.len = 0; c.lockHz = null; c.gen++; c.pending = ''; cwOverlapClear(c); }

// Start the receiver over without losing text: confirm what was pending (on a new line), then drop the
// audio and any decode running on it. QSY always starts a new line; a settings change only when text was
// pending (the pitch can change from the radio during a reception).
function cwRestart(c, newLine) {
  if (cwWindows()) cwOverlapPending(c);
  if (newLine || c.pending) cwEndLine(c, c.pending, null, c.pendJoin);
  cwReset(c);
}

// The text still pending ends the current line, then a new line starts. Two messages: the page starts the
// new line before a message's commit, which would put the old station's last characters on the new line.
// join: the text continues the last confirmed word (Stitch confirms character by character)
function cwEndLine(c, text, hz, join) {
  if (text) self.postMessage({ type: 'text', ch: c.idx, commit: text, pending: '', hz, join: !!join });
  self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: '', hz, brk: true });
}

// The signal went away or another station took over: keep what was still pending, start a new line
function cwBreak(c, hz) {
  if (cwStitching()) {
    // As with the windows: the grey text ends the old line; when the signal went away the audio kept was
    // already decoded, so the new stitcher starts after it
    c.gen++;
    cwEndLine(c, c.pending, hz, c.pendJoin);
    c.pending = '';
    const end = c.base + c.len;
    cwDrop(c, Math.max(0, c.len - CW_DETECT_SEC * CW_RATE));
    cwStitchClear(c, hz == null ? end : c.base);
    return;
  }
  if (cwWindows()) {
    // The text not confirmed yet ends the old signal's line. A window decode still running belongs to
    // the old signal (gen). When the signal went away (hz null) the audio kept here was already turned
    // into that text: skip it, so its last characters do not come out again when a signal returns.
    cwOverlapPending(c);
    c.gen++;
    cwEndLine(c, c.pending, hz);
    c.pending = '';
    const end = c.base + c.len;
    cwDrop(c, Math.max(0, c.len - CW_DETECT_SEC * CW_RATE));
    cwOverlapClear(c);
    if (hz == null) c.skipUntil = c.lastCommitted = end;
    return;
  }
  cwEndLine(c, c.pending, hz);
  c.pending = '';
  // The signal went away: all the audio kept was just decoded into that text, so none of it is kept (its last
  // characters came out again at the start of the next line). Another station: it is decoded from the
  // detection window.
  cwDrop(c, hz == null ? c.len : Math.max(0, c.len - CW_DETECT_SEC * CW_RATE));
}

function cwAppend(c, s) {
  const cap = c.buf.length;
  if (s.length >= cap) { c.buf.set(s.subarray(s.length - cap)); c.len = cap; return; }
  if (c.len + s.length > cap) cwDrop(c, c.len + s.length - cap);   // decoding fell behind: keep the newest
  c.buf.set(s, c.len);
  c.len += s.length;
}

function cwDrop(c, n) {
  n = Math.min(n, c.len);
  c.buf.copyWithin(0, n, c.len); c.len -= n; c.base += n;
}

function cwSplit(spaces, len, nearEnd) {
  const maxSample = nearEnd ? len : Math.max(CW_MIN_CONFIRMED, len - CW_TAIL_GUARD);
  for (let i = spaces.length - 1; i >= 0; i--) {
    const sample = Math.round((spaces[i][0] + spaces[i][1]) / 2 * CW_OUT_HOP);
    if (sample >= CW_MIN_CONFIRMED && sample <= maxSample) return { sample, endFrame: spaces[i][1] };
  }
  return null;
}

async function cwProcess(c) {
  const model = cwCfg.model, gen = c.gen;
  const len = Math.min(c.len, CW_MAX_SEG), audio = c.buf.slice(0, len);
  let hz = null;
  if (model === 'narrow') {
    if (c.fixedHz) {
      hz = c.fixedHz;
    } else if (cwCfg.auto) {
      const det = cwStrongestTone(audio.subarray(Math.max(0, len - CW_DETECT_SEC * CW_RATE)), c.lockHz);
      if (!det) {
        // Nothing keyed: keep only the last seconds so a new signal is decoded from its start
        if (c.lockHz != null) { c.lockHz = null; cwBreak(c, null); return; }
        cwDrop(c, Math.max(0, c.len - CW_DETECT_SEC * CW_RATE));
        self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: '', hz: null });
        return;
      }
      if (c.lockHz != null && Math.abs(det.hz - c.lockHz) > 2 * CW_BIN_HZ) {
        // A different station: decode it from the detection window only
        c.lockHz = det.hz;
        cwBreak(c, det.hz);
        return;
      }
      c.lockHz = det.hz;
      hz = det.hz;
    } else {
      hz = cwCfg.pitch;
    }
  }
  const input = model === 'narrow' ? cwNarrowInput(audio, hz) : cwWideInput(audio);
  if (!input) return;
  const res = await cwInfer(model, input);
  if (gen !== c.gen || model !== cwCfg.model) return;   // reset or reconfigured meanwhile

  let split = cwSplit(res.spaces, len, false);
  if (!split && c.len >= CW_MAX_SEG) split = cwSplit(res.spaces, len, true);
  let last = res.chars.length - 1;
  while (last >= 0 && res.chars[last].ch === ' ') last--;
  const lastSample = last >= 0 ? (res.chars[last].end + 1) * CW_OUT_HOP : 0;
  if (last < 0 && len > 2 * CW_DETECT_SEC * CW_RATE) {
    cwDrop(c, len - CW_DETECT_SEC * CW_RATE);   // only noise: do not decode ever longer windows of it
    c.pending = '';
    self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: '', hz });
    return;
  }
  if (last >= 0 && len - lastSample >= CW_QUIET) {
    split = { sample: Math.min(len, lastSample + Math.round(0.5 * CW_RATE)), endFrame: Infinity };
  }
  const confirmed = split ? split.sample : (c.len >= CW_MAX_SEG ? CW_MAX_SEG : null);
  if (confirmed == null || confirmed < CW_MIN_CONFIRMED) {
    c.pending = cwText(res.chars);
    self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: c.pending, hz });
    return;
  }
  let commit;
  if (split) commit = cwText(res.chars, split.endFrame);
  else {
    const part = audio.subarray(0, confirmed);
    const inp = model === 'narrow' ? cwNarrowInput(part, hz) : cwWideInput(part);
    commit = inp ? cwText((await cwInfer(model, inp)).chars) : '';
    if (gen !== c.gen || model !== cwCfg.model) return;
  }
  cwDrop(c, confirmed);
  c.pending = '';
  self.postMessage({ type: 'text', ch: c.idx, commit, pending: '', hz });
}

// Overlapping windows: the tone, as in cwProcess (narrow model). Returns undefined when nothing is keyed
// (AUTO), after dropping the old audio, so nothing is decoded until a signal shows up.
function cwOverlapTone(c) {
  if (cwCfg.model !== 'narrow') return null;
  if (c.fixedHz) return c.fixedHz;
  if (!cwCfg.auto) return cwCfg.pitch;
  const det = cwStrongestTone(c.buf.slice(Math.max(0, c.len - CW_DETECT_SEC * CW_RATE), c.len), c.lockHz);
  if (!det) {
    if (c.lockHz != null || c.carry.length) { c.lockHz = null; cwBreak(c, null); return undefined; }
    // Nothing was decoded since (no window while nothing is keyed): only the audio is dropped, and what
    // cwBreak marked as already turned into text stays skipped
    cwDrop(c, Math.max(0, c.len - CW_DETECT_SEC * CW_RATE));
    c.pending = '';
    self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: '', hz: null });
    return undefined;
  }
  if (c.lockHz != null && Math.abs(det.hz - c.lockHz) > 2 * CW_BIN_HZ) {
    c.lockHz = det.hz;   // a different station: decode it from the detection window only
    cwBreak(c, det.hz);
    return undefined;
  }
  c.lockHz = det.hz;
  return det.hz;
}

const cwWindowDue = (c) => (c.nextWin < 0 ? c.base : c.nextWin) + CW_WIN <= c.base + c.len;

// Commit the carry up to its last word space (or all of it past CW_MAX_CARRY characters)
function cwTakeWords(c) {
  let k = -1;
  for (let i = c.carry.length - 1; i >= 0 && k < 0; i--) if (c.carry[i].i === CW_SPACE) k = i;
  if (k < 0 && c.carry.length > CW_MAX_CARRY) k = c.carry.length - 1;
  return k < 0 ? '' : cwTokText(c.carry.splice(0, k + 1));
}

// The end of an over with overlapping windows: confirm the whole carry, then start a new line (once)
function cwOverEnd(c, hz) {
  c.overEnded = true;
  if (c.lastChar === -Infinity) return;   // nothing decoded yet: no line to end
  const text = cwTokText(c.carry.splice(0));
  cwEndLine(c, text, hz);
}

// One step for a receiver with overlapping windows: decode the next full window if there is one,
// otherwise refresh the preview (the grey text) at most once every CW_PREVIEW_MS
async function cwProcessOverlap(c) {
  const model = cwCfg.model, gen = c.gen;
  const windowDue = cwWindowDue(c);
  if (!windowDue) c.lastPreview = Date.now();
  const hz = cwOverlapTone(c);
  if (hz === undefined) return;
  if (c.nextWin < 0) c.nextWin = c.base;
  if (c.nextWin < c.base) {
    // Decoding fell behind and old audio was dropped (what it held is lost): confirm the carry, start a new
    // line from the oldest audio still kept. Its characters already confirmed are skipped (skipUntil).
    const skip = c.lastCommitted + CW_TOLERANCE;
    cwEndLine(c, cwTokText(c.carry), hz);
    cwOverlapClear(c);
    c.skipUntil = c.lastCommitted = skip;
    c.pending = '';
    c.nextWin = c.base;
  }
  if (cwWindowDue(c)) {
    const start = c.nextWin, off = start - c.base;
    const tokens = await cwInferTokens(model, c.buf.slice(off, off + CW_WIN), hz);
    if (gen !== c.gen || model !== cwCfg.model) return;   // reset or reconfigured meanwhile
    tokens.forEach((t) => { t.s += start; });
    const committed = c.merger.push(start, CW_WIN, tokens);
    c.lastWin = start;
    c.nextWin = start + cwHop(CW_STEP_S[cwCfg.stream] || CW_STEP_S.normal);   // a new step applies from here
    // Never twice: after a restart on audio already partly confirmed (see above), skip what was confirmed
    for (const t of committed) {
      if (t.s <= c.skipUntil) continue;
      if (t.i !== CW_SPACE) {
        // A pause of CW_QUIET or more before a character: the end of an over (the model need not put a
        // word space there), so what came before is confirmed on its line and this over starts a new one
        if (!c.overEnded && t.s - c.lastChar >= CW_QUIET) cwOverEnd(c, hz);
        c.lastChar = t.s;
        c.overEnded = false;
      }
      c.carry.push(t);
      c.lastCommitted = t.s;
    }
    const commit = cwTakeWords(c);
    cwDrop(c, c.lastWin - c.base);   // the audio before the last window is no longer needed
    if (commit) self.postMessage({ type: 'text', ch: c.idx, commit, pending: '', hz });
    // The last word of an over has no word space after it: confirm it once the merger is CW_QUIET past it
    if (!c.overEnded && c.merger.committedUntil - c.lastChar >= CW_QUIET) cwOverEnd(c, hz);
    self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: cwOverlapPending(c), hz });
    return;
  }
  if (windowDue) return;   // the tone check dropped audio: no window and no preview this time
  // The preview starts at the last window, but no earlier than a guard before what the merger has passed:
  // the grey text is only what comes after it, and a shorter preview costs less
  const from = Math.max(c.lastWin, c.base, Math.floor(c.merger.committedUntil - CW_EDGE_GUARD)), off = from - c.base;
  if (c.len - off < CW_MIN_PENDING) return;
  const tokens = await cwInferTokens(model, c.buf.slice(off, c.len), hz);
  if (gen !== c.gen || model !== cwCfg.model) return;
  tokens.forEach((t) => { t.s += from; });
  c.previewTok = tokens;
  self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: cwOverlapPending(c), hz });
}

// One Stitch step for a receiver: decode the newest window (at most CW_ST_MAX, from CW_ST_LEFT_S before what
// is frozen), add it to the stitcher, send what it confirmed and the grey text. A pause of CW_QUIET or more
// before a character, or after the last one, ends the over: the next text starts a new line.
async function cwProcessStitch(c) {
  const model = cwCfg.model, gen = c.gen;
  const end = c.base + c.len;
  c.stNext = end + CW_ST_STEP;
  const hz = cwOverlapTone(c);
  if (hz === undefined) return;
  let st = c.stitch;
  // Nothing decoded yet: the stitcher starts at the oldest audio still kept (no long empty stretch)
  if (st.coveredEnd === 0 && c.stOrigin < c.base) { cwStitchClear(c, c.base); c.stNext = end + CW_ST_STEP; st = c.stitch; }
  let startF = Math.max(st.windowStart(end - c.stOrigin), Math.ceil((c.base - c.stOrigin) / CW_OUT_HOP));
  if (startF > st.coveredEnd + CW_ST_FPS) {
    // Decoding fell behind and old audio was dropped: end the line, start over on the audio still kept
    cwEndLine(c, c.pending, hz, c.pendJoin);
    c.pending = '';
    cwStitchClear(c, c.base); c.stNext = end + CW_ST_STEP; st = c.stitch;
    startF = st.windowStart(end - c.stOrigin);
  }
  const from = c.stOrigin + startF * CW_OUT_HOP;
  if (end - from < CW_RATE) return;
  const audio = c.buf.slice(from - c.base, end - c.base);
  const input = model === 'narrow' ? cwNarrowInput(audio, hz) : cwWideInput(audio);
  if (!input) return;
  const t = await cwRun(model, input);
  if (gen !== c.gen || model !== cwCfg.model) return;   // reset or reconfigured meanwhile
  st.addWindow(startF, t.data, t.dims[1], false);
  const r = st.take(false);
  const quiet = Math.round(CW_QUIET / CW_OUT_HOP);
  let part = [], lead = r.startsWord;
  const flush = () => {
    const lane = cwLaneText(part, lead);
    if (lane.text) self.postMessage({ type: 'text', ch: c.idx, commit: lane.text, pending: '', hz, join: !lane.lead });
    part = [];
  };
  for (const sp of r.spans) {
    if (sp.ch !== ' ') {
      if (c.stLastChar > -Infinity && !c.overEnded && sp.start - c.stLastChar >= quiet) {
        flush();
        cwEndLine(c, '', hz);
        lead = false;
      }
      c.stLastChar = sp.end;
      c.overEnded = false;
    }
    part.push(sp);
  }
  flush();
  if (c.stLastChar > -Infinity && !c.overEnded && st.frozenEnd - c.stLastChar >= quiet) {
    c.overEnded = true;
    cwEndLine(c, '', hz);
  }
  c.pending = r.pending.text;
  c.pendJoin = !!r.pending.text && !r.pending.lead && !c.overEnded;
  // The audio before the next window's context is no longer needed
  cwDrop(c, Math.max(0, c.stOrigin + st.contextStart * CW_OUT_HOP - c.base));
  self.postMessage({ type: 'text', ch: c.idx, commit: null, pending: c.pending, hz, pjoin: c.pendJoin });
}

async function cwPump() {
  if (cwBusy || !cwSessions[cwCfg.model]) return;
  const now = Date.now(), windows = cwWindows();
  const due = cwChans.filter((c) => c.enabled && (windows
                ? cwWindowDue(c) || (c.len >= CW_MIN_PENDING && now - c.lastPreview >= CW_PREVIEW_MS)
                : cwStitching() ? c.base + c.len >= c.stNext
                : c.len >= CW_MIN_PENDING && now - c.lastRun >= CW_INTERVAL_MS))
                     .sort((a, b) => a.lastRun - b.lastRun)[0];
  if (!due) return;
  cwBusy = true;
  due.lastRun = now;
  const t0 = Date.now();
  try { await (windows ? cwProcessOverlap(due) : cwStitching() ? cwProcessStitch(due) : cwProcess(due)); }
  catch (e) { self.postMessage({ type: 'status', model: cwCfg.model, state: 'error', progress: 0, error: String(e && e.message || e) }); }
  cwBusy = false;
  self.postMessage({ type: 'perf', ch: due.idx, ms: Date.now() - t0 });
  setTimeout(cwPump, 0);
}
setInterval(cwPump, 250);

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'audio') {
    const c = cwChans[m.ch];
    if (c && c.enabled) cwAppend(c, m.samples);
  } else if (m.type === 'config') {
    if (m.cdn) CW_CDN = m.cdn;
    const changed = m.model !== cwCfg.model || m.auto !== cwCfg.auto || (!m.auto && m.pitch !== cwCfg.pitch);
    // Pauses <-> windows: confirm what is pending (in the old mode), then start clean. Between Rapid,
    // Normal and Precise only the step changes, from the next window on.
    const stream = CW_STEP_S[m.stream] || m.stream === 'stitch' ? m.stream : 'gap';
    if (cwFamily(stream) !== cwFamily(cwCfg.stream)) cwChans.forEach((c) => cwRestart(c, false));
    cwCfg.stream = stream;
    cwCfg.model = m.model; cwCfg.auto = m.auto; cwCfg.pitch = m.pitch;
    m.enabled.forEach((on, i) => { if (cwChans[i].enabled !== on) { cwChans[i].enabled = on; cwReset(cwChans[i]); } });
    if (changed) cwChans.forEach((c) => cwRestart(c, false));
    if (m.enabled.some(Boolean)) cwLoadModel(cwCfg.model);
  } else if (m.type === 'reset') {
    cwReset(cwChans[m.ch]);
  } else if (m.type === 'qsy') {
    // The receiver changed frequency, mode or VFO: keep what was pending, start a new line and drop all
    // the buffered audio (unlike cwBreak, none of it belongs to the new frequency). gen++ in cwReset
    // also drops a decode still running on the old audio.
    const c = cwChans[m.ch];
    if (!c) return;
    c.fixedHz = null;
    cwRestart(c, true);
  } else if (m.type === 'tone') {
    // A tone chosen on the scope (or null: back to AUTO / Hz): keep what was pending, start a new line
    const c = cwChans[m.ch];
    if (!c) return;
    c.fixedHz = m.hz > 0 ? m.hz : null;
    c.lockHz = null;
    cwBreak(c, c.fixedHz);
  }
};
