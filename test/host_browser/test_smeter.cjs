/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the S-meter's peak needle jumps to a new peak, holds it, falls back to the needle,
// shows the peak in the reading, and double-click switches it off and on (remembered).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  const r = await page.evaluate(() => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const mm = makeSMeter(host, 'T');
    const ghost = host.querySelector('line.sm-peak');
    const reading = () => host.querySelector('svg > text:last-of-type') && [...host.querySelectorAll('svg text')].pop().textContent;
    const out = {};
    let t = performance.now();
    const run = (ms) => { const end = t + ms; while (t < end) { t += 16; mm.draw(t); } };
    mm.set(210); run(500);                       // a strong signal: the needle gets there, no ghost
    out.atPeak = ghost.style.display;
    mm.set(60); run(600);                        // it drops: the ghost stays at the peak
    out.held = [ghost.style.display, Math.abs(mm.peak - smFrac(210)) < 0.01, reading()];
    run(1200);                                   // after the hold it falls
    out.falling = mm.peak < smFrac(210) && mm.peak > mm.cur;
    run(6000);                                   // and meets the needle
    out.met = ghost.style.display;
    mm.set(200); run(300); mm.set(50); run(300);
    host.querySelector('svg').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    run(32);
    out.off = [ghost.style.display, smPeakOn, localStorage.getItem('ftx1.smPeak'), reading()];
    host.querySelector('svg').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    out.on = [smPeakOn, localStorage.getItem('ftx1.smPeak')];
    out.inverse = [0, 60, 120, 180, 255].map((v) => Math.round(smRaw(smFrac(v))));
    return out;
  });
  assert.equal(r.atPeak, 'none');
  assert.equal(r.held[0], '');
  assert.equal(r.held[1], true);
  assert.match(r.held[2], /^S5 · pk S9\+\d+dB$/);
  assert.equal(r.falling, true);
  assert.equal(r.met, 'none');
  assert.deepEqual(r.off, ['none', false, '0', 'S4']);
  assert.deepEqual(r.on, [true, '1']);
  assert.deepEqual(r.inverse, [0, 60, 120, 180, 255]);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('S-meter peak needle browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
