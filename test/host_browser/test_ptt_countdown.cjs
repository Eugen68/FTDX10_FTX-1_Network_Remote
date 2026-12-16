/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: while our PTT is keyed, Hold to talk counts down the seconds the board reports
// (yellow digits in the last 10 s); after a stop the operator did not ask for it shows why (the TX time limit,
// the heartbeat, a lost TX connection) for a few seconds; a normal release just goes back to Hold to talk.
// The TX WebSocket is mocked. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const STATUS = (extra) => JSON.stringify(Object.assign({
  t: 'tx', state: 'IDLE', left_s: 0, reason: '', on_air: false, stopping: false, rx_confirmed: true, rx_paused: false,
  tx_vfo: 'main', auth: true, owner: false, error: '', swr_x100: 0, swr_raw: 0, po_raw: 0, po_valid: false,
  alc_raw: 0, alc_valid: false, ft8_owned: false, ft8_preparing: false, ft8_stale: false, ft8_sent: 0,
  ft8_reason: '', ft8_clock: 'none' }, extra));
const KEYED = (left) => STATUS({ state: 'KEYED', owner: true, on_air: true, left_s: left });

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
  let sock = null;
  const ptts = [];
  await page.routeWebSocket(/\/ws/, (ws) => {
    sock = ws;
    ws.onMessage((m) => {
      if (typeof m !== 'string') return;
      const msg = JSON.parse(m);
      if (msg.t === 'tx_auth') ws.send(STATUS({}));
      else if (msg.t === 'ptt') { ptts.push(msg.on); ws.send(msg.on ? KEYED(120) : STATUS({ reason: 'PTT released' })); }
    });
    ws.onClose((code, reason) => ws.close({ code, reason }));
  });
  await page.goto('http://localhost/');
  await page.bringToFront();
  await page.waitForFunction(() => !document.getElementById('txPanel').hidden, null, { timeout: 5000 });
  await page.fill('#txPass', 'secret1');
  await page.click('#txConnect');
  await page.waitForFunction(() => document.getElementById('txInfo').textContent === 'Ready');
  await page.selectOption('#txTone', 'off');   // PTT only: no microphone in the test
  const label = () => page.textContent('#txPtt');
  const cls = (c) => page.$eval('#txPtt', (b, c) => b.classList.contains(c), c);
  const press = async () => {
    const n = ptts.length;
    await page.dispatchEvent('#txPtt', 'pointerdown', { pointerId: 1, isPrimary: true, button: 0 });
    for (let i = 0; i < 40 && ptts.length === n; ++i) await page.waitForTimeout(25);
  };
  const release = () => page.dispatchEvent('#txPtt', 'pointerup', { pointerId: 1, isPrimary: true, button: 0 });
  assert.equal(await label(), 'Hold to talk');

  // Keyed: the seconds left, then the last ones in yellow
  await press();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'TX · 120 s');
  assert.equal(await cls('is-low'), false);
  sock.send(KEYED(9));
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'TX · 9 s');
  assert.equal(await cls('is-low'), true);

  // The board stops at the time limit: the button says so, then goes back
  sock.send(STATUS({ reason: 'TX time limit' }));
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'Stopped: TX time limit');
  assert.equal(await cls('is-stopped'), true);
  assert.equal(await cls('is-low'), false);
  await release();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'Hold to talk', null, { timeout: 8000 });
  assert.equal(await cls('is-stopped'), false);

  // Heartbeat lost (a slow mobile link)
  await press();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'TX · 120 s');
  sock.send(STATUS({ reason: 'Heartbeat lost' }));
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'Stopped: Heartbeat lost');
  await release();

  // Pressed again while the reason shows: the countdown replaces it
  await page.waitForTimeout(300);
  await press();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'TX · 120 s');
  // A normal release: straight back to Hold to talk
  await release();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'Hold to talk');
  assert.equal(await cls('is-stopped'), false);

  // The TX connection drops while keyed
  await press();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'TX · 120 s');
  await sock.close();
  await page.waitForFunction(() => document.getElementById('txPtt').textContent === 'Stopped: TX connection lost');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('test_ptt_countdown: ok');
})().catch((e) => { console.error(e); process.exit(1); });
