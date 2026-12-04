/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the ACC scope is offered with an FTDX10 on CAT, and also with no radio on CAT when the
// board reports ACC frames arriving (acc_live: an FTDX10 on the ACC socket only); not with another radio.
// Run with: sh test/host_browser/run.sh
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
  const hasAcc = (d) => page.evaluate((d) => { applyRigProfile(d); return document.body.classList.contains('has-acc'); }, d);
  assert.equal(await hasAcc({ tx_enabled: false, rig: '', acc_live: false }), false, 'nothing on CAT, no ACC frames');
  assert.equal(await hasAcc({ tx_enabled: false, rig: '', acc_live: true }), true, 'no radio on CAT, ACC frames');
  assert.equal(await hasAcc({ tx_enabled: false, rig: '', acc_live: false }), false, 'the frames stopped');
  assert.equal(await hasAcc({ tx_enabled: false, rig: 'FTDX10', dual_rx: false, acc_live: false }), true, 'FTDX10 on CAT');
  assert.equal(await hasAcc({ tx_enabled: false, rig: 'FTX-1', dual_rx: true, acc_live: false }), false, 'another radio');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('ACC scope without CAT (acc_live) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
