/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings -> Page -> Full screen (this browser). On, the page goes full screen (the phone hides
// its status and navigation bars); remembered, it comes back on the first tap after a reload or after leaving full
// screen; off, it leaves full screen and a tap no longer enters it. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 412, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
      return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const full = () => page.evaluate(() => !!document.fullscreenElement);
  const settle = () => page.waitForTimeout(300);

  // Off by default: a tap does not go full screen
  await page.click('.rig-chassis', { position: { x: 5, y: 5 } }); await settle();
  assert.equal(await full(), false, 'off by default');

  // In Settings -> Page
  await page.click('#btnSettings');
  assert.equal(await page.evaluate(() => document.getElementById('fullScreen').closest('.settings-pane').dataset.pane), 'page');
  assert.equal(await page.isVisible('#fullScreenRow'), true);
  await page.click('#fullScreen'); await settle();
  assert.equal(await full(), true, 'on: full screen');
  assert.equal(await page.evaluate(() => localStorage.getItem('ftx1.fullscreen')), '1');
  assert.equal(await page.isVisible('#settingsClose'), true, 'the Settings dialog stays in view');
  await page.click('#settingsClose');

  // Left (a swipe back, another app): the next tap brings it back
  await page.evaluate(() => document.exitFullscreen()); await settle();
  assert.equal(await full(), false);
  await page.click('.rig-chassis', { position: { x: 5, y: 5 } }); await settle();
  assert.equal(await full(), true, 'back on the next tap');

  // Remembered after a reload, entered on the first tap
  await page.reload(); await settle();
  assert.equal(await full(), false, 'a reload leaves full screen');
  assert.equal(await page.evaluate(() => document.getElementById('fullScreen').checked), true, 'remembered');
  await page.click('.rig-chassis', { position: { x: 5, y: 5 } }); await settle();
  assert.equal(await full(), true, 'the first tap after a reload');

  // Off: leaves full screen, and a tap no longer enters it
  await page.click('#btnSettings');
  await page.click('#fullScreen'); await settle();
  assert.equal(await full(), false, 'off: leaves full screen');
  await page.click('#settingsClose');
  await page.click('.rig-chassis', { position: { x: 5, y: 5 } }); await settle();
  assert.equal(await full(), false, 'off: a tap stays as it is');
  assert.equal(await page.evaluate(() => localStorage.getItem('ftx1.fullscreen')), '0');

  // A browser without full screen for a page (iPhone Safari): the option is hidden
  const ios = await browser.newPage();
  await ios.addInitScript(() => { Object.defineProperty(Element.prototype, 'requestFullscreen', { value: undefined }); });
  await ios.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    return route.fulfill({ status: 404, body: '' });
  });
  ios.on('pageerror', e => errors.push(e.message));
  await ios.goto('http://localhost/');
  assert.equal(await ios.evaluate(() => document.getElementById('fullScreenRow').hidden), true, 'hidden without full screen');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Full screen (Settings -> Page, remembered, back on the next tap, off, hidden without support) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
