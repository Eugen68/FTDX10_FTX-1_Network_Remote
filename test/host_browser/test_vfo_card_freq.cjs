/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the VFO cards show their frequency in the title, beside VFO-A / VFO-B, and follow the
// large display (a phone often has that scrolled out of view). Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  assert.equal(await page.textContent('#cardFreqMain'), '');
  await page.evaluate(() => { updateFreqDisplay(false, 3710000); updateFreqDisplay(true, 14074500); });
  assert.equal(await page.textContent('#cardFreqMain'), '3.710.000');
  assert.equal(await page.textContent('#cardFreqSub'), '14.074.500');
  // Right after the title, on the same line
  const pos = await page.evaluate(() => {
    const t = document.getElementById('cardTitleMain').getBoundingClientRect();
    const f = document.getElementById('cardFreqMain').getBoundingClientRect();
    return { gap: f.left - t.right, dy: Math.abs((f.top + f.bottom) / 2 - (t.top + t.bottom) / 2) };
  });
  assert.ok(pos.gap > 4 && pos.gap < 40 && pos.dy < 4, JSON.stringify(pos));
  await page.evaluate(() => updateFreqDisplay(false, 0));
  assert.equal(await page.textContent('#cardFreqMain'), '');
  if (process.env.SHOT) {
    await page.evaluate(() => updateFreqDisplay(false, 3710000));
    await page.locator('.main-card').screenshot({ path: process.env.SHOT });
  }
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('VFO card title frequency browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
