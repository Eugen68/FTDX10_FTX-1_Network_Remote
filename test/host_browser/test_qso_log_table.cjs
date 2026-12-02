/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the FT8 LOG panel shows the board's newest QSOs (GET /log.json), newest on top,
// opens / closes like the other sections (remembered), retries after a 503 (transmitting) and reloads after
// Log QSO. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const rec = (call, grid, date, time, band, freq, sent, rcvd) =>
  `<CALL:${call.length}>${call} <GRIDSQUARE:4>${grid} <MODE:3>FT8 <RST_SENT:3>${sent} <RST_RCVD:3>${rcvd} ` +
  `<QSO_DATE:8>${date} <TIME_ON:6>${time} <QSO_DATE_OFF:8>${date} <TIME_OFF:6>${time} <BAND:${band.length}>${band} ` +
  `<FREQ:${freq.length}>${freq} <STATION_CALLSIGN:5>YO9VA <MY_GRIDSQUARE:4>KN23 <EOR>`;

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  let records = [{ o: 0, a: rec('EY7BP', 'MN50', '20261202', '002545', '40m', '7.075700', '-08', '-14') },
                 { o: 260, a: rec('DL6LAL', 'JO41', '20261202', '011200', '20m', '14.075900', '+01', '-10') }];
  let busy = 0, gets = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/log.json') {
      ++gets;
      if (busy > 0) { --busy; return route.fulfill({ status: 503, body: 'Transmitting' }); }
      assert.equal(url.searchParams.get('last'), '200');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: records.length, records }) });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const rows = () => page.evaluate(() => [...qsoLogBody.querySelectorAll('tr')].map((tr) =>
    [...tr.children].map((td) => td.textContent).join('|')));
  await page.evaluate(() => qsoLogLoad());
  await page.waitForFunction(() => qsoLogBody.querySelectorAll('tr[data-offset]').length === 2);
  assert.deepEqual(await rows(), [
    '2026-12-02|01:12:00|DL6LAL|JO41||20m|14.0759|+01 / -10|-10',
    '2026-12-02|00:25:45|EY7BP|MN50||40m|7.0757|-08 / -14|-14']);
  assert.equal(await page.evaluate(() => qsoLogCount.textContent), '· 2 QSOs');
  // Closed: remembered, no load; opened again: loads
  await page.evaluate(() => { qsoLogSec.open = false; });
  await page.waitForFunction(() => localStorage.getItem('ftx1.sec.qsoLog') === '0');
  // 503 while transmitting: tries again
  busy = 1;
  records.push({ o: 520, a: rec('K1ABC', 'FN42', '20261202', '013000', '20m', '14.076000', '-12', '-15') });
  const before = gets;
  await page.evaluate(() => { qsoLogSec.open = true; });
  await page.waitForFunction(() => qsoLogBody.querySelectorAll('tr[data-offset]').length === 3, null, { timeout: 8000 });
  assert.ok(gets - before >= 2, 'retried after the 503');
  assert.match((await rows())[0], /^2026-12-02\|01:30:00\|K1ABC\|/);
  // Phone: two short lines per QSO, the received report after the sent one
  await page.setViewportSize({ width: 400, height: 900 });
  const phone = await page.evaluate(() => {
    const tr = qsoLogBody.querySelector('tr[data-offset]');
    return [getComputedStyle(tr).display, getComputedStyle(tr.querySelector('.qso-phone')).display,
            getComputedStyle(tr.querySelector('.qso-freq')).display];
  });
  assert.deepEqual(phone, ['grid', 'inline', 'none']);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 LOG table browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
