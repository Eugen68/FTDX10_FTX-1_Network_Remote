/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: RECENT, left of the S-meter. A frequency counts once the receiver has stayed on it for
// 5 s; the last 5, newest on top, the same place again moves up; a click sends the mode, then the frequency;
// kept across a reload. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  const page = await context.newPage();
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
  // Left of the meters, in the same row
  assert.equal(await page.evaluate(() => document.getElementById('freqHist').nextElementSibling.id), 'smeters');
  const visit = (hz, mode, t0) => page.evaluate(([hz, mode, t0]) => {
    curFreqMain = hz; modeBadgeMain.textContent = mode;
    fhNote(hz, mode, t0); fhNote(hz, mode, t0 + 2000); fhNote(hz, mode, t0 + 5000);
  }, [hz, mode, t0]);
  const shown = () => page.evaluate(() => [...document.querySelectorAll('.freq-hist-item')]
    .map((b) => b.textContent));
  // A short stop does not count
  await page.evaluate(() => { fhNote(7074000, 'DATA-USB', 1000); fhNote(7074000, 'DATA-USB', 3000); });
  assert.deepEqual(await shown(), []);
  let t = 10000;
  for (const [hz, mode] of [[3710000, 'LSB'], [7074000, 'DATA-USB'], [14074000, 'DATA-USB'], [14200000, 'USB'],
                            [21074000, 'DATA-USB'], [28500000, 'USB']]) {
    await visit(hz, mode, t); t += 10000;
  }
  assert.deepEqual(await shown(), ['28.500.000USB', '21.074.000DATA-USB', '14.200.000USB', '14.074.000DATA-USB',
                                   '7.074.000DATA-USB']);
  // The same place again (within 1 kHz, same mode) moves to the top
  await visit(7074500, 'DATA-USB', t);
  assert.deepEqual((await shown()).slice(0, 2), ['7.074.500DATA-USB', '28.500.000USB']);
  assert.equal((await shown()).length, 5);
  // A click: the mode first, then the frequency
  posts.length = 0;
  await page.click('.freq-hist-item:nth-child(2)');   // 28.500.000 USB
  await page.waitForTimeout(300);
  const modeAt = posts.findIndex((p) => p.mode === 'USB'), freqAt = posts.findIndex((p) => p.freq === 28500000);
  assert.ok(modeAt >= 0 && freqAt > modeAt, `mode then frequency: ${JSON.stringify(posts)}`);
  // Kept in this browser
  await page.reload();
  assert.equal((await shown())[0], '7.074.500DATA-USB');
  // Phone: under the meter
  await page.setViewportSize({ width: 390, height: 800 });
  const order = await page.evaluate(() => {
    const h = document.getElementById('freqHist').getBoundingClientRect(), m = document.getElementById('smeters').getBoundingClientRect();
    return h.top >= m.bottom - 1;
  });
  assert.equal(order, true);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('recent frequencies (RECENT) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
