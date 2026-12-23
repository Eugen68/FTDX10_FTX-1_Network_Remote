/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test (Giorgio, 2026-12-23): BAND returns to the frequency and mode last used on that band, per
// receiver, kept in this browser across a reload. The first time on a band: the button's frequency and mode.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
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
  const setup = () => page.evaluate(() => {
    window.__sent = [];
    sendCatCommand = (p) => window.__sent.push(p);
  });
  // The radio is on 40 m CW at 7.023 (what the CAT poll shows)
  const at = (sub, hz, mode) => page.evaluate(([sub, hz, mode]) => {
    if (sub) { curFreqSub = hz; modeBadgeSub.textContent = mode; } else { curFreqMain = hz; modeBadgeMain.textContent = mode; }
  }, [sub, hz, mode]);
  const band = async (sub, hz, mode) => {
    await page.evaluate(([sub, hz, mode]) => { window.__sent = []; return setBand(sub, hz, mode); }, [sub, hz, mode]);
    await page.waitForTimeout(150);
    const s = await page.evaluate(() => window.__sent);
    return { freq: (s.find(p => p.freq) || {}).freq, mode: (s.find(p => p.mode) || {}).mode };
  };
  await page.goto('http://localhost/');
  await setup();
  await at(false, 7023000, 'CW-L');
  // 20 m the first time: the button's own frequency and mode
  assert.deepEqual(await band(false, 14074000, 'USB'), { freq: 14074000, mode: 'USB' });
  await at(false, 14025500, 'CW-U');   // the operator tunes to CW on 20 m
  // Back to 40 m: CW at 7.023, not 7.074 LSB
  assert.deepEqual(await band(false, 7074000, 'LSB'), { freq: 7023000, mode: 'CW-L' });
  // SUB keeps its own memory: 40 m on SUB the first time is the button's
  await at(true, 21010000, 'CW-U');
  assert.deepEqual(await band(true, 7074000, 'LSB'), { freq: 7074000, mode: 'LSB' });
  // Kept across a reload: 20 m is CW at 14.0255
  await page.reload();
  await setup();
  await at(false, 7023000, 'CW-L');
  assert.deepEqual(await band(false, 14074000, 'USB'), { freq: 14025500, mode: 'CW-U' });
  // Outside the amateur bands nothing is noted; a 60 m-less button still works
  await at(false, 9500000, 'AM');
  assert.deepEqual(await band(false, 7074000, 'LSB'), { freq: 7023000, mode: 'CW-L' });
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Band memory: BAND returns to the last frequency and mode per band and receiver, kept across a reload passed');
})().catch((e) => { console.error(e); process.exit(1); });
