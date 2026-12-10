/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the MOBILE button. On, it sets receive audio to 16 kHz Opus (or Compressed) with LATENCY Auto,
// asks the ACC scope for 5 frames a second and reads /cat once a second; off, it restores the audio settings in use
// before. It is remembered in this browser. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const scopeFps = [];
  const catTimes = [];
  const smTimes = [];
  let smStatus = 200;
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('ftx1.streamRate', '24000');
      localStorage.setItem('ftx1.streamCodec', 'pcm');
      localStorage.setItem('ftx1.latency', 'low');
    }
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/scope.bin') {
      scopeFps.push(url.searchParams.get('fps'));
      return route.fulfill({ status: 404, body: '' });
    }
    if (url.pathname === '/cat') catTimes.push(Date.now());
    if (url.pathname === '/sm') {
      smTimes.push(Date.now());
      return route.fulfill({ status: smStatus, contentType: 'application/json',
        body: '{"connected":true,"tx":false,"s_main":120,"s_sub":0}' });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const audio = () => page.evaluate(() => ({ rate: streamRateSel.value, codec: streamCodecSel.value,
    latency: latencySel.value, lat: LAT === latencyProfile(), min: LAT.min }));
  const pick = (a) => ({ rate: a.rate, codec: a.codec, latency: a.latency });
  const before = await audio();
  assert.deepEqual(pick(before), { rate: '24000', codec: 'pcm', latency: 'low' }, 'the seeded settings');
  assert.equal(await page.getAttribute('#btnMobile', 'aria-pressed'), 'false');

  // The ACC scope stream opens as on an FTDX10
  await page.evaluate(() => { accAvailable = () => true; wfSourceSel.value = 'auto'; accManage(); });
  await page.waitForTimeout(300);
  assert.equal(scopeFps.at(-1), '25', 'full frame rate without Mobile mode');

  // Opus (MAIN only) where the browser decodes it (WebCodecs), else Compressed (mobile.js)
  const mob = await page.evaluate(() => !streamOpusOpt.disabled) ? 'opus' : 'adpcm';
  await page.click('#btnMobile');
  const on = await audio();
  assert.deepEqual(pick(on), { rate: '16000', codec: mob, latency: 'auto' });
  assert.equal(on.lat, true, 'the Auto latency profile in use');
  assert.equal(on.min, 0.3, 'Auto keeps at least 0.3 s in Mobile mode');
  assert.equal(await page.evaluate(() => mobileMode), true);
  assert.equal(await page.getAttribute('#btnMobile', 'aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.getElementById('btnMobile').classList.contains('running')), true);
  await page.waitForTimeout(300);
  assert.equal(scopeFps.at(-1), '5', 'the scope stream opened again at 5 frames a second');
  assert.equal(await page.evaluate(() => smPollMs()), 1000, '/cat once a second');
  const sm0 = smTimes.length;
  await page.waitForTimeout(1200);
  assert.ok(smTimes.length - sm0 >= 3, 'the S meter from /sm about 4 times a second: ' + (smTimes.length - sm0));
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('ftx1.mobile'), localStorage.getItem('ftx1.streamRate'),
    localStorage.getItem('ftx1.streamCodec'), localStorage.getItem('ftx1.latency')]), ['1', '16000', mob, 'auto']);

  // Remembered after a reload
  await page.reload();
  assert.equal(await page.evaluate(() => mobileMode), true);
  assert.deepEqual(pick(await audio()), { rate: '16000', codec: mob, latency: 'auto' });
  assert.equal(await page.getAttribute('#btnMobile', 'aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => LAT.min), 0.3, 'the 0.3 s floor after a reload');

  // Off restores the audio settings in use before
  await page.click('#btnMobile');
  const off = await audio();
  assert.deepEqual(pick(off), { rate: '24000', codec: 'pcm', latency: 'low' });
  assert.equal(off.lat, true);
  assert.equal(off.min, 0.25, 'the Low profile again');
  assert.equal(await page.evaluate(() => { latencySel.value = 'auto'; const m = latencyProfile().min; latencySel.value = 'low'; return m; }), 0.15,
    'Auto keeps its 0.15 s floor without Mobile mode');
  assert.equal(await page.evaluate(() => smPollMs()), 400);
  await page.waitForTimeout(400);
  const smOff = smTimes.length;
  await page.waitForTimeout(800);
  assert.equal(smTimes.length, smOff, 'no /sm without Mobile mode (/cat carries the meter)');

  // A firmware without /sm: asked once, then not again
  smStatus = 404;
  await page.click('#btnMobile');
  await page.waitForFunction(() => smLiteMissing === true, null, { timeout: 3000 });
  const sm404 = smTimes.length;
  await page.waitForTimeout(800);
  assert.equal(smTimes.length, sm404, 'not asked again after 404');
  await page.click('#btnMobile');
  assert.equal(await page.evaluate(() => localStorage.getItem('ftx1.mobile')), '0');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Mobile mode (audio settings, ACC scope 5 fps, /cat once a second, /sm 4 times, restore) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
