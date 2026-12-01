/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test for the Country column of the FT8 decodes (DXCC entity from cty.dat).
// Run with: sh test/host_browser/run.sh (Playwright + Chromium required).
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const CTY = [
  'Romania:                  20:  28:  EU:   45.80:   -24.97:    -2.0:  YO:',
  '    YO,YP,YQ,YR;',
  'Fed. Rep. of Germany:     14:  28:  EU:   51.00:   -10.00:    -1.0:  DL:',
  '    DA,DB,DC,DD,DE,DF,DG,DH,DI,DJ,DK,DL,DM,DN,DO,DP,DQ,DR;',
  'United States:            05:  08:  NA:   37.53:    91.67:     5.0:  K:',
  '    AA,K,N,W;',
  ''].join('\n');

async function main() {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');

  assert.deepEqual(await page.evaluate(() => ['CQ YO3ABC KN34', 'CQ DX DL1ABC JO62', 'YO9VA K1ABC FN42',
    'CQ 123 W1AW FN31', '<YO9VA> DL1ABC -07', 'TNX 73 GL'].map(ft8SenderCall)),
    ['YO3ABC', 'DL1ABC', 'K1ABC', 'W1AW', 'DL1ABC', '73']);

  // Decodes before the country data has loaded: filled in when it arrives
  const rows = await page.evaluate(async (cty) => {
    hamCallLoadState = 'loading';   // keep the page from fetching the real file
    const f = ft8Chans[0];
    addFt8Message(f, '12:00:00', -5, 0.1, 1200, 'CQ YO3ABC KN34', 14074000);
    const before = f.msgBody.querySelector('tr td.ft8-country').textContent;
    hamCallData = { cty: hamCallLoadCty(cty), master: null };
    hamCallLoadState = 'ready';
    document.querySelectorAll('.ft8-country').forEach((c) => { if (!c.textContent) ft8ShowCountry(c, c.dataset.call); });
    addFt8Message(f, '12:00:15', -9, 0.2, 900, 'YO3ABC DL1ABC JO62', 14074000);
    addFt8Message(f, '12:00:30', -12, 0.0, 1500, 'CQ DX K1ABC FN42', 14074000);
    addFt8Message(f, '12:00:45', -12, 0.0, 1500, 'YO3ABC ZZ9ZZZ -10', 14074000);
    const cells = [...f.msgBody.querySelectorAll('tr td.ft8-country')].map((c) => [c.textContent, c.title]);
    return { before, cells, cols: f.msgBody.querySelector('tr:not(.ft8-slot-sep)').children.length,
             head: [...document.querySelectorAll('.ft8-table thead th')].slice(0, 7).map((th) => th.textContent) };
  }, CTY);
  assert.equal(rows.before, '');
  assert.deepEqual(rows.cells.map((c) => c[0]), ['', 'United States', 'Fed. Rep. of Germany', 'Romania']);
  assert.equal(rows.cells[3][1], 'Romania · EU · CQ 20 · ITU 28');
  assert.equal(rows.cols, 7);
  assert.equal(rows.head[6], 'Country');

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('FT8 country column browser test passed');
}

main().catch(e => { console.error(e); process.exit(1); });
