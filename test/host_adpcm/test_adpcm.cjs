/* SPDX-License-Identifier: MIT */
// The page's ADPCM decoder (cut out of main/index.html) against the board's encoder (main/adpcm.c, via gen.c):
// bit-exact with the C reference decoder, the same output whatever the network splits, and a good SNR.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dir = process.argv[2];
const page = fs.readFileSync(path.join(__dirname, '../../main/index.html'), 'utf8');
const cut = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
const src = cut('function concat(a, b) {', '\n}\n') + '\n}\n' +
  cut('const ADPCM_STEPS = [', 'function decode(bytes, ch, width) {') +
  '\nthis.makeAdpcmDecoder = makeAdpcmDecoder;';
const ctx = vm.createContext({});
vm.runInContext(src, ctx);

for (const name of ['stereo16k', 'mono16k', 'mono_odd']) {
  const adp = new Uint8Array(fs.readFileSync(path.join(dir, name + '.adp')));
  const ref = new Uint8Array(fs.readFileSync(path.join(dir, name + '.ref')));
  const pcm = new Int16Array(new Uint8Array(fs.readFileSync(path.join(dir, name + '.pcm'))).buffer);
  // whole, then in random pieces as a slow link delivers it
  const whole = ctx.makeAdpcmDecoder().push(adp);
  assert.deepEqual(Buffer.from(whole), Buffer.from(ref), name + ': bit-exact with the C reference decoder');
  const dec = ctx.makeAdpcmDecoder();
  const parts = [];
  let seed = 7;
  for (let o = 0; o < adp.length;) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const n = 1 + (seed % 700);
    parts.push(dec.push(adp.subarray(o, o + n)));
    o += n;
  }
  const joined = Buffer.concat(parts.map((p) => Buffer.from(p)));
  assert.deepEqual(joined, Buffer.from(ref), name + ': the same output whatever the network splits');
  const out = new Int16Array(new Uint8Array(whole).buffer);
  let sig = 0, err = 0;
  for (let i = 4000; i < pcm.length; i++) { sig += pcm[i] * pcm[i]; err += (pcm[i] - out[i]) ** 2; }
  const snr = 10 * Math.log10(sig / err);
  assert.ok(snr > 18, name + ': SNR ' + snr.toFixed(1) + ' dB');
  console.log(name + ': bit-exact, split-safe, SNR ' + snr.toFixed(1) + ' dB');
}
// Garbage before a block: the decoder finds the next 'A' block
const junk = ctx.makeAdpcmDecoder().push(new Uint8Array([1, 2, 3, 0x41, 9, 0, 0]));
assert.equal(junk.length, 0, 'no output from junk');
console.log('ADPCM stream: encoder (C) and page decoder agree');
