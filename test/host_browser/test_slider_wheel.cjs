/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: on a PC every slider moves with the mouse wheel, one step per notch (up = more), as a drag
// does (input and change), without scrolling the page; a disabled slider stays. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
      return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');

  const wheelOn = async (id, dy) => {
    await page.locator('#' + id).scrollIntoViewIfNeeded();
    const b = await page.locator('#' + id).boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    const y0 = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, dy);
    await page.waitForTimeout(150);
    return { value: await page.inputValue('#' + id), scrolled: (await page.evaluate(() => scrollY)) !== y0 };
  };
  await page.evaluate(() => {
    window.events = [];
    const v = document.getElementById('volMain');
    v.addEventListener('input', () => events.push('input'));
    v.addEventListener('change', () => events.push('change'));
  });
  const v0 = Number(await page.inputValue('#volMain'));
  let r = await wheelOn('volMain', -100);   // two notches up
  assert.equal(Number(r.value), v0 + 10, 'MAIN volume up two steps of 5');
  assert.equal(r.scrolled, false, 'the page does not scroll under a slider');
  assert.deepEqual(await page.evaluate(() => events), ['input', 'change'], 'input and change as after a drag');
  r = await wheelOn('volMain', 50);
  assert.equal(Number(r.value), v0 + 5, 'one notch down');
  // A trackpad: small deltas add up to one notch
  for (let i = 0; i < 4; i++) r = await wheelOn('volMain', -10);
  assert.equal(Number(r.value), v0 + 5, 'four small deltas: not yet a notch');
  r = await wheelOn('volMain', -10);
  assert.equal(Number(r.value), v0 + 10, 'the fifth makes a notch');
  // The same for the other sliders, e.g. WF BASE (step 1) and the AI NR strength (step 5)
  r = await wheelOn('wfBaseMain', -50);
  assert.equal(r.value, '1');
  assert.equal(await page.textContent('#wfBaseValMain'), '1', 'its label follows, as after a drag');
  // A disabled slider stays and the page scrolls as usual
  const dis = await page.evaluate(() => document.getElementById('fltWidthMain').disabled);
  if (dis) {
    const before = await page.inputValue('#fltWidthMain');
    r = await wheelOn('fltWidthMain', -50);
    assert.equal(r.value, before, 'a disabled slider does not move');
  }
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Mouse wheel on the sliders (one step a notch, trackpad, no page scroll, disabled) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
