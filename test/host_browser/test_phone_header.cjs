/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the compact header on a phone. The title and the CAT / BUSY / RX LEDs on one line,
// the buttons on the next; MOBILE MODE in words and Settings as a large gear on every screen.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const look = async (width, height, touch = false) => {
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    const page = await ctx.newPage();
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
      return {
        header: document.querySelector('.rig-header').getBoundingClientRect().height,
        title: box('brandTitle'), leds: document.querySelector('.led-group').getBoundingClientRect(),
        reboot: box('btnReboot'), settings: box('btnSettings'), mobile: box('btnMobile'),
        texts: [document.getElementById('btnMobile').textContent.trim(), document.getElementById('btnSettings').textContent.trim()],
        gear: parseFloat(getComputedStyle(document.getElementById('btnSettings')).fontSize),
        titleRight: box('brandTitle').right, ledsLeft: document.querySelector('.led-group').getBoundingClientRect().left,
        settingsRight: box('btnSettings').right, width: window.innerWidth,
        headerRight: document.querySelector('.rig-header').getBoundingClientRect().right,
        more: getComputedStyle(document.querySelector('.brand-more')).display !== 'none',
        settingsName: document.getElementById('btnSettings').getAttribute('aria-label'),
        scroll: document.documentElement.scrollWidth - window.innerWidth,
        titleLine: parseFloat(getComputedStyle(document.getElementById('brandTitle')).lineHeight) ||
          parseFloat(getComputedStyle(document.getElementById('brandTitle')).fontSize) * 1.4
      };
    });
    // The Settings button still opens the dialog
    await page.click('#btnSettings');
    r.dialog = await page.evaluate(() => document.querySelector('dialog.settings-dlg').open);
    await ctx.close();
    return r;
  };

  for (const [w, h, touch] of [[360, 900, true], [384, 800, true], [412, 900, true], [915, 412, true]]) {
    const p = await look(w, h, touch);
    assert.ok(p.titleRight <= p.ledsLeft, `${w} px: the title does not run into the LEDs (${p.titleRight} > ${p.ledsLeft})`);
    assert.equal(p.more, w > 680, `${w} px: "Network Remote" only when there is room`);
    assert.ok(p.header < 100, `${w} px: the header is compact (${p.header} px)`);
    assert.ok(p.settingsRight <= p.width, `${w} px: Settings on the screen`);
    assert.ok(p.title.height <= p.titleLine + 1, `${w} px: the title on one line (${p.title.height} px)`);
    assert.ok(Math.abs((p.leds.top + p.leds.bottom) / 2 - (p.title.top + p.title.bottom) / 2) < 16, `${w} px: the LEDs beside the title`);
    assert.ok(p.reboot.top >= p.title.bottom, `${w} px: the buttons below the title`);
    assert.equal(Math.round(p.reboot.top), Math.round(p.settings.top), `${w} px: all the buttons on one row`);
    assert.equal(Math.round(p.reboot.top), Math.round(p.mobile.top));
    assert.deepEqual(p.texts, ['MOBILE MODE', '⚙'], `${w} px: MOBILE MODE in words, Settings the gear alone`);
    assert.ok(p.gear >= 22, `${w} px: a large gear (${p.gear} px)`);
    assert.equal(p.settingsName, 'Settings');
    assert.equal(p.scroll, 0, `${w} px: no sideways scroll`);
    assert.equal(p.dialog, true, 'the ⚙ button opens Settings');
  }
  // A narrow PC window: the buttons wrap under the title, nothing off the screen
  const m = await look(900, 700);
  assert.deepEqual(m.texts, ['MOBILE MODE', '⚙']);
  assert.ok(m.settingsRight <= m.width && m.scroll === 0, 'narrow window: Settings on the screen, no sideways scroll');
  assert.ok(m.title.height <= m.titleLine + 1, 'narrow window: the title on one line');
  assert.ok(m.headerRight - m.settingsRight < 4, 'narrow window: the buttons under the title stay on the right');
  const d = await look(1280, 900);
  assert.ok(d.settings.top < d.title.bottom, 'wide screen: the buttons on the title line');
  assert.ok(d.headerRight - d.settingsRight < 4, 'wide screen: the buttons on the right');
  assert.deepEqual(d.texts, ['MOBILE MODE', '⚙'], 'wide screen: MOBILE MODE and the gear alone');
  assert.ok(d.gear >= 22, 'wide screen: a large gear');
  assert.equal(d.dialog, true);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Phone header (one-line title with LEDs, one row of buttons, MOBILE MODE, Settings gear) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
