/* SPDX-License-Identifier: GPL-3.0-only */
// The page's Opus stream parser (opusSplit) on the board's framing (gen.c), however TCP splits it, and the 48 kHz to
// stream-rate decimator (makeDecimator) that follows the browser's Opus decoder: pass band, stop band, block splits.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dir = process.argv[2];
const page = require('../page.cjs');
const cut = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
const src = cut('function concat(a, b) {', '\n}\n') + '\n}\n' +
  cut('function opusSplit(buf) {', '// Whether this browser decodes Opus') +
  '\nthis.opusSplit = opusSplit; this.makeDecimator = makeDecimator; this.concat = concat;';
const ctx = vm.createContext({});
vm.runInContext(src, ctx);

// Parser: the same packets whatever the split
const stream = new Uint8Array(fs.readFileSync(path.join(dir, 'stream.bin')));
const check = (packets) => {
  assert.equal(packets.length, 200);
  packets.forEach((p, i) => {
    assert.equal(p.length, (i * 37) % 300 + 1, 'length of ' + i);
    for (let j = 0; j < p.length; j++) assert.equal(p[j], (i + j) & 0xff);
  });
};
check(ctx.opusSplit(stream).packets);
for (const step of [1, 2, 3, 7, 100, 1499]) {
  let buf = new Uint8Array(0);
  const all = [];
  for (let o = 0; o < stream.length; o += step) {
    const s = ctx.opusSplit(ctx.concat(buf, stream.subarray(o, o + step)));
    all.push(...s.packets.map((p) => p.slice()));
    buf = s.rest;
  }
  assert.equal(buf.length, 0, 'nothing left, split ' + step);
  check(all);
}
assert.equal(ctx.opusSplit(new Uint8Array([0, 0, 1])).bad, true, 'a zero length is not this format');
console.log('Opus stream parser: the board\'s framing, every split');

// Decimator: 48 kHz to 16 kHz (and 24 kHz)
const sine = (f, n, from = 0) => Float32Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * f * (i + from) / 48000));
const rms = (x, skip = 64) => { let s = 0; for (let i = skip; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length - skip)); };
for (const factor of [3, 2]) {
  const rate = 48000 / factor;
  const d = ctx.makeDecimator(factor, 1);
  const pass = d([sine(1000, 48000)])[0];
  assert.equal(pass.length, rate, 'one second in, one second out');
  assert.ok(Math.abs(rms(pass) - Math.SQRT1_2) < 0.01, 'pass band: ' + rms(pass));
  const edge = ctx.makeDecimator(factor, 1)([sine(0.375 * rate, 48000)])[0];   // 6 kHz at 16 kHz
  assert.ok(rms(edge) > 0.65, '0.375 x rate kept: ' + rms(edge));
  const stop = ctx.makeDecimator(factor, 1)([sine(0.75 * rate, 48000)])[0];   // would alias to 0.25 x rate
  assert.ok(rms(stop) < 0.01, 'stop band: ' + rms(stop));
  // Blocks of 960 (one Opus frame) give the same samples as one block
  const whole = ctx.makeDecimator(factor, 2)([sine(1234, 9600), sine(567, 9600)]);
  const db = ctx.makeDecimator(factor, 2);
  const parts = [[], []];
  for (let o = 0; o < 9600; o += 960) {
    const y = db([sine(1234, 960, o), sine(567, 960, o)]);
    y.forEach((c, i) => parts[i].push(...c));
  }
  for (let c = 0; c < 2; c++) {
    assert.equal(parts[c].length, whole[c].length);
    for (let i = 0; i < parts[c].length; i++) assert.ok(Math.abs(parts[c][i] - whole[c][i]) < 1e-5, 'block split ' + i);
  }
  // Odd block sizes too
  const odd = ctx.makeDecimator(factor, 1), seg = [];
  for (let o = 0, k = 0; o < 9600; k++) { const n = [7, 961, 100, 1][k % 4]; seg.push(...odd([sine(1234, Math.min(n, 9600 - o), o)])[0]); o += n; }
  assert.equal(seg.length, whole[0].length, 'odd blocks: count');
  for (let i = 0; i < seg.length; i++) assert.ok(Math.abs(seg[i] - whole[0][i]) < 1e-5, 'odd blocks ' + i);
}
console.log('Opus decimator: 48 kHz to 16 and 24 kHz, pass and stop band, any block split');
