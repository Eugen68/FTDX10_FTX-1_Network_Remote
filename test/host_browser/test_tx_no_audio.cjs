/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test (owner, 2026-12-23): a browser with TX authorized that does not hear the radio says so
// next to PTT: the audio is off here, or another device has it (TAKE AUDIO), with that device's address. Keying
// stays possible. The TX WebSocket is mocked. Run: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const STATUS = JSON.stringify({
  t: 'tx', state: 'IDLE', left_s: 0, reason: '', on_air: false, stopping: false, rx_confirmed: true, rx_paused: false,
  tx_vfo: 'main', auth: true, owner: false, error: '', swr_x100: 0, swr_raw: 0, po_raw: 0, po_valid: false,
  alc_raw: 0, alc_valid: false, ft8_owned: false, ft8_preparing: false, ft8_stale: false, ft8_sent: 0,
  ft8_reason: '', ft8_clock: 'none' });

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  let busy = true;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      if (busy) return route.fulfill({ status: 503, body: 'Another client is already streaming (fd00::5)' });
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(16000 * 4 * 20),
        headers: { 'X-Sample-Rate': '16000', 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tx_enabled: true, connected: true, rig: 'FTX-1' }) });
  });
  await page.routeWebSocket(/\/ws/, (ws) => {
    ws.onMessage((m) => { if (typeof m === 'string' && JSON.parse(m).t === 'tx_auth') ws.send(STATUS); });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('txPanel').hidden, null, { timeout: 5000 });
  const hint = () => page.evaluate(() => { const e = document.getElementById('txNoAudio'); return e.hidden ? null : e.textContent; });

  // Not authorized: nothing, even with the audio off
  assert.equal(await hint(), null);
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  // Authorized, audio off here
  assert.equal(await hint(), 'Audio is off here: press PLAY to hear the radio');
  // Another device has the audio (an IPv6 one here)
  await page.click('#btnPlay');
  await page.waitForFunction(() => document.getElementById('btnPlay').textContent === 'TAKE AUDIO', null, { timeout: 5000 });
  assert.equal(await hint(), 'No audio here: the radio is heard on fd00::5');
  assert.equal(await page.isDisabled('#txPtt'), false, 'keying stays possible');
  // TAKE AUDIO: the audio comes here, the warning goes
  busy = false;
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.audioDiag && audioDiag.chunks > 0, null, { timeout: 5000 });
  assert.equal(await hint(), null);
  // PLAY off: the warning is back
  await page.click('#btnPlay');
  assert.equal(await hint(), 'Audio is off here: press PLAY to hear the radio');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('TX without audio: the warning next to PTT (audio off here, heard on another device) passed');
})().catch((e) => { console.error(e); process.exit(1); });
