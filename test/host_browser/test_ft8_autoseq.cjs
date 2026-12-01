/* SPDX-License-Identifier: MIT */
// Browser regression test for the assisted FT8 QSO sequence (phase 5c): each decode of the QSO partner fills
// the next message and the slot; the page never arms by itself, it only halts a message the partner has
// moved past. Run with: sh test/host_browser/run.sh (Playwright + Chromium required).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

async function main() {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.evaluate(() => {
    window.__sent = [];
    txSocket = { readyState: WebSocket.OPEN, send: m => window.__sent.push(JSON.parse(m)), close() {} };
    window.__reset = () => {
      __sent.length = 0;
      txAuthenticated = true; ft8Armed = ft8Pending = false; ft8ArmedMessage = ''; ft8WasOnAir = false;
      ft8FrameActive = false; ft8HaltAfterFrame = ''; ft8HaltWhy = '';
      ft8Tx.Call.value = 'YO9VA'; ft8Tx.Grid.value = 'KN35'; ft8Tx.Auto.checked = true;
      ft8Tx.Message.value = ''; ft8Qso = null; showFt8Next(''); showFt8Qso();
      catTxVfo = 'main'; curFreqMain = 14074000;
    };
    // A decode as the decoder hands it to the page, through the real path
    window.__decode = (utc, snr, msg) => ft8AutoSequence(ft8LogDecoded(msg, snr, utc), msg);
    // What Enable TX does once the board answers: the message is armed
    window.__arm = () => { ft8ArmedMessage = ft8Tx.Message.value.trim().toUpperCase(); ft8Armed = true;
                           ft8LogTransmitted(ft8ArmedMessage, 1500); };
    window.__state = () => ({ msg: ft8Tx.Message.value, slot: ft8Tx.Slot.value, next: ft8Tx.Next.hidden ? '' : ft8Tx.Next.textContent,
                             halts: __sent.filter(m => m.t === 'ft8_halt').length, arms: __sent.filter(m => m.t === 'ft8_arm').length,
                             armed: ft8Armed });
  });

  // 1. Our CQ is answered (we transmit in the even slot, they answer in the odd one)
  let s = await page.evaluate(() => {
    __reset();
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    return __state();
  });
  assert.equal(s.msg, 'DL1ABC YO9VA -03');
  assert.equal(s.slot, 'even');
  assert.equal(s.halts, 1, 'our CQ is halted when someone answers');
  assert.equal(s.arms, 0, 'the page never arms by itself');
  assert.match(s.next, /Next: DL1ABC YO9VA -03/);
  s = await page.evaluate(() => {
    __arm(); __decode('12:00:45', -5, 'YO9VA DL1ABC R-10');
    return __state();
  });
  assert.equal(s.msg, 'DL1ABC YO9VA RR73');
  assert.equal(s.halts, 2);
  // RR73 goes out once: the repeats are halted when the first frame has left the air
  s = await page.evaluate(() => {
    __arm(); ft8WasOnAir = true;
    const before = __sent.filter(m => m.t === 'ft8_halt').length;
    // the board's state after the frame: on_air false, still owned
    const onAir = false;
    if (ft8WasOnAir && !onAir && ft8Armed && / (RR)?73$/.test(ft8ArmedMessage)) { haltFt8(); ft8Armed = false; }
    return [__sent.filter(m => m.t === 'ft8_halt').length - before, ft8Armed];
  });
  assert.deepEqual(s, [1, false]);
  s = await page.evaluate(() => { __decode('12:01:15', -5, 'YO9VA DL1ABC 73'); return [__state(), ft8Log.Save.classList.contains('ft8-log-ready')]; });
  assert.equal(s[0].next, '', 'nothing after 73');
  assert.equal(s[1], true, 'the QSO is ready to log');

  // 2. Answering a CQ: their report gives R+our report, then 73 after their RR73
  s = await page.evaluate(() => {
    __reset();
    const q = ft8QsoWith('YO3ABC'); q.grid = 'KN34'; q.dxOdd = true; ft8Tx.Slot.value = 'even';
    ft8Tx.Message.value = 'YO3ABC YO9VA KN35'; __arm();
    __decode('12:00:15', -12, 'YO9VA YO3ABC -07');
    const a = __state();
    __arm(); __decode('12:00:45', -11, 'YO9VA YO3ABC RR73');
    return [a, __state()];
  });
  assert.equal(s[0].msg, 'YO3ABC YO9VA R-12');
  assert.equal(s[0].slot, 'even');
  assert.equal(s[1].msg, 'YO3ABC YO9VA 73');
  assert.equal(s[1].arms, 0);

  // 3. A duplicate decode (MAIN + SUB) changes nothing; another caller is ignored
  s = await page.evaluate(() => {
    __reset();
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    __arm();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    const dup = __state();
    __decode('12:00:15', -9, 'YO9VA F4XYZ JN18');
    return [dup, __state()];
  });
  assert.equal(s[0].halts, 1, 'the duplicate does not halt the message just armed');
  assert.equal(s[1].msg, 'DL1ABC YO9VA -03', 'another caller does not take over');

  // 4. Auto seq off, or a message the operator armed for something else: untouched
  s = await page.evaluate(() => {
    __reset(); ft8Tx.Auto.checked = false;
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    const off = __state();
    __reset();
    ft8Tx.Message.value = 'SP5QQ YO9VA KN35'; __arm();
    ft8Qso = null;
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    return [off, __state()];
  });
  assert.equal(s[0].msg, 'CQ YO9VA KN35');
  assert.equal(s[0].halts, 0);
  assert.equal(s[1].halts, 0, 'a message for another station is not halted');
  assert.equal(s[1].msg, 'SP5QQ YO9VA KN35');

  // 5. An old QSO must not block a new caller (the bug seen on the radio: someone answered our CQ, no next message)
  s = await page.evaluate(() => {
    const out = {};
    // a) an unfinished QSO is dropped when we call CQ again
    __reset();
    ft8Tx.Message.value = 'SP5QQ YO9VA -05'; __arm(); ft8Armed = false;
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    out.afterCq = ft8Tx.Message.value;
    // b) an unfinished QSO with no news for more than 3 minutes no longer blocks
    __reset();
    ft8Tx.Message.value = 'SP5QQ YO9VA -05'; __arm(); ft8Armed = false;
    ft8Qso.last -= 181000;
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    out.stale = ft8Tx.Message.value;
    // c) a recent unfinished one still blocks
    __reset();
    ft8Tx.Message.value = 'SP5QQ YO9VA -05'; __arm(); ft8Armed = false;
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    out.recent = ft8Tx.Message.value;
    // d) a finished, unlogged QSO holds the log row for a minute, then a caller takes over with a note
    __reset();
    const q = ft8QsoWith('SP5QQ'); q.sent = '-05'; q.rcvd = '-07'; q.done = true; q.off = Date.now(); showFt8Qso();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    out.held = ft8Log.Call.value;
    q.off -= 61000;
    __decode('12:00:45', -3, 'YO9VA DL1ABC JO62');
    out.after = [ft8Log.Call.value, ft8Tx.Message.value, ft8Log.Info.textContent];
    return out;
  });
  assert.equal(s.afterCq, 'DL1ABC YO9VA -03');
  assert.equal(s.stale, 'DL1ABC YO9VA -03');
  assert.equal(s.recent, 'SP5QQ YO9VA -05');
  assert.equal(s.held, 'SP5QQ');
  assert.deepEqual(s.after, ['DL1ABC', 'DL1ABC YO9VA -03', 'QSO with SP5QQ was not logged']);

  // 6. The reply is decoded while our frame is on the air (0.5-1 s into our slot): the frame is not cut,
  //    the obsolete message stops after it (seen on the radio as "goes on air, then FT8 halted")
  s = await page.evaluate(() => {
    __reset();
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    ft8FrameActive = true;
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    const during = [__sent.filter(m => m.t === 'ft8_halt').length, ft8HaltAfterFrame, ft8Tx.Message.value, ft8Armed];
    // the board's state after the frame (same two lines as the TX socket handler)
    ft8FrameActive = false;
    if (ft8HaltAfterFrame && !ft8FrameActive) haltFt8(ft8HaltAfterFrame);
    return [during, __sent.filter(m => m.t === 'ft8_halt').length, ft8HaltWhy, ft8Armed];
  });
  assert.deepEqual(s[0], [0, 'Auto seq: next message ready', 'DL1ABC YO9VA -03', true]);
  assert.deepEqual(s.slice(1), [1, 'Auto seq: next message ready', false]);

  // 7. PTT key set to Enter: Enter on the focused Enable TX arms FT8 and does not key PTT (its release would
  //    send PTT off, which halts FT8)
  s = await page.evaluate(() => {
    __reset();
    pttKeySel.value = 'Enter';
    ft8Tx.Arm.focus();
    ft8Tx.Arm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    const held = txHeld;
    ft8Tx.Arm.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    pttKeySel.value = '';
    return [held, __sent.filter(m => m.t === 'ptt').length];
  });
  assert.deepEqual(s, [false, 0]);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 assisted sequence browser test passed');
}

main().catch(e => { console.error(e); process.exit(1); });
