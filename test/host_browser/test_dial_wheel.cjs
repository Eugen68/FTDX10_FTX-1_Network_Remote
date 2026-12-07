/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the mouse wheel on the tuning dials changes the frequency of their own VFO, one STEP a
// notch. The MAIN dial follows the panel's VFO (FTDX10: VFO-A, or VFO-B while B is active). Before, the MAIN dial
// only turned on the screen and the step went to the other VFO. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const makeCat = (rig, rxVfo = 'main') => ({
  connected: true, rig, rig_id: rig === 'FTX-1' ? '0840' : '0761', dual_rx: rig === 'FTX-1', can_control: true, c4fm: true,
  sq_max: 255, freq_min: 30000, freq_max: 470000000, busy: false, tx: false, tx_cat: false, tx_radio: false, tx_radio_known: true,
  s_main: 0, s_sub: 0, freq_main: 7132100, freq_sub: 14074000, mode_main: 'LSB', mode_sub: 'USB', mode_main_raw: '1',
  mode_sub_raw: '2', vol_main: 50, vol_sub: 50, sq_main: 0, sq_sub: 0, age_ms: 0, devices: 1, cp210x: 1, answered: 1,
  tx_enabled: false, rx_vfo: rxVfo, tx_vfo: 'main', write_error_seq: 0, write_error: ''
});

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const run = async (cat, dialId) => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on('pageerror', e => errors.push(e.message));
    const posts = [];
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname === '/cat' && req.method() === 'POST') {
        try { posts.push(JSON.parse(req.postData() || '{}')); } catch (e) { /* not JSON */ }
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      }
      if (url.pathname === '/cat') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
      if (url.pathname.startsWith('/stream') || url.pathname.endsWith('.wasm') || url.pathname === '/scope.bin')
        return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://localhost/');
    await page.waitForFunction(() => curFreqMain === 7132100 && curFreqSub === 14074000, null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const b = await page.locator('#' + dialId).boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.wheel(0, -100);   // up: one step up
    await page.waitForTimeout(700);
    const freqs = posts.filter(p => p.freq !== undefined).map(p => [p.target, p.freq]);
    await page.close();
    return freqs;
  };

  assert.deepEqual(await run(makeCat('FTX-1'), 'dialMain'), [['main', 7132200]], 'FTX-1 MAIN dial: MAIN + 100 Hz (LSB step)');
  assert.deepEqual(await run(makeCat('FTX-1'), 'dialSub'), [['sub', 14074100]], 'FTX-1 SUB dial: SUB + 100 Hz');
  assert.deepEqual(await run(makeCat('FTDX10'), 'dialMain'), [['main', 7132200]], 'FTDX10, VFO-A active: VFO-A');
  assert.deepEqual(await run(makeCat('FTDX10', 'sub'), 'dialMain'), [['sub', 14074100]], 'FTDX10, VFO-B active: VFO-B');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Mouse wheel on the tuning dials (own VFO, FTDX10 A / B) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
