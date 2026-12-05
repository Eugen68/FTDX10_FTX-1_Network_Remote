/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the receive audio plays through the playout engine (the rx-player AudioWorklet) in a
// real Chromium: the module loads from the page, a burst far above the target is cut back to it, and the audio
// statistics name the engine.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const RATE = 16000;
function pcm(secs) {
  const n = Math.round(secs * RATE), b = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(8000 * Math.sin(2 * Math.PI * 700 * i / RATE));
    b.writeInt16LE(v, i * 4);
    b.writeInt16LE(v, i * 4 + 2);
  }
  return b;
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let streams = 0;
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      streams++;
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcm(4),
        headers: { 'X-Sample-Rate': String(RATE), 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.addInitScript(() => localStorage.setItem('ftx1.latency', 'normal'));
  await page.goto('http://localhost/');
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.audioDiag && window.audioDiag.chunks > 0, null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => window.audioDiag.engine), 'worklet', 'the playout engine runs');
  // 4 s arrive at once: cut back to the 0.5 s target, then played from the engine's ring
  await page.waitForFunction(() => typeof playLead === 'number' && playLead > 0, null, { timeout: 5000 });
  const d = await page.evaluate(() => ({ dropped: audioDiag.dropped, lead: playLead, target: audioDiag.target }));
  assert.ok(d.dropped >= 1, 'the burst was cut: ' + JSON.stringify(d));
  assert.ok(d.lead < d.target + 0.2, 'queued audio near the target: ' + JSON.stringify(d));
  // The stream ends: the page reconnects with a new engine node (the old one stopped)
  for (let i = 0; i < 100 && streams < 2; i++) await page.waitForTimeout(100);
  assert.ok(streams >= 2, 'reconnected after the stream ended');
  await page.waitForFunction(() => audioDiag.engine === 'worklet' && audioDiag.chunks > 0, null, { timeout: 5000 });
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="audio"]');
  await page.waitForFunction(() => [...document.querySelectorAll('#audioDiagList dt')].some((dt) => dt.textContent === 'Playout'),
    null, { timeout: 5000 });
  const playout = await page.evaluate(() => [...document.querySelectorAll('#audioDiagList dt')]
    .find((dt) => dt.textContent === 'Playout').nextElementSibling.textContent);
  assert.equal(playout, 'engine: splices, no pitch change');
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Playout engine in Chromium: worklet loaded, burst cut to the target, statistics name the engine');
})().catch((e) => { console.error(e); process.exit(1); });
