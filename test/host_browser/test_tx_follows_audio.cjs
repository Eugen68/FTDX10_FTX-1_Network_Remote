/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test (owner, 2026-12-23): TX follows the audio. A page that had the audio and lost it to another
// device (TAKE AUDIO there) revokes TX as the Revoke button does: the TX connection is closed, the password forgotten,
// no automatic re-authorization. A page that never had the audio keeps TX and only shows the warning under PTT.
// The TX WebSocket is mocked. Run: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const STATUS = JSON.stringify({
  t: 'tx', state: 'IDLE', left_s: 0, reason: '', on_air: false, stopping: false, rx_confirmed: true, rx_paused: false,
  tx_vfo: 'main', auth: true, owner: false, error: '', swr_x100: 0, swr_raw: 0, po_raw: 0, po_valid: false,
  alc_raw: 0, alc_valid: false, ft8_owned: false, ft8_preparing: false, ft8_stale: false, ft8_sent: 0,
  ft8_reason: '', ft8_clock: 'none' });

async function run(browser, hadAudio) {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  let streams = 0, auths = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      // With hadAudio: one short stream, then the phone (10.6.0.2) has the audio
      if (hadAudio && streams++ === 0) {
        return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(16000 * 4),
          headers: { 'X-Sample-Rate': '16000', 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
      }
      return route.fulfill({ status: 503, body: 'Another client is already streaming (10.6.0.2)' });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tx_enabled: true, connected: true, rig: 'FTX-1' }) });
  });
  await page.routeWebSocket(/\/ws/, (ws) => {
    ws.onMessage((m) => { if (typeof m === 'string' && JSON.parse(m).t === 'tx_auth') { auths++; ws.send(STATUS); } });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('txPanel').hidden, null, { timeout: 5000 });
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  await page.click('#btnPlay');
  await page.waitForFunction(() => document.getElementById('btnPlay').textContent === 'TAKE AUDIO', null, { timeout: 8000 });
  await page.waitForTimeout(3000);   // time for an automatic re-authorization, which must not happen
  const st = await page.evaluate(() => ({ auth: txAuthenticated, socket: !!txSocket, remembered: !!txRememberedPass,
    info: document.getElementById('txInfo').textContent, hint: document.getElementById('txNoAudio').textContent }));
  assert.deepEqual(errors, []);
  await page.close();
  return { ...st, auths };
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  // Had the audio, the phone took it: TX revoked, not re-authorized
  let r = await run(browser, true);
  assert.equal(r.auth, false);
  assert.equal(r.socket, false);
  assert.equal(r.remembered, false);
  assert.equal(r.auths, 1, 'no automatic re-authorization');
  assert.equal(r.info, 'TX revoked: the audio moved to 10.6.0.2. Authorize TX again to key from here');
  // Never had it: TX stays, the warning says where the radio is heard
  r = await run(browser, false);
  assert.equal(r.auth, true);
  assert.equal(r.socket, true);
  assert.equal(r.hint, 'No audio here: the radio is heard on 10.6.0.2');
  await browser.close();
  console.log('TX follows the audio: revoked when the audio moved to another device, kept when it never had it passed');
})().catch((e) => { console.error(e); process.exit(1); });
