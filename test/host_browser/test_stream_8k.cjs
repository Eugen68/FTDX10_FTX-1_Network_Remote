/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the 8 kHz stream rate. The page asks for rate=8000, plays at 8 kHz, its decoders get the
// tone at 8 kHz (the FT8 feed brings it to 6400 Hz), and the scope's wider spans show only what the stream carries.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const RATE = 8000;
function pcm(secs) {
  const n = Math.round(secs * RATE), b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 700 * i / RATE)), i * 2);
  return b;
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let asked = '';
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      asked = url.search;
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcm(6),
        headers: { 'X-Sample-Rate': String(RATE), 'X-Channels': '1', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.addInitScript(() => { localStorage.setItem('ftx1.streamRate', '8000'); localStorage.setItem('ftx1.streamCodec', 'pcm'); });
  await page.goto('http://localhost/');
  assert.equal(await page.evaluate(() => streamRateSel.value), '8000', 'the 8 kHz choice is offered and kept');

  await page.evaluate(() => {
    window.got = [];
    window.cwFeedAudio = (chans, rate) => { window.got.push({ rate, x: Array.from(chans[0]) }); };
  });
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.got.reduce((n, b) => n + b.x.length, 0) >= 16000, null, { timeout: 10000 });
  assert.match(asked, /rate=8000/);
  const r = await page.evaluate(() => {
    const x = [].concat(...window.got.map((b) => b.x)).slice(800, 16000);
    let zc = 0;
    for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) zc++;
    return { rate: window.got[0].rate, ctxRate: ctx.sampleRate, hz: zc / 2 / (x.length / 8000), label: scopeRateText.textContent };
  });
  assert.equal(r.rate, 8000);
  assert.equal(r.ctxRate, 8000, 'the AudioContext runs at the stream rate');
  assert.ok(Math.abs(r.hz - 700) < 5, 'tone: ' + r.hz);
  assert.match(r.label, /^8\.0 kHz 1ch/);

  // The FT8 feed at 8 kHz gives its 6400 samples a second
  const ft8 = await page.evaluate(() => {
    const f = { enabled: true, resampleSum: 0, resampleCount: 0, resampleAcc: 0, ring: new Float32Array(FT8_SLOT_SAMPLES), ringIdx: 0 };
    const x = new Float32Array(8000);
    for (let i = 0; i < x.length; i++) x[i] = Math.sin(2 * Math.PI * 700 * i / 8000);
    ft8FeedAudio(f, x, 8000);
    return { n: f.ringIdx };
  });
  assert.ok(Math.abs(ft8.n - 6400) <= 1, 'FT8 feed: ' + ft8.n + ' samples for 1 s');

  // The scope at a 6 kHz span draws the 4 kHz the stream has, without errors
  await page.evaluate(() => { scopes.forEach((s) => s && s.setSpan && s.setSpan(6000)); });
  await page.waitForTimeout(500);
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('8 kHz stream browser test passed: rate=8000 asked, 8 kHz context, tone ' + r.hz.toFixed(1) + ' Hz, FT8 feed 6400/s');
})().catch((e) => { console.error(e); process.exit(1); });
