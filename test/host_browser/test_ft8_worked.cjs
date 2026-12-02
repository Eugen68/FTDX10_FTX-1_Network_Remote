/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: calls with a logged QSO today on the same band are greyed and struck out in the
// FT8 decode list; another band or an older day is not. The marks come from /log.json (read once even with the
// FT8 LOG panel closed) and from Log QSO at once. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const rec = (call, band, freq, date) =>
  `<CALL:${call.length}>${call} <MODE:3>FT8 <RST_SENT:3>-10 <RST_RCVD:3>-12 <QSO_DATE:8>${date} <TIME_ON:6>101500 ` +
  `<BAND:${band.length}>${band} <FREQ:${freq.length}>${freq} <STATION_CALLSIGN:5>YO9VA <EOR>`;

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  const records = [{ o: 0, c: 1, a: rec('EY7BP', '20m', '14.075700', today) },
                   { o: 100, c: 2, a: rec('DL6LAL', '40m', '7.075900', today) },
                   { o: 200, c: 3, a: rec('K1ABC', '20m', '14.075000', '20250101') }];
  let busy = 1;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/log.json') {
      if (busy > 0) { --busy; return route.fulfill({ status: 503, body: 'Transmitting' }); }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 3, records }) });
    }
    if (url.pathname === '/log') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ready":true,"count":4}' });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const decode = () => page.evaluate(() => {
    const f = ft8Chans[0];
    hamCallLoadState = 'loading';
    addFt8Message(f, '12:00:00', -5, 0.1, 1200, 'CQ EY7BP MN50', 14074000);    // worked today on 20m
    addFt8Message(f, '12:00:00', -6, 0.1, 1300, 'CQ DL6LAL JO41', 14074000);   // worked today, but on 40m
    addFt8Message(f, '12:00:00', -7, 0.1, 1400, 'YO3ABC K1ABC FN42', 14074000); // worked on another day
    addFt8Message(f, '12:00:00', -8, 0.1, 1500, 'CQ W1AW FN31', 14074000);     // not worked
  });
  const marked = () => page.evaluate(() => [...ft8Chans[0].msgBody.querySelectorAll('tr[data-ft8-call]')]
    .filter((tr) => tr.classList.contains('ft8-worked')).map((tr) => tr.dataset.ft8Call).sort());
  await decode();
  assert.deepEqual(await marked(), []);   // the log is not read yet

  // The panel is closed (by default here); the log is still read once, after a 503 a bit later
  await page.evaluate(() => { qsoLogSec.open = false; qsoLogLoad(); });
  await page.evaluate(() => { clearTimeout(qsoLogRetry); return qsoLogLoad(); });
  assert.deepEqual(await marked(), ['EY7BP']);
  // New decodes are marked as they come
  await decode();
  assert.deepEqual(await marked(), ['EY7BP', 'EY7BP']);
  const style = await page.evaluate(() => {
    const td = ft8Chans[0].msgBody.querySelector('tr.ft8-worked td:nth-child(6)');
    const s = getComputedStyle(td.querySelector('.ft8-btn') || td);
    return [s.textDecorationLine, s.color];
  });
  assert.deepEqual(style, ['line-through', 'rgb(100, 116, 139)']);
  // Log QSO with W1AW on 20m: marked at once
  await page.evaluate(() => ft8PostLog({ call: 'W1AW', grid: 'FN31', sent: '-10', rcvd: '-12', freq: 14075300,
    on: new Date().toISOString().replace(/\D/g, '').slice(0, 14), off: new Date().toISOString().replace(/\D/g, '').slice(0, 14),
    mycall: 'YO9VA', mygrid: 'KN37' }));
  assert.deepEqual(await marked(), ['EY7BP', 'EY7BP', 'W1AW', 'W1AW']);
  // On 40m DL6LAL is the worked one
  await page.evaluate(() => addFt8Message(ft8Chans[0], '12:00:15', -5, 0.1, 1200, 'CQ DL6LAL JO41', 7074000));
  assert.ok((await marked()).includes('DL6LAL'));

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 worked-today marks browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
