/* SPDX-License-Identifier: GPL-3.0-only */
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
  const logs = [];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/log' && route.request().method() === 'POST') {
      logs.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ready":true,"count":1}' });
    }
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
      ft8Auto = false; ft8AutoNext = ''; ft8NoReply = 0; ft8AutoQuietSince = 0; ft8AutoRetries = 0; ft8LastTryAt = 0;
      ft8Clock = 'sntp'; txKeyed = txStopping = txHeld = false;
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
  s = await page.evaluate(() => { __decode('12:01:15', -5, 'YO9VA DL1ABC 73'); return [__state(), ft8Qso.logged]; });
  assert.equal(s[0].next, '', 'nothing after 73');
  assert.equal(s[1], true, 'Auto seq logged the QSO by itself');
  await page.waitForFunction(() => /Logged DL1ABC/.test(ft8Log.Info.textContent));
  assert.equal(logs.length, 1);
  assert.deepEqual([logs[0].call, logs[0].sent, logs[0].rcvd], ['DL1ABC', '-03', '-10']);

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

  // 8. Fully automatic, as WSJT-X: one Enable TX for our CQ, then every message is armed by the page
  s = await page.evaluate(async () => {
    __reset();
    const arms = () => __sent.filter(m => m.t === 'ft8_arm').map(m => m.msg);
    const settle = () => new Promise(r => setTimeout(r, 400));   // ft8ArmMessage waits for the poll (<= 300 ms)
    ft8Tx.Message.value = 'CQ YO9VA KN35';
    updateTxControls();
    ft8Tx.Arm.click();
    await settle();
    ft8Armed = true; ft8Pending = false;                         // the board took it
    const out = {cq: arms(), auto: ft8Auto};
    // answer decoded while our CQ is on the air: the report goes to the board at once, which restarts the
    // frame with it late in the slot (or sends it in the next one); no halt, nothing waiting
    ft8FrameActive = true;
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    out.during = [arms().length, ft8AutoNext, ft8HaltAfterFrame, __sent.filter(m => m.t === 'ft8_halt').length];
    ft8Pending = false; ft8FrameActive = false;                  // the board took it; frame over
    out.report = arms().slice(-1)[0];
    __decode('12:00:45', -5, 'YO9VA DL1ABC R-10');
    ft8AutoTick(); await settle(); ft8Armed = true; ft8Pending = false;
    out.rr73 = arms().slice(-1)[0];
    __decode('12:01:15', -5, 'YO9VA DL1ABC 73');
    out.end = [ft8Auto, ft8Tx.Next.textContent];
    return out;
  });
  assert.deepEqual(s.cq, ['CQ YO9VA KN35']);
  assert.equal(s.auto, true);
  assert.deepEqual(s.during, [2, '', '', 0], 'the report replaces the CQ on the air');
  assert.equal(s.report, 'DL1ABC YO9VA -03');
  assert.equal(s.rr73, 'DL1ABC YO9VA RR73');
  assert.deepEqual(s.end, [false, 'Auto seq: QSO complete']);

  // 9. No answer: the current message is sent at most 5 times, then FT8 stops
  s = await page.evaluate(() => {
    __reset();
    ft8Auto = true;
    ft8Tx.Message.value = 'DL1ABC YO9VA -03'; __arm();
    for (let i = 0; i < 4; ++i) ft8AutoFrameSent();
    const after4 = [ft8Armed, ft8Auto];
    ft8AutoFrameSent();
    const after5 = [ft8Armed, ft8Auto, ft8HaltWhy, ft8Tx.Next.textContent];
    // Its answer to the last try, decoded just after it: the QSO goes on
    __decode('12:00:45', -5, 'YO9VA DL1ABC R-10');
    const answered = [ft8AutoNext || ft8ArmedMessage, ft8NoReply];
    ft8AutoTick();
    // No answer at all: the automatic QSO ends after the other station's slot
    __reset(); ft8Auto = true;
    ft8Tx.Message.value = 'DL1ABC YO9VA -03'; __arm();
    for (let i = 0; i < 5; ++i) ft8AutoFrameSent();
    ft8LastTryAt = Date.now() - FT8_LAST_REPLY_MS - 1;
    ft8AutoTick();
    return [after4, after5, answered, ft8LastTryAt, ft8Auto, ft8Tx.Next.textContent];
  });
  assert.deepEqual(s, [[true, true], [false, true, 'no answer from DL1ABC after 5 tries', 'Waiting for a last answer from DL1ABC…'],
                       ['DL1ABC YO9VA RR73', 0], 0, false, 'FT8 halted: no answer from DL1ABC after 5 tries']);

  // 10. A CQ is not limited: it repeats until answered or halted
  s = await page.evaluate(() => {
    __reset();
    ft8Auto = true;
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    for (let i = 0; i < 12; ++i) ft8AutoFrameSent();
    return [ft8Armed, ft8Auto];
  });
  assert.deepEqual(s, [true, true]);

  // 11. Without Enable TX (no automatic QSO running) a caller only fills the message: nothing is armed
  s = await page.evaluate(async () => {
    __reset();
    __decode('12:00:15', -3, 'YO9VA DL1ABC JO62');
    ft8AutoTick();
    await new Promise(r => setTimeout(r, 400));
    return [ft8Tx.Message.value, __sent.filter(m => m.t === 'ft8_arm').length];
  });
  assert.deepEqual(s, ['DL1ABC YO9VA -03', 0]);

  // 12. Halt ends the automatic QSO
  s = await page.evaluate(() => {
    __reset(); ft8Auto = true; ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    updateTxControls(); ft8Tx.Halt.click();
    return [ft8Auto, ft8HaltWhy];
  });
  assert.deepEqual(s, [false, 'Halt pressed']);

  // 13. Clear QSO: stops the automatic QSO and the message for that station, empties the QSO, puts CQ back
  s = await page.evaluate(() => {
    __reset(); ft8Auto = true;
    ft8Tx.Message.value = 'DL1ABC YO9VA -03'; __arm();
    ft8Tx.Clear.click();
    return [ft8Auto, ft8Armed, ft8HaltWhy, ft8Qso, ft8Log.Call.value, ft8Tx.Message.value];
  });
  assert.deepEqual(s, [false, false, 'QSO cleared', null, '', 'CQ YO9VA KN35']);
  // ... but leaves an armed CQ going
  s = await page.evaluate(() => {
    __reset(); ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    ft8Tx.Clear.click();
    return [ft8Armed, __sent.filter(m => m.t === 'ft8_halt').length];
  });
  assert.deepEqual(s, [true, 0]);

  // 14. FT8 does not need the page in front: losing the focus or hiding the page does not halt it
  s = await page.evaluate(() => {
    __reset(); ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();
    window.dispatchEvent(new Event('blur'));
    return [ft8Armed, __sent.filter(m => m.t === 'ft8_halt').length];
  });
  assert.deepEqual(s, [true, 0]);

  // 15. Our own transmissions show in red at the top of the decode list
  s = await page.evaluate(() => {
    __reset(); catTxVfo = 'main'; curFreqMain = 14074000;
    ft8ShowOwnTx('DL1ABC YO9VA -03', 1700);
    const tr = ft8Chans[0].msgBody.querySelector('tr:not(.ft8-slot-sep)');
    return [tr.className, [...tr.children].slice(1, 6).map((td) => td.textContent),
            tr.children.length === ft8Chans[0].msgBody.closest('table').tHead.rows[0].cells.length,
            getComputedStyle(tr.children[5]).color];
  });
  assert.equal(s[0], 'ft8-own-tx');
  assert.deepEqual(s[1], ['TX', '', '14.074', '1700', 'DL1ABC YO9VA -03']);
  assert.equal(s[2], true);
  assert.equal(s[3], 'rgb(252, 165, 165)');

  // 16. Stations calling us get their own colour; other messages do not
  s = await page.evaluate(() => {
    __reset(); ft8Auto = false;
    const f = ft8Chans[0];
    addFt8Message(f, '12:00:15', -3, 0.1, 1200, 'YO9VA DL1ABC JO62', 14074000);
    const me = [...f.msgBody.querySelectorAll('tr')].find((tr) => tr.children[5]?.textContent === 'YO9VA DL1ABC JO62');
    addFt8Message(f, '12:00:15', -3, 0.1, 1300, 'SP5QQ DL1ABC JO62', 14074000);
    const other = [...f.msgBody.querySelectorAll('tr')].find((tr) => tr.children[5]?.textContent === 'SP5QQ DL1ABC JO62');
    return [me.className, other.className, getComputedStyle(me.children[5]).color];
  });
  assert.deepEqual(s, ['ft8-to-me', '', 'rgb(253, 224, 71)']);

  // 17. Quick pass: only during an automatic QSO, in the other station's slots, after its last data symbol
  s = await page.evaluate(() => {
    __reset();
    const odd = new Date(Date.UTC(2026, 11, 1, 12, 0, 15, 0));    // a slot starting at :15 (odd)
    const even = new Date(Date.UTC(2026, 11, 1, 12, 0, 30, 0));
    ft8Tx.Slot.value = 'even';                                      // we transmit in even slots
    const out = {};
    out.off = ft8QuickPass(odd, 13.5);                              // no automatic QSO running
    ft8Auto = true;
    out.ownSlot = ft8QuickPass(even, 13.5);
    ft8DtMedianValue = 0.8;
    out.early = ft8QuickPass(odd, 12.9);                            // 12.02 + 0.8 + 0.15 = 12.97
    out.cq = ft8QuickPass(odd, 13.0);                               // waiting for a caller: whole band
    const q = ft8QsoWith('DL1ABC'); q.dxHz = 1500; q.dxDt = 0.3;
    out.partner = ft8QuickPass(odd, 12.5);                          // its own DT: 12.02 + 0.3 + 0.15
    out.late = ft8QuickPass(odd, 14.1);                             // the full decode runs then
    return out;
  });
  assert.deepEqual(s, { off: null, ownSlot: null, early: null, cq: { maxCand: 40, depth: 2 },
                        partner: { fMin: 1350, fMax: 1650, maxCand: 12 }, late: null });

  // 17b. A partner we answered, heard before on the band: the quick pass listens on its frequency
  s = await page.evaluate(() => {
    __reset(); ft8Auto = true; ft8Tx.Slot.value = 'even';
    ft8NoteHeard('DL6LAL', 2759, 0.9);
    ft8Qso = null; ft8QsoWith('DL6LAL');
    return ft8QuickPass(new Date(Date.UTC(2026, 11, 1, 12, 0, 15, 0)), 13.1);   // 12.02 + 0.9 + 0.15 = 13.07
  });
  assert.deepEqual(s, { fMin: 2609, fMax: 2909, maxCand: 12 });

  // 17c. No reply in the first quick pass: one more, 0.4 s later and wider, not after 13.8 s nor after a find
  s = await page.evaluate(() => {
    __reset(); ft8Auto = true; ft8Tx.Slot.value = 'even';
    const q = ft8QsoWith('DL1ABC'); q.dxHz = 1500; q.dxDt = 0.3;
    const f = { quickRuns: 1, quickRetryAt: 0, quickFound: false };
    const odd = new Date(Date.UTC(2026, 11, 1, 12, 0, 15, 0));
    ft8QuickRetry(f, false, 12.6);
    const out = { at: f.quickRetryAt, second: ft8QuickPass(odd, 13.0, 1), tooLate: ft8QuickPass(odd, 14.0, 1) };
    const g = { quickRuns: 1, quickRetryAt: 0 };
    ft8QuickRetry(g, false, 13.5);
    out.capped = g.quickRetryAt;
    const h = { quickRuns: 1, quickRetryAt: 0 };
    ft8QuickRetry(h, false, 13.81);
    out.none = h.quickRetryAt;
    const k = { quickRuns: 2, quickRetryAt: 0 };
    ft8QuickRetry(k, false, 13.0);
    out.third = k.quickRetryAt;
    const m = { quickRuns: 1, quickRetryAt: 0 };
    ft8QuickRetry(m, true, 12.6);
    out.found = [m.quickFound, m.quickRetryAt];
    ft8Qso = null;
    out.cqSecond = ft8QuickPass(odd, 13.0, 1);
    return out;
  });
  assert.deepEqual(s, { at: 13, second: { fMin: 1200, fMax: 1800, maxCand: 24 }, tooLate: null, capped: 13.8,
                        none: 0, third: 0, found: [true, 0], cqSecond: { maxCand: 60, depth: 2 } });

  // 18. A reply found by the quick pass arms our next message at once (not after the next TX status)
  s = await page.evaluate(async () => {
    __reset(); ft8Auto = true;
    ft8Tx.Message.value = 'CQ YO9VA KN35'; __arm();               // our CQ waits for its slot
    ft8Worker = null;
    const w = ft8GetWorker();
    w.onmessage({ data: { idx: 0, utc: '12:00:15', dialHz: 14074000, quick: true,
                          results: [{ snr: -3, dt: 0.8, freq: 1500, msg: 'YO9VA DL1ABC JO62' },
                                    { snr: -9, dt: 0.7, freq: 900, msg: 'CQ R3DQB KO94' }] } });
    const rows = ft8Chans[0].msgBody.querySelectorAll('tr').length;
    await new Promise(r => setTimeout(r, 400));
    return [__sent.filter(m => m.t === 'ft8_halt').length, __sent.filter(m => m.t === 'ft8_arm').map(m => m.msg),
            ft8Qso.dxHz, rows === ft8Chans[0].msgBody.querySelectorAll('tr').length];
  });
  // replaced in place on the board: no halt, one arming with the new message
  assert.deepEqual(s, [0, ['DL1ABC YO9VA -03'], 1500, true]);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 assisted sequence browser test passed');
}

main().catch(e => { console.error(e); process.exit(1); });
