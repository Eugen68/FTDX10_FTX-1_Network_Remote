/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the page stands still (as when Chrome freezes a minimized window it takes for inactive,
// seen on a Windows PC, 2026-12-27; simulated by a busy main thread). The page counts it apart, does not take it for a network stall, and the stream
// goes on; Settings → Audio shows it.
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
  // The page stands still for 4.5 s (longer than STREAM_STALL_MS), as when the browser freezes it: its main thread
  // runs nothing, the worker's ticks wait, the stream's data waits in TCP
  await page.evaluate(() => { const t = performance.now(); while (performance.now() - t < 4500); });
  await page.waitForFunction(() => rxFreezes.count === 1, null, { timeout: 3000 });
  await page.waitForTimeout(2000);
  const r = await page.evaluate(() => ({ f: { ...rxFreezes }, rec: { ...rxReconnects } }));
  assert.equal(r.f.count, 1, 'one freeze');
  assert.ok(r.f.longestMs >= 4000 && r.f.longestMs < 6000, 'longest ' + r.f.longestMs);
  assert.equal(r.rec.stalls, 0, 'not taken for a network stall');
  assert.equal(starts, 1, 'the same stream goes on');
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="audio"]');
  await page.waitForFunction(() => [...document.querySelectorAll('#audioDiagList dt')]
    .some((dt) => dt.textContent === 'Page frozen by the browser'), null, { timeout: 5000 });
  const row = await page.evaluate(() => [...document.querySelectorAll('#audioDiagList dt')]
    .find((dt) => dt.textContent === 'Page frozen by the browser').nextElementSibling.textContent);
  assert.match(row, /^1, longest [45]\.\d s \(Chrome: Settings → Performance, keep this site always active\)$/);
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);
  await browser.close();
  for (const t of timers) clearInterval(t);
  server.close();
  console.log('Page freeze browser test passed: a frozen page is counted apart, not as a network stall');
})().catch((e) => { console.error(e); process.exit(1); });
