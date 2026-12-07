/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: WF BASE starts at 0 on every page load, whatever was saved before; the AI noise reduction
// strength starts at 70 % until one is chosen (then kept in this browser); a double click on the FTDX10's scope LEVEL slider sends 0 dB.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => { localStorage.setItem('ftx1.hn', JSON.stringify({ on: [false, false], model: ['auto', 'auto'], strength: [30, 40] })); });
  const prefsPosts = [], catPosts = [];
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/prefs' && req.method() === 'POST') { prefsPosts.push(req.postData() || ''); return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); }
    if (url.pathname === '/prefs') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"wfBaseMain":50,"wfBaseSub":80}' });
    if (url.pathname === '/cat' && req.method() === 'POST') { catPosts.push(req.postData() || ''); return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); }
    if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
      return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => typeof uiPrefsReady !== 'undefined' && uiPrefsReady, null, { timeout: 8000 });

  const v = id => page.evaluate(id => document.getElementById(id).value, id);
  const t = id => page.evaluate(id => document.getElementById(id).textContent, id);
  assert.equal(await v('wfBaseMain'), '0', 'WF BASE MAIN 0 although 50 was saved on the board');
  assert.equal(await v('wfBaseSub'), '0');
  assert.equal(await t('wfBaseValMain'), '0');
  assert.equal(await v('hnStrengthMain'), '30', 'AI NR: the strength saved in this browser is kept');
  assert.equal(await v('hnStrengthSub'), '40');
  assert.equal(await t('hnStrengthValMain'), '30 %');

  // Moving WF BASE is not saved on the board any more
  await page.evaluate(() => { const s = document.getElementById('wfBaseMain'); s.value = '40'; s.dispatchEvent(new Event('input')); });
  assert.equal(await t('wfBaseValMain'), '40');
  await page.waitForTimeout(1500);
  assert.ok(!prefsPosts.some(b => b.includes('wfBase')), 'WF BASE not saved: ' + prefsPosts.join(' | '));

  // LEVEL: a double click sends 0 dB
  await page.evaluate(() => { document.getElementById('accLevel').value = '12'; document.getElementById('accLevel').dispatchEvent(new Event('dblclick')); });
  assert.equal(await v('accLevel'), '0');
  assert.equal(await t('accLevelVal'), '0.0 dB');
  await page.waitForTimeout(700);
  assert.ok(catPosts.some(b => /"scope_level":0\b/.test(b)), 'scope_level 0 sent: ' + catPosts.join(' | '));

  // Nothing saved: AI NR starts at 70 %
  const fresh = await browser.newPage();
  fresh.on('pageerror', e => errors.push(e.message));
  await fresh.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    return route.fulfill({ status: 404, body: '' });
  });
  await fresh.goto('http://localhost/');
  assert.deepEqual(await fresh.evaluate(() => [hnStrengthMain.value, hnStrengthSub.value, hnStrengthValMain.textContent, hnSettings.strength.join()]),
    ['70', '70', '70 %', '70,70'], 'AI NR starts at 70 % when nothing is saved');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Slider defaults (WF BASE 0 at load, AI NR 70 % until chosen; LEVEL double click 0 dB) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
