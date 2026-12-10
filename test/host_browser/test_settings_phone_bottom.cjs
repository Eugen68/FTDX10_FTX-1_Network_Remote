/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: on a phone the settings dialog is as tall as the visible screen (dvh, not vh, which
// counts the browser's bars as hidden) and every tab scrolls its last item clear of the bottom, with room under
// it for the phone's bar (the last CW keyer macro, M8, was hidden). Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const ctx = await browser.newContext(devices['Pixel 7']);
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm') return route.fulfill({ status: 404, body: '' });
    if (url.pathname === '/cwcfg') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ panel: true, wpm: 20,
        mode: 'B', rev: false, line: 'auto', delay: 200, pitch: 600, vol: 50,
        macros: Array.from({ length: 8 }, (_, i) => ({ t: 'M' + (i + 1), x: 'TEXT ' + (i + 1) })) }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"tx_enabled":true,"connected":true,"rig":"FTX-1"}' });
  });
  await page.goto('http://localhost/');
  await page.waitForFunction(() => !document.querySelector('.settings-tabs [data-tab="cw"]').hidden, null, { timeout: 8000 });
  await page.click('#btnSettings');

  // The phone rule uses the visible height
  const rule = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      for (const r of sheet.cssRules) {
        if (!r.media || !r.conditionText?.includes('680px')) continue;
        for (const inner of r.cssRules) if (inner.selectorText === '.settings-dlg') return inner.cssText;
      }
    }
    return '';
  });
  assert.match(rule, /height: 100dvh/, rule);
  assert.match(rule, /max-height: 100dvh/, rule);

  for (const tab of ['page', 'audio', 'ft8', 'decoders', 'tx', 'cw', 'network', 'about']) {
    await page.click(`.settings-tabs [data-tab="${tab}"]`);
    const r = await page.evaluate((tab) => {
      const dlg = document.getElementById('settingsDlg');
      dlg.scrollTop = dlg.scrollHeight;
      const pane = dlg.querySelector(`[data-pane="${tab}"]`);
      const items = [...pane.querySelectorAll('input, select, button, label, p, output')].filter(e => e.getClientRects().length);
      const last = Math.max(...items.map(e => e.getBoundingClientRect().bottom));
      const d = dlg.getBoundingClientRect();
      return { room: d.bottom - last, dlgBottom: d.bottom, vh: innerHeight };
    }, tab);
    assert.ok(r.dlgBottom <= r.vh + 0.5, `${tab}: dialog past the screen ${JSON.stringify(r)}`);
    assert.ok(r.room >= 32, `${tab}: last item too close to the bottom ${JSON.stringify(r)}`);
  }
  // M8 of the CW keyer reached
  const m8 = await page.evaluate(() => {
    const dlg = document.getElementById('settingsDlg');
    const x = dlg.querySelector('[name="x7"]').getBoundingClientRect();
    return { bottom: x.bottom, dlg: dlg.getBoundingClientRect().bottom };
  });
  assert.ok(m8.bottom <= m8.dlg - 32, JSON.stringify(m8));

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Settings dialog on a phone: visible height, last items clear of the bottom browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
