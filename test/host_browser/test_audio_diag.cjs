/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings → Audio shows the receive audio's statistics (this browser's audioDiag and the
// board's stream from /status), "not started" before the audio, and Copy puts them on the clipboard as text.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const status = { version: '1.9.170-yo9va', stream: { active: true, chunks: 1234, slow_sends: 2, max_send_ms: 180, buf_ms: 1500,
  buf_max_ms: 240, overflows: 0, backlog_max_ms: 812, net_drop_ms: 7400, rate: 16000, usb_in_hz: 48000.1, usb_timeouts: 0 } };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://localhost' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/status') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const rows = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#audioDiagList dt')]
    .map((dt) => [dt.textContent, dt.nextElementSibling.textContent])));

  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="audio"]');
  assert.equal(await page.isVisible('#audioDiagCopy'), true);
  // After the moved controls (rate, latency, audio out)
  assert.equal(await page.evaluate(() => document.querySelector('[data-pane="audio"]').lastElementChild.id === '' &&
    document.querySelector('[data-pane="audio"]').lastElementChild.classList.contains('audio-diag')), true);
  await page.waitForFunction(() => document.querySelectorAll('#audioDiagList dt').length > 0);
  let r = await rows();
  assert.equal(r.Audio, 'not started');
  assert.equal(r['Board: chunks / slow sends'], '1234 / 2, longest send 180 ms');

  await page.evaluate(() => {
    window.audioDiag = { since: performance.now() - 125000, stream: '16.0 kHz 1ch ADPCM', underruns: 3, maxReadMs: 812.4,
      maxProcMs: 21.6, slowReads: 7, chunks: 900, dropped: 1, target: 0.42, catchups: 2, hz: 15998, playPpm: -12 };
  });
  await page.waitForFunction(() => document.querySelector('#audioDiagList dt')?.textContent === 'Stream', null, { timeout: 5000 });
  r = await rows();
  assert.equal(r.Stream, '16.0 kHz 1ch ADPCM, for 2 min');
  assert.equal(r['Gaps (underruns)'], '3');
  assert.equal(r['Late reads (> 150 ms)'], '7, longest wait 812 ms');
  assert.ok(r['Cushion now'].startsWith('420 ms'), r['Cushion now']);
  assert.equal(r['Blocks skipped / catch-ups'], '1 / 2');
  assert.equal(r['Received rate'], '15998 Hz');
  assert.equal(r['Board: buffer'], 'max 240 of 1500 ms, 0 overflows');
  assert.equal(r['Board: waiting in TCP'], 'max 812 ms, 7.4 s skipped while the network was stuck');

  await page.click('#audioDiagCopy');
  await page.waitForSelector('#audioDiagCopied:not([hidden])');
  assert.equal(await page.textContent('#audioDiagCopied'), 'Copied');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(text, /^Audio statistics .*firmware 1\.9\.170-yo9va/);
  assert.match(text, /Gaps \(underruns\): 3/);
  assert.match(text, /Board: chunks \/ slow sends: 1234 \/ 2/);
  assert.match(text, /Settings: rate \d+, codec \w+, latency \w+/);

  // Closing the dialog stops the refresh
  await page.click('#settingsClose');
  await page.waitForFunction(() => audioDiagTimer === null, null, { timeout: 2000 });
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('audio statistics (Settings → Audio, Copy) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
