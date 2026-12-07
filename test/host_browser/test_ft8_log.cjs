/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test for the FT8 QSO log (phase 5a): the QSO in progress is followed from what we
// arm and what we decode, Log QSO posts it to /log, and the ADIF link shows the count.
// Run with: sh test/host_browser/run.sh (Playwright + Chromium required).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

async function main() {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const posts = [];
  let count = 3, busy = 0, refused = 0;
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/log' && req.method() === 'POST' && busy > 0) {
      --busy; ++refused;
      return route.fulfill({ status: 503, body: 'Transmitting: try again after the frame' });
    }
    if (url.pathname === '/log' && req.method() === 'POST') {
      posts.push({ body: JSON.parse(req.postData()), headers: req.headers() });
      ++count;
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ready: true, count, bytes: count * 250, max_bytes: 1048576 }) });
    }
    if (url.pathname === '/log') {
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ready: true, count, bytes: count * 250, max_bytes: 1048576 }) });
    }
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');

  // The entry fields belong to the authenticated TX operator; the download link to everyone.
  assert.equal(await page.evaluate(() => ft8Log.Entry.hidden), true);
  await page.evaluate(() => ft8LogStats());
  assert.deepEqual(await page.evaluate(() => [ft8Log.Download.hidden, ft8Log.Download.textContent]), [false, 'ADIF log (3)']);

  // Answering YO3ABC's CQ on 20 m, audio 1200 Hz.
  const state = await page.evaluate(() => {
    txAuthenticated = true; updateTxControls();
    ft8Tx.Auto.checked = false;   // the manual flow: Log QSO by hand (Auto seq logs by itself)
    ft8Tx.Call.value = 'YO9VA'; ft8Tx.Grid.value = 'KN35AB';   // a 6-character grid: FT8 sends KN35
    catTxVfo = 'main'; curFreqMain = 14074000;
    ft8Qso = null; ft8QsoWith('YO3ABC').grid = 'KN34'; showFt8Qso();
    ft8LogTransmitted('YO3ABC YO9VA KN35', 1200);
    ft8LogDecoded('YO9VA YO3ABC -07');          // their report
    ft8LogTransmitted('YO3ABC YO9VA R-12', 1200);
    ft8LogDecoded('YO9VA DL1XYZ -03');          // another caller must not take over
    const mid = [ft8Log.Call.value, ft8Log.Save.classList.contains('ft8-log-ready')];
    ft8LogDecoded('YO9VA YO3ABC RR73');
    return [ft8Log.Entry.hidden, mid, ft8Log.Call.value, ft8Log.Grid.value, ft8Log.Sent.value, ft8Log.Rcvd.value,
            ft8Log.Save.classList.contains('ft8-log-ready')];
  });
  assert.deepEqual(state, [false, ['YO3ABC', false], 'YO3ABC', 'KN34', '-12', '-07', true]);

  await page.evaluate(() => ft8Log.Save.click());   // shown with an FT8 decoder chosen (dec-any-ft8)
  await page.waitForFunction(() => /Logged YO3ABC/.test(ft8Log.Info.textContent));
  assert.equal(posts.length, 1);
  const b = posts[0].body;
  assert.equal(posts[0].headers['x-requested-with'], 'ftx1');
  assert.deepEqual([b.call, b.grid, b.sent, b.rcvd, b.freq, b.mycall, b.mygrid], ['YO3ABC', 'KN34', '-12', '-07', 14075200, 'YO9VA', 'KN35AB'],
    'the log keeps My grid with 6 characters');
  assert.match(b.on, /^20\d{12}$/);
  assert.equal(await page.evaluate(() => { ft8Tx.Clear.click(); return ft8Tx.Message.value; }), 'CQ YO9VA KN35',
    'the CQ sends the first 4 characters of a 6-character grid');
  assert.ok(b.off >= b.on);
  assert.deepEqual(await page.evaluate(() => [ft8Log.Download.textContent, ft8Log.Call.value]), ['ADIF log (4)', '']);

  // The board refuses flash writes while transmitting (503): the page logs after the frame
  busy = 1;
  await page.evaluate(() => { ft8Log.Call.value = 'DL1ABC'; ft8Log.Grid.value = 'JO62'; ft8Log.Sent.value = '-03'; ft8Log.Rcvd.value = '-07'; ft8Log.Save.click(); });
  await page.waitForFunction(() => /Logged DL1ABC/.test(ft8Log.Info.textContent), null, { timeout: 15000 });
  assert.equal(posts.length, 2);
  assert.equal(refused, 1);

  // Invalid fields are refused on the page, nothing is posted.
  await page.evaluate(() => { ft8Log.Call.value = 'X'; ft8Log.Sent.value = '-10'; ft8Log.Rcvd.value = '-10'; });
  await page.evaluate(() => ft8Log.Save.click());   // shown with an FT8 decoder chosen (dec-any-ft8)
  assert.match(await page.evaluate(() => ft8Log.Info.textContent), /Check the call/);
  assert.equal(posts.length, 2);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 QSO log browser test passed');
}

main().catch(e => { console.error(e); process.exit(1); });
