/* SPDX-License-Identifier: GPL-3.0-only */
// AI noise reduction: the page's resampler (filter weights cached per fractional position) gives the same
// samples as HamNoise's per-sample formula, and AUTO picks the CW model only in CW.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const page = require('../page.cjs');
const section = (from, to) => {
  const a = page.indexOf(from);
  const b = page.indexOf(to, a);
  assert.ok(a >= 0 && b > a, 'section ' + from);
  return page.slice(a, b);
};

// 1. The resampler, against the original per-sample weights (HamNoise denoise-worklet.js)
const ctx = vm.createContext({});
vm.runInContext(section('class SincResampler {', 'class DenoiseWorklet') + 'this.SincResampler = SincResampler;', ctx);
function originalWeightAt(r, position, buffer, baseIndex) {
  const center = Math.floor(position);
  let acc = 0, weightSum = 0;
  for (let index = center - r.radius; index <= center + r.radius; index += 1) {
    const sample = buffer[index - baseIndex] ?? 0;
    const distance = position - index, absDistance = Math.abs(distance);
    if (absDistance > r.radius) continue;
    const sincArg = 2 * r.cutoffNorm * distance;
    const sinc = Math.abs(sincArg) < 1e-8 ? 1 : Math.sin(Math.PI * sincArg) / (Math.PI * sincArg);
    const x = absDistance / r.radius;
    const window = 0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x);
    const weight = 2 * r.cutoffNorm * sinc * window;
    acc += sample * weight;
    weightSum += weight;
  }
  return Math.abs(weightSum) > 1e-8 ? acc / weightSum : 0;
}
for (const [from, to, radius] of [[48000, 9600, 128], [16000, 9600, 128], [44100, 9600, 128], [9600, 48000, 16], [9600, 16000, 16]]) {
  const got = [];
  const r = new ctx.SincResampler(from, to, (v) => got.push(v), radius);
  // the reference recomputes each output with the original formula on the same buffer state
  const want = [];
  const origSampleAt = r.sampleAt.bind(r);
  r.sampleAt = (position) => { want.push(originalWeightAt(r, position, r.buffer, r.baseIndex)); return origSampleAt(position); };
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 - 0.5; };
  for (let block = 0; block < 40; block++) r.process(Float32Array.from({ length: 128 }, rnd));
  assert.ok(got.length > 100, 'outputs ' + from + '->' + to);
  let maxErr = 0;
  for (let i = 0; i < got.length; i++) maxErr = Math.max(maxErr, Math.abs(got[i] - want[i]));
  // positions are keyed to a millionth of a sample: the difference stays far below float32 audio (6e-8)
  assert.ok(maxErr < 1e-7, `${from} -> ${to}: same samples as the original (max error ${maxErr})`);
  assert.ok(r.weights.size <= 256, 'a bounded weight cache');
}

// 2. AUTO: the CW model in CW only
const sel = vm.createContext({ hnSettings: { model: ['auto', 'auto'], on: [true, false] }, hnMode: ['', ''], hnFreq: [7030000, 0],
                              HN_HF_MIN: 1800000, HN_HF_MAX: 30000000, hnSingle: false });
vm.runInContext(section('function hnV3Target(i) {', 'function hnParams(') + 'this.hnTargetFor = hnTargetFor;', sel);
const pick = (mode, model = 'auto') => { sel.hnSettings.model[0] = model; sel.hnMode[0] = mode; return sel.hnTargetFor(0); };
assert.equal(pick('CW-U'), 'cw');
assert.equal(pick('CW-L'), 'cw');
for (const m of ['USB', 'LSB', 'AM', 'FM', 'DATA-USB', 'RTTY-LSB', 'C4FM-DN', '']) assert.equal(pick(m), 'voice', m);
assert.equal(pick('USB', 'cw'), 'cw');
assert.equal(pick('CW-U', 'voice'), 'voice');
assert.equal(pick('USB', 'lite'), 'lite');
// both receivers on: AUTO takes the light voice model, so the two fit on the one audio thread
sel.hnSettings.on = [true, true];
assert.equal(pick('USB'), 'lite');
assert.equal(pick('CW-U'), 'cw');
assert.equal(pick('USB', 'voice'), 'voice');
// one receiver (FTDX10): a stray SUB switch does not push MAIN to VOICE LITE
sel.hnSingle = true;
assert.equal(pick('USB'), 'voice');
sel.hnSingle = false;

// 3. V3: only in CW and SSB on HF; AUTO anywhere else
sel.hnSettings.on = [true, false];
const v3 = (mode, hz) => { sel.hnFreq[0] = hz; return pick(mode, 'v3'); };
assert.equal(v3('CW-U', 7030000), 'v3cw');
assert.equal(v3('CW-L', 1830000), 'v3cw');
assert.equal(v3('USB', 14200000), 'v3ssb');
assert.equal(v3('LSB', 3700000), 'v3ssb');
assert.equal(v3('USB', 29999999), 'v3ssb');
assert.equal(v3('USB', 30000000), 'voice', '30 MHz is not HF');
assert.equal(v3('USB', 50150000), 'voice', '6 m');
assert.equal(v3('CW-U', 144050000), 'cw', '2 m');
assert.equal(v3('CW-U', 1799999), 'cw', 'below 160 m');
assert.equal(v3('USB', 0), 'voice', 'frequency unknown');
for (const m of ['AM', 'FM', 'DATA-USB', 'RTTY-LSB', 'PSK', '']) assert.equal(v3(m, 7100000), 'voice', m);
sel.hnSettings.on = [true, true];
assert.equal(v3('DATA-USB', 7074000), 'lite', 'the AUTO fallback still takes VOICE LITE with both on');

// 4. Routing: on a one-receiver radio (FTDX10) or a one-channel stream, MAIN's denoiser feeds both speakers
(async () => {
  const edges = new Set();
  const node = (name) => ({
    name,
    connect(dst, out = 0) { edges.add(`${this.name}:${out}>${dst.name}`); },
    disconnect(dst, out) {
      if (dst === undefined) { for (const e of [...edges]) if (e.startsWith(this.name + ':')) edges.delete(e); return; }
      const key = `${this.name}:${out ?? 0}>${dst.name}`;
      if (out === undefined) { for (const e of [...edges]) if (e.startsWith(this.name + ':') && e.endsWith('>' + dst.name)) edges.delete(e); return; }
      if (!edges.has(key)) throw new Error('not connected ' + key);
      edges.delete(key);
    },
  });
  let made = 0;
  class FakeWorklet {
    constructor() { Object.assign(this, node('hn' + made++)); this.port = { postMessage() {}, onmessage: null }; FakeWorklet.last = this; }
  }
  const r = vm.createContext({ hnSettings: { model: ['auto', 'auto'], on: [false, false], strength: [70, 70] }, hnMode: ['USB', ''],
    HN_MODEL_ID: { cw: 0, voice: 2, lite: 1 }, HN_WASM: { cw: 'cw', voice: 'voice', lite: 'voice' }, HN_OUTPUT_LATENCY_MS: 45,
    hnChan: [0, 1].map((idx) => ({ idx, node: null, target: null, gen: 0, state: 'off', error: '' })),
    hnBus: null, speakerGains: [node('g0'), node('g1')], hnShow() {}, hnFetch: async () => new ArrayBuffer(0),
    hnModule: async () => {}, AudioWorkletNode: FakeWorklet, console });
  vm.runInContext('let hnSingle = false;\n' + section('function hnTargetFor(i) {', 'const hnBtns') +
    'this.hnRoute = hnRoute; this.hnApplyCat = hnApplyCat; this.setBus = (b) => { hnBus = b; };', r);
  const settle = () => new Promise((res) => setTimeout(res, 0));
  const ready = async () => { await settle(); await settle(); FakeWorklet.last.port.onmessage({ data: { type: 'ready' } }); };
  const speakers = () => [...edges].filter((e) => /^(split|hn\d+):\d+>g\d$/.test(e)).sort();
  const start = (ch) => {
    edges.clear();
    const splitter = node('split');
    r.speakerGains.forEach((g, k) => splitter.connect(g, ch >= 2 ? k : 0));
    r.hnChan.forEach((c) => { c.node = null; c.bus = null; c.target = null; c.failed = null; });
    r.setBus({ ctx: { sampleRate: 16000 }, splitter, ch });
  };

  // Compressed on the FTDX10: one channel. AI NR on MAIN: the denoiser plays on both speakers.
  start(1);
  r.hnSettings.on = [true, false];
  r.hnRoute(0); r.hnRoute(1);
  await ready();
  let hn = FakeWorklet.last.name;
  assert.deepEqual(speakers(), [`${hn}:0>g0`, `${hn}:0>g1`], 'mono: both speakers from the denoiser');
  assert.ok(edges.has(`split:0>${hn}`), 'the denoiser takes the one channel');
  // AI NR off: both speakers back on the original
  r.hnSettings.on = [false, false];
  r.hnRoute(0);
  assert.deepEqual(speakers(), ['split:0>g0', 'split:0>g1']);

  // PCM on the FTDX10 (two channels, one receiver): known from /cat, the denoiser feeds both as well
  start(2);
  r.hnApplyCat({ dual_rx: false, mode_main: 'USB', mode_sub: 'USB' });
  r.hnSettings.on = [true, false];
  r.hnRoute(0); r.hnRoute(1);
  await ready();
  hn = FakeWorklet.last.name;
  assert.deepEqual(speakers(), [`${hn}:0>g0`, `${hn}:0>g1`], 'one receiver: both speakers from the MAIN denoiser');

  // Two receivers (FTX-1): each speaker its own channel; AI NR on MAIN only leaves SUB on the original
  start(2);
  r.hnApplyCat({ dual_rx: true, mode_main: 'USB', mode_sub: 'USB' });
  await ready();
  hn = FakeWorklet.last.name;
  assert.deepEqual(speakers(), [`${hn}:0>g0`, 'split:1>g1'], 'two receivers: SUB keeps its own channel');
  console.log('AI noise reduction: resampler matches HamNoise (5 rate pairs), AUTO model choice (VOICE LITE with both receivers on), ' +
    'V3 only in CW / SSB on HF, MAIN denoised on both speakers with one receiver or one channel');
})().catch((e) => { console.error(e); process.exit(1); });
