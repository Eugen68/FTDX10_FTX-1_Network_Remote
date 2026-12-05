/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: RECENT, right of the S-meter. A frequency counts once the receiver has stayed on it for
// 5 s; the last 5, newest on top, the same one again moves up; each keeps its mode (not shown); a click tunes there and
// sets that mode; ✕ removes one; kept across a reload; a list kept without modes tunes the frequency only. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  const posts = [];
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/cat' && req.method() === 'POST') posts.push(JSON.parse(req.postData()));
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  assert.equal(await page.evaluate(() => document.getElementById('freqHist').previousElementSibling.id), 'smeters');
  assert.equal(await page.evaluate(() => document.getElementById('freqHist').getBoundingClientRect().left >=
    document.getElementById('smeters').getBoundingClientRect().right - 1), true, 'right of the meters');
  const visit = (hz, t0, mode = 'USB') => page.evaluate(([hz, t0, mode]) => {
    curFreqMain = hz; modeBadgeMain.textContent = mode; fhNote(hz, t0); fhNote(hz, t0 + 2000); fhNote(hz, t0 + 5000);
  }, [hz, t0, mode]);
  const kept = () => page.evaluate(() => JSON.parse(localStorage.getItem('ftx1.freqHistory')));
  const shown = () => page.evaluate(() => [...document.querySelectorAll('.freq-hist-item')].map((b) => b.textContent));
  await page.evaluate(() => { fhNote(7074000, 1000); fhNote(7074000, 3000); });   // a short stop does not count
  assert.deepEqual(await shown(), []);
  let t = 10000;
  const visits = [[3710000, 'LSB'], [7074000, 'DATA-USB'], [14074000, 'DATA-USB'], [14200000, 'USB'], [21074000, 'DATA-USB'],
    [28500000, 'USB']];
  for (const [hz, mode] of visits) { await visit(hz, t, mode); t += 10000; }
  assert.deepEqual(await shown(), ['28.500.000', '21.074.000', '14.200.000', '14.074.000', '7.074.000']);
  assert.deepEqual((await kept()).map((e) => e.mode), ['USB', 'DATA-USB', 'USB', 'DATA-USB', 'DATA-USB']);
  await visit(7074500, t, 'CW-L'); t += 10000;                                    // the same one again moves up
  assert.deepEqual((await shown()).slice(0, 2), ['7.074.500', '28.500.000']);
  assert.equal((await kept())[0].mode, 'CW-L');
  await page.evaluate((t) => { modeBadgeMain.textContent = 'LSB'; fhNote(7074500, t); }, t);  // mode changed there
  assert.equal((await kept())[0].mode, 'LSB');
  await page.evaluate(() => { modeBadgeMain.textContent = '---'; fhNote(7074500, 1e9); });   // not a mode: kept
  assert.equal((await kept())[0].mode, 'LSB');
  await page.evaluate(() => { modeBadgeMain.textContent = 'LSB'; });
  assert.equal((await shown()).length, 5);
  assert.equal(await page.evaluate(() => document.querySelector('.freq-hist-item').classList.contains('current')), true);
  assert.equal(await page.getAttribute('.freq-hist-row:nth-child(2) .freq-hist-item', 'title'), 'Tune to 28.500000 MHz USB');
  // A click: the frequency and its mode
  posts.length = 0;
  await page.click('.freq-hist-row:nth-child(2) .freq-hist-item');                // 28.500.000 USB
  await page.waitForTimeout(300);
  assert.ok(posts.some((p) => p.freq === 28500000) && posts.some((p) => p.mode === 'USB'), JSON.stringify(posts));
  assert.equal(await page.evaluate(() => modeBadgeMain.textContent), 'USB');
  // The same mode as now: the frequency only
  posts.length = 0;
  await page.click('.freq-hist-row:nth-child(4) .freq-hist-item');                // 14.200.000 USB
  await page.waitForTimeout(300);
  assert.ok(posts.some((p) => p.freq === 14200000) && !posts.some((p) => p.mode), JSON.stringify(posts));
  // ✕ removes that one (and does not tune)
  posts.length = 0;
  await page.click('.freq-hist-row:nth-child(3) .freq-hist-del');                 // 21.074.000
  assert.deepEqual(await shown(), ['7.074.500', '28.500.000', '14.200.000', '14.074.000']);
  await page.waitForTimeout(200);
  assert.equal(posts.length, 0);
  await page.reload();                                                           // kept in this browser
  assert.deepEqual(await shown(), ['7.074.500', '28.500.000', '14.200.000', '14.074.000']);
  assert.deepEqual((await kept()).map((e) => e.mode), ['LSB', 'USB', 'USB', 'DATA-USB']);
  // A list kept by an earlier version (no modes): shown the same, a click tunes the frequency only
  await page.evaluate(() => localStorage.setItem('ftx1.freqHistory', JSON.stringify([{ hz: 10136000 }, { hz: 3573000 }])));
  await page.reload();
  assert.deepEqual(await shown(), ['10.136.000', '3.573.000']);
  posts.length = 0;
  await page.click('.freq-hist-row:nth-child(1) .freq-hist-item');
  await page.waitForTimeout(300);
  assert.ok(posts.some((p) => p.freq === 10136000) && !posts.some((p) => p.mode), JSON.stringify(posts));
  await page.setViewportSize({ width: 390, height: 800 });                        // phone: under the meter
  assert.equal(await page.evaluate(() => document.getElementById('freqHist').getBoundingClientRect().top >=
    document.getElementById('smeters').getBoundingClientRect().bottom - 1), true);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('recent frequencies (RECENT) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
