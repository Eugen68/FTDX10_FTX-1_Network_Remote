/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the Opus receive stream in a real Chromium. Opus packets (made here with WebCodecs'
// encoder, at the board's 16 kHz, mono, 20 ms) are served in the board's framing (main/opus_pack.h) with
// X-Codec: opus; the page asks for codec=opus, decodes them, and its decoders get 16 kHz audio with the tone.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let body = null, asked = '';
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm' && body) {
      asked = url.search;
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body,
        headers: { 'X-Sample-Rate': '16000', 'X-Channels': '1', 'X-Bytes-Per-Sample': '2', 'X-Codec': 'opus', 'X-Frame-Ms': '20' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.addInitScript(() => localStorage.setItem('ftx1.streamCodec', 'opus'));
  await page.goto('http://localhost/');

  // 3 s of a 700 Hz tone, encoded as the board does (16 kHz mono, 20 ms packets), framed as opus_pack.h
  const packed = await page.evaluate(async () => {
    const pk = [];
    const enc = new AudioEncoder({ output: (c) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); pk.push(d); }, error: (e) => { throw e; } });
    enc.configure({ codec: 'opus', sampleRate: 16000, numberOfChannels: 1, bitrate: 32000, opus: { frameDuration: 20000 } });
    const N = 48000, x = new Float32Array(N);
    for (let i = 0; i < N; i++) x[i] = 0.5 * Math.sin(2 * Math.PI * 700 * i / 16000);
    enc.encode(new AudioData({ format: 'f32-planar', sampleRate: 16000, numberOfFrames: N, numberOfChannels: 1, timestamp: 0, data: x }));
    await enc.flush();
    const out = [];
    for (const p of pk) out.push(p.length & 255, p.length >> 8, ...p);
    return out;
  });
  body = Buffer.from(packed);

  // The codec selector offers Opus here (Chromium decodes it) and keeps the saved choice
  await page.waitForFunction(() => !document.querySelector('#streamCodecSel option[value="opus"]').hidden);
  assert.equal(await page.evaluate(() => streamCodecSel.value), 'opus');

  // Collect what the decoders get
  await page.evaluate(() => {
    window.gotAudio = [];
    window.cwFeedAudio = (chans, rate) => { window.gotAudio.push({ rate, x: Array.from(chans[0]) }); };
  });
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.gotAudio.reduce((n, b) => n + b.x.length, 0) >= 40000, null, { timeout: 10000 });
  assert.match(asked, /codec=opus/);
  assert.match(await page.textContent('#scopeRateText'), /16\.0 kHz 1ch Opus/);
  const r = await page.evaluate(() => {
    const x = [].concat(...window.gotAudio.map((b) => b.x)).slice(1600, 40000);
    let s = 0, zc = 0;
    for (let i = 0; i < x.length; i++) { s += x[i] * x[i]; if (i && (x[i - 1] < 0) !== (x[i] < 0)) zc++; }
    return { rate: window.gotAudio[0].rate, rms: Math.sqrt(s / x.length), hz: zc / 2 / (x.length / 16000) };
  });
  assert.equal(r.rate, 16000);
  assert.ok(Math.abs(r.rms - 0.354) < 0.06, 'level of the tone: ' + r.rms);
  assert.ok(Math.abs(r.hz - 700) < 10, 'frequency of the tone: ' + r.hz);
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);

  // A browser without WebCodecs: Opus is not offered and a saved Opus choice becomes Compressed (ADPCM)
  const old = await browser.newPage();
  await old.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await old.addInitScript(() => { localStorage.setItem('ftx1.streamCodec', 'opus'); delete window.AudioDecoder; });
  await old.goto('http://localhost/');
  await old.waitForFunction(() => streamCodecSel.value === 'adpcm', null, { timeout: 5000 });
  assert.equal(await old.evaluate(() => document.querySelector('#streamCodecSel option[value="opus"]').hidden), true);
  await browser.close();
  console.log('Opus stream browser test passed: codec=opus asked, packets decoded to 16 kHz, tone ' + r.hz.toFixed(1) +
    ' Hz at ' + r.rms.toFixed(3) + ' rms');
})().catch((e) => { console.error(e); process.exit(1); });
