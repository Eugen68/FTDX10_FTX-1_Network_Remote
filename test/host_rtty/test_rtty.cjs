/* SPDX-License-Identifier: GPL-3.0-only */
// RTTY decoder (DeepRTTY): the parts that need no model - the worker source the page builds, the front end
// that moves the pair to 800 Hz, ITA2, the window step, the overlap merger, the mirror pad and A-TUNE.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const page = require('../page.cjs');
const script = (id) => {
  const a = page.indexOf('<script type="text/plain" id="' + id + '">');
  assert.ok(a >= 0, id);
  return page.slice(page.indexOf('>', a) + 1, page.indexOf('</script>', a));
};
const section = (from, to) => {
  const a = page.indexOf(from), b = page.indexOf(to, a);
  assert.ok(a >= 0 && b > a, 'section ' + from);
  return page.slice(a, b);
};
const same = (a, b, msg) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), msg);

// 1. The worker the page builds: the CW worker's constants and runtime, then the RTTY part
const ctxPage = vm.createContext({ document: { getElementById: (id) => ({ textContent: script(id) }) } });
vm.runInContext(section('function rttyWorkerSource() {', 'function rttyGetWorker()') + 'this.src = rttyWorkerSource();', ctxPage);
const src = ctxPage.src;
for (const name of ['CW_ASSETS', 'cwFetchAsset', 'cwLoadModel', 'cwRun', 'class RtFrontEnd', 'class RtMerger', 'self.onmessage'])
  assert.ok(src.includes(name), 'worker source has ' + name);
assert.ok(!src.includes('const cwChans'), 'no CW streaming state in the RTTY worker');
const posted = [];
const w = vm.createContext({ self: { postMessage: (m) => posted.push(m) }, setInterval: () => 0, setTimeout: () => 0,
                             crypto: {}, caches: undefined, fetch: () => { throw new Error('no network in tests'); }, URL, Blob: class {} });
vm.runInContext(src + '\nthis.api = { RtFrontEnd, rtIta2, rtIta2Gaps, rtHop, RtMerger, rtMirror, rtSpectrogram, CW_ASSETS, RT_RATE, RT_TOL, RT_EDGE, RT_WINDOW, RT_GAP };', w);
const api = w.api;
assert.match(api.CW_ASSETS.rtty.path, /^\/gh\/e04\/DeepRTTY@[0-9a-f]{40}\/model\.onnx$/);
assert.match(api.CW_ASSETS.rtty.sha, /^[0-9a-f]{64}$/);

// 2. Front end: a 2125 / 2295 Hz pair (centre 2210) comes out at 715 / 885 Hz; REV mirrors it
const tonePower = (x, hz, rate) => {
  let re = 0, im = 0;
  for (let i = 0; i < x.length; i++) { re += x[i] * Math.cos(2 * Math.PI * hz * i / rate); im += x[i] * Math.sin(2 * Math.PI * hz * i / rate); }
  return Math.hypot(re, im) / x.length;
};
const sine = (hz, n, rate = 9600) => Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin(2 * Math.PI * hz * i / rate));
for (const [inHz, nor, rev] of [[2125, 715, 885], [2295, 885, 715]]) {
  const fe = new api.RtFrontEnd(), feR = new api.RtFrontEnd();
  const y = fe.process(sine(inHz, 9600), 2210, false).slice(500), yr = feR.process(sine(inHz, 9600), 2210, true).slice(500);
  assert.equal(y.length, 3200 - 500, '9600 -> 3200');
  assert.ok(tonePower(y, nor, 3200) > 10 * tonePower(y, rev, 3200), `${inHz} Hz -> ${nor} Hz`);
  assert.ok(tonePower(yr, rev, 3200) > 10 * tonePower(yr, nor, 3200), `${inHz} Hz REV -> ${rev} Hz`);
}
// a tone 1500 Hz away from the pair is filtered out (the front end keeps about +-1000 Hz)
{
  const fe = new api.RtFrontEnd(), y = fe.process(sine(3710, 9600), 2210, false).slice(500);
  let p = 0; for (const v of y) p += v * v;
  assert.ok(Math.sqrt(p / y.length) < 0.02, 'out-of-band tone rejected');
}

// 3. ITA2 with LTRS / FIGS kept across calls, USOS, CR dropped
{
  const st = { figures: false, usos: true };
  assert.equal(api.rtIta2(st, [27, 23, 19]), '12');
  assert.equal(api.rtIta2(st, [1, 10]), '34');
  assert.equal(api.rtIta2(st, [4, 1]), ' E');
  assert.equal(api.rtIta2({ figures: false, usos: true }, [8, 2, 31, 14, 23]), '\nCQ');
}

// 3b. A pause of more than 2 s between printed characters starts the next text after a space
{
  const C = 7.5 / 45.45 * api.RT_RATE;   // one character
  const toks = (codes, from) => codes.map((code, i) => ({ code, sample: from + i * C }));
  const st = { figures: false, usos: true };
  // YO3YX, then RST after a 3 s pause: a space between them
  assert.equal(api.rtIta2Gaps(st, toks([21, 24, 27, 1, 31, 21, 29], 0), api.RT_GAP), 'YO3YX');
  assert.equal(api.rtIta2Gaps(st, toks([10, 5, 16], 6 * C + 3 * api.RT_RATE), api.RT_GAP), ' RST');
  // back to back (and a short pause): no space added
  const st2 = { figures: false, usos: true };
  assert.equal(api.rtIta2Gaps(st2, toks([14, 23], 0).concat(toks([14, 23], 1 * C + api.RT_RATE)), api.RT_GAP), 'CQCQ');
  // a pause after a space or before a new line adds nothing
  const st3 = { figures: false, usos: true };
  assert.equal(api.rtIta2Gaps(st3, toks([14, 23, 4], 0).concat(toks([2, 14], 3 * C + 5 * api.RT_RATE)), api.RT_GAP), 'CQ \nC');
  // LTRS / FIGS (idle) do not count as printed characters: the gap is measured between letters
  const st4 = { figures: false, usos: true };
  const idle = toks(Array(30).fill(31), 2 * C);   // 30 x LTRS, about 5 s
  assert.equal(api.rtIta2Gaps(st4, toks([14, 23], 0).concat(idle, toks([15], 32 * C)), api.RT_GAP), 'CQ K');
}

// 4. Window steps on the 48-sample output grid
// Turbo / Rapid / Normal as HopFor in the owner's C#; longer steps stop at the overlap limit (4.665 s)
same([0.5, 2, 4, 8].map(api.rtHop), [1584, 6384, 12816, 14928]);
for (const s of [0.5, 1, 2, 3, 4, 8, 12]) assert.equal(api.rtHop(s) % 48, 0);
assert.equal(api.RT_WINDOW, 6 * api.RT_RATE);
assert.match(api.CW_ASSETS.rtty.path, /@9cc243b730f96ac1804386e21b8fc96b869c4df9\//, 'the 12 Dec 2026 model');

// 5. Merger: a character seen by two windows comes out once
{
  const m = new api.RtMerger(api.RT_EDGE, api.RT_TOL), R = api.RT_RATE;
  assert.equal(m.push(0, api.RT_WINDOW, [{ sample: 4.5 * R, code: 1, score: 0.6 }]).length, 0);
  const out = m.push(3 * R, api.RT_WINDOW, [{ sample: 4.5 * R + 20, code: 1, score: 0.9 }, { sample: 7.5 * R, code: 3, score: 0.9 }]);
  same(out.map((t) => [t.code, t.score]), [[1, 0.9]]);
}

// 5b. Spectrogram: 25 bins of 12.5 Hz (650 - 950 Hz) from the 96 Hann samples; the same magnitudes as the
// full 256-point DFT of the zero-padded window (DeepRTTY's spectrogramData), up to the one noise scale
{
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 - 0.5; };
  const a = new Float32Array(api.RT_WINDOW);
  for (let i = 0; i < a.length; i++) a[i] = 0.3 * Math.sin(2 * Math.PI * (Math.floor(i / 70) % 2 ? 715 : 885) * i / 3200) + rnd();
  const sp = api.rtSpectrogram(a), F = 256, H = 24, pad = 128;
  const p = new Float32Array(a.length + 2 * pad); p.set(a, pad);
  for (let i = 0; i < pad; i++) { p[i] = a[pad - i]; p[pad + a.length + i] = a[a.length - 2 - i]; }
  const frames = 1 + Math.floor((p.length - F) / H);
  same(sp.dims, [1, 1, frames, 25]);
  const w = new Float64Array(F);
  for (let i = 0; i < 96; i++) w[80 + i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / 96);
  let lo = Infinity, hi = 0;
  for (const t of [0, 7, 400, frames - 1]) for (let b = 0; b < 25; b++) {
    let re = 0, im = 0;
    for (let n = 0; n < F; n++) { const v = p[t * H + n] * w[n], ang = -2 * Math.PI * (52 + b) * n / F; re += v * Math.cos(ang); im += v * Math.sin(ang); }
    const r = Math.expm1(sp.data[t * 25 + b]) / Math.hypot(re, im);
    lo = Math.min(lo, r); hi = Math.max(hi, r);
  }
  assert.ok(hi / lo < 1 + 1e-4, 'spectrogram matches the full DFT (' + lo + ' .. ' + hi + ')');
}

// 6. Mirror pad
same(Array.from(api.rtMirror(Float32Array.from([1, 2, 3]), 8)), [1, 2, 3, 3, 2, 1, 1, 2]);

// 7. A-TUNE (page): the pair in a spectrum with two tones 170 Hz apart, and none on noise alone
const pctx = vm.createContext({});
vm.runInContext('const RTTY_SHIFT = 170;' + section('function rttyFindPairs(', '// This receiver\'s current spectrum') + 'this.find = rttyFindPairs;', pctx);
{
  const binHz = 48000 / 4096, mag = new Array(2048).fill(0).map((_, i) => 0.001 * (1 + 0.3 * Math.sin(i * 7.3)));
  const put = (hz, a) => { const b = hz / binHz, i = Math.floor(b); mag[i] += a * (1 - (b - i)); mag[i + 1] += a * (b - i); };
  put(2125, 0.2); put(2295, 0.15); put(1000, 0.3);   // a pair and a lone carrier
  const pairs = pctx.find(mag, binHz);
  assert.ok(pairs.length >= 1 && Math.abs(pairs[0].low - 2125) < 6, 'A-TUNE finds 2125 / 2295 (' + (pairs[0] && pairs[0].low) + ')');
  assert.equal(pctx.find(new Array(2048).fill(0).map((_, i) => 0.001 * (1 + 0.3 * Math.sin(i * 7.3))), binHz).length, 0, 'no pair on noise');
  // keying sidebands +-20 Hz around each tone (16 kHz stream, 3.9 Hz bins) do not make extra pairs
  const b16 = 16000 / 4096, m16 = new Array(2048).fill(0).map((_, i) => 0.001 * (1 + 0.3 * Math.sin(i * 7.3)));
  const put16 = (hz, a) => { const b = hz / b16, i = Math.floor(b); m16[i] += a * (1 - (b - i)); m16[i + 1] += a * (b - i); };
  [2125, 2295].forEach((hz) => { put16(hz, 0.2); put16(hz - 20, 0.08); put16(hz + 20, 0.08); });
  const p16 = pctx.find(m16, b16, 500, 3000, 170, 16);
  assert.equal(p16.length, 1, 'one pair, not the sidebands (' + p16.map((p) => Math.round(p.low)).join(' ') + ')');
  assert.ok(Math.abs(p16[0].low - 2125) < 3);
  // A narrow RTTY filter (2040-2430 Hz): outside it the band is silent. Noise alone in the filter is no pair
  // (the owner's recording, first 27 s); a station in it is found
  let seed = 3;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const narrow = () => new Array(2048).fill(0).map((_, i) => { const f = i * b16; return f > 2040 && f < 2430 ? 0.05 * (0.7 + 0.6 * rnd()) : 0.00005; });
  assert.equal(pctx.find(narrow(), b16, 500, 3000, 170, 16, 25, 2.5).length, 0, 'filtered noise is not a pair');
  const withStation = narrow();
  [2166, 2336].forEach((hz) => { const i = Math.round(hz / b16); withStation[i] += 0.6; withStation[i - 1] += 0.3; withStation[i + 1] += 0.3; });
  const ps = pctx.find(withStation, b16, 500, 3000, 170, 16, 25, 2.5);
  assert.ok(ps.length === 1 && Math.abs(ps[0].low - 2166) < 3, 'station in the filter (' + ps.map((p) => Math.round(p.low)).join(' ') + ')');
}

// 8. Audio tone -> RF for the FTDX10's ACC scope (the radio shows the Mark frequency in RTTY)
const rctx = vm.createContext({});
vm.runInContext(section('function rttyAudioToRf(', 'function rttyWorkerSource()') + 'this.f = rttyAudioToRf;', rctx);
assert.equal(rctx.f('RTTY-LSB', 2125, 14080000, 2125), 14080000, 'RTTY-L: the Mark tone is the VFO');
assert.equal(rctx.f('RTTY-LSB', 2295, 14080000, 2125), 14079830, 'RTTY-L: Space 170 Hz below in RF');
assert.equal(rctx.f('RTTY-USB', 2295, 14080000, 2125), 14080170, 'RTTY-U: Space above');
assert.equal(rctx.f('USB', 1500, 14074000, 2125), 14075500);
assert.equal(rctx.f('LSB', 1500, 7074000, 2125), 7072500);
assert.equal(rctx.f('FM', 1500, 145000000, 2125), null);

// 9. A-TUNE takes the pair nearest to where the decoder listens
{
  const c9 = vm.createContext({});
  vm.runInContext(section('const RTTY_ON_PAIR_HZ', 'async function rttyAtune(') + 'this.f = rttyNearestPair; this.next = rttyNextPair;', c9);
  const pairs = [{ low: 2125, snr: 30 }, { low: 1500, snr: 10 }, { low: 2600, snr: 20 }];
  assert.equal(c9.f(pairs, 1450).low, 1500, 'nearest, not strongest');
  assert.equal(c9.f(pairs, 2500).low, 2600);
  // already on a pair (within 15 Hz): the next one up, then back to the lowest
  assert.equal(c9.next(pairs, 1450).low, 1500, 'off a pair: the nearest');
  assert.equal(c9.next(pairs, 1505).low, 2125, 'on 1500: the next up');
  assert.equal(c9.next(pairs, 2125).low, 2600, 'on 2125: the next up');
  assert.equal(c9.next(pairs, 2598).low, 1500, 'on the highest: back to the lowest');
  assert.equal(c9.next([{ low: 2125, score: 1 }], 2125).low, 2125, 'one pair: stays');
}

// 10. A-TUNE on the ACC scope: a pair in the RF spectrum, the radio tuned so its Mark lands on the decoder's Mark
{
  const c10 = vm.createContext({ ACC_POINTS: 850, RTTY_SHIFT: 170 });
  vm.runInContext(section('function rttyAudioToRf(', 'function rttyWorkerSource()') + section('function rttyFindPairs(', "// This receiver's current spectrum") +
                  section('const RTTY_ON_PAIR_HZ', 'async function rttyAtuneAcc()').replace('const ACC_STEP_DB', 'var ACC_STEP_DB') + 'this.pick = rttyAccPick;', c10);
  // 10 kHz span around 5.3655 MHz, VFO 5.365500; a station with tones at 5.364830 / 5.365000 (as in the owner's
  // screenshot, 500 Hz below the VFO); levels in ACC steps: noise ~60, the station ~95
  const row = { center: 5365500, span: 10000, vfo: 5365500 };
  const f0 = row.center - 425 * row.span / 791, step = (row.span * 849 / 791) / 849;
  let sd = 9; const rnd = () => { sd = (sd * 1103515245 + 12345) >>> 0; return sd / 4294967296; };
  const lv = Array.from({ length: 850 }, () => 60 + 4 * rnd());
  [5364830, 5365000].forEach((hz) => { const i = Math.round((hz - f0) / step); lv[i] = 95; lv[i - 1] = 85; lv[i + 1] = 85; });
  const pRttyL = c10.pick(lv, row, 'RTTY-LSB', 2125, 2125);
  assert.ok(Math.abs(pRttyL.vfo - 5365000) <= 13, 'RTTY-L: VFO on the upper (Mark) tone (' + pRttyL.vfo + ')');
  const pRttyU = c10.pick(lv, row, 'RTTY-USB', 2125, 2125);
  assert.ok(Math.abs(pRttyU.vfo - 5364830) <= 13, 'RTTY-U: VFO on the lower tone (' + pRttyU.vfo + ')');
  assert.equal(c10.pick(lv, row, 'FM', 2125, 2125), null, 'no QSY outside a mode with a known audio <-> RF map');
}

console.log('RTTY decoder: worker source, front end (NOR / REV), ITA2, steps, merger, mirror, A-TUNE (nearest pair, audio and ACC), ACC RF mapping');
