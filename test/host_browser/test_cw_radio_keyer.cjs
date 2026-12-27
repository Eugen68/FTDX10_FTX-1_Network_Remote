/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the CW keyer panel with "CW transmit: Radio keyer (CAT)" (main/web/js/cwkeyer.js).
// Macros and free text go as binary type-6 frames (pieces of at most 50 characters, cut at spaces, in the radio
// keyer's character set, <AR> as +, <BT> as =), STOP sends a type-6 STOP, a board refusal stops the text, the
// paddles stay on DTR / RTS, another radio than the FTDX10 / FTX-1 is refused on the page, and the settings carry keyer / mem.
// The TX WebSocket is mocked. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const LONG = 'CQ CQ CQ DE {mycall} {mycall} {mycall} PSE K <AR> TEST TEST TEST TEST TEST TEST <BT> END';
const CFG = {
  panel: true, wpm: 22, mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 0, keyer: 'radio', mem: 3,
  macros: [
    { t: 'CQ', x: 'cq de {mycall} k' }, { t: 'LONG', x: LONG }, { t: 'ODD', x: 'TU 73 (QRZ?) @ <SK>' },
    { t: '', x: '' }, { t: '', x: '' }, { t: '', x: '' }, { t: '', x: '' }, { t: '', x: '' },
  ],
};

function parse(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 6) {
    return { type: 6, flags: b[1], mem: b[2], wpm: b[3], n: b[4], text: String.fromCharCode(...b.slice(5)), len: b.length };
  }
  return { type: b[0], flags: b[1] & 7, n: b[4] };
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  let rig = 'FTDX10';
  const posts = [];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    if (url.pathname === '/cwcfg') {
      if (route.request().method() === 'POST') {
        posts.push(JSON.parse(route.request().postData()));
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(CFG) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ tx_enabled: true, connected: true, rig }) });
  });
  const frames = [], texts = [];
  let ws = null;
  await page.routeWebSocket(/\/ws/, (socket) => {
    ws = socket;
    socket.onMessage((m) => { if (typeof m === 'string') texts.push(JSON.parse(m)); else frames.push(parse(m)); });
  });
  // The keyer panel shows only while a receiver is on the CW decoder (owner, 2026-12-22)
  await page.addInitScript(() => localStorage.setItem('ftx1.cw', JSON.stringify({ on: [true, false] })));
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('cwKeySec').hidden, null, { timeout: 5000 });
  await page.waitForFunction(() => lastCatState?.rig === 'FTDX10', null, { timeout: 5000 });

  // ---- The pure part ----
  const core = await page.evaluate(() => {
    const C = CwKeyerCore;
    return {
      text: C.radioText('tu 73 (qrz?) @ <SK> <AR> <BT>  x'),
      pieces: C.radioPieces('A'.repeat(30) + ' ' + 'B'.repeat(30) + ' ' + 'C'.repeat(60)),
      blank: C.radioPieces(' () @ '),
      frame: [...C.textFrame(1, 5, 22, 'CQ')],
      stop: [...C.textFrame(4, 0, 0, '')],
    };
  });
  assert.equal(core.text, 'TU 73 QRZ? SK + = X', 'the radio keyer character set');
  assert.deepEqual(core.pieces.map((p) => p.length), [30, 30, 50, 10], 'cut at spaces, at most 50');
  assert.deepEqual(core.blank, [], 'nothing to send');
  assert.deepEqual(core.frame, [6, 1, 5, 22, 2, 67, 81]);
  assert.deepEqual(core.stop, [6, 4, 0, 0, 0]);

  // Settings: CW transmit and the keyer memory come from /cwcfg and go back with it
  const f = await page.evaluate(() => { const e = document.getElementById('cwkForm').elements;
    return [e.keyer.value, e.mem.value, e.mem.disabled]; });
  assert.deepEqual(f, ['radio', '3', false]);
  await page.evaluate(() => { const e = document.getElementById('cwkForm').elements;
    e.mem.value = '4'; e.mem.dispatchEvent(new Event('input', { bubbles: true })); });
  for (let i = 0; i < 30 && !posts.length; ++i) await page.waitForTimeout(50);
  assert.equal(posts.at(-1).keyer, 'radio');
  assert.equal(posts.at(-1).mem, 4);

  // Not authorized: nothing is sent
  await page.evaluate(() => { ft8Tx.Call.value = 'YO9VA'; });
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.length, 0);
  assert.match(await page.textContent('#cwkInfo'), /Authorize TX/);

  await page.evaluate(() => {
    document.getElementById('txPass').value = '123456';
    document.getElementById('txConnect').disabled = false;
    document.getElementById('txConnect').click();
  });
  for (let i = 0; i < 50 && !ws; ++i) await page.waitForTimeout(50);
  assert.ok(ws, 'TX WebSocket opened');
  const board = (extra) => ws.send(JSON.stringify(Object.assign({
    t: 'tx', state: 'IDLE', left_s: 0, reason: '', on_air: false, stopping: false, rx_confirmed: true, rx_paused: false,
    tx_vfo: 'main', auth: true, owner: false, error: '', swr_x100: 0, swr_raw: 0, po_raw: 0, po_valid: false,
    alc_raw: 0, alc_valid: false, ft8_owned: false, ft8_preparing: false, ft8_stale: false, ft8_sent: 0,
    ft8_reason: '', ft8_clock: 'none', cw: false, cw_line: '', cw_delay_ms: 0, cw_late: 0, cw_queued: 0,
    cw_port: true, cw_menu: 'DTR', bk_in: 1 }, extra)));
  board({});
  await page.waitForTimeout(150);

  // A short macro: one type-6 frame, FIRST, memory 4, 22 WPM, in capitals
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.length, 1);
  assert.deepEqual([frames[0].type, frames[0].flags, frames[0].mem, frames[0].wpm, frames[0].text],
    [6, 1, 4, 22, 'CQ DE YO9VA K']);
  assert.match(await page.textContent('#cwkInfo'), /radio keyer, memory 4.*CQ DE YO9VA K/);
  board({ state: 'KEYED', owner: true, cw: true, cw_line: 'RADIO', left_s: 118, cw_queued: 1 });
  await page.waitForTimeout(100);
  assert.match(await page.textContent('#cwkState'), /radio keyer · 118 s/);
  await page.waitForTimeout(300);
  assert.ok(texts.some((m) => m.t === 'hb'), 'hb while the radio keyer plays');

  // STOP: a type-6 STOP (the board sends TX0)
  await page.click('#cwkStopBtn');
  await page.waitForTimeout(50);
  const stop = frames.filter((x) => x.type === 6 && x.flags === 4);
  assert.equal(stop.length, 1, 'a radio keyer STOP');
  assert.equal(stop[0].len, 5);
  board({});

  // A long macro: pieces of at most 50 characters, only the first is FIRST; <AR> as +, <BT> as =
  frames.length = 0;
  await page.click('[data-cwk-macro="1"]');
  await page.waitForTimeout(100);
  const pieces = frames.filter((x) => x.type === 6);
  assert.ok(pieces.length >= 2, 'several pieces: ' + pieces.length);
  assert.deepEqual(pieces.map((x) => x.flags), [1, ...Array(pieces.length - 1).fill(0)]);
  assert.ok(pieces.every((x) => x.n <= 50 && x.n === x.text.length && !/^ | $/.test(x.text)));
  assert.equal(pieces.map((x) => x.text).join(' '),
    'CQ CQ CQ DE YO9VA YO9VA YO9VA PSE K + TEST TEST TEST TEST TEST TEST = END');
  // A board refusal stops it (and the page says why)
  board({ error: 'Turn BK-IN on' });
  await page.waitForTimeout(100);
  assert.match(await page.textContent('#cwkInfo'), /Turn BK-IN on/);
  assert.ok(frames.some((x) => x.type === 6 && x.flags === 4), 'STOP after a refusal');
  board({});

  // Characters the radio's keyer does not have are left out; <SK> goes as its letters
  frames.length = 0;
  await page.click('[data-cwk-macro="2"]');
  await page.waitForTimeout(100);
  assert.equal(frames.find((x) => x.type === 6 && x.flags === 1).text, 'TU 73 QRZ? SK');
  await page.click('#cwkStopBtn');
  board({});
  await page.waitForTimeout(100);

  // The paddles stay on DTR / RTS (type 5)
  frames.length = 0;
  await page.dispatchEvent('#cwkDit', 'pointerdown', { pointerId: 1, button: 0 });
  await page.waitForTimeout(30);
  await page.dispatchEvent('#cwkDit', 'pointerup', { pointerId: 1, button: 0 });
  await page.waitForTimeout(150);
  assert.ok(frames.length >= 1 && frames.every((x) => x.type === 5), 'paddles send type-5 frames');

  // Training: the sidetone only, no frame
  await page.waitForTimeout(1200);
  frames.length = 0;
  await page.check('#cwkTraining');
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.filter((x) => x.type === 6 && x.flags !== 4).length, 0, 'training sends no text');
  assert.match(await page.textContent('#cwkInfo'), /Training: CQ DE YO9VA K/);
  await page.uncheck('#cwkTraining');

  // Another radio: the page refuses (the radio keyer is the FTDX10's and the FTX-1's)
  await page.evaluate(() => { lastCatState = Object.assign({}, lastCatState, { rig: 'UNKNOWN' }); });
  frames.length = 0;
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.filter((x) => x.type === 6 && x.flags !== 4).length, 0);
  assert.match(await page.textContent('#cwkInfo'), /needs an FTDX10 or an FTX-1/);
  // The FTX-1 (owner, 2026-12-25): the same pieces go to the board
  await page.evaluate(() => { lastCatState = Object.assign({}, lastCatState, { rig: 'FTX-1' }); });
  frames.length = 0;
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  assert.ok(frames.filter((x) => x.type === 6 && x.flags !== 4).length > 0, 'FTX-1 radio keyer sends its pieces');
  assert.match(await page.textContent('#cwkInfo'), /Sending \(radio keyer/);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('CW radio keyer: type-6 pieces, STOP, refusal, paddles on DTR / RTS, training and FTX-1 passed');
})().catch((e) => { console.error(e); process.exit(1); });
