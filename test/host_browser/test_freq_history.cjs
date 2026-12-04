/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: RECENT, right of the S-meter. A frequency counts once the receiver has stayed on it for
// 5 s (the mode does not matter); the last 5, newest on top, the same one again moves up; a click tunes there (the
// frequency only); ✕ removes one; kept across a reload. Run with: sh test/host_browser/run.sh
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
  const visit = (hz, t0) => page.evaluate(([hz, t0]) => {
    curFreqMain = hz; fhNote(hz, t0); fhNote(hz, t0 + 2000); fhNote(hz, t0 + 5000);
  }, [hz, t0]);
  const shown = () => page.evaluate(() => [...document.querySelectorAll('.freq-hist-item')].map((b) => b.textContent));
  await page.evaluate(() => { fhNote(7074000, 1000); fhNote(7074000, 3000); });   // a short stop does not count
  assert.deepEqual(await shown(), []);
  let t = 10000;
  for (const hz of [3710000, 7074000, 14074000, 14200000, 21074000, 28500000]) { await visit(hz, t); t += 10000; }
  assert.deepEqual(await shown(), ['28.500.000', '21.074.000', '14.200.000', '14.074.000', '7.074.000']);
  await visit(7074500, t); t += 10000;                                            // the same one again moves up
  assert.deepEqual((await shown()).slice(0, 2), ['7.074.500', '28.500.000']);
  assert.equal((await shown()).length, 5);
  assert.equal(await page.evaluate(() => document.querySelector('.freq-hist-item').classList.contains('current')), true);
  // A click: the frequency only
  posts.length = 0;
  await page.click('.freq-hist-row:nth-child(2) .freq-hist-item');                // 28.500.000
  await page.waitForTimeout(300);
  assert.ok(posts.some((p) => p.freq === 28500000) && !posts.some((p) => p.mode), JSON.stringify(posts));
  // ✕ removes that one (and does not tune)
  posts.length = 0;
  await page.click('.freq-hist-row:nth-child(3) .freq-hist-del');                 // 21.074.000
  assert.deepEqual(await shown(), ['7.074.500', '28.500.000', '14.200.000', '14.074.000']);
  await page.waitForTimeout(200);
  assert.equal(posts.length, 0);
  await page.reload();                                                           // kept in this browser
  assert.deepEqual(await shown(), ['7.074.500', '28.500.000', '14.200.000', '14.074.000']);
  await page.setViewportSize({ width: 390, height: 800 });                        // phone: under the meter
  assert.equal(await page.evaluate(() => document.getElementById('freqHist').getBoundingClientRect().top >=
    document.getElementById('smeters').getBoundingClientRect().bottom - 1), true);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('recent frequencies (RECENT) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
