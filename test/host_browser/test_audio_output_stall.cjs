/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the device's audio output stands still (its AudioContext clock does not move) while the
// stream goes on, as on a Windows PC (2026-12-27). The page counts it, opens a new context and the stream reconnects
// into it, without waiting for a network stall; Settings → Audio shows it.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const http = require('node:http');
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
  // A real stream, as the board sends it: 100 ms of audio every 100 ms
  let starts = 0;
  const timers = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (url.pathname === '/stream.pcm') {
      starts++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Sample-Rate': String(RATE),
        'X-Channels': '2', 'X-Bytes-Per-Sample': '2' });
      res.write(pcm(0.3));
      const t = setInterval(() => res.write(pcm(0.1)), 100);
      timers.add(t);
      req.on('close', () => { clearInterval(t); timers.delete(t); });
      return;
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      res.writeHead(404); return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await page.goto('http://localhost:' + server.address().port + '/');
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.audioDiag && audioDiag.chunks > 0 && ctx && ctx.state === 'running', null,
    { timeout: 5000 });
  // The output stands still: its clock no longer moves
  await page.evaluate(() => {
    window.frozenCtx = ctx;
    const t = ctx.currentTime;
    Object.defineProperty(ctx, 'currentTime', { get: () => t, configurable: true });
  });
  await page.waitForFunction(() => rxOutStalls.renewed === 1, null, { timeout: 4000 });
  await page.waitForFunction(() => ctx && ctx !== window.frozenCtx && window.frozenCtx.state === 'closed', null,
    { timeout: 3000 });
  assert.equal(starts, 2, 'the stream reconnected into the new context');
  const stalls = await page.evaluate(() => ({ ...rxOutStalls, netStalls: rxReconnects.stalls }));
  assert.equal(stalls.count, 1);
  assert.equal(stalls.netStalls, 0, 'not taken for a network stall');
  assert.ok(stalls.longestMs >= 2000 && stalls.longestMs < 4000, 'longest ' + stalls.longestMs);
  // The new context runs: nothing more is counted
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => rxOutStalls.count), 1);
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="audio"]');
  await page.waitForFunction(() => [...document.querySelectorAll('#audioDiagList dt')]
    .some((dt) => dt.textContent === 'Audio output stalls'), null, { timeout: 5000 });
  const row = await page.evaluate(() => [...document.querySelectorAll('#audioDiagList dt')]
    .find((dt) => dt.textContent === 'Audio output stalls').nextElementSibling.textContent);
  assert.match(row, /^1 \(this device's output stood still\), longest [23]\.\d s, reopened 1×$/);
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);
  await browser.close();
  for (const t of timers) clearInterval(t);
  server.close();
  console.log('Audio output stall browser test passed: a still output clock is reopened and counted');
})().catch((e) => { console.error(e); process.exit(1); });
