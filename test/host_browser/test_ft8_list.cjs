/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the FT8 list in blocks per slot, newest on top, each under a separator with the
// slot's UTC (as WSJT-X separates its periods); our transmission and a late decode land in the right block.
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
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav' || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const rows = await page.evaluate(() => {
    const f = ft8Chans[0];
    addFt8Message(f, '12:00:00', -5, 0.1, 1200, 'CQ YO3ABC KN34', 14074000);
    addFt8Message(f, '12:00:00', -9, 0.2, 900, 'SP5QQ DL1ABC JO62', 14074000);
    addFt8Message(f, '12:00:15', -3, 0.1, 1500, 'CQ R3DQB KO94', 14074000);
    // our transmission in the 12:00:30 slot shows before the 12:00:15 slot's last decode arrives
    const real = Date.now;
    Date.now = () => Date.UTC(2026, 11, 1, 12, 0, 30, 500);
    ft8ShowOwnTx('YO3ABC YO9VA -05', 1700);
    Date.now = real;
    addFt8Message(f, '12:00:15', -12, 0.0, 600, 'YO9VA YO3ABC -11', 14074000);
    return [...f.msgBody.children].map((tr) => tr.classList.contains('ft8-slot-sep') ? '== ' + tr.textContent
      : tr.children[0].textContent + ' ' + tr.children[5].textContent);
  });
  assert.deepEqual(rows, [
    '== 12:00:30', '12:00:30 YO3ABC YO9VA -05',
    '== 12:00:15', '12:00:15 YO9VA YO3ABC -11', '12:00:15 CQ R3DQB KO94',
    '== 12:00:00', '12:00:00 SP5QQ DL1ABC JO62', '12:00:00 CQ YO3ABC KN34']);
  // CLEAR empties it; the next decode starts a new block
  const after = await page.evaluate(() => {
    const f = ft8Chans[0];
    f.clearBtn.click();
    addFt8Message(f, '12:00:45', -5, 0.1, 1200, 'CQ YO3ABC KN34', 14074000);
    return [f.msgBody.children.length, f.msgBody.firstElementChild.textContent,
            getComputedStyle(f.msgBody.closest('.ft8-list-container')).height];
  });
  assert.deepEqual(after.slice(0, 2), [2, '12:00:45']);
  assert.equal(after[2], '230px');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 list slot blocks browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
