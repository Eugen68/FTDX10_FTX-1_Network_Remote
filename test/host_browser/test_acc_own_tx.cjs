/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: ACC scope rows that arrive while we transmit (the radio shows our own signal and a raised
// floor across the span) are left out of the waterfall and do not move its scale; rows resume shortly after.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const r = await page.evaluate(async () => {
    const frame = (level) => {
      const buf = new ArrayBuffer(28 + ACC_POINTS);
      const dv = new DataView(buf);
      dv.setUint8(0, 0xAC);
      dv.setUint32(12, 7074000, true); dv.setUint32(16, 20000, true);
      dv.setUint16(24, ACC_POINTS, true);
      new Uint8Array(buf, 28).fill(level);
      return dv;
    };
    accState.pending.length = 0;
    for (let i = 0; i < 5; ++i) accOnRecord(frame(40), 0, ACC_POINTS);
    const out = { rx: accState.pending.length, floor: accState.floor };
    showTransmitState(true, 'main');                  // our frame on the air
    for (let i = 0; i < 10; ++i) accOnRecord(frame(200), 0, ACC_POINTS);
    out.tx = accState.pending.length;
    out.floorTx = accState.floor;
    showTransmitState(false);
    accOnRecord(frame(200), 0, ACC_POINTS);           // the tail just after: still left out
    out.tail = accState.pending.length;
    await new Promise((done) => setTimeout(done, ACC_TX_TAIL_MS + 50));
    accOnRecord(frame(40), 0, ACC_POINTS);
    out.after = accState.pending.length;
    out.levelAfter = accState.pending[accState.pending.length - 1][0];
    return out;
  });
  assert.equal(r.rx, 5);
  assert.equal(r.tx, 5, 'no rows while transmitting');
  assert.equal(r.floorTx, r.floor, 'scale unchanged while transmitting');
  assert.equal(r.tail, 5);
  assert.equal(r.after, 6);
  assert.equal(r.levelAfter, 40, 'the refined level was not pulled up by the transmission');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('ACC waterfall leaves out our own transmission browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
