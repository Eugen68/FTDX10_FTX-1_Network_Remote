/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings → Audio "Data received" counts the audio and ACC scope streams as they are read
// and the other requests (/cat) from Resource Timing, keeps the totals over a page reload in the same tab and shows
// the rate per stream. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const RATE = 16000;
const AUDIO = Buffer.alloc(RATE * 4 * 2);             // 2 s of 16-bit stereo
const SCOPE = Buffer.alloc(10 * (28 + 850));          // 10 frames (zeros: not parsed as frames, still counted)
const CAT = JSON.stringify({ freq: 14074000, pad: 'x'.repeat(1000) });

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let audioStreams = 0, scopeStreams = 0;
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      if (++audioStreams > 1) return;   // the reconnect hangs: one stream counted
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: AUDIO,
        headers: { 'X-Sample-Rate': String(RATE), 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname === '/scope.bin') {
      if (++scopeStreams > 1) return;
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: SCOPE });
    }
    if (url.pathname === '/cat') return route.fulfill({ status: 200, contentType: 'application/json', body: CAT });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.evaluate(() => { accAvailable = () => true; wfSourceSel.value = 'auto'; accManage(); });
  await page.click('#btnPlay');
  await page.waitForFunction((n) => dataUse.audio === n, AUDIO.length, { timeout: 5000 });
  await page.waitForFunction((n) => dataUse.scope === n, SCOPE.length, { timeout: 5000 });
  await page.waitForFunction((n) => dataUse.cat >= n, CAT.length, { timeout: 5000 });
  const before = await page.evaluate(() => ({ ...dataUse, snaps: undefined }));
  assert.ok(before.other > 0, 'other requests counted');

  const row = await page.evaluate(() => Object.fromEntries(audioDiagRows(window.audioDiag, null))['Data received']);
  assert.match(row, /^0\.\d MB in 0 min: \d+\.\d KB\/s \(audio \d+\.\d, scope \d+\.\d, radio state \d+\.\d, other \d+\.\d\)$/);
  // After 5 s a snapshot exists: the "now" rate is shown too
  await page.waitForFunction(() => dataUse.snaps.length > 0, null, { timeout: 7000 });
  assert.match(await page.evaluate(() => dataUseRow()), /; now \d+\.\d KB\/s \(audio /);

  // A reload in the same tab keeps the totals
  await page.reload();
  const after = await page.evaluate(() => ({ ...dataUse, snaps: undefined }));
  assert.ok(after.audio >= before.audio && after.scope >= before.scope && after.cat >= before.cat, JSON.stringify({ before, after }));
  assert.equal(after.sinceWall, before.sinceWall, 'counting since the first load');
  await page.evaluate(() => stop());
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Data received (audio, scope, /cat, kept over a reload) browser test passed');
})().catch((e) => { console.error(e); process.exit(1); });
