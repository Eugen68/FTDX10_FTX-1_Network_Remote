/* SPDX-License-Identifier: GPL-3.0-only */
// CW decoder, line breaks: when a line ends (QSY, a tone chosen on the scope, the signal gone, another
// station, decoding fell behind) the worker sends the text still pending first and the new line after it,
// in two messages, so the old station's last characters stay on its own line. The page starts the new line
// before a message's commit; the browser test test_cw_fix.cjs checks that side.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../../main/web/workers/cw_worker.js'), 'utf8');

const sent = [];
const ctx = vm.createContext({
  self: { postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))) },
  setInterval: () => 0, setTimeout: () => 0, console,
  Float32Array, Math, Date, JSON, Promise, Array, Object, Number, String, Infinity, NaN,
});
vm.runInContext(src + '\nthis.api = { cwChans, cwCfg, cwBreak, cwProcessOverlap, CW_RATE, CW_DETECT_SEC };', ctx);
const { cwChans, cwCfg, cwBreak, CW_RATE } = ctx.api;
const post = (m) => ctx.self.onmessage({ data: m });
// What the page would show: brk starts a new line, then the commit is added (as cwOnMessage in cw.js)
const show = (msgs) => {
  let done = '';
  for (const m of msgs) {
    if (m.brk && done && !done.endsWith('\n')) done = done.trimEnd() + '\n';
    if (m.commit) done += (done && !/\s$/.test(done) ? ' ' : '') + m.commit;
  }
  return done;
};
const take = () => sent.splice(0);
const c = cwChans[0];
c.enabled = true;

// 1. QSY in Pauses with grey text pending: it is confirmed on the old line, then the new line starts
c.pending = 'DE YO9VA K';
post({ type: 'qsy', ch: 0 });
let msgs = take();
assert.equal(msgs.length, 2, 'QSY: two messages');
assert.equal(msgs[0].commit, 'DE YO9VA K'); assert.ok(!msgs[0].brk, 'the old text has no line break');
assert.equal(msgs[1].commit, null); assert.equal(msgs[1].brk, true);
assert.equal(show([{ commit: 'CQ CQ' }, ...msgs, { commit: 'CQ DE F6BII' }]), 'CQ CQ DE YO9VA K\nCQ DE F6BII');

// 2. QSY with nothing pending: only the new line
post({ type: 'qsy', ch: 0 });
msgs = take();
assert.equal(msgs.length, 1); assert.equal(msgs[0].brk, true); assert.equal(msgs[0].commit, null);

// 3. Pauses: the signal goes away or another station takes over (cwBreak)
c.pending = '5NN TU';
c.len = 10 * CW_RATE;
cwBreak(c, 640);
msgs = take();
assert.equal(show([{ commit: 'UR RST' }, ...msgs, { commit: 'GE OM' }]), 'UR RST 5NN TU\nGE OM');
assert.ok(c.len <= 6 * CW_RATE, 'only the detection window of audio is kept');
// the signal went away: the audio kept was already decoded, none of it is decoded again
c.pending = 'K';
c.len = 10 * CW_RATE;
cwBreak(c, null);
assert.equal(show([{ commit: 'BK' }, ...take()]), 'BK K\n');
assert.equal(c.len, 0, 'no audio of the old over is kept');

// 4. A tone chosen on the scope, then a settings change with text pending
c.pending = 'QRZ';
post({ type: 'tone', ch: 0, hz: 700 });
assert.equal(show([{ commit: 'CQ' }, ...take(), { commit: 'TEST' }]), 'CQ QRZ\nTEST');
c.pending = 'AGN';
post({ type: 'config', model: 'narrow', auto: false, pitch: 650, stream: 'gap', enabled: [true, false] });
assert.equal(show([{ commit: 'PSE' }, ...take(), { commit: 'R' }]), 'PSE AGN\nR');

// 5. Overlapping windows: the signal goes away with characters in the carry (cwBreak in windows mode)
cwCfg.stream = 'normal';
c.carry = [{ s: 0, i: CW_I('K'), p: 0.9 }];
c.len = 8 * CW_RATE;
cwBreak(c, null);
msgs = take();
assert.equal(show([{ commit: 'TU' }, ...msgs, { commit: 'CQ' }]), 'TU K\nCQ');

// 6. Overlapping windows, decoding fell behind (old audio dropped): the carry ends the line
c.carry = [{ s: 0, i: CW_I('E'), p: 0.9 }, { s: 1, i: CW_I('E'), p: 0.9 }];
c.nextWin = 0; c.base = 5 * CW_RATE; c.len = 1000; c.fixedHz = 700; c.lastPreview = Date.now();
ctx.api.cwProcessOverlap(c);
msgs = take().filter((m) => m.commit || m.brk);
assert.equal(show([{ commit: 'TU' }, ...msgs, { commit: 'CQ' }]), 'TU EE\nCQ');
function CW_I(ch) { return ',./0123456789?ABCDEFGHIJKLMNOPQRSTUVWXYZ '.indexOf(ch); }
console.log('CW decoder: at a line break the pending text ends the old line, the new line starts after it');
