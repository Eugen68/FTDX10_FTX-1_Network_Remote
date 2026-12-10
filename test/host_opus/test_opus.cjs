/* SPDX-License-Identifier: GPL-3.0-only */
// The page's Opus record parser and gap counter (cut out of the page, main/web/) against the board's packetizer
// (main/opus_packet.c, via gen.c): every record found with its header, whatever the network splits, and the
// skipped stretch counted as one gap of the right length.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dir = process.argv[2];
const page = require('../page.cjs');
const cut = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
const src = cut('function concat(a, b) {', '\n}\n') + '\n}\n' +
  cut('const OPUS_HEADER = 12', 'async function opusSupported() {') +
  '\nthis.opusParse = opusParse; this.makeOpusGaps = makeOpusGaps;';
const ctx = vm.createContext({});
vm.runInContext(src, ctx);

for (const [name, rate] of [['mono16k', 16000], ['stereo16k', 16000], ['mono48k', 48000]]) {
  const bin = new Uint8Array(fs.readFileSync(path.join(dir, name + '.bin')));
  const want = fs.readFileSync(path.join(dir, name + '.txt'), 'utf8').trim().split('\n').map((l) => l.split(' ').map(Number));
  assert.ok(want.length > 40, name + ': enough records');

  // In random pieces, as a slow link delivers it, with a little garbage in front (a reader joining late)
  const parts = [new Uint8Array([1, 2, 0x4f, 7])];
  let seed = 5;
  for (let o = 0; o < bin.length;) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const n = 1 + (seed % 300);
    parts.push(bin.subarray(o, o + n));
    o += n;
  }
  const got = [];
  const stats = { packets: 0, gaps: 0, lostMs: 0, errors: 0 };
  const gaps = ctx.makeOpusGaps(rate, stats);
  let buf = new Uint8Array(0);
  for (const part of parts) {
    const r = ctx.opusParse(ctx.concat(buf, part));
    buf = r.rest.slice();
    for (const p of r.packets) { got.push([p.seq, p.ts, p.ch, p.data.length, p.data[0]]); gaps(p); }
  }
  assert.equal(buf.length, 0, name + ': nothing left over');
  assert.deepEqual(got, want, name + ': the same records, whatever the network splits');
  // The stand-in codec refused one frame (a gap of 20 ms) and the link skipped 3 frames + 17 samples (one gap)
  // and the frame then gathering, up to one frame more
  const ms = (samples) => (samples / rate) * 1000;
  assert.equal(stats.gaps, 2, name + ': two gaps');
  const least = 20 + ms(3 * rate / 50 + 17), most = least + 20;
  assert.ok(stats.lostMs >= Math.floor(least) && stats.lostMs <= Math.ceil(most), name + `: skipped ${stats.lostMs} ms`);
  console.log(`${name}: ${got.length} records, ${stats.gaps} gaps, ${stats.lostMs} ms skipped: ok`);
}
