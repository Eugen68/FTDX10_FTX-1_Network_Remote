/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings → Station has My call, My grid, QTH and Name; every field turns what is typed
// into capital letters, the board's saved values are shown (also in capitals) and the changes are saved on the
// board in capitals; {name} in a CW keyer macro is the Name. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const posts = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/prefs' && route.request().method() === 'POST') {
      posts.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (url.pathname === '/prefs') {
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: '{"ft8Call":"YO9VA","ft8Grid":"KN26","qth":"Bacau, RO","name":"Eugen"}' });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => document.getElementById('stationName').value !== '');

  // In the Station tab, in this order
  const ids = await page.evaluate(() => [...document.querySelectorAll('[data-pane="ft8"] input')].map(i => i.id));
  assert.deepEqual(ids, ['ft8TxCall', 'ft8TxGrid', 'stationQth', 'stationName']);
  // The board's values, in capitals
  assert.deepEqual(await page.evaluate(() => ['ft8TxCall', 'ft8TxGrid', 'stationQth', 'stationName']
    .map(id => document.getElementById(id).value)), ['YO9VA', 'KN26', 'BACAU, RO', 'EUGEN']);

  // Typed in small letters: shown and saved in capitals
  await page.click('#btnSettings');
  await page.click('[data-tab="ft8"]');
  for (const [id, text] of [['ft8TxCall', 'yo9abc'], ['ft8TxGrid', 'kn27ok'], ['stationQth', 'iasi'], ['stationName', 'ion']]) {
    await page.fill('#' + id, '');
    await page.type('#' + id, text);
    assert.equal(await page.inputValue('#' + id), text.toUpperCase(), id + ' in capitals');
  }
  await page.waitForTimeout(1500);
  const saved = Object.assign({}, ...posts);
  assert.deepEqual({ ft8Call: saved.ft8Call, ft8Grid: saved.ft8Grid, qth: saved.qth, name: saved.name },
    { ft8Call: 'YO9ABC', ft8Grid: 'KN27OK', qth: 'IASI', name: 'ION' });
  for (const p of posts) {
    for (const v of Object.values(p)) if (typeof v === 'string') assert.equal(v, v.toUpperCase(), JSON.stringify(p));
  }

  // The caret stays where it was when a letter is typed in the middle
  await page.fill('#stationQth', 'BACU');
  await page.evaluate(() => document.getElementById('stationQth').setSelectionRange(3, 3));
  await page.keyboard.type('a');
  assert.equal(await page.inputValue('#stationQth'), 'BACAU');
  assert.equal(await page.evaluate(() => document.getElementById('stationQth').selectionStart), 4);

  // {name} in a CW keyer macro
  assert.equal(await page.evaluate(() => cwkExpand('NAME {name} {NAME} QTH {qth}')), 'NAME ION ION QTH BACAU');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Station tab: My call, My grid, QTH and Name in capital letters, saved on the board browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
