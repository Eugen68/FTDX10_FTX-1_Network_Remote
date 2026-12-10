/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the stream format beside LATENCY shows the selected rate and codec while no stream
// plays (it said 48.0 kHz until the first Play, whatever was selected), and the board's format while one plays.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('ftx1.streamRate', '16000');
      localStorage.setItem('ftx1.streamCodec', 'adpcm');
    }
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') return route.fulfill({ status: 200, contentType: 'application/octet-stream',
      headers: { 'X-Sample-Rate': '16000', 'X-Channels': '1', 'X-Bytes-Per-Sample': '2', 'X-Codec': 'adpcm' }, body: Buffer.alloc(0) });
    if (url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin' || url.pathname === '/stream.wav') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const text = () => page.textContent('#scopeRateText');
  assert.equal(await text(), '16.0 kHz ADPCM', 'stopped: the selected rate, not 48 kHz');
  await page.evaluate(() => { streamRateSel.value = '24000'; streamRateSel.dispatchEvent(new Event('change')); });
  assert.equal(await text(), '24.0 kHz ADPCM', 'follows the selection while stopped');
  await page.evaluate(() => { streamCodecSel.value = 'pcm'; streamCodecSel.dispatchEvent(new Event('change')); });
  assert.equal(await text(), '24.0 kHz PCM');
  await page.evaluate(() => { streamRateSel.value = '16000'; streamCodecSel.value = 'adpcm'; streamCodecSel.dispatchEvent(new Event('change')); });

  // Playing: what the board sends
  await page.click('#btnPlay');
  await page.waitForFunction(() => document.getElementById('scopeRateText').textContent === '16.0 kHz 1ch ADPCM', null, { timeout: 5000 });
  // Stopped again: the selection
  await page.evaluate(() => stop());
  assert.equal(await text(), '16.0 kHz ADPCM');

  // Mobile mode while stopped updates it too
  await page.evaluate(() => { streamRateSel.value = '48000'; streamCodecSel.value = 'pcm'; streamCodecSel.dispatchEvent(new Event('change')); });
  // Mobile mode takes Opus where the browser decodes it, else Compressed (mobile.js)
  const mob = await page.evaluate(() => !streamOpusOpt.disabled) ? 'Opus' : 'ADPCM';
  await page.click('#btnMobile');
  assert.equal(await text(), `16.0 kHz ${mob}`, 'Mobile mode while stopped');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Stream format text (the selection while stopped, the board format while playing) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
