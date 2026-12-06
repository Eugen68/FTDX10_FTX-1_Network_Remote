/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the compact header on a phone. The title and the CAT / BUSY / RX LEDs on one line,
// the buttons on the next, Mobile and Settings as icons; on a wide screen the header keeps its words.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const look = async (width, height) => {
    const page = await browser.newPage({ viewport: { width, height } });
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin')
        return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://localhost/');
    await page.evaluate(() => { document.getElementById('buildInfo').textContent = 'BUILD Dec  6 2026 14:02:11 · v1.9.189-yo9va'; });
    const r = await page.evaluate(() => {
      const box = id => document.getElementById(id).getBoundingClientRect();
      const words = [...document.querySelectorAll('.header-controls .hdr-word')];
      return {
        header: document.querySelector('.rig-header').getBoundingClientRect().height,
        title: box('brandTitle'), leds: document.querySelector('.led-group').getBoundingClientRect(),
        reboot: box('btnReboot'), settings: box('btnSettings'), mobile: box('btnMobile'),
        wordsShown: words.map(w => getComputedStyle(w).display !== 'none'),
        settingsName: document.getElementById('btnSettings').getAttribute('aria-label'),
        mobileName: document.getElementById('btnMobile').getAttribute('aria-label'),
        scroll: document.documentElement.scrollWidth - window.innerWidth,
        titleLine: parseFloat(getComputedStyle(document.getElementById('brandTitle')).lineHeight) ||
          parseFloat(getComputedStyle(document.getElementById('brandTitle')).fontSize) * 1.4
      };
    });
    // The Settings button still opens the dialog
    await page.click('#btnSettings');
    r.dialog = await page.evaluate(() => document.querySelector('dialog.settings-dlg').open);
    await page.close();
    return r;
  };

  for (const w of [360, 412]) {
    const p = await look(w, 900);
    assert.ok(p.header < 100, `${w} px: the header is compact (${p.header} px)`);
    assert.ok(p.title.height <= p.titleLine + 1, `${w} px: the title on one line (${p.title.height} px)`);
    assert.ok(Math.abs((p.leds.top + p.leds.bottom) / 2 - (p.title.top + p.title.bottom) / 2) < 16, `${w} px: the LEDs beside the title`);
    assert.ok(p.reboot.top >= p.title.bottom, `${w} px: the buttons below the title`);
    assert.equal(Math.round(p.reboot.top), Math.round(p.settings.top), `${w} px: all the buttons on one row`);
    assert.equal(Math.round(p.reboot.top), Math.round(p.mobile.top));
    assert.deepEqual(p.wordsShown, [false, false], `${w} px: Mobile and Settings as icons`);
    assert.equal(p.settingsName, 'Settings');
    assert.equal(p.mobileName, 'Mobile mode');
    assert.equal(p.scroll, 0, `${w} px: no sideways scroll`);
    assert.equal(p.dialog, true, 'the ⚙ button opens Settings');
  }
  const d = await look(1280, 900);
  assert.deepEqual(d.wordsShown, [true, true], 'wide screen: the words MOBILE and SETTINGS');
  assert.equal(d.dialog, true);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Phone header (one-line title with LEDs, one row of buttons, icon Settings / Mobile) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
