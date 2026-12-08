/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Authorize TX holds while the page stays open. When the TX connection closes (a phone
// suspends the browser, Wi-Fi drops) the page authorizes again by itself with the password typed once, but only
// while it is visible; Revoke TX, a refused password or TX disabled on the board forget it, and the password is
// never stored in the browser. The TX WebSocket is mocked. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const STATUS = (extra) => JSON.stringify(Object.assign({
  t: 'tx', state: 'IDLE', left_s: 0, reason: '', on_air: false, stopping: false, rx_confirmed: true, rx_paused: false,
  tx_vfo: 'main', auth: true, owner: false, error: '', swr_x100: 0, swr_raw: 0, po_raw: 0, po_valid: false,
  alc_raw: 0, alc_valid: false, ft8_owned: false, ft8_preparing: false, ft8_stale: false, ft8_sent: 0,
  ft8_reason: '', ft8_clock: 'none' }, extra));

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  let txEnabled = true;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tx_enabled: txEnabled, connected: true, rig: 'FTX-1' }) });
  });
  // Each TX connection: the passwords it was sent; `answer` decides the board's reply
  const sockets = [];
  let answer = (pass) => STATUS({ auth: pass === 'secret1' });
  await page.routeWebSocket(/\/ws/, (ws) => {
    const s = { ws, auths: [], closed: false };
    sockets.push(s);
    ws.onMessage((m) => {
      if (typeof m !== 'string') return;
      const msg = JSON.parse(m);
      if (msg.t === 'tx_auth') {
        s.auths.push(msg.pass);
        const reply = answer(msg.pass);
        ws.send(reply);
        if (!JSON.parse(reply).auth) ws.close();
      }
    });
    // With onClose set, Playwright leaves the page's side open: close it, as the board does
    ws.onClose((code, reason) => { s.closed = true; ws.close({ code, reason }); });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('txPanel').hidden, null, { timeout: 5000 });
  const label = () => page.textContent('#txConnect');
  const info = () => page.textContent('#txInfo');
  const waitSockets = async (n, ms = 3000) => {
    for (let t = 0; t < ms && sockets.length < n; t += 50) await page.waitForTimeout(50);
    return sockets.length;
  };

  // Authorize once: the button becomes Revoke TX
  assert.equal(await label(), 'Authorize TX');
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  await waitSockets(1);
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  assert.deepEqual(sockets[0].auths, ['secret1']);
  assert.equal(await label(), 'Revoke TX');
  assert.equal(await page.inputValue('#txPass'), '', 'the password field is emptied');

  // The connection drops: authorized again by itself, with the same password
  await sockets[0].ws.close();
  assert.equal(await waitSockets(2), 2, 'reconnected');
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  assert.deepEqual(sockets[1].auths, ['secret1']);
  assert.equal(await label(), 'Revoke TX');

  // Hidden page (screen off): no reconnection until it is visible again
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await sockets[1].ws.close();
  await page.waitForTimeout(1500);
  assert.equal(sockets.length, 2, 'no reconnection while hidden');
  assert.match(await info(), /reconnecting/);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await waitSockets(3), 3, 'reconnected once visible');
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');

  // The board refuses the remembered password (changed in the serial menu): forgotten, never retried
  answer = () => STATUS({ auth: false, error: 'TX authorization refused' });
  await sockets[2].ws.close();
  assert.equal(await waitSockets(4), 4);
  await page.waitForTimeout(2500);
  assert.equal(sockets.length, 4, 'a refused password is not retried');
  assert.equal(await label(), 'Authorize TX');

  // Revoke TX: closes the connection, forgets the password, no reconnection
  answer = (pass) => STATUS({ auth: pass === 'secret1' });
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  assert.equal(await waitSockets(5), 5);
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  await page.click('#txConnect');
  await page.waitForTimeout(2500);
  assert.equal(sockets.length, 5, 'no reconnection after Revoke TX');
  assert.equal(sockets[4].closed, true);
  assert.equal(await label(), 'Authorize TX');
  assert.equal(await info(), 'TX authorization revoked');

  // TX disabled on the board: forgotten as well
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  assert.equal(await waitSockets(6), 6);
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  txEnabled = false;
  await page.waitForFunction(() => document.getElementById('txPanel').hidden, null, { timeout: 8000 });
  txEnabled = true;
  await page.waitForFunction(() => !document.getElementById('txPanel').hidden, null, { timeout: 8000 });
  await page.waitForTimeout(2500);
  assert.equal(sockets.length, 6, 'no reconnection after TX was disabled');
  assert.equal(await label(), 'Authorize TX');

  // Never written to the browser's storage
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  assert.ok(!stored.includes('secret1'), stored);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('TX authorization kept while the page is open (reconnects, hidden page, refused, Revoke TX) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
