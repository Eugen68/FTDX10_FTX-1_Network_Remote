/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the ZIN buttons are twice their old width (about 60 px), on a PC and on a phone, and
// stay on the STEP row. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  for (const opts of [{ viewport: { width: 1400, height: 900 } }, devices['Pixel 7']]) {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://localhost/');
    const r = await page.evaluate(() => {
      const zin = document.getElementById('zinMain').getBoundingClientRect();
      const step = document.getElementById('stepSelMain').getBoundingClientRect();
      return { w: zin.width, sameRow: Math.abs((zin.top + zin.bottom) / 2 - (step.top + step.bottom) / 2) < 4,
        scroll: document.documentElement.scrollWidth - innerWidth };
    });
    assert.ok(r.w >= 58, 'ZIN about twice its text width: ' + r.w);
    assert.equal(r.sameRow, true, 'ZIN beside STEP');
    assert.equal(r.scroll, 0);
    await ctx.close();
  }
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('ZIN twice as wide, beside STEP (PC and phone) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
