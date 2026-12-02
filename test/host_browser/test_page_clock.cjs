/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the FT8 slot clock (quick pass, full decode) and the TX heartbeat are paced by a worker
// (pageInterval in audio.js), not by the page's own timers, which browsers slow to once a second or once a minute
// with the page in the background. Here the page's setInterval does nothing at all: the FT8 clock must still run.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => { window.setInterval = () => 0; });   // a page whose own timers are stopped
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const badge = () => page.evaluate(() => ft8Chans[0].syncBadge.textContent);
  await page.waitForFunction(() => /SYNC: \d\ds/.test(ft8Chans[0].syncBadge.textContent), null, { timeout: 3000 });
  const first = await badge();
  await page.waitForFunction((b) => ft8Chans[0].syncBadge.textContent !== b, first, { timeout: 3000 });

  // pageInterval keeps its period and can be stopped
  const ticks = await page.evaluate(() => new Promise((done) => {
    let n = 0;
    const t = pageInterval(() => { ++n; }, 100);
    setTimeout(() => { clearPageInterval(t); const at = n; setTimeout(() => done([at, n]), 300); }, 1050);
  }));
  assert.ok(ticks[0] >= 8 && ticks[0] <= 11, `about 10 ticks in 1 s, got ${ticks[0]}`);
  assert.equal(ticks[1], ticks[0], 'no ticks after clearPageInterval');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('page clock (worker-paced FT8 slot clock and TX heartbeat) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
