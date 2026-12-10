/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings -> About lists the files the page keeps in this browser's Cache Storage
// (AI NR models, the CW decoder, the RTTY callsign lists) with their sizes, and deletes them on request.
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

  // Nothing downloaded yet
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="about"]');
  await page.waitForFunction(() => /CW decoder/.test(document.getElementById('settingsModels').textContent));
  let text = await page.textContent('#settingsModels');
  assert.match(text, /AI NR \(HamNoise\)not downloaded/);
  assert.match(text, /CW decoder \(DeepCW\)not downloaded/);
  assert.match(text, /RTTY callsignsnot downloaded/);
  assert.equal(await page.isVisible('#settingsModelsClear'), false);

  // Two HamNoise models and a CW model in the caches, as the page stores them
  await page.evaluate(async () => {
    const put = async (name, url, bytes) => (await caches.open(name)).put(url, new Response(new Uint8Array(bytes)));
    await put('hamnoise-v1', 'https://cdn.jsdelivr.net/gh/e04/HamNoise@abc/web/public/denoise-cw.wasm', 1782579);
    await put('hamnoise-v1', 'https://cdn.jsdelivr.net/gh/e04/HamNoise@abc/web/public/denoise-voice.wasm', 4508877);
    await put('deepcw-v1', 'https://cdn.jsdelivr.net/gh/e04/deepcw-engine@abc/model.onnx', 300000);
  });
  await page.click('.settings-tabs [data-tab="page"]');
  await page.click('.settings-tabs [data-tab="about"]');
  await page.waitForFunction(() => /denoise-cw/.test(document.getElementById('settingsModels').textContent));
  text = await page.textContent('#settingsModels');
  assert.match(text, /AI NR \(HamNoise\)denoise-cw\.wasm 1\.7 MB, denoise-voice\.wasm 4\.3 MB/);
  assert.match(text, /CW decoder \(DeepCW\)model\.onnx 293 KB/);
  assert.match(text, /RTTY callsignsnot downloaded/);
  assert.equal(await page.isVisible('#settingsModelsClear'), true);

  // Delete: all gone, the button hides again
  await page.click('#settingsModelsClear');
  await page.waitForFunction(() => /AI NR \(HamNoise\)not downloaded/.test(document.getElementById('settingsModels').textContent));
  assert.match(await page.textContent('#settingsModelsInfo'), /downloaded again at their next use/);
  assert.equal(await page.isVisible('#settingsModelsClear'), false);
  assert.deepEqual(await page.evaluate(async () => (await caches.keys()).filter((k) => /hamnoise|deepcw|hamcall/.test(k))), []);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Settings -> About: downloaded files listed with sizes, deleted on request browser test passed');
})().catch((e) => { console.error(e); process.exit(1); });
