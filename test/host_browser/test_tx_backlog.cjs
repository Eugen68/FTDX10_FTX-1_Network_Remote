/* SPDX-License-Identifier: MIT */
// Browser regression test for the TX speech backlog: speech captured between the PTT press and
// the confirmed key is sent once keyed (leading silence dropped), and the added delay is paid
// back by skipping silent frames. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const html = fs.readFileSync(path.join(__dirname, '../../main/index.html'), 'utf8');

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
  await page.bringToFront();

  // Each frame carries its index in sample 0, so the test sees which frames were sent.
  const run = (script) => page.evaluate(script);
  await run(() => { window.__setup = () => {
    window.__sent = [];
    txSocket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send(data) {
      const v = new DataView(data);
      window.__sent.push(v.getInt16(2, true), v.getInt16(2 + 640, true));
    } };
    txTone.value = 'voice';
    txHeld = true; txKeyed = false; txOwnsKey = false; txStopping = false;
    pendingMicFrame = null; micBacklog = []; micDebt = 0;
    window.__frame = (n, db) => { const pcm = new Int16Array(320); pcm[0] = n; sendMicFrame(pcm, db === null ? 0 : 10 ** (db / 20)); };
    window.__key = () => { txKeyed = true; txOwnsKey = true; };
  }; });
  // The page's own timers (CAT poll, TX socket) run between evaluate() calls, so each case
  // sets its state and runs in one evaluate().

  // 1. Operator speaks at once: 5 silent frames, then speech from frame 5 while the radio keys.
  let sent = await run(() => {
    __setup();
    for (let n = 0; n < 5; ++n) __frame(n, null);
    for (let n = 5; n < 15; ++n) __frame(n, -40);
    __key();
    __frame(15, -40); __frame(16, -40);
    const burst = __sent.slice(), debt = micDebt;
    // Then a pause: silent frames are skipped until the delay is paid back, then sent again.
    __sent.length = 0;
    for (let n = 100; n < 120; ++n) __frame(n, null);
    return [burst, debt, __sent.slice(), micDebt];
  });
  // One silent frame before the onset is kept; 4..15 sent in order, 16 waits for its pair.
  assert.deepEqual(sent[0], [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(sent[1], 11);
  sent = sent.slice(2);
  assert.equal(sent[1], 0);
  assert.equal(sent[0][0], 16, 'the frame left from the burst pairs with the first frame after the debt');
  assert.deepEqual(sent[0].slice(1), [111, 112, 113, 114, 115, 116, 117, 118, 119]);

  // 2. Operator waits for red: only silence before the key, nothing extra is sent.
  sent = await run(() => {
    __setup();
    for (let n = 0; n < 10; ++n) __frame(n, -70);
    __key();
    for (let n = 10; n < 14; ++n) __frame(n, -40);
    return [__sent.slice(), micDebt];
  });
  assert.deepEqual(sent, [[10, 11, 12, 13], 0]);

  // 3. Long wait while speaking: only the last 400 ms are kept.
  sent = await run(() => {
    __setup();
    for (let n = 0; n < 40; ++n) __frame(n, -40);
    __key();
    __frame(40, -40);
    return [__sent.slice(), micDebt];
  });
  assert.deepEqual(sent[0], Array.from({ length: 20 }, (_, i) => 20 + i));
  assert.equal(sent[1], 20);

  // 4. Release before the key drops the backlog.
  sent = await run(() => {
    __setup();
    for (let n = 0; n < 10; ++n) __frame(n, -40);
    releasePtt();
    return [micBacklog.length, micDebt, __sent.length];
  });
  assert.deepEqual(sent, [0, 0, 0]);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('TX speech backlog browser test passed');
}

main().catch(e => { console.error(e); process.exit(1); });
