/* SPDX-License-Identifier: GPL-3.0-only */
// The page's FT8 decoder (the worker source cut out of the assembled page) on synthetic frames whose tones
// come from the board's packer (gen.c). Checks the full slot decode, and the quick pass of an automatic QSO:
// a narrow band around the QSO partner, on audio that stops just after its last data symbol.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const page = require('../page.cjs');

const a = page.indexOf('<script type="text/plain" id="ft8-worker-src">');
const src = page.slice(page.indexOf('>', a) + 1, page.indexOf('</script>', a));
const ctx = vm.createContext({ WebAssembly, TextEncoder, BigInt, Math, Float32Array, Float64Array, Uint8Array, Int8Array, Uint16Array, Uint32Array,
  Int16Array, Int32Array, Array, Map, Set, Number, String, Object, Date, console });
vm.runInContext(src + '\nthis.ft8DecodeSlotVm = ft8DecodeSlot; this.ft8wMake = ft8wMake;', ctx);
// Results come from another realm: copy them into this one so deepEqual compares values
ctx.ft8DecodeSlot = (audio, opts) => JSON.parse(JSON.stringify(ctx.ft8DecodeSlotVm(audio, opts)));

const RATE = 6400, SLOT = RATE * 15, SYM = RATE * 0.16;
const tones = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => l.split(' ').map(Number));
const msgs = ['YO9VA DL1ABC JO62', 'CQ R3DQB KO94', 'SP5QQ EA1XYZ IN73', 'YO9VA DL1ABC R-07'];

// 8-FSK with smoothed phase (continuous phase), starting 0.5 s + delay after the slot boundary
function frame(audio, t, f0, delay, amp) {
  let phase = 0;
  const start = Math.round((0.5 + delay) * RATE);
  for (let k = 0; k < 79; k++) {
    const f = f0 + t[k] * 6.25;
    for (let i = 0; i < SYM; i++) {
      const n = start + k * SYM + i;
      phase += 2 * Math.PI * f / RATE;
      if (n < audio.length) audio[n] += amp * Math.sin(phase);
    }
  }
}
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
function noise(audio, sigma) {
  for (let i = 0; i < audio.length; i += 2) {
    const u = Math.max(1e-12, rnd()), v = rnd(), r = sigma * Math.sqrt(-2 * Math.log(u));
    audio[i] += r * Math.cos(2 * Math.PI * v);
    if (i + 1 < audio.length) audio[i + 1] += r * Math.sin(2 * Math.PI * v);
  }
}

// A slot as the browser hears it: the audio arrives 0.8 s late (radio -> USB -> board -> network)
const delay = 0.8;
const slot = new Float32Array(SLOT);
frame(slot, tones[0], 1500, delay, 0.05);   // the QSO partner, calling us
frame(slot, tones[1], 900, delay + 0.2, 0.05);
frame(slot, tones[2], 2200, delay - 0.3, 0.05);
noise(slot, 0.02);

let t0 = Date.now();
const full = ctx.ft8DecodeSlot(slot).map((r) => r.msg).sort();
const fullMs = Date.now() - t0;
assert.deepEqual(full, [msgs[0], msgs[1], msgs[2]].sort(), 'the full slot decodes all three');

// The quick pass: audio only up to 12.1 s + delay (the partner's last data symbol), 1500 Hz +/- 80 Hz
const cutAt = Math.round((0.5 + delay + 72 * 0.16 + 0.05) * RATE);
const partial = new Float32Array(SLOT);
partial.set(slot.subarray(0, cutAt));
t0 = Date.now();
const quick = ctx.ft8DecodeSlot(partial, { fMin: 1420, fMax: 1580, maxCand: 6 });
const quickMs = Date.now() - t0;
assert.deepEqual(quick.map((r) => r.msg), [msgs[0]], 'the quick pass finds the partner before its frame ends');
assert.ok(Math.abs(quick[0].freq - 1500) < 10);

// Weaker partner (about -14 dB in 2500 Hz): still found on the cut audio
const weak = new Float32Array(SLOT);
frame(weak, tones[3], 1200, delay, 0.012);
noise(weak, 0.02);
const weakCut = new Float32Array(SLOT);
weakCut.set(weak.subarray(0, cutAt));
assert.deepEqual(ctx.ft8DecodeSlot(weakCut, { fMin: 1120, fMax: 1280, maxCand: 6 }).map((r) => r.msg), ['YO9VA DL1ABC R-7'],   // the decoder writes reports without a leading zero
  'a weak partner is found by the quick pass too');

// ---- The WSJT-X decoder (ft8-rs in WebAssembly, main/ft8.wasm) through the worker's glue
const path = require('node:path');
const w = ctx.ft8wMake(fs.readFileSync(path.join(__dirname, '../../main/ft8.wasm')));
const wd = (key, audio, o) => JSON.parse(JSON.stringify(w.decode(key, audio, 6400, o)));
t0 = Date.now();
const wFull = wd('f0', slot, {}).map((r) => r.msg).sort();
const wFullMs = Date.now() - t0;
assert.deepEqual(wFull, [msgs[0], msgs[1], msgs[2]].sort(), 'ft8-rs decodes the full slot');
t0 = Date.now();
const wQuick = wd('q0', partial, { fLow: 1420, fHigh: 1580, ap: { my: 'YO9VA', dx: 'DL1ABC', progress: 0, rxHz: 1500, txHz: 1500 } });
const wQuickMs = Date.now() - t0;
assert.deepEqual(wQuick.map((r) => r.msg), [msgs[0]], 'ft8-rs quick pass on the cut audio');
// A partner too weak for the built-in decoder, found by ft8-rs with the QSO's calls (a priori)
const faint = new Float32Array(SLOT);
frame(faint, tones[3], 1200, delay, 0.0022);
noise(faint, 0.02);
const plain = ctx.ft8DecodeSlot(faint, { fMin: 1120, fMax: 1280, maxCand: 6 }).map((r) => r.msg);
const withAp = wd('f1', faint, { ap: { my: 'YO9VA', dx: 'DL1ABC', progress: 2, rxHz: 1200, txHz: 1500 } });
console.log(`faint partner: built-in ${JSON.stringify(plain)}, ft8-rs ${JSON.stringify(withAp.map((r) => r.msg + ' ap' + r.ap + ' ' + r.snr + 'dB'))}`);
assert.ok(withAp.some((r) => r.msg === msgs[3]), 'ft8-rs decodes the faint reply');
console.log(`ft8-rs ${w.version}: full slot ${wFullMs} ms, quick pass ${wQuickMs} ms`);

console.log(`FT8 decoder: full slot ${fullMs} ms, quick pass ${quickMs} ms on audio cut at ` +
  `${(cutAt / RATE).toFixed(2)} s`);
