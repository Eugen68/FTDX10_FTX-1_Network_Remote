/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: SWAP (A <-> B), A -> B and A <- B act only on a double click or a double tap.
// A single click, or two clicks too far apart, sends nothing. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const html = require('../page.cjs');

const cat = {
  connected: true, rig: 'FTX-1', rig_id: '0840', dual_rx: true, can_control: true, c4fm: true, sq_max: 255,
  freq_min: 30000, freq_max: 470000000, busy: false, tx: false, tx_cat: false, tx_radio: false, tx_radio_known: true,
  s_main: 0, s_sub: 0, freq_main: 14074000, freq_sub: 7074000, mode_main: 'USB', mode_sub: 'LSB',
  mode_main_raw: '2', mode_sub_raw: '1', vol_main: 50, vol_sub: 50, sq_main: 0, sq_sub: 0, age_ms: 0, devices: 1,
  cp210x: 1, answered: 1, tx_enabled: false, rx_vfo: 'main', tx_vfo: 'main', write_error_seq: 0, write_error: ''
};

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const open = async (opts) => {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    const actions = [];
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname === '/cat' && req.method() === 'POST') {
        try { const b = JSON.parse(req.postData() || '{}'); if (b.action) actions.push(b.action); } catch (e) { /* not JSON */ }
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      }
      if (url.pathname === '/cat') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
      if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
        return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://localhost/');
    await page.waitForFunction(() => document.getElementById('freqMainDisplay').textContent.includes('14.074'), null, { timeout: 8000 });
    return { ctx, page, actions };
  };

  const ids = { btnSwapVfo: 'swap', btnCopyAtoB: 'copy_main_to_sub', btnCopyBtoA: 'copy_sub_to_main' };
  const pc = await open({ viewport: { width: 1400, height: 900 } });
  for (const [id, action] of Object.entries(ids)) {
    const sel = '#' + id;
    assert.match(await pc.page.getAttribute(sel, 'title'), /double-click or double-tap/, id + ': the tooltip says so');
    // One click: marked, nothing sent, the mark goes away
    await pc.page.click(sel);
    assert.equal(await pc.page.evaluate(s => document.querySelector(s).classList.contains('dbl-armed'), sel), true, id + ': armed');
    await pc.page.waitForTimeout(800);
    assert.deepEqual(pc.actions, [], id + ': a single click sends nothing');
    assert.equal(await pc.page.evaluate(s => document.querySelector(s).classList.contains('dbl-armed'), sel), false, id + ': disarmed');
    // Two clicks too far apart: nothing
    await pc.page.click(sel); await pc.page.waitForTimeout(650); await pc.page.click(sel);
    await pc.page.waitForTimeout(700);
    assert.deepEqual(pc.actions, [], id + ': two slow clicks send nothing');
    // A double click: once
    await pc.page.dblclick(sel);
    await pc.page.waitForTimeout(500);
    assert.deepEqual(pc.actions, [action], id + ': a double click sends ' + action);
    pc.actions.length = 0;
    await pc.page.waitForTimeout(600);
  }
  // A double click on SWAP still swaps the displays at once
  await pc.page.dblclick('#btnSwapVfo');
  assert.match(await pc.page.textContent('#freqMainDisplay'), /7\.074/);
  await pc.ctx.close();

  // Phone: a double tap acts, a single tap does not
  const ph = await open({ ...devices['Pixel 7'] });
  await ph.page.tap('#btnCopyAtoB');
  await ph.page.waitForTimeout(800);
  assert.deepEqual(ph.actions, [], 'a single tap sends nothing');
  await ph.page.tap('#btnCopyAtoB'); await ph.page.tap('#btnCopyAtoB');
  await ph.page.waitForTimeout(500);
  assert.deepEqual(ph.actions, ['copy_main_to_sub'], 'a double tap copies A to B');
  assert.equal(await ph.page.evaluate(() => getComputedStyle(document.getElementById('btnCopyAtoB')).touchAction), 'manipulation',
    'no double-tap zoom on the button');
  await ph.ctx.close();

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('VFO SWAP / A -> B / A <- B on a double click or double tap only browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
