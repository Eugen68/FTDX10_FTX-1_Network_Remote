/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: on a computer the ACC scope stream stays wanted while the page is hidden (Chrome on
// Windows hides a page covered by another window; reopening it waited for the end of a transmission and the
// waterfall stood still). Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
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
  const wanted = () => page.evaluate(() => {
    accAvailable = () => true;   // an FTDX10 with its ACC scope
    wfSourceSel.value = 'auto';
    return accWanted();
  });
  assert.equal(await wanted(), true);
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
  assert.equal(await wanted(), true, 'still wanted with the page hidden');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('ACC scope stream kept while the page is hidden browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
