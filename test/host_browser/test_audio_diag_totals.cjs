/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the audio statistics are kept over an automatic reconnect (an hour on mobile data with
// one reconnect showed only the last 10 minutes) and over a reload of the page (Chrome on a phone with the screen
// off), and start again with Stop / Play. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const RATE = 16000;
const pcm = (secs) => Buffer.alloc(Math.round(secs * RATE) * 4);

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let starts = 0;
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      starts++;
      // The first stream ends after 1 s of audio (the board ended it): the page reconnects
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcm(starts === 1 ? 1 : 30),
        headers: { 'X-Sample-Rate': String(RATE), 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.audioDiag && audioDiag.chunks > 0, null, { timeout: 5000 });
  const first = await page.evaluate(() => { audioDiag.underruns += 2; audioDiag.slowReads = 5; audioDiag.maxReadMs = 400;
    return audioDiag.first; });
  for (let i = 0; i < 100 && starts < 2; i++) await page.waitForTimeout(100);
  assert.equal(starts, 2, 'reconnected after the stream ended');
  await page.waitForFunction((f) => window.audioDiag && audioDiag.since !== f && audioDiag.chunks > 0 && audioDiag.prev, first, { timeout: 5000 });
  const d = await page.evaluate(() => ({ first: audioDiag.first, prev: audioDiag.prev }));
  assert.equal(d.first, first, 'the time counts from Play');
  assert.ok(d.prev && d.prev.underruns >= 2 && d.prev.slowReads >= 5 && d.prev.maxReadMs === 400, JSON.stringify(d.prev));

  const rows = await page.evaluate(() => {
    audioDiag.underruns = 1; audioDiag.slowReads = 2; audioDiag.maxReadMs = 100;
    audioDiag.prev.underruns = 2; audioDiag.first -= 50 * 60000; audioDiag.since -= 10 * 60000;
    return Object.fromEntries(audioDiagRows(audioDiag, null));
  });
  assert.match(rows['Stream'], /, for 50 min, this connection 10 min$/);
  assert.equal(rows['Gaps (underruns)'], '3');
  assert.equal(rows['Late reads (> 150 ms)'], '7, longest wait 400 ms');

  // Chrome on a phone reloads a page it closed with the screen off: the first Play after it goes on
  await page.reload();
  assert.equal(await page.evaluate(() => rxDiagSession.reloads), 1);
  starts = 1;
  await page.click('#btnPlay');
  await page.waitForFunction(() => window.audioDiag && audioDiag.prev && audioDiag.chunks > 0, null, { timeout: 5000 });
  const reloaded = await page.evaluate(() => ({ prev: audioDiag.prev, rows: Object.fromEntries(audioDiagRows(audioDiag, null)) }));
  assert.equal(reloaded.prev.maxReadMs, 400, JSON.stringify(reloaded.prev));
  assert.ok(reloaded.prev.underruns >= 3 && reloaded.prev.slowReads >= 7, JSON.stringify(reloaded.prev));
  assert.match(reloaded.rows['Stream'], /, for 50 min, this connection 0 min$/);
  assert.match(reloaded.rows['Page reloads'], /^1 /);
  assert.match(reloaded.rows['Reconnects'] || '', /^[1-9]/, 'the reconnects of the page before');

  // Stop and Play start the statistics again
  await page.evaluate(() => stop());
  starts = 1;
  const played = await page.evaluate(() => performance.now());
  await page.click('#btnPlay');
  // (the mocked 30 s stream is read at once and ends, so the page may already have reconnected again: only the counts
  // from this Play may be carried, never the 5 late reads of the session before)
  await page.waitForFunction((p) => window.audioDiag && audioDiag.first >= p, played, { timeout: 5000 });
  const again = await page.evaluate(() => ({ first: audioDiag.first, prev: audioDiag.prev }));
  assert.ok(again.first >= played, 'the time counts from the new Play');
  assert.ok(!again.prev || (again.prev.slowReads < 5 && again.prev.maxReadMs < 400), JSON.stringify(again.prev));
  await page.evaluate(() => stop());
  assert.equal(await page.evaluate(() => sessionStorage.getItem('ftx1.audioDiagSession')), null, 'Stop forgets them');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Audio statistics kept over an automatic reconnect and a page reload, started again by Play: browser test passed');
})().catch((e) => { console.error(e); process.exit(1); });
