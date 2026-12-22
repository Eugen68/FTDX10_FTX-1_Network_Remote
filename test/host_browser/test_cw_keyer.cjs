/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the CW keyer panel (main/web/js/cwkeyer.js). The keyer (iambic A / B, straight key,
// text to Morse), the binary type-5 frames on the TX WebSocket (paddles, a macro sent ahead in parts, STOP), the
// heartbeat while keying, a board refusal, the settings kept on the board (/cwcfg) and the on-screen paddles
// shown by default on a touch screen only.
// The TX WebSocket is mocked. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const CFG = {
  panel: true, wpm: 20, mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 0,
  macros: [
    { t: 'CQ', x: 'CQ CQ CQ DE {mycall} {mycall} K' }, { t: 'RST', x: '{call} DE {mycall} UR 599 K' },
    { t: 'E', x: 'E' }, { t: '', x: '' }, { t: '', x: '' }, { t: '', x: '' }, { t: '', x: '' }, { t: '', x: '' },
  ],
};

function parseFrame(buf) {
  const b = new Uint8Array(buf), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const elems = [];
  for (let i = 0; i < b[4]; i++) elems.push([v.getUint32(5 + 6 * i, true), v.getUint16(9 + 6 * i, true)]);
  return { type: b[0], flags: b[1] & 7, line: (b[1] >> 3) & 3, delay: 100 + 50 * (b[1] >> 5), burst: v.getUint16(2, true),
           n: b[4], elems, len: b.length };
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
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
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"tx_enabled":true,"connected":true,"rig":"FTX-1"}' });
  });
  const frames = [], texts = [];
  let ws = null;
  await page.routeWebSocket(/\/ws/, (socket) => {
    ws = socket;
    socket.onMessage((m) => { if (typeof m === 'string') texts.push(JSON.parse(m)); else frames.push(parseFrame(m)); });
  });
  // The keyer panel shows only while a receiver is on the CW decoder (owner, 2026-12-22)
  await page.addInitScript(() => localStorage.setItem('ftx1.cw', JSON.stringify({ on: [true, false] })));
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('cwKeySec').hidden, null, { timeout: 5000 });

  // ---- The keyer, alone (20 WPM: a dot is 60 ms) ----
  const core = await page.evaluate(() => {
    const C = CwKeyerCore, r = {};
    const paris = C.textElements('PARIS', 20);
    const last = paris[paris.length - 1];
    r.paris = [paris.length, last.start + last.down];                 // 14 elements, 43 dots long
    r.word = C.textElements('E E', 20).map((e) => e.start);           // a word gap is 7 dots
    const times = (t) => C.textElements(t, 20).map((e) => [e.start, e.down]);
    r.sk = times('<SK>');          // ...-.- with element spaces only
    r.skLetters = times('SK');     // S, a letter space, K
    r.prosignMix = times('E<AR>E').map((e) => e[0]);
    r.open = times('<AR').length;  // no closing bracket: A and R as letters
    let k = new C.Keyer(); k.setWpm(20);
    r.dot1 = k.paddle('L', true, 0); r.next1 = k.next();
    r.dot2 = k.step(120); k.paddle('L', false, 130); r.none = k.step(240);
    // Squeeze dit then dah, released after the dah's middle (210 ms): iambic B adds a dit, iambic A does not
    const squeeze = (modeB, liftL, liftR) => {
      const q = new C.Keyer(); q.setWpm(20); q.modeB = modeB;
      const out = [...q.paddle('L', true, 0), ...q.paddle('R', true, 10)];
      for (let t = 0; t <= 800; t += 5) {
        if (t === liftL) out.push(...q.paddle('L', false, t));
        if (t === liftR) out.push(...q.paddle('R', false, t));
        out.push(...q.step(t));
      }
      return out.map((e) => [e.start, e.down]);
    };
    r.modeB = squeeze(true, 250, 260); r.modeA = squeeze(false, 250, 260);
    // A typed on a touch screen: the dit finger lifted late, but before the dah's middle: still A, not R
    r.lateLift = squeeze(true, 150, 260);
    // A short dah touch during a dot is remembered
    k = new C.Keyer(); k.setWpm(20);
    k.paddle('L', true, 0); k.paddle('L', false, 20); k.paddle('R', true, 30); k.paddle('R', false, 40);
    r.memory = k.step(120).map((e) => [e.start, e.down]);
    // Reversed paddles: the left one sends dahs
    k = new C.Keyer(); k.setWpm(20); k.rev = true;
    r.rev = k.paddle('L', true, 0).map((e) => e.down);
    // Straight key: sent when it comes up; capped at 400 ms
    k = new C.Keyer(); k.straight = true;
    r.s1 = k.paddle('R', true, 0); r.s2 = k.paddle('R', false, 150);
    k.paddle('L', true, 300); r.s3 = k.step(700); r.s4 = k.paddle('L', false, 800); r.s5 = k.paddle('L', true, 900);
    r.s6 = k.paddle('L', false, 905);
    r.frame = [...C.frame(1, 2, 200, 7, [{ start_ms: 0, down_ms: 60 }])];
    return r;
  });
  assert.deepEqual(core.paris, [14, 43 * 60]);
  assert.deepEqual(core.word, [0, 8 * 60], 'E, a 7-dot word gap, E');
  assert.deepEqual(core.sk, [[0, 60], [120, 60], [240, 60], [360, 180], [600, 60], [720, 180]],
    '<SK> is one character: no letter space between S and K');
  assert.equal(core.skLetters[3][0], 300 + 180, 'SK as letters keeps the 3-dot letter space');
  assert.deepEqual(core.prosignMix, [0, 240, 360, 600, 720, 960, 1200],
    'E, <AR> (.-.-.) with letter spaces around it, E');
  assert.equal(core.open, 5, 'an unclosed < is skipped');
  assert.deepEqual(core.dot1, [{ start: 0, down: 60 }]);
  assert.equal(core.next1, 30, 'the middle of the dit (Iambic B decision)');
  assert.deepEqual(core.dot2, [{ start: 120, down: 60 }]);
  assert.deepEqual(core.none, []);
  assert.deepEqual(core.modeB, [[0, 60], [120, 180], [360, 60]], 'iambic B: dit, dah, dit');
  assert.deepEqual(core.modeA, [[0, 60], [120, 180]], 'iambic A: dit, dah');
  assert.deepEqual(core.lateLift, [[0, 60], [120, 180]], 'A, not R');
  assert.deepEqual(core.memory, [[120, 180]], 'dah memory');
  assert.deepEqual(core.rev, [180]);
  assert.deepEqual([core.s1, core.s2], [[], [{ start: 0, down: 150 }]]);
  assert.deepEqual([core.s3, core.s4], [[{ start: 300, down: 400 }], []], 'a held straight key stops at 400 ms');
  assert.deepEqual([core.s5, core.s6], [[], [{ start: 900, down: 10 }]], 'the shortest element is 10 ms');
  assert.deepEqual(core.frame, [5, 1 | 2 << 3 | 2 << 5, 7, 0, 1, 0, 0, 0, 0, 60, 0]);

  // ---- The panel ----
  assert.equal(await page.textContent('[data-cwk-macro="0"]'), 'CQ');
  assert.equal(await page.textContent('[data-cwk-macro="3"]'), 'M4');
  assert.equal(await page.isDisabled('[data-cwk-macro="3"]'), true, 'an empty macro is off');
  // Macro tooltips: {mycall} / {call} filled in when known, left as written otherwise
  assert.equal(await page.getAttribute('[data-cwk-macro="1"]', 'title'), '{call} DE {mycall} UR 599 K');
  await page.evaluate(() => { ft8Tx.Call.value = 'yo9va'; document.getElementById('cwkCall').value = 'dl1abc'; });
  await page.dispatchEvent('[data-cwk-macro="1"]', 'pointerenter');
  assert.equal(await page.getAttribute('[data-cwk-macro="1"]', 'title'), 'DL1ABC DE YO9VA UR 599 K',
    'the tooltip shows My call and the To call');
  await page.evaluate(() => { ft8Tx.Call.value = ''; document.getElementById('cwkCall').value = ''; });
  await page.dispatchEvent('[data-cwk-macro="1"]', 'focus');
  assert.equal(await page.getAttribute('[data-cwk-macro="1"]', 'title'), '{call} DE {mycall} UR 599 K');
  assert.equal(await page.evaluate(() => { document.getElementById('stationQth').value = 'Bacau';
    const out = cwkExpand('QTH {qth} {QTH}'); document.getElementById('stationQth').value = ''; return out; }),
    'QTH BACAU BACAU', '{qth} is the QTH of Settings → Station');
  // Training: the keyer runs, nothing is sent
  await page.check('#cwkTraining');
  await page.dispatchEvent('#cwkDit', 'pointerdown', { pointerId: 1, button: 0 });
  await page.waitForTimeout(50);
  await page.dispatchEvent('#cwkDit', 'pointerup', { pointerId: 1, button: 0 });
  await page.waitForTimeout(200);
  assert.equal(frames.length, 0, 'training sends nothing');
  await page.uncheck('#cwkTraining');
  // Not authorized: nothing is sent, the page says why
  await page.dispatchEvent('#cwkDit', 'pointerdown', { pointerId: 1, button: 0 });
  await page.dispatchEvent('#cwkDit', 'pointerup', { pointerId: 1, button: 0 });
  await page.waitForTimeout(200);
  assert.equal(frames.length, 0);
  assert.match(await page.textContent('#cwkInfo'), /Authorize TX/);

  // Authorize TX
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
  assert.match(await page.textContent('#cwkState'), /PC KEYING DTR/);

  // A dit: one frame, first of a burst, line Auto, delay 200 ms
  await page.dispatchEvent('#cwkDit', 'pointerdown', { pointerId: 1, button: 0 });
  await page.waitForTimeout(30);
  await page.dispatchEvent('#cwkDit', 'pointerup', { pointerId: 1, button: 0 });
  await page.waitForTimeout(150);
  assert.equal(frames.length, 1);
  assert.deepEqual([frames[0].type, frames[0].flags, frames[0].line, frames[0].delay, frames[0].n], [5, 1, 0, 200, 1]);
  assert.deepEqual(frames[0].elems, [[0, 60]]);
  // Held: dits 120 ms apart, in the same burst
  await page.dispatchEvent('#cwkDit', 'pointerdown', { pointerId: 1, button: 0 });
  await page.waitForTimeout(300);
  await page.dispatchEvent('#cwkDit', 'pointerup', { pointerId: 1, button: 0 });
  await page.waitForTimeout(200);
  const held = frames.slice(1);
  assert.ok(held.length >= 2, 'several dits while held');
  assert.equal(held[0].flags, 0, 'the same burst (less than 1 s idle)');
  for (let i = 1; i < held.length; i++) assert.equal(held[i].elems[0][0] - held[i - 1].elems[0][0], 120);
  // The heartbeat is sent while keying
  await page.waitForTimeout(300);
  assert.ok(texts.some((m) => m.t === 'hb'), 'hb while the CW keyer is busy');

  // ---- Macros ----
  await page.click('[data-cwk-macro="1"]');
  assert.match(await page.textContent('#cwkInfo'), /Enter the call/);
  await page.evaluate(() => { ft8Tx.Call.value = 'YO9VA'; });
  frames.length = 0;
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  assert.equal(frames.length, 1, 'the first part of the macro at once');
  assert.equal(frames[0].flags, 1, 'a new burst, not the last part');
  assert.ok(frames[0].n > 10 && frames[0].elems.at(-1)[0] < 3100, 'about 3 s of CW ahead: ' + frames[0].n);
  assert.match(await page.textContent('#cwkInfo'), /CQ CQ CQ DE YO9VA YO9VA K/);
  await page.waitForTimeout(700);
  assert.ok(frames.length >= 2 && frames[1].flags === 0, 'more parts as the time comes');
  // STOP: the board empties its queue
  await page.click('#cwkStopBtn');
  await page.waitForTimeout(50);
  assert.deepEqual([frames.at(-1).flags, frames.at(-1).n], [4, 0]);
  const afterStop = frames.length;
  await page.waitForTimeout(600);
  assert.equal(frames.length, afterStop, 'nothing more after STOP');

  // A short macro is sent whole: first and last part in one frame
  frames.length = 0;
  await page.click('[data-cwk-macro="2"]');
  await page.waitForTimeout(100);
  assert.deepEqual([frames[0].flags, frames[0].n], [3, 1]);

  // A refusal from the board stops a macro and is shown
  frames.length = 0;
  await page.click('[data-cwk-macro="0"]');
  await page.waitForTimeout(100);
  board({ error: 'Turn BK-IN on', bk_in: 0 });
  await page.waitForTimeout(150);
  assert.equal(await page.textContent('#cwkInfo'), 'Turn BK-IN on');
  assert.deepEqual([frames.at(-1).flags, frames.at(-1).n], [4, 0], 'STOP after the refusal');
  const afterRefusal = frames.length;
  await page.waitForTimeout(600);
  assert.equal(frames.length, afterRefusal);

  // The board's session shown in the panel
  board({ state: 'KEYED', cw: true, cw_line: 'DTR', left_s: 118, cw_late: 2 });
  await page.waitForTimeout(150);
  assert.match(await page.textContent('#cwkState'), /keying DTR · 118 s · 2 late/);
  board({});

  // ---- Settings (kept on the board) ----
  await page.click('#cwkFaster');
  await page.waitForTimeout(400);
  assert.equal(posts.length, 0, 'no flash write right after keying');
  await page.waitForTimeout(2600);
  assert.equal(posts.at(-1).wpm, 21);
  assert.equal(await page.textContent('#cwkWpm'), '21 WPM');
  await page.evaluate(() => {
    const f = document.getElementById('cwkForm').elements;
    f.line.value = 'dtr';
    f.x3.value = 'qrz? #b\\ <KN>';
    f.t3.value = 'qrz';
    f.x3.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(800);
  assert.equal(posts.at(-1).line, 'dtr');
  assert.deepEqual(posts.at(-1).macros[3], { t: 'qrz', x: 'qrz? b <KN>' }, 'only the characters the board keeps');
  assert.equal(await page.textContent('[data-cwk-macro="3"]'), 'qrz');
  frames.length = 0;
  await page.dispatchEvent('#cwkDah', 'pointerdown', { pointerId: 2, button: 0 });
  await page.waitForTimeout(30);
  await page.dispatchEvent('#cwkDah', 'pointerup', { pointerId: 2, button: 0 });
  await page.waitForTimeout(250);
  assert.equal(frames[0].line, 2, 'line DTR in the frame');
  assert.equal(frames[0].elems[0][1], Math.floor(3600 / 21), 'a dah at 21 WPM (whole ms, as in Java)');
  // TX / mic: the panel off
  await page.evaluate(() => { const b = document.getElementById('cwkPanelShown'); b.checked = false; b.dispatchEvent(new Event('change')); });
  await page.waitForTimeout(3000);   // saved once the keyer has been idle 2.5 s
  assert.equal(posts.at(-1).panel, false);
  assert.equal(await page.isHidden('#cwKeySec'), true);

  // On-screen paddles: hidden by default on a PC (fine pointer), the choice kept in this browser
  const paddles = () => page.evaluate(() => [document.getElementById('cwkPaddles').hidden,
    document.getElementById('cwkPaddlesShown').checked, localStorage.getItem('cwkPaddles')]);
  assert.deepEqual(await paddles(), [true, false, null], 'no on-screen paddles by default on a PC');
  await page.evaluate(() => { const b = document.getElementById('cwkPaddlesShown'); b.checked = true; b.dispatchEvent(new Event('change')); });
  assert.deepEqual(await paddles(), [false, true, '1'], 'paddles shown on request, kept in this browser');
  await page.reload();
  await page.waitForFunction(() => document.getElementById('cwkPaddlesShown').checked, null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.getElementById('cwkPaddles').hidden), false, 'the choice survives a reload');
  // A touch screen shows them by default
  const phone = await browser.newPage({ viewport: { width: 400, height: 800 }, hasTouch: true, isMobile: true });
  phone.on('pageerror', e => errors.push(e.message));
  await phone.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    return route.fulfill({ status: 404, body: '' });
  });
  await phone.goto('http://localhost/');
  assert.deepEqual(await phone.evaluate(() => [document.getElementById('cwkPaddles').hidden,
    document.getElementById('cwkPaddlesShown').checked]), [false, true], 'on-screen paddles by default on a touch screen');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('CW keyer (iambic A / B, straight key, frames, macros, STOP, refusal, settings, on-screen paddles, macro tooltips) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
