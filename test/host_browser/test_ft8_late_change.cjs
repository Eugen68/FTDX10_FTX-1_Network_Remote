/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: a new FT8 message for a frame already on the air. The board reports ft8_stale while the
// frame still carries the previous message: when it restarts with the new one the page shows it as sent; when the
// change came too late, the frame that ends is not taken for the new message (an RR73 is not "sent once" yet).
// The TX WebSocket is mocked. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    // TX enabled on the board: the page keeps its TX panel (and the TX socket) open
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"tx_enabled":true}' });
  });
  const sent = [];
  let ws = null;
  await page.routeWebSocket(/\/ws/, (socket) => {
    ws = socket;
    socket.onMessage((m) => sent.push(JSON.parse(m)));
  });
  await page.goto('http://localhost/');
  const board = (extra) => ws.send(JSON.stringify(Object.assign({
    t: 'tx', state: 'ARMED', left_s: 0, reason: '', on_air: false, stopping: false, rx_confirmed: true, rx_paused: false,
    tx_vfo: 'main', auth: true, owner: true, error: '', swr_x100: 0, swr_raw: 0, po_raw: 0, po_valid: false,
    alc_raw: 0, alc_valid: false, ft8_owned: true, ft8_preparing: false, ft8_stale: false, ft8_sent: 1,
    ft8_reason: 'FT8 transmitting', ft8_clock: 'sntp' }, extra)));
  const settle = () => page.waitForTimeout(150);
  await page.evaluate(() => {
    document.getElementById('txPass').value = '123456';
    document.getElementById('txConnect').disabled = false;
    document.getElementById('txConnect').click();
  });
  await page.waitForFunction(() => true);
  for (let i = 0; i < 50 && !ws; ++i) await page.waitForTimeout(50);
  assert.ok(ws, 'TX WebSocket opened');
  board({});
  await settle();
  // Our frames as the page shows them (red rows): recorded where it shows them, newest first
  await page.evaluate(() => { window.__own = []; ft8ShowOwnTx = (m) => { window.__own.unshift(m); }; });
  const ownRows = () => page.evaluate(() => window.__own.slice());
  const setup = (msg) => page.evaluate((m) => {
    ft8Tx.Call.value = 'YO9VA'; ft8Tx.Grid.value = 'KN35'; ft8Tx.Auto.checked = true; ft8Auto = true;
    ft8ArmedMessage = m; ft8Pending = false; ft8HaltAfterFrame = '';
    window.__own = [];
  }, msg);

  // 1. Changed in time: the board restarts the frame with RR73; it is shown and, at its end, sent once (halt)
  await setup('DL1ABC YO9VA R-08');
  board({ state: 'KEYED', on_air: true });
  await settle();
  await page.evaluate(() => ft8ReplaceArmed('DL1ABC YO9VA RR73'));
  board({ state: 'KEYED', on_air: true, ft8_stale: true, ft8_reason: 'Changing the FT8 message' });
  await settle();
  board({ state: 'KEYED', on_air: true, ft8_stale: false });
  await settle();
  assert.deepEqual(await ownRows(), ['DL1ABC YO9VA RR73', 'DL1ABC YO9VA R-08']);
  let halts = sent.filter((m) => m.t === 'ft8_halt').length;
  board({ on_air: false });
  await settle();
  assert.equal(sent.filter((m) => m.t === 'ft8_halt').length, halts + 1, 'RR73 went out: halted after it');

  // 2. Too late for this frame: it ends with the old message, RR73 is not taken as sent, nothing halts
  board({ ft8_owned: true });
  await settle();
  await setup('DL1ABC YO9VA R-08');
  board({ state: 'KEYED', on_air: true });
  await settle();
  await page.evaluate(() => ft8ReplaceArmed('DL1ABC YO9VA RR73'));
  board({ state: 'KEYED', on_air: true, ft8_stale: true, ft8_reason: 'FT8 transmitting: the new message goes next' });
  await settle();
  halts = sent.filter((m) => m.t === 'ft8_halt').length;
  board({ on_air: false, ft8_stale: false });
  await settle();
  assert.equal(sent.filter((m) => m.t === 'ft8_halt').length, halts, 'the RR73 has not gone out yet');
  assert.deepEqual(await ownRows(), ['DL1ABC YO9VA R-08']);
  assert.equal(await page.evaluate(() => ft8Armed && ft8ArmedMessage), 'DL1ABC YO9VA RR73');
  // Its own frame, in the next slot: shown and then sent once
  board({ state: 'KEYED', on_air: true });
  await settle();
  board({ on_air: false });
  await settle();
  assert.equal(sent.filter((m) => m.t === 'ft8_halt').length, halts + 1);
  assert.deepEqual(await ownRows(), ['DL1ABC YO9VA RR73', 'DL1ABC YO9VA R-08']);
  assert.ok(sent.some((m) => m.t === 'ft8_arm' && m.msg === 'DL1ABC YO9VA RR73'));

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 message change on the air (ft8_stale) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
