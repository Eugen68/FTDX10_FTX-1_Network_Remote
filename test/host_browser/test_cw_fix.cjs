/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: CW FIX (CwTextRepair, js/cwrepair.js). The CW panel shows the confirmed text repaired
// (glued words split, broken callsigns joined, a spoiled repeat voted out), while the text as decoded is kept: new
// text is added to it, and FIX off shows it unchanged. The CW worker is not loaded: its text messages are fed to
// the page. Run with: sh test/host_browser/run.sh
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
    if (url.hostname !== 'localhost' || url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"connected":true,"rig":"FTDX10"}' });
  });
  await page.addInitScript(() => localStorage.setItem('ftx1.cw', JSON.stringify({ on: [true, false] })));
  await page.goto('http://localhost/');
  await page.waitForFunction(() => typeof cwOnMessage === 'function' && cwSettings.on[0]);
  const feed = (commit, brk) => page.evaluate(([commit, brk]) => cwOnMessage({ type: 'text', ch: 0, commit, brk, pending: '' }),
    [commit, !!brk]);
  const shown = () => page.evaluate(() => cwChans[0].doneEl.textContent);

  assert.equal(await page.getAttribute('#cwFixBtn', 'class').then(c => c.includes('active')), true, 'FIX on by default');
  await feed('CQDEF6 BI I');
  await feed('F6BII PF6BII K');
  assert.equal(await shown(), 'CQ DE F6BII F6BII F6BII K');
  // The callsigns are marked in the repaired text
  assert.deepEqual(await page.$$eval('#cwTextMain .ham-call', s => s.map(e => e.dataset.call)), ['F6BII', 'F6BII', 'F6BII']);
  // A new line (pause) and more text: each line repaired, the decoded text kept
  await feed('CQ CQ DE YO9 VA YO9VA', true);
  assert.equal(await shown(), 'CQ DE F6BII F6BII F6BII K\nCQ CQ DE YO9VA YO9VA');
  assert.equal(await page.evaluate(() => cwChans[0].raw), 'CQDEF6 BI I F6BII PF6BII K\nCQ CQ DE YO9 VA YO9VA');
  // FIX off: the text as decoded; on again: repaired; the choice is kept
  await page.click('#cwFixBtn');
  assert.equal(await shown(), 'CQDEF6 BI I F6BII PF6BII K\nCQ CQ DE YO9 VA YO9VA');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('ftx1.cw')).repair), false);
  await page.click('#cwFixBtn');
  assert.equal(await shown(), 'CQ DE F6BII F6BII F6BII K\nCQ CQ DE YO9VA YO9VA');
  // A QSY: the text before it is repaired apart, the sender score starts after it
  await page.evaluate(() => { decResetCall(0, cwChans[0].raw); });
  await feed('5NNTU', true);
  assert.equal(await shown(), 'CQ DE F6BII F6BII F6BII K\nCQ CQ DE YO9VA YO9VA\n5NN TU');
  // A QSY from the page: the worker confirms the old station's last text, then breaks the line. That text stays
  // on the old line and does not count for the new station's sender score (it starts at the break).
  const before = await page.evaluate(() => {
    cwWorker = { postMessage: () => {} };
    cwQsy(0);
    return cwChans[0].raw.length;
  });
  await feed('DE F6BII DE F6BII');
  await page.evaluate(() => cwOnMessage({ type: 'text', ch: 0, commit: null, brk: true, pending: '' }));
  await feed('YO9VA 5NN');
  assert.equal(await page.evaluate(() => cwChans[0].raw.slice(-33)), '5NNTU DE F6BII DE F6BII\nYO9VA 5NN');
  assert.equal(await page.evaluate(() => decCallState[0].from), before + ' DE F6BII DE F6BII\n'.length);
  assert.equal(await page.$$eval('#cwTextMain .ham-call-sender', s => s.length), 0, 'the old station is not the sender');
  await page.evaluate(() => { cwWorker = null; });
  // Stitch confirms letter by letter: join continues the last word, pjoin glues the grey text to it
  await page.evaluate(() => cwOnMessage({ type: 'text', ch: 0, commit: 'CQ D', pending: '', brk: true }));
  await page.evaluate(() => cwOnMessage({ type: 'text', ch: 0, commit: 'E YO', join: true, pending: '9V', pjoin: true }));
  assert.equal(await page.evaluate(() => cwChans[0].raw.split('\n').pop()), 'CQ DE YO');
  assert.equal(await page.evaluate(() => cwChans[0].pendingEl.textContent), '9V');
  await page.evaluate(() => cwOnMessage({ type: 'text', ch: 0, commit: '9VA', join: true, pending: 'K' }));
  assert.equal(await page.evaluate(() => cwChans[0].raw.split('\n').pop() + '|' + cwChans[0].pendingEl.textContent), 'CQ DE YO9VA| K');
  // CLEAR empties both
  await page.evaluate(() => cwChans[0].clearBtn.click());
  assert.deepEqual(await page.evaluate(() => [cwChans[0].raw, cwChans[0].doneEl.textContent]), ['', '']);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('CW FIX: repaired text shown, decoded text kept, FIX off shows it as decoded browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
