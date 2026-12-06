/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the FTDX10's ROOF drop-down (WIDTH / IF SHIFT) sends RF again when the filter already
// shown is picked again (a drop-down alone sends no change then). Closed without a pick, it shows the radio's filter.
// After a WIDTH move it shows nothing until a pick or a change on the radio.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const cat = {
  connected: true, rig: 'FTDX10', rig_id: '0761', dual_rx: false, can_control: true, c4fm: false, sq_max: 255,
  freq_min: 30000, freq_max: 75000000, busy: false, tx: false, tx_cat: false, tx_radio: false, tx_radio_known: true,
  s_main: 0, s_sub: 0, freq_main: 14074000, freq_sub: 7074000, mode_main: 'USB', mode_sub: 'USB',
  mode_main_raw: '2', mode_sub_raw: '2', vol_main: 50, vol_sub: 50, sq_main: 0, sq_sub: 0, age_ms: 0, devices: 1,
  cp210x: 1, answered: 1, tx_enabled: false, rx_vfo: 'main', tx_vfo: 'main', write_error_seq: 0, write_error: '',
  width: [5, -1], roofing: 2, dnr_max: 15, nb_switch: false, nb: [0, 0], nb_level: [0, 0], dnr: [0, 0], dnr_level: [0, 0],
  dnf: [0, 0], ifs: [0, null]
};

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  const sent = [];
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/cat' && req.method() === 'POST') {
      try { const b = JSON.parse(req.postData() || '{}'); if ('roofing' in b) sent.push(b.roofing); } catch (e) { /* not JSON */ }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    if (url.pathname === '/cat') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
    if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
      return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.getElementById('fltRoofBox').hidden && document.getElementById('fltRoof').value === '2',
    null, { timeout: 8000 });

  // As a browser does: the list opens on a press; a pick fires change only when the value changes
  const pick = v => page.evaluate(v => {
    const el = document.getElementById('fltRoof');
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    const before = el.value;
    el.value = v;
    if (el.value !== before) el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);

  // 3 kHz is shown (the radio's filter); picking 3 kHz again sends RF02 again
  await pick('2');
  await page.waitForTimeout(600);
  assert.deepEqual(sent, [2], 'the filter already shown, picked again, is sent');
  assert.equal(await page.inputValue('#fltRoof'), '2');
  // Another filter still works
  await pick('4');
  await page.waitForTimeout(600);
  assert.deepEqual(sent, [2, 4]);
  cat.roofing = 4;

  // Opened and closed without a pick: nothing sent, the radio's filter shown again; a /cat poll does not refill it
  await page.waitForTimeout(3500);   // past the hold after a change from the page
  await page.evaluate(() => { const el = document.getElementById('fltRoof'); el.focus(); el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
  assert.equal(await page.evaluate(() => document.getElementById('fltRoof').selectedIndex), -1, 'nothing selected while open');
  await page.waitForTimeout(1000);
  assert.equal(await page.evaluate(() => document.getElementById('fltRoof').selectedIndex), -1, 'a poll leaves the open list alone');
  await page.evaluate(() => document.getElementById('fltRoof').blur());
  assert.equal(await page.inputValue('#fltRoof'), '4', 'closed: the radio filter again');
  assert.deepEqual(sent, [2, 4], 'nothing sent');

  // A WIDTH move: ROOF shows nothing (it no longer matches) and stays so over the polls; any pick sends RF
  await page.evaluate(() => { const w = document.getElementById('fltWidthMain'); w.value = '2'; w.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.equal(await page.evaluate(() => document.getElementById('fltRoof').selectedIndex), -1, 'WIDTH moved: ROOF deselected');
  await page.waitForTimeout(2500);
  assert.equal(await page.evaluate(() => document.getElementById('fltRoof').selectedIndex), -1, 'still deselected after the polls');
  await page.evaluate(() => { const el = document.getElementById('fltRoof'); el.focus(); el.blur(); });
  assert.equal(await page.evaluate(() => document.getElementById('fltRoof').selectedIndex), -1, 'a blur keeps it deselected');
  await pick('4');
  await page.waitForTimeout(600);
  assert.deepEqual(sent, [2, 4, 4], 'the same filter picked after a WIDTH move is sent');
  await page.waitForTimeout(2000);
  assert.equal(await page.inputValue('#fltRoof'), '4', 'shown again after the pick');
  // A change on the radio after a WIDTH move is shown
  await page.evaluate(() => { const w = document.getElementById('fltWidthMain'); w.value = '3'; w.dispatchEvent(new Event('input', { bubbles: true })); });
  cat.roofing = 1;
  await page.waitForFunction(() => document.getElementById('fltRoof').value === '1', null, { timeout: 5000 });

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('ROOF drop-down: the same filter picked again is sent again; closed without a pick shows the radio filter browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
