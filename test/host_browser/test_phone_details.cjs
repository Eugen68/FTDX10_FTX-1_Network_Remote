/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test, on a phone: the scope's REC / MUTE / AI NR and the 1k / 3.5k / 6k spans on one row with
// the volume slider across the width under them; the CW keyer's buttons large enough for a finger and its To field
// on its own line across the width. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const html = require('../page.cjs');

const cat = {
  connected: true, rig: 'FTX-1', rig_id: '0840', dual_rx: true, can_control: true, c4fm: true, sq_max: 255,
  freq_min: 30000, freq_max: 470000000, busy: false, tx: false, tx_cat: false, tx_radio: false, tx_radio_known: true,
  tune_active: false, tune_result: '', tune_swr: 0, antenna_select: 0, tuner_type: [0, 2], ant2_op: 1, tuner_select: 2,
  tuner_on: 0, head: 2, s_main: 0, s_sub: 0, freq_main: 14074000, freq_sub: 7074000, mode_main: 'CW-U', mode_sub: 'USB',
  mode_main_raw: '3', mode_sub_raw: '2', vol_main: 50, vol_sub: 50, sq_main: 0, sq_sub: 0, age_ms: 0, devices: 1,
  cp210x: 1, answered: 1, tx_enabled: true, rx_vfo: 'main', tx_vfo: 'main', write_error_seq: 0, write_error: ''
};
const cw = { panel: true, wpm: 20, mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 50,
  macros: Array.from({ length: 8 }, (_, i) => ({ t: 'M' + (i + 1), x: 'CQ' })) };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const look = async (opts) => {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname === '/cat' || url.pathname === '/sm') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
      if (url.pathname === '/cwcfg') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cw) });
      if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
        return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    // The keyer panel shows only while a receiver is on the CW decoder (owner, 2026-12-22)
    await page.addInitScript(() => localStorage.setItem('ftx1.cw', JSON.stringify({ on: [true, false] })));
    await page.goto('http://localhost/');
    await page.waitForFunction(() => !document.getElementById('cwKeySec').hidden, null, { timeout: 8000 });
    const r = await page.evaluate(() => {
      const box = el => el.getBoundingClientRect();
      const spans = [...document.querySelectorAll('.scope-spans[data-scope="Main"] > *')]
        .filter(e => getComputedStyle(e).display !== 'none' && !e.classList.contains('scope-vol')).map(e => Math.round(box(e).top + box(e).height / 2));
      const vol = box(document.getElementById('volMain'));
      const row = box(document.querySelector('.scope-spans[data-scope="Main"]'));
      const pick = id => box(document.getElementById(id));
      return { spans, vol, row, call: pick('cwkCall'), sec: pick('cwKeySec'), stop: pick('cwkStopBtn'), faster: pick('cwkFaster'),
        m1: box(document.querySelector('[data-cwk-macro="0"]')), scroll: document.documentElement.scrollWidth - window.innerWidth };
    });
    r.acc = await page.evaluate(() => {
      const c = document.querySelector('.scope-container');
      c.classList.add('acc-on');
      const mid = el => { const b = el.getBoundingClientRect(); return b.top + b.height / 2; };
      const res = { sameRow: Math.abs(mid(document.getElementById('volMain')) - mid(document.getElementById('btnRecMain'))) <= 4,
        select: getComputedStyle(document.getElementById('accSpanSel').closest('label')).display !== 'none' };
      c.classList.remove('acc-on');
      return res;
    });
    await ctx.close();
    return r;
  };

  const p = await look({ ...devices['Pixel 7'] });
  assert.ok(Math.max(...p.spans) - Math.min(...p.spans) <= 4, 'REC, MUTE, AI NR, SPAN and 1k / 3.5k / 6k on one row: ' + p.spans);
  assert.ok(p.vol.top >= Math.max(...p.spans), 'the volume slider under them');
  assert.ok(p.vol.width > p.row.width * 0.9, 'the volume slider across the width');
  assert.ok(p.call.width > p.sec.width * 0.75, 'the To field across the keyer: ' + p.call.width);
  assert.ok(p.stop.height >= 36 && p.faster.height >= 36 && p.faster.width >= 40, 'STOP, − and + large enough for a finger');
  assert.ok(p.m1.height >= 36, 'the macro buttons large enough for a finger');
  assert.equal(p.scroll, 0, 'no sideways scroll');
  // The FTDX10's ACC scope keeps its layout: the volume slider in the row beside the SPAN drop-down
  assert.deepEqual(p.acc, { sameRow: true, select: true }, 'ACC scope: slider beside REC / MUTE / AI NR, SPAN drop-down shown');

  // A wide screen keeps its layout: the volume slider in the row, the To field small
  const d = await look({ viewport: { width: 1400, height: 900 } });
  assert.ok(Math.abs((d.vol.top + d.vol.height / 2) - d.spans[0]) <= 4, 'wide screen: the slider in the row');
  assert.ok(d.call.width < 200, 'wide screen: the To field as before');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Phone details (scope spans on one row, slider under them; CW keyer buttons and To field) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
