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
  cut('function micPacket(first, pcm) {', '\n}\n') + '\n}\n' +
  '\nthis.makeAdpcmDecoder = makeAdpcmDecoder; this.adpcmEncodeMono = adpcmEncodeMono; this.micPacket = micPacket;' +
  '\nthis.setMic = (on, st) => { micAdpcm = {checked: on}; micAdpcmState = st; };' +
  '\nvar micAdpcm, micAdpcmState;';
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
// The microphone uplink (type 4): the page's encoder, in 640-sample packets with the state carried, decodes to
// exactly what the board's encoder gives (.ref), so the JS encoder matches main/adpcm.c bit for bit.
{
  const pcm = new Int16Array(new Uint8Array(fs.readFileSync(path.join(dir, 'mono16k.pcm'))).buffer);
  const ref = new Uint8Array(fs.readFileSync(path.join(dir, 'mono16k.ref')));
  const n = Math.floor(pcm.length / 640) * 640;
  ctx.setMic(true, {predictor: 0, index: 0});
  const dec = ctx.makeAdpcmDecoder();
  const parts = [];
  for (let o = 0; o < n; o += 640) {
    const pkt = new Uint8Array(ctx.micPacket(pcm.slice(o, o + 320), pcm.slice(o + 320, o + 640)));
    assert.equal(pkt.length, 330);
    assert.deepEqual([pkt[0], pkt[1]], [4, 2]);
    parts.push(Buffer.from(dec.push(pkt.subarray(2))));
  }
  assert.deepEqual(Buffer.concat(parts), Buffer.from(ref.subarray(0, 2 * n)), 'uplink encoder matches the board');
  ctx.setMic(false, {predictor: 0, index: 0});
  const raw = new Uint8Array(ctx.micPacket(pcm.slice(0, 320), pcm.slice(320, 640)));
  assert.equal(raw.length, 1282);
  assert.equal(raw[0], 3);
  console.log('mic uplink: page ADPCM encoder bit-exact with the board, ' + n + ' samples');
}
// Garbage before a block: the decoder finds the next 'A' block
const junk = ctx.makeAdpcmDecoder().push(new Uint8Array([1, 2, 3, 0x41, 9, 0, 0]));
assert.equal(junk.length, 0, 'no output from junk');
console.log('ADPCM stream: encoder (C) and page decoder agree');
