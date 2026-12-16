/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: LOCK in the MAIN VFO-A card, right after the frequency. On, the mouse wheel, the dial's
// step arrows and a click on the ACC scope / waterfall no longer change MAIN's frequency (the button flashes);
// SET (direct entry) still does and keeps the lock, even into another band; a BAND choice turns the lock off and
// changes band. SUB is not affected. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  // The frequency changes the page sends, by receiver
  await page.evaluate(() => {
    window.__sent = [];
    sendCatCommand = (p) => { if (p.freq) window.__sent.push([p.target, p.freq]); };
    curFreqMain = 7074000; curFreqSub = 14074000;
    updateFreqDisplay(false, 7074000); updateFreqDisplay(true, 14074000);
    lastUserChangeMain = lastUserChangeSub = 0;
  });
  const sent = async () => {
    await page.waitForTimeout(150);   // the page sends after 50 ms
    return page.evaluate(() => window.__sent.splice(0));
  };
  const pressed = () => page.getAttribute('#vfoLockMain', 'aria-pressed');

  // Placed right after the frequency, on the title line
  const pos = await page.evaluate(() => {
    const f = document.getElementById('cardFreqMain').getBoundingClientRect();
    const l = document.getElementById('vfoLockMain').getBoundingClientRect();
    return { gap: l.left - f.right, dy: Math.abs((f.top + f.bottom) / 2 - (l.top + l.bottom) / 2) };
  });
  assert.ok(pos.gap >= 0 && pos.gap < 20 && pos.dy < 4, JSON.stringify(pos));

  // Off: the wheel tunes
  const wheel = (sel, dy) => page.dispatchEvent(sel, 'wheel', { deltaY: dy });
  await wheel('#freqMainDisplay', -100);
  assert.equal((await sent()).length, 1);

  // On: wheel, step arrow and a scope click do nothing on MAIN; the button flashes
  await page.click('#vfoLockMain');
  assert.equal(await pressed(), 'true');
  await wheel('#freqMainDisplay', -100);
  await page.click('.main-card .dial-btn[title="Frequency up"]');
  await page.evaluate(() => setFreq(false, 7100000));   // what a scope / waterfall click does
  assert.deepEqual(await sent(), []);
  assert.ok(await page.$eval('#vfoLockMain', (b) => b.classList.contains('is-refused')));
  // SUB still tunes
  await wheel('#freqSubDisplay', -100);
  assert.deepEqual((await sent()).map((s) => s[0]), ['sub']);

  // SET works and keeps the lock, also into another band
  await page.fill('#freqMainInput', '14.200');
  await page.press('#freqMainInput', 'Enter');
  assert.deepEqual(await sent(), [['main', 14200000]]);
  assert.equal(await pressed(), 'true');
  await wheel('#freqMainDisplay', -100);
  assert.deepEqual(await sent(), []);

  // BAND: the lock goes off and the band changes
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('#bandBtnsMain .rig-btn')].find((x) => x.textContent === '40m');
    b.click();
  });
  assert.deepEqual(await sent(), [['main', 7074000]]);
  assert.equal(await pressed(), 'false');
  await wheel('#freqMainDisplay', -100);
  assert.equal((await sent()).length, 1);

  // Click again: off
  await page.click('#vfoLockMain');
  await page.click('#vfoLockMain');
  assert.equal(await pressed(), 'false');
  if (process.env.SHOT) {
    await page.click('#vfoLockMain');
    await page.locator('.main-card .card-title').screenshot({ path: process.env.SHOT });
  }
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('test_vfo_lock: ok');
})().catch((e) => { console.error(e); process.exit(1); });
