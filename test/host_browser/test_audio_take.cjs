/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the board streams audio to one browser at a time. While another address has it, the
// automatic reconnects only wait (no take=1) and the button offers TAKE AUDIO; a click (as PLAY) asks with take=1,
// and once the audio comes the reconnects go back to plain requests.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  let holder = 'other';
  const asks = [];
  let scopeAsks = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      const take = url.searchParams.get('take') === '1';
      asks.push(take);
      if (holder === 'other') {
        if (!take) return route.fulfill({ status: 503, body: 'Another client is already streaming (192.168.55.178)' });
        holder = 'us';
        return route.fulfill({ status: 503, body: 'Replacing the previous stream, retry' });
      }
      return route.fulfill({ status: 200, contentType: 'application/octet-stream',
        headers: { 'X-Sample-Rate': '16000', 'X-Channels': '1', 'X-Bytes-Per-Sample': '2' }, body: Buffer.alloc(0) });
    }
    if (url.pathname === '/scope.bin') { scopeAsks++; return route.fulfill({ status: 404, body: '' }); }
    if (url.pathname.endsWith('.wasm') || url.pathname === '/stream.wav') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const btn = () => page.textContent('#btnPlay');

  // An FTDX10 page: its ACC scope stream runs (and retries)
  await page.evaluate(() => { accAvailable = () => true; wfSourceSel.value = 'auto'; });
  for (let i = 0; i < 60 && !scopeAsks; ++i) await page.waitForTimeout(50);
  assert.ok(scopeAsks > 0, 'the ACC scope runs');

  // An automatic (re)connect while another address has the audio: no take, the button offers it
  await page.evaluate(() => start());
  await page.waitForFunction(() => document.getElementById('btnPlay').textContent === 'TAKE AUDIO', null, { timeout: 5000 });
  assert.match(await page.getAttribute('#btnPlay', 'title'), /192\.168\.55\.178/);
  const before = asks.length;
  // Meanwhile this page's ACC scope pauses, and says so
  await page.waitForTimeout(1500);
  const scopeBusy = scopeAsks;
  await page.waitForTimeout(3000);
  assert.ok(scopeAsks <= scopeBusy + 1, 'no ACC scope stream while another browser has the audio');
  assert.match(await page.textContent('#accInfo'), /paused: the audio is in another browser/);
  assert.ok(asks.length - before <= 3, 'while busy the page asks for the audio only every 2 s');
  assert.ok(before >= 1 && asks.every(t => !t), 'the reconnects never take the audio');

  // The click takes it: take=1 until the audio comes, then plain reconnects again
  const clickAt = asks.length;
  await page.click('#btnPlay');
  await page.waitForFunction(() => document.getElementById('btnPlay').textContent === 'PLAY OFF' &&
    document.getElementById('scopeRateText').textContent.includes('1ch'), null, { timeout: 5000 });
  assert.equal(asks[clickAt], true, 'TAKE AUDIO asks with take=1');
  const got = asks.lastIndexOf(true);
  await new Promise(r => setTimeout(r, 1500));   // the empty test stream ends: a few reconnects
  assert.ok(asks.length > got + 1 && asks.slice(got + 1).every(t => !t), 'reconnects after the take are plain');
  assert.equal(await page.getAttribute('#btnPlay', 'title'), '');
  const scopeTaken = scopeAsks;
  for (let i = 0; i < 60 && scopeAsks === scopeTaken; ++i) await page.waitForTimeout(50);
  assert.ok(scopeAsks > scopeTaken, 'the ACC scope resumes with the audio');

  // PLAY OFF, then PLAY ON: the operator's PLAY asks with take=1
  await page.click('#btnPlay');
  assert.equal(await btn(), 'PLAY ON');
  const n = asks.length;
  await page.click('#btnPlay');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(asks[n], true, 'PLAY asks with take=1');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Audio take-over (TAKE AUDIO, PLAY asks with take=1, reconnects never) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
