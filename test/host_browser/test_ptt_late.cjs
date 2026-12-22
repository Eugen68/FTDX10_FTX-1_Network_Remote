/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test (owner, 2026-12-22): every TX control message carries the page's send time ("at"), from
// which the board refuses a PTT press a stalled link delivered late; when the board does not answer a press within
// 1.5 s the page says so instead of a silent "Keying…". The TX WebSocket is mocked. Run: sh test/host_browser/run.sh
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
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tx_enabled: true, connected: true, rig: 'FTX-1' }) });
  });
  const sent = [];
  let stalled = false;
  await page.routeWebSocket(/\/ws/, (ws) => {
    ws.onMessage((m) => {
      if (typeof m !== 'string') return;
      const msg = JSON.parse(m);
      sent.push(msg);
      if (stalled) return;   // the link holds everything back
      if (msg.t === 'tx_auth') ws.send(STATUS({}));
      else if (msg.t === 'ptt') ws.send(msg.on ? STATUS({ state: 'KEYED', owner: true, left_s: 120 }) : STATUS({}));
    });
  });
  await page.goto('http://localhost/');
  await page.bringToFront();
  await page.waitForFunction(() => !document.getElementById('txPanel').hidden, null, { timeout: 5000 });
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  await page.selectOption('#txTone', 'off');
  const press = () => page.dispatchEvent('#txPtt', 'pointerdown', { pointerId: 1, isPrimary: true, button: 0 });
  const release = () => page.dispatchEvent('#txPtt', 'pointerup', { pointerId: 1, isPrimary: true, button: 0 });

  // A board that answers: keyed, no warning
  await press();
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === '120 s left');
  await page.waitForTimeout(1700);
  assert.equal(await page.textContent('#txInfo'), '120 s left');
  await release();
  await page.waitForTimeout(300);

  // A stalled link: the press is not answered, the page says so
  stalled = true;
  await press();
  await page.waitForFunction(() => document.getElementById('txInfo').textContent ===
    'Board not answering: PTT not confirmed (slow link)', null, { timeout: 4000 });
  await release();
  await page.waitForTimeout(700);   // the release tail

  // Every control message (auth, status / hb, ptt) carries the page's own send time
  assert.ok(sent.length > 5);
  for (const m of sent) assert.ok(Number.isInteger(m.at) && m.at >= 0, JSON.stringify(m));
  const ptts = sent.filter(m => m.t === 'ptt');
  assert.ok(ptts.length >= 3 && ptts[ptts.length - 2].on === true && ptts[ptts.length - 1].on === false);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Late PTT: messages stamped with the page time, "Board not answering" on a stalled link passed');
})().catch((e) => { console.error(e); process.exit(1); });
