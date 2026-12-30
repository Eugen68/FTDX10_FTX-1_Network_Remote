/* SPDX-License-Identifier: GPL-3.0-only */
// CW decoder, Stream = Stitch: CwStitcher (the worker's port of PosteriorStitcher from e04/deepcw-engine's
// examples/python/decode_morse.py) gives the same confirmed text, step by step, as the Python reference on the
// same synthetic model outputs. The expected results below were made by running the reference on exactly these
// inputs (a timeline of characters, word gaps and an over end, with seeded noise and noisier window edges).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../../main/web/workers/cw_worker.js'), 'utf8');
const ctx = vm.createContext({ self: { postMessage: () => {} }, setInterval: () => 0, setTimeout: () => 0, console });
vm.runInContext(src + '\nthis.api = { CwStitcher, cwLaneText, CW_VOCAB, CW_OUT_HOP, CW_RATE, CW_ST_MAX };', ctx);
const { CwStitcher, cwLaneText, CW_VOCAB, CW_OUT_HOP, CW_RATE, CW_ST_MAX } = ctx.api;

// The reference's results: [text, seed, [per step: [committed text, space before] or null, ..., final pending]]
const EXPECTED = [["CQ CQ DE YO9VA K", 1, [null, ["0PSWC", true], ["Q", false], null, ["CQ", true], null, ["D", true], ["E", false], null, ["YO9", true], ["VA RKUPX", false], ["", false]]], ["5NN TU|GE OM UR RST 599", 7, [null, ["5K5", true], ["NN", false], null, ["TU", true], null, null, null, null, ["GE", true], null, null, ["OM", true], null, ["UR", true], null, null, ["RST", true], ["59G79K", true], ["", false]]], ["TEST DE F6BII F6BII|QRZ", 42, [null, ["8?DT", true], ["EST", false], null, ["D", true], ["E", false], null, ["F6B", true], ["II", false], null, ["F6", true], ["BII", false], null, null, ["QR9ZS", true], ["", false]]]];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t = (t ^ ((t + (Math.imul(t ^ (t >>> 7), t | 61) >>> 0)) >>> 0)) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Each character 4 frames on and 4 off, a word gap 70 blank frames (the word boundary is 67), '|' 150 (an over end)
function timeline(text) {
  const tl = Array(20).fill(41);
  for (const ch of text) {
    if (ch === ' ') tl.push(...Array(70).fill(41));
    else if (ch === '|') tl.push(...Array(150).fill(41));
    else tl.push(...Array(4).fill(CW_VOCAB.indexOf(ch)), ...Array(4).fill(41));
  }
  return tl;
}

function run(text, seed) {
  const tl = timeline(text), total = tl.length, st = new CwStitcher(42), r = mulberry32(seed), out = [];
  const audioLen = total * CW_OUT_HOP;
  for (let end = 2 * CW_RATE; ; end += CW_RATE) {
    let final = end >= audioLen, e = Math.min(end, audioLen);
    const start = final ? st.contextStart : st.windowStart(e);
    if (final) { e = Math.min(audioLen, start * CW_OUT_HOP + CW_ST_MAX); final = e >= audioLen; }
    const T = Math.ceil((e - start * CW_OUT_HOP) / CW_OUT_HOP), logits = new Float32Array(T * 42);
    for (let f = 0; f < T; f++) {
      const gf = start + f, amp = Math.min(f, T - 1 - f) > 10 ? 6 : 2;
      for (let k = 0; k < 42; k++) logits[f * 42 + k] = (r() - 0.5) * 3;
      logits[f * 42 + (gf < total ? tl[gf] : 41)] += amp;
    }
    st.addWindow(start, logits, T, final);
    const res = st.take(final);
    const lane = cwLaneText(res.spans, res.startsWord);
    out.push(res.spans.some((s) => s.ch !== ' ') ? [lane.text, lane.lead] : null);
    if (final) { out.push([res.pending.text, res.pending.lead]); return out; }
  }
}

for (const [text, seed, expected] of EXPECTED) {
  assert.deepEqual(JSON.parse(JSON.stringify(run(text, seed))), expected, text);
}
// The word spaces come from the blank runs alone (the synthetic model never outputs a space)
const shown = (o) => o.filter(Boolean).map(([t, lead]) => (lead ? ' ' : '') + t).join('');
assert.ok(shown(EXPECTED[0][2]).includes('CQ CQ DE YO9VA'), shown(EXPECTED[0][2]));
console.log('CW decoder, Stitch: CwStitcher confirms the same text as the deepcw-engine reference, step by step');

// The worker's Stitch stream on a receiver: the model is replaced by the same synthetic timeline (no noise), the
// audio samples carry their own absolute sample number so the fake model knows where each window starts.
{
  const sent = [];
  const w = vm.createContext({ self: { postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))) },
    setInterval: () => 0, setTimeout: () => 0, console });
  vm.runInContext(src + '\nthis.api = { cwChans, cwProcessStitch };', w);
  const tl = timeline('CQ CQ DE YO9VA K|5NN TU');
  vm.runInContext('cwLoadModel = () => {}; cwNarrowInput = (audio) => ({ data: audio, dims: [audio.length] });', w);
  w.fakeRun = (input) => {
    const from = Math.round(input.data[0]), T = Math.floor(input.data.length / CW_OUT_HOP), data = new Float32Array(T * 42);
    for (let f = 0; f < T; f++) {
      const gf = Math.round((from + f * CW_OUT_HOP) / CW_OUT_HOP);
      data[f * 42 + (gf < tl.length ? tl[gf] : 41)] = 8;
    }
    return { data, dims: [1, T, 42] };
  };
  vm.runInContext('cwRun = async (model, input) => fakeRun(input);', w);
  const post = (m) => w.self.onmessage({ data: m });
  post({ type: 'config', model: 'narrow', auto: false, pitch: 700, stream: 'stitch', enabled: [true, false] });
  const c = w.api.cwChans[0];
  let done = '', grey = '';
  const show = () => {
    for (const m of sent.splice(0)) {
      if (m.type !== 'text') continue;
      if (m.brk && done && !done.endsWith('\n')) done = done.trimEnd() + '\n';
      if (m.commit) done += (done && !/\s$/.test(done) && !m.join ? ' ' : '') + m.commit;
      grey = m.pending ? (done && !/\s$/.test(done) && !m.pjoin ? ' ' : '') + m.pending : '';
    }
  };
  (async () => {
    const half = CW_RATE / 2, totalSamples = (tl.length + 200) * CW_OUT_HOP;
    for (let at = 0; at < totalSamples; at += half) {
      post({ type: 'audio', ch: 0, samples: Float32Array.from({ length: half }, (_, i) => at + i) });
      while (c.base + c.len >= c.stNext) await w.api.cwProcessStitch(c);
      show();
      assert.ok(c.len <= 17 * CW_RATE, 'the audio kept stays bounded: ' + c.len / CW_RATE + ' s');
      if (done.startsWith('CQ CQ DE YO9VA') && !done.includes('\n')) {
        assert.ok(!/^ /.test(grey) || !done.endsWith(' '), 'no double space before the grey text');
      }
    }
    assert.equal(done, 'CQ CQ DE YO9VA K\n5NN TU\n', 'each over on its line, the last one ended after the quiet');
    assert.equal(grey, '');
    console.log('CW decoder, Stitch: the worker confirms words across steps, a new line after an over, no grey text left');
  })().catch((e) => { console.error(e); process.exit(1); });
}
