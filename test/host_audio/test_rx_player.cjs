/* SPDX-License-Identifier: GPL-3.0-only */
// The receive playout engine (workers/rx_player_worklet.js) run in node with a stub AudioWorklet scope:
// steady feed, a stall (underrun and restart), a burst caught up by splices, a big burst cut, and sound card
// clocks that run slow or fast, all without clicks on a sine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../../main/web/workers/rx_player_worklet.js'), 'utf8');
const RATE = 48000, Q = 128, F = 440, AMP = 0.5;

function makePlayer(params) {
  let Proc = null;
  const msgs = [];
  class AudioWorkletProcessor {
    constructor() { this.port = { postMessage: (m) => msgs.push(m), onmessage: null }; }
  }
  const scope = vm.createContext({ sampleRate: RATE, AudioWorkletProcessor, registerProcessor: (n, c) => { Proc = c; } });
  vm.runInContext(src, scope);
  assert.ok(Proc, 'registerProcessor called');
  const p = new Proc({ processorOptions: { ch: 2 } });
  const out = [];          // left channel, every frame played
  let srcIndex = 0;        // next source frame (a continuous sine)
  const counts = () => {
    const c = { underrun: 0, drop: 0, catchup: 0, stretch: 0 };
    for (const m of msgs) if (m.type in c) c[m.type]++;
    return c;
  };
  return {
    msgs, out, counts, proc: p,
    push(n) {
      const l = new Float32Array(n), r = new Float32Array(n);
      for (let i = 0; i < n; i++, srcIndex++) l[i] = r[i] = AMP * Math.sin(2 * Math.PI * F * srcIndex / RATE);
      p.port.onmessage({ data: { type: 'push', ch: [l, r], params } });
    },
    quantum() {
      const o = [new Float32Array(Q), new Float32Array(Q)];
      assert.equal(p.process([], [o]), true);
      assert.deepEqual(Array.from(o[0]), Array.from(o[1]), 'both channels the same');
      for (const v of o[0]) out.push(v);
    },
    fill: () => p.fill / RATE,
  };
}

// Feeds `secs` of audio in `block` frame blocks at `srcPpm` against the sound card clock; `gap(t)` stalls the feed
function run(pl, secs, { block = 960, srcPpm = 0, gap = () => false } = {}) {
  const srcRate = RATE * (1 + srcPpm * 1e-6);
  let due = 0;
  const quanta = Math.round(secs * RATE / Q);
  for (let q = 0; q < quanta; q++) {
    const t = q * Q / RATE;
    due += Q * srcRate / RATE;
    if (!gap(t)) while (due >= block) { pl.push(block); due -= block; }
    pl.quantum();
  }
}

// Largest step between adjacent output samples, from `from` (a frame index). A 440 Hz sine of 0.5 moves at
// most 0.029 per sample; a click is a jump far above that.
function maxStep(out, from = 0) {
  let m = 0;
  for (let i = Math.max(1, from); i < out.length; i++) m = Math.max(m, Math.abs(out[i] - out[i - 1]));
  return m;
}
const SMOOTH = 0.045;
const base = { target: 0.2, drop: 0.35, enter: 0.15, exit: 0.02, step: 0.15, max: 2 };

{ // Steady: starts after the target, plays every frame once, no events
  const pl = makePlayer({ ...base });
  run(pl, 10);
  assert.deepEqual(pl.counts(), { underrun: 0, drop: 0, catchup: 0, stretch: 0 });
  const first = pl.out.findIndex((v) => v !== 0);
  assert.ok(Math.abs(first / RATE - 0.2) < 0.03, 'silence until the target: ' + first / RATE);
  assert.ok(maxStep(pl.out) < SMOOTH, 'steady: no clicks ' + maxStep(pl.out));
  // The played audio is the sine, sample for sample (after the 5 ms fade in)
  const fadeEnd = first + 0.005 * RATE + 1;
  for (let i = fadeEnd; i < pl.out.length; i += 997) {
    const k = i - (first - 1);   // the sine starts at 0: the first non-zero frame is its second
    assert.ok(Math.abs(pl.out[i] - AMP * Math.sin(2 * Math.PI * F * k / RATE)) < 1e-6, 'sample ' + i);
  }
  assert.ok(Math.abs(pl.fill() - 0.2) < 0.03, 'level at the target: ' + pl.fill());
  console.log('Playout engine: steady feed plays the stream unchanged at the target delay');
}

{ // A 0.5 s stall: one underrun (faded out), the target grows by a step, play restarts (faded in)
  const params = { ...base };
  const pl = makePlayer(params);
  run(pl, 3);
  run(pl, 0.5, { gap: () => true });
  assert.equal(pl.counts().underrun, 1, 'one underrun');
  assert.ok(Math.abs(pl.proc.p.target - 0.35) < 1e-9, 'target grown by a step');
  params.target = 0.35;   // the page does the same on the underrun message
  run(pl, 5);
  assert.equal(pl.counts().underrun, 1, 'no more underruns');
  assert.ok(maxStep(pl.out) < SMOOTH, 'stall: no clicks ' + maxStep(pl.out));
  assert.ok(Math.abs(pl.fill() - 0.35) < 0.03, 'restarted at the new target: ' + pl.fill());
  console.log('Playout engine: a stall fades out, grows the target and restarts');
}

{ // A 0.3 s burst: caught up by splices (no cut), back near the target within a few seconds, no clicks
  const pl = makePlayer({ ...base });
  run(pl, 3);
  pl.push(0.3 * RATE);
  run(pl, 6);
  const c = pl.counts();
  assert.equal(c.drop, 0, 'no cut');
  assert.equal(c.catchup, 1, 'one catch up');
  assert.ok(pl.fill() < 0.2 + 0.05, 'back near the target: ' + pl.fill());
  assert.ok(maxStep(pl.out) < SMOOTH, 'catch up: no clicks ' + maxStep(pl.out));
  console.log('Playout engine: a burst is caught up by pitch-preserving splices without clicks');
}

{ // A 1.5 s burst: cut back to the target at once, crossfaded
  const pl = makePlayer({ ...base });
  run(pl, 3);
  pl.push(1.5 * RATE);
  run(pl, 0.1);
  assert.equal(pl.counts().drop, 1, 'one cut');
  assert.ok(pl.fill() < 0.2 + 0.05, 'cut to the target: ' + pl.fill());
  run(pl, 2);
  assert.ok(maxStep(pl.out) < 2 * SMOOTH, 'cut: crossfaded ' + maxStep(pl.out));
  console.log('Playout engine: a long burst is cut to the target with a crossfade');
}

{ // A burst while waiting to start (or after an underrun): play starts from its newest part, at the target
  const pl = makePlayer({ ...base });
  pl.push(3 * RATE);
  run(pl, 0.1, { gap: () => true });
  assert.equal(pl.counts().drop, 1, 'cut before the start');
  assert.ok(Math.abs(pl.fill() - 0.1) < 0.01, 'started at the target: ' + pl.fill());
  console.log('Playout engine: a burst before the start is cut to the target');
}

{ // Sound card clock 0.3 % faster than the stream, 4 minutes: slowed by repeats, never runs dry
  const pl = makePlayer({ ...base, target: 0.5, enter: 0.2 });
  run(pl, 240, { srcPpm: -3000 });
  const c = pl.counts();
  assert.equal(c.underrun, 0, 'no underrun with a fast sound card');
  assert.ok(c.stretch >= 1, 'slowed down');
  assert.ok(pl.fill() > 0.2, 'level held: ' + pl.fill());
  assert.ok(maxStep(pl.out) < SMOOTH, 'repeats: no clicks ' + maxStep(pl.out));
  console.log('Playout engine: a fast sound card clock is absorbed by repeats (' + c.stretch + ')');
}

{ // Sound card clock 0.3 % slower than the stream, 4 minutes: the level stays bounded, nothing cut
  const pl = makePlayer({ ...base });
  run(pl, 240, { srcPpm: 3000 });
  const c = pl.counts();
  assert.equal(c.drop, 0, 'no cut with a slow sound card');
  assert.equal(c.underrun, 0, 'no underrun');
  assert.ok(pl.fill() < 0.2 + 0.2, 'level bounded: ' + pl.fill());
  assert.ok(maxStep(pl.out) < SMOOTH, 'skips: no clicks ' + maxStep(pl.out));
  console.log('Playout engine: a slow sound card clock is absorbed by skips (' + c.catchup + ' catch ups)');
}

{ // Mono stream on the two outputs; stop ends the processor
  let Proc = null;
  class AudioWorkletProcessor { constructor() { this.port = { postMessage() {}, onmessage: null }; } }
  vm.runInContext(src, vm.createContext({ sampleRate: RATE, AudioWorkletProcessor, registerProcessor: (n, c) => { Proc = c; } }));
  const p = new Proc({ processorOptions: { ch: 1 } });
  p.port.onmessage({ data: { type: 'push', ch: [new Float32Array(0.4 * RATE).fill(0.25)], params: { ...base } } });
  const o = [new Float32Array(Q)];
  for (let i = 0; i < 20; i++) p.process([], [o]);
  assert.equal(o[0][Q - 1], 0.25, 'mono played');
  p.port.onmessage({ data: { type: 'stop' } });
  assert.equal(p.process([], [o]), false, 'stopped');
  console.log('Playout engine: mono, and stop');
}
