/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the header's RIG OFF button becomes RIG ON (green) when CAT is down and the board
// says the last radio was an FTDX10 (power_on_ok); it then posts {power:1}. The FTX-1 keeps RIG OFF and its
// "cannot be turned back on" warning; the FTDX10's power-off question says RIG ON can turn it back on.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const base = (rig) => ({
  connected: true, rig, rig_id: rig === 'FTX-1' ? '0840' : '0761', dual_rx: rig === 'FTX-1', can_control: true,
  c4fm: true, sq_max: rig === 'FTX-1' ? 255 : 100, freq_min: 30000, freq_max: 75000000, busy: false, tx: false,
  freq_main: 14074000, freq_sub: 7074000, mode_main: 'USB', mode_sub: 'USB', mode_main_raw: '2', mode_sub_raw: '2',
  s_main: 0, s_sub: 0, waiting_for_cat: false, cat_usb_resets: 0, power_on_ok: false, powering_on: false, note: ''
});

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  let cat = base('FTDX10');
  const posts = [];
  await page.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/cat' && req.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
    }
    if (url.pathname === '/cat' && req.method() === 'POST') {
      posts.push(JSON.parse(req.postData()));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"ok"}' });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  const dialogs = [];
  let accept = true;
  page.on('dialog', (d) => { dialogs.push(d.message()); accept ? d.accept() : d.dismiss(); });
  await page.goto('http://localhost/');
  const btn = '#btnRigOff';
  const textIs = (t) => page.waitForFunction((t) => document.getElementById('btnRigOff').textContent === t, t);

  // FTDX10 connected: RIG OFF, and its question says RIG ON can turn it back on
  await textIs('RIG OFF');
  await page.waitForFunction(() => document.getElementById('ledCat').classList.contains('on-green'));
  accept = false;
  await page.click(btn);
  assert.match(dialogs.pop(), /FTDX10 power OFF\?\n\(RIG ON on this page can turn it back on\.\)/);
  assert.equal(posts.length, 0);

  // FTDX10 off (CAT down, power_on_ok): RIG ON, green, posts power 1, then waits disabled
  cat = { ...base(''), connected: false, rig_id: '', waiting_for_cat: true, power_on_ok: true };
  await textIs('RIG ON');
  assert.equal(await page.evaluate(() => document.getElementById('btnRigOff').classList.contains('rig-on')), true);
  accept = true;
  cat.powering_on = true;
  await page.click(btn);
  assert.match(dialogs.pop(), /Turn the FTDX10 power ON\?/);
  await page.waitForFunction(() => document.getElementById('btnRigOff').disabled);
  assert.deepEqual(posts, [{ power: 1 }]);
  assert.match(await page.textContent(btn), /^RIG ON…$/);

  // The radio answers: back to RIG OFF
  cat = base('FTDX10');
  await textIs('RIG OFF');
  assert.equal(await page.evaluate(() => document.getElementById('btnRigOff').disabled), false);

  // FTX-1: never RIG ON (the board sends power_on_ok false), and the warning stays
  cat = base('FTX-1');
  cat = { ...base(''), connected: false, rig_id: '', waiting_for_cat: true };
  await page.waitForTimeout(1500);
  assert.equal(await page.textContent(btn), 'RIG OFF');
  cat = base('FTX-1');
  await page.waitForFunction(() => document.getElementById('ledCat').classList.contains('on-green'));
  await page.waitForTimeout(800);
  accept = false;
  await page.click(btn);
  assert.match(dialogs.pop(), /FTX-1 power OFF\?\n\(It cannot be turned back on via CAT/);
  assert.equal(posts.length, 1);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('RIG ON / RIG OFF header button browser test passed');
})().catch((e) => { console.error(e); process.exit(1); });
