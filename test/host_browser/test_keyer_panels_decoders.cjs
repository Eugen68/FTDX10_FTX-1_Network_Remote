/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the CW and RTTY keyer panels follow the decoders (owner, 2026-12-22). With both check
// boxes on, TX enabled and an FTDX10: no decoder, no panel; the CW decoder shows only the CW panel, the RTTY decoder
// only the RTTY panel; turning the decoder off hides it again. Run: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const M = (t, x) => ({ t, x });
const CFG = {
  panel: true, wpm: 20, mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 0, keyer: 'page', mem: 5,
  macros: [M('CQ', 'CQ'), ...Array.from({ length: 7 }, () => M('', ''))],
  rpanel: true, rmacros: [M('CQ', 'CQ'), ...Array.from({ length: 7 }, () => M('', ''))],
};

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    if (url.pathname === '/cwcfg') {
      if (route.request().method() === 'POST') return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(CFG) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tx_enabled: true, connected: true, rig: 'FTDX10' }) });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => typeof cwkCfg !== 'undefined' && cwkCfg && !txPanel.hidden, null, { timeout: 5000 });
  const shown = () => page.evaluate(() => [!document.getElementById('cwKeySec').hidden,
    !document.getElementById('rttyKeySec').hidden]);

  assert.deepEqual(await shown(), [false, false], 'no decoder: no keyer panel');
  await page.selectOption('#decSelMain', 'cw');
  assert.deepEqual(await shown(), [true, false], 'CW decoder: the CW panel only');
  await page.selectOption('#decSelMain', 'rtty');
  assert.deepEqual(await shown(), [false, true], 'RTTY decoder: the RTTY panel only');
  await page.selectOption('#decSelMain', 'ft8');
  assert.deepEqual(await shown(), [false, false], 'FT8: none');
  await page.selectOption('#decSelMain', 'rtty');
  await page.selectOption('#decSelMain', 'off');
  assert.deepEqual(await shown(), [false, false], 'OFF: none');
  // The check boxes still count: a decoder does not show a panel turned off in Settings
  await page.evaluate(() => { cwkCfg.panel = false; cwkApplyCfg(); });
  await page.selectOption('#decSelMain', 'cw');
  assert.deepEqual(await shown(), [false, false], 'CW decoder, CW panel off in Settings');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Keyer panels follow the decoders (CW, RTTY, none) passed');
})().catch((e) => { console.error(e); process.exit(1); });
