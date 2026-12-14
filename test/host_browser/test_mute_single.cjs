/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: on a one-receiver radio (FTDX10, body.single-rx) MAIN's MUTE and volume drive both
// speakers, so a mono (Compressed) stream, which feeds both, goes fully silent; on the FTX-1 each side keeps its own.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const gains = () => page.evaluate(() => speakerGains.map((g) => g.gain.value));
  await page.evaluate(() => {
    speakerGains = [{ gain: { value: 1 } }, { gain: { value: 1 } }];
    document.body.classList.add('single-rx');
    applySpeakerMute(0);
    applySpeakerMute(1);
  });
  // FTDX10: MUTE on MAIN silences both speakers, and un-mute brings both back
  await page.evaluate(() => document.getElementById('btnMuteMain').click());
  assert.deepEqual(await gains(), [0, 0]);
  await page.evaluate(() => document.getElementById('btnMuteMain').click());
  assert.deepEqual(await gains(), [1, 1]);
  // MAIN's volume drives both
  await page.evaluate(() => { const s = document.getElementById('volMain'); s.value = 150; s.dispatchEvent(new Event('input')); });
  assert.deepEqual(await gains(), [1.5, 1.5]);
  // FTX-1: MAIN's mute leaves SUB (right) playing
  await page.evaluate(() => { document.body.classList.remove('single-rx'); applySpeakerMute(0); applySpeakerMute(1); });
  await page.evaluate(() => document.getElementById('btnMuteMain').click());
  assert.deepEqual(await gains(), [0, 1]);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('MUTE on a one-receiver radio silences both speakers browser test passed');
})().catch((e) => { console.error(e); process.exit(1); });
