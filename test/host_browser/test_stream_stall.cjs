/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: an audio stream that hangs (no response or no data, as after a phone changed its mobile
// or VPN address) is aborted after STREAM_STALL_MS and the page reconnects; Settings → Audio counts it.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const RATE = 16000;
function pcm(secs) {
  const n = Math.round(secs * RATE), b = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) b.writeInt32LE(0, i * 4);
  return b;
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const starts = [];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      starts.push(Date.now());
      if (starts.length === 1) return;   // the first request never answers
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcm(30),
        headers: { 'X-Sample-Rate': String(RATE), 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnPlay');
  for (let i = 0; i < 100 && starts.length < 2; i++) await page.waitForTimeout(100);
  assert.equal(starts.length, 2, 'reconnected after the hung request');
  const gap = starts[1] - starts[0];
  assert.ok(gap > 3500 && gap < 6500, 'after about 4 s + 0.5 s: ' + gap + ' ms');
  await page.waitForFunction(() => window.audioDiag && audioDiag.chunks > 0, null, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => ({ ...rxReconnects })), { count: 1, stalls: 1 });
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="audio"]');
  await page.waitForFunction(() => [...document.querySelectorAll('#audioDiagList dt')].some((dt) => dt.textContent === 'Reconnects'),
    null, { timeout: 5000 });
  const row = await page.evaluate(() => [...document.querySelectorAll('#audioDiagList dt')]
    .find((dt) => dt.textContent === 'Reconnects').nextElementSibling.textContent);
  assert.equal(row, '1, 1 after 4 s without audio');
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Stream stall browser test passed: a hung stream is reconnected after 4 s and counted');
})().catch((e) => { console.error(e); process.exit(1); });
