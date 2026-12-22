/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the RTTY keyer panel (main/web/js/rttykeyer.js). Macros and free text go as binary type-6
// frames with the RTTY flag (no speed, pieces of at most 50 characters cut at spaces, the Baudot characters only),
// STOP sends an RTTY STOP, a board refusal stops it, the panel shows on an FTDX10 only, and the RTTY macros are kept
// with the CW keyer's settings (/cwcfg: rpanel, rmacros). The TX WebSocket is mocked. Run: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const M = (t, x) => ({ t, x });
const CFG = {
  panel: false, wpm: 20, mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 0, keyer: 'page', mem: 2,
  macros: Array.from({ length: 8 }, () => M('', '')),
  rpanel: true,
  rmacros: [M('CQ', 'cq cq de {mycall} {mycall} pse k'), M('RST', '{call} DE {mycall} UR 599 599 <BT> = + TU'),
    M('LONG', 'RYRY ' + 'TEST '.repeat(20) + 'END'), M('', ''), M('', ''), M('', ''), M('', ''), M('', '')],
};

function parse(buf) {
  const b = new Uint8Array(buf);
  return { type: b[0], flags: b[1], mem: b[2], wpm: b[3], n: b[4], text: String.fromCharCode(...b.slice(5)) };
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
  // The RTTY keyer panel shows only while a receiver is on the RTTY decoder (owner, 2026-12-22)
  await page.addInitScript(() => localStorage.setItem('ftx1.rtty', JSON.stringify({ on: [true, false] })));
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('rttyKeySec').hidden, null, { timeout: 5000 });
  assert.equal(await page.isHidden('#cwKeySec'), true, 'the CW panel follows its own check box');

  // ---- The pure part ----
  const core = await page.evaluate(() => {
    const C = RttyKeyerCore;
    return {
      text: C.text("cq <SK> = + ; @ 599 (qrz?) it's a/b"),
      pieces: C.pieces('A'.repeat(30) + ' ' + 'B'.repeat(30) + ' ' + 'C'.repeat(60)),
      blank: C.pieces(' = + ; '),
      frame: [...C.frame(1, 3, 'CQ')],
      stop: [...C.frame(4, 0, '')],
      ms: [C.ms('CQ'), C.ms('CQ 599')],
    };
  });
  assert.equal(core.text, "CQ SK 599 (QRZ?) IT'S A/B");
  assert.deepEqual(core.pieces.map((p) => p.length), [30, 30, 50, 10]);
  assert.deepEqual(core.blank, []);
  assert.deepEqual(core.frame, [6, 9, 3, 0, 2, 67, 81]);
  assert.deepEqual(core.stop, [6, 12, 0, 0, 0]);
  assert.deepEqual(core.ms, [6 * 165, 11 * 165]);

  // The panel: titles from rmacros, an empty macro is off
  assert.equal(await page.textContent('[data-rtk-macro="0"]'), 'CQ');
  assert.equal(await page.isDisabled('[data-rtk-macro="3"]'), true);
  // Settings: the RTTY macro editor and the check box save with /cwcfg
  assert.equal(await page.evaluate(() => document.getElementById('rtkForm').elements.x0.value), 'cq cq de {mycall} {mycall} pse k');
  await page.evaluate(() => { const e = document.getElementById('rtkForm').elements;
    e.t3.value = 'QRZ'; e.x3.value = 'QRZ? DE {mycall} K#'; e.x3.dispatchEvent(new Event('input', { bubbles: true })); });
  for (let i = 0; i < 30 && !posts.length; ++i) await page.waitForTimeout(50);
  assert.deepEqual(posts.at(-1).rmacros[3], { t: 'QRZ', x: 'QRZ? DE {mycall} K' }, 'kept on the board, cleaned');
  assert.equal(posts.at(-1).rpanel, true);
  assert.equal(await page.textContent('[data-rtk-macro="3"]'), 'QRZ');

  // Not authorized: nothing is sent
  await page.evaluate(() => { ft8Tx.Call.value = 'YO9VA'; });
  await page.click('[data-rtk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.length, 0);
  assert.match(await page.textContent('#rtkInfo'), /Authorize TX/);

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

  // CQ: one RTTY frame, FIRST, memory 2, no speed, in capitals
  await page.click('[data-rtk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.length, 1);
  assert.deepEqual([frames[0].type, frames[0].flags, frames[0].mem, frames[0].wpm, frames[0].text],
    [6, 9, 2, 0, 'CQ CQ DE YO9VA YO9VA PSE K']);
  assert.match(await page.textContent('#rtkInfo'), /RTTY, memory 2.*CQ CQ DE YO9VA/);
  board({ state: 'KEYED', owner: true, cw: true, cw_line: 'RTTY', left_s: 117, cw_queued: 1 });
  await page.waitForTimeout(100);
  assert.match(await page.textContent('#rtkState'), /sending · 117 s/);
  assert.doesNotMatch(await page.textContent('#cwkState'), /keying/, 'not shown as a CW session');
  await page.waitForTimeout(300);
  assert.ok(texts.some((m) => m.t === 'hb'), 'hb while the RTTY keyer sends');
  // STOP
  await page.click('#rtkStopBtn');
  await page.waitForTimeout(50);
  assert.deepEqual([frames.at(-1).flags, frames.at(-1).n], [12, 0], 'an RTTY STOP');
  board({});

  // {call} needs To; characters Baudot lacks are left out
  frames.length = 0;
  await page.click('[data-rtk-macro="1"]');
  assert.match(await page.textContent('#rtkInfo'), /Enter the call/);
  await page.fill('#rtkCall', 'dl1abc');
  await page.click('[data-rtk-macro="1"]');
  await page.waitForTimeout(100);
  assert.equal(frames[0].text, 'DL1ABC DE YO9VA UR 599 599 BT TU');
  await page.click('#rtkStopBtn');
  board({});

  // A long macro: pieces of at most 50, the first one FIRST; a refusal stops it
  frames.length = 0;
  await page.click('[data-rtk-macro="2"]');
  await page.waitForTimeout(100);
  const pieces = frames.filter((x) => x.n > 0);
  assert.ok(pieces.length >= 2 && pieces.every((x) => x.n <= 50 && (x.flags & 8)));
  assert.deepEqual(pieces.map((x) => x.flags & 1), [1, ...Array(pieces.length - 1).fill(0)]);
  assert.equal(pieces.map((x) => x.text).join(' '), 'RYRY ' + 'TEST '.repeat(20) + 'END');
  board({ error: 'Set MAIN mode to RTTY' });
  await page.waitForTimeout(100);
  assert.match(await page.textContent('#rtkInfo'), /Set MAIN mode to RTTY/);
  assert.equal(frames.at(-1).flags, 12, 'STOP after a refusal');
  board({});

  // Free text with Enter
  frames.length = 0;
  await page.fill('#rtkText', 'tu 73');
  await page.press('#rtkText', 'Enter');
  await page.waitForTimeout(100);
  assert.equal(frames[0].text, 'TU 73');
  await page.click('#rtkStopBtn');
  board({});

  // FSK (DTR / RTS): the setting is kept on the board; frames carry the FSK flag and the lines (shift, PTT the other)
  await page.evaluate(() => { const e = document.getElementById('rtkForm').elements.rkey;
    e.value = 'fsk'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  for (let i = 0; i < 120 && posts.at(-1).rkey !== 'fsk'; ++i) await page.waitForTimeout(50);
  assert.equal(posts.at(-1).rkey, 'fsk');
  frames.length = 0;
  await page.click('[data-rtk-macro="0"]');
  await page.waitForTimeout(100);
  assert.deepEqual([frames[0].flags, frames[0].mem, frames[0].wpm, frames[0].text],
    [1 | 8 | 16, 2 | (1 << 2), 0, 'CQ CQ DE YO9VA YO9VA PSE K'], 'FSK, shift DTR, PTT RTS');
  assert.match(await page.textContent('#rtkInfo'), /RTTY FSK, shift DTR, PTT RTS/);
  board({ state: 'KEYED', owner: true, cw: true, cw_line: 'FSK', left_s: 110, cw_queued: 40 });
  await page.waitForTimeout(100);
  assert.match(await page.textContent('#rtkState'), /sending · 110 s/);
  assert.doesNotMatch(await page.textContent('#cwkState'), /keying/, 'an FSK session is not the CW keyer\'s');
  await page.click('#rtkStopBtn');
  await page.waitForTimeout(50);
  assert.deepEqual([frames.at(-1).flags, frames.at(-1).n], [4 | 8 | 16, 0], 'an FSK STOP');
  board({});
  await page.evaluate(() => { const e = document.getElementById('rtkForm').elements.rshift;
    e.value = 'rts'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  for (let i = 0; i < 120 && posts.at(-1).rshift !== 'rts'; ++i) await page.waitForTimeout(50);
  frames.length = 0;
  await page.fill('#rtkText', 'tu');
  await page.press('#rtkText', 'Enter');
  await page.waitForTimeout(100);
  assert.equal(frames[0].mem, 1 | (2 << 2), 'shift RTS, PTT DTR');
  await page.click('#rtkStopBtn');
  board({});
  const lines = await page.evaluate(() => [RttyKeyerCore.lines('dtr'), RttyKeyerCore.lines('rts')]);
  assert.deepEqual(lines, [6, 9]);

  // Another radio: the panel hides
  await page.evaluate(() => { lastCatState = Object.assign({}, lastCatState, { rig: 'FTX-1' }); rtkApplyCfg(); });
  assert.equal(await page.isHidden('#rttyKeySec'), true, 'FTDX10 only');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('RTTY keyer: RTTY frames, pieces, Baudot characters, STOP, refusal, settings, FSK and FTDX10 only passed');
})().catch((e) => { console.error(e); process.exit(1); });
