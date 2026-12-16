/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings -> About lists the last transmissions the board stopped (from /status tx.stops):
// when, what was on the air and for how long, and why, with the SWR of an SWR stop.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  let stops = [
    { ago_s: 42, on_ms: 12400, kind: 'voice', reason: 'Heartbeat lost', swr: null },
    { ago_s: 754, on_ms: 3100, kind: 'voice', reason: 'limit', swr: '3.20' },
    { ago_s: 7300, on_ms: 900, kind: 'cw', reason: 'rise', swr: '2.10' },
    { ago_s: 8000, on_ms: 120000, kind: 'tone', reason: 'TX time limit', swr: null },
  ];
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/status') {
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ version: 'test', uptime_s: 9000, tx: { state: 'IDLE', reason: 'PTT released', stops } }) });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="about"]');
  await page.waitForFunction(() => /TX stops/.test(document.getElementById('settingsAbout').textContent));
  const rows = await page.$$eval('#settingsAbout dt', (dts) => dts.map((dt) => [dt.textContent, dt.nextElementSibling.textContent])
    .filter(([k], i, all) => k === 'TX stops' || (k === '' && all.slice(0, i).some(([x]) => x === 'TX stops'))));
  assert.deepEqual(rows, [
    ['TX stops', '42 s ago · voice, 12.4 s on air · Heartbeat lost'],
    ['', '12 min ago · voice, 3.1 s on air · SWR 3.20:1 (above the limit)'],
    ['', '2 h 1 min ago · CW, 0.9 s on air · SWR 2.10:1 (rose)'],
    ['', '2 h 13 min ago · PTT / tone, 120.0 s on air · TX time limit'],
  ]);
  stops = [];
  await page.waitForFunction(() => /TX stopsnone since the board started/.test(document.getElementById('settingsAbout').textContent),
                             null, { timeout: 6000 });
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('test_tx_stops: ok');
})().catch((e) => { console.error(e); process.exit(1); });
