/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the CW keyer's free text field has an × at its right, shown while it holds text; a tap or
// click clears the field and keeps the cursor in it. On a PC and on a phone it sits inside the field and the
// SEND button stays beside it. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const html = require('../page.cjs');

const CFG = { panel: true, wpm: 20, mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 0,
  macros: Array.from({ length: 8 }, () => ({ t: '', x: '' })) };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  for (const opts of [{ viewport: { width: 1300, height: 900 } }, devices['Pixel 7']]) {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
      if (url.pathname === '/cwcfg') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(CFG) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"tx_enabled":true,"connected":true,"rig":"FTX-1"}' });
    });
    // The keyer panel shows only while a receiver is on the CW decoder (owner, 2026-12-22)
    await page.addInitScript(() => localStorage.setItem('ftx1.cw', JSON.stringify({ on: [true, false] })));
    await page.goto('http://localhost/');
    await page.waitForFunction(() => !document.getElementById('cwKeySec').hidden, null, { timeout: 5000 });
    await page.locator('#cwkText').scrollIntoViewIfNeeded();

    assert.equal(await page.isVisible('#cwkTextClear'), false, 'no × while the field is empty');
    await page.click('#cwkText');
    await page.keyboard.type('CQ TEST');
    assert.equal(await page.isVisible('#cwkTextClear'), true, '× shown with text');
    const r = await page.evaluate(() => {
      const f = document.getElementById('cwkText').getBoundingClientRect();
      const x = document.getElementById('cwkTextClear').getBoundingClientRect();
      const s = document.getElementById('cwkSend').getBoundingClientRect();
      return { inside: x.left > f.left + f.width / 2 && x.right <= f.right + 0.5 && x.top >= f.top - 0.5 && x.bottom <= f.bottom + 0.5,
        sendBeside: Math.abs((s.top + s.bottom) / 2 - (f.top + f.bottom) / 2) < 4 && s.left >= f.right,
        scroll: document.documentElement.scrollWidth - innerWidth };
    });
    assert.deepEqual(r, { inside: true, sendBeside: true, scroll: 0 });

    if (opts.viewport) await page.click('#cwkTextClear'); else await page.tap('#cwkTextClear');
    assert.equal(await page.inputValue('#cwkText'), '', 'cleared');
    assert.equal(await page.isVisible('#cwkTextClear'), false, '× hidden again');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'cwkText', 'the cursor stays in the field');
    await ctx.close();
  }
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('CW free text: × clears the field (PC and phone) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
