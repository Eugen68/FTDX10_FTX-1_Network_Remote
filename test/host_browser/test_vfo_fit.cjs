/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the MAIN and SUB frequency displays fit their window and the screen for every VFO font,
// on a narrow or zoomed phone (portrait), a phone in landscape and a PC; the digits only shrink when they must.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const FONTS = ['', 'font-chakra', 'font-chakra-italic', 'font-jetbrains', 'font-rajdhani', 'font-sharetech', 'font-system'];
// [width, height, touch, smallest digit size in px]
const VIEWS = [[300, 640, true, 12], [340, 700, true, 16], [392, 800, true, 22], [700, 330, true, 16],
  [915, 412, true, 22], [1100, 700, false, 22], [1400, 850, false, 24]];

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  for (const [w, h, touch, minFz] of VIEWS) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://localhost/');
    for (const font of FONTS) {
      const r = await page.evaluate((font) => {
        updateFreqDisplay(false, 3710000);
        updateFreqDisplay(true, 147227000);   // the widest readout: 3 MHz digits
        const out = [];
        for (const id of ['Main', 'Sub']) {
          const bz = document.getElementById('vfdBezel' + id);
          bz.className = ('vfd-bezel ' + font).trim();
          const ro = document.getElementById('freq' + id + 'Display');
          const b = bz.getBoundingClientRect();
          const box = bz.closest('.vfo-box').getBoundingClientRect();
          const tag = bz.querySelector('.vfd-mode-tag').getBoundingClientRect();
          const first = ro.firstElementChild.getBoundingClientRect();
          const unit = ro.querySelector('.freq-unit').getBoundingClientRect();
          out.push({ id, fz: parseFloat(getComputedStyle(ro).fontSize), unitRight: unit.right, bezelRight: b.right,
            boxRight: box.right, tagRight: tag.right, firstLeft: first.left });
        }
        return { out, vw: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth - innerWidth };
      }, font);
      const where = `${w}x${h} ${font || 'default'}`;
      assert.equal(r.scroll, 0, where + ': page scrolls sideways');
      for (const v of r.out) {
        assert.ok(v.boxRight <= r.vw + 0.5, `${where} ${v.id}: window past the screen ${JSON.stringify(v)}`);
        assert.ok(v.unitRight <= v.bezelRight + 0.5, `${where} ${v.id}: MHz past the window ${JSON.stringify(v)}`);
        assert.ok(v.firstLeft >= v.tagRight, `${where} ${v.id}: digits over the mode tag ${JSON.stringify(v)}`);
        assert.ok(v.fz >= minFz, `${where} ${v.id}: digits too small ${JSON.stringify(v)}`);
      }
    }
    // On a wide PC the digits keep each font's own size
    if (w >= 1400) {
      const sizes = await page.evaluate(() => {
        const bz = document.getElementById('vfdBezelMain');
        const ro = document.getElementById('freqMainDisplay');
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
        const res = {};
        for (const f of ['font-chakra', 'font-jetbrains', 'font-rajdhani', 'font-system']) {
          bz.className = 'vfd-bezel ' + f;
          res[f] = parseFloat(getComputedStyle(ro).fontSize) / rem;
        }
        return res;
      });
      assert.deepEqual(sizes, { 'font-chakra': 1.7, 'font-jetbrains': 1.55, 'font-rajdhani': 1.85, 'font-system': 1.5 });
    }
    await ctx.close();
  }
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('VFO frequency displays fit the screen (all fonts, phone and PC) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
