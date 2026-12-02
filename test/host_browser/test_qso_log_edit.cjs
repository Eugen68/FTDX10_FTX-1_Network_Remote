/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: editing and deleting QSOs in the FT8 LOG panel. Only after Authorize TX; a tap on a QSO
// opens the edit card, Save posts the POST /log JSON to /log/edit?o=&c=, Delete needs a second tap, a 503 is
// retried, a 409 reloads the list. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const rec = (call, grid, sent, rcvd) =>
  `<CALL:${call.length}>${call} <GRIDSQUARE:${grid.length}>${grid} <MODE:3>FT8 <RST_SENT:3>${sent} <RST_RCVD:3>${rcvd} ` +
  `<QSO_DATE:8>20261202 <TIME_ON:6>002545 <QSO_DATE_OFF:8>20261202 <TIME_OFF:6>002715 <BAND:3>40m ` +
  `<FREQ:8>7.075700 <STATION_CALLSIGN:5>YO9VA <MY_GRIDSQUARE:4>KN37 <EOR>`;

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 400, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  const records = [{ o: 0, c: 111, a: rec('EY7BP', 'MN50', '-08', '-14') },
                   { o: 260, c: 222, a: rec('DL6LAL', 'JO41', '+01', '-10') }];
  const edits = [];
  let busy = 0, conflict = false;
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/log.json') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: records.length, records }) });
    }
    if (url.pathname === '/log/edit') {
      edits.push({ query: url.search, body: req.postData(), headers: req.headers() });
      if (busy > 0) { --busy; return route.fulfill({ status: 503, body: 'Transmitting' }); }
      if (conflict) return route.fulfill({ status: 409, body: 'That QSO changed in the log: reload it' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ready":true,"count":1}' });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.evaluate(() => qsoLogLoad());
  await page.waitForFunction(() => qsoLogBody.querySelectorAll('tr[data-offset]').length === 2);
  const firstRow = 'tr[data-offset="260"]';

  // Not authorized: a tap opens nothing
  await page.click(firstRow);
  assert.equal(await page.locator('tr.qso-edit').count(), 0);

  // Authorized: the card opens with the record's fields; a second tap on the row closes it
  await page.evaluate(() => { txAuthenticated = true; updateTxControls(); });
  assert.equal(await page.evaluate(() => qsoLogSec.classList.contains('qso-editable')), true);
  await page.click(firstRow);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('tr.qso-edit input')].map((i) => i.value)),
                   ['DL6LAL', 'JO41', '+01', '-10']);
  await page.click(firstRow);
  assert.equal(await page.locator('tr.qso-edit').count(), 0);

  // Save: checked, then sent as the POST /log JSON with the stored times, frequency and own call; a 503 is retried
  await page.click(firstRow);
  await page.fill('.qso-edit-call', 'dl6lal/p');
  await page.fill('.qso-edit-rcvd', '7');
  await page.click('.qso-edit-save');
  assert.equal(await page.textContent('.qso-edit-info'), 'Reports like -10 or +05');
  assert.equal(edits.length, 0);
  await page.fill('.qso-edit-rcvd', '-07');
  busy = 1;
  await page.click('.qso-edit-save');
  await page.waitForFunction(() => !document.querySelector('tr.qso-edit'), null, { timeout: 8000 });
  assert.equal(edits.length, 2);
  assert.equal(edits[1].query, '?o=260&c=222');
  assert.deepEqual(JSON.parse(edits[1].body), {
    call: 'DL6LAL/P', sent: '+01', rcvd: '-07', freq: 7075700, on: '20261202002545', off: '20261202002715',
    mycall: 'YO9VA', grid: 'JO41', mygrid: 'KN37' });
  assert.equal(edits[1].headers['x-requested-with'], 'ftx1');

  // Delete: the first tap only asks, the second one deletes (empty body, del=1)
  await page.click('tr[data-offset="0"]');
  await page.click('.qso-edit-del');
  assert.equal(await page.textContent('.qso-edit-del'), 'Tap again to delete');
  assert.equal(edits.length, 2);
  await page.click('.qso-edit-del');
  await page.waitForFunction(() => !document.querySelector('tr.qso-edit'));
  assert.equal(edits[2].query, '?o=0&c=111&del=1');
  assert.equal(edits[2].body, null);

  // The first tap times out after 4 s
  await page.click('tr[data-offset="0"]');
  await page.click('.qso-edit-del');
  await page.waitForFunction(() => document.querySelector('.qso-edit-del').textContent === 'Delete', null, { timeout: 6000 });

  // 409: the message stays and the list reloads
  conflict = true;
  await page.click('.qso-edit-save');
  await page.waitForFunction(() => /changed in the log/.test(document.querySelector('.qso-edit-info')?.textContent || '') ||
                                   !document.querySelector('tr.qso-edit'));
  await page.waitForFunction(() => !document.querySelector('tr.qso-edit'), null, { timeout: 5000 });

  // Losing TX authorization closes an open card and stops editing
  await page.click(firstRow);
  await page.evaluate(() => { txAuthenticated = false; updateTxControls(); });
  assert.equal(await page.locator('tr.qso-edit').count(), 0);
  await page.click(firstRow);
  assert.equal(await page.locator('tr.qso-edit').count(), 0);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 LOG edit/delete browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
