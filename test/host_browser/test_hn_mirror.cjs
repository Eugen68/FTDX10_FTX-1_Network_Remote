/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: a HamNoise model comes from e04's repository first and, when that download fails or its
// checksum does not match, from the copy in this repository (models/hamnoise/); either way it is cached under the
// first URL. When both fail, the error of the first is reported.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const cw = fs.readFileSync(path.join(__dirname, '../../models/hamnoise/67ba309/denoise-cw.wasm'));

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  let primary = 'missing', mirror = 'ok';
  const hits = [];
  await page.route('**/*', (route) => {
    const u = route.request().url(), url = new URL(u);
    if (url.hostname === 'cdn.jsdelivr.net') {
      hits.push(url.pathname);
      const mode = url.pathname.startsWith('/gh/e04/') ? primary : mirror;
      if (mode === 'ok') return route.fulfill({ status: 200, contentType: 'application/wasm', body: cw, headers: { 'Access-Control-Allow-Origin': '*' } });
      if (mode === 'bad') return route.fulfill({ status: 200, contentType: 'application/wasm', body: Buffer.from('not the model'), headers: { 'Access-Control-Allow-Origin': '*' } });
      return route.fulfill({ status: 404, body: '', headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');

  const load = () => page.evaluate(async () => {
    try { const b = await hnFetch('cw'); return { len: b.byteLength }; } catch (e) { return { err: e.message }; }
  });
  const cached = () => page.evaluate(async () => (await (await caches.open('hamnoise-v1')).keys()).map((r) => r.url));
  const reset = () => page.evaluate(async () => { await caches.delete('hamnoise-v1'); });

  // e04's file gone: the mirror is used, cached under e04's URL
  let r = await load();
  assert.equal(r.len, cw.length);
  assert.deepEqual(hits, ['/gh/e04/HamNoise@67ba309e4fef7e1438bce1a6de246d5907bed4c8/web/public/denoise-cw.wasm',
                          '/gh/Eugen68/FTDX10_FTX-1_Network_Remote@main/models/hamnoise/67ba309/denoise-cw.wasm']);
  assert.deepEqual(await cached(), ['https://cdn.jsdelivr.net' + hits[0]]);

  // From the cache: no download at all (the page keeps the bytes; a fresh page reads Cache Storage)
  hits.length = 0;
  await page.reload();
  r = await load();
  assert.equal(r.len, cw.length);
  assert.deepEqual(hits, []);

  // e04's file changed: refused, the mirror is used
  await reset(); await page.reload(); hits.length = 0; primary = 'bad';
  r = await load();
  assert.equal(r.len, cw.length);
  assert.equal(hits.length, 2);

  // e04's file fine: the mirror is not asked
  await reset(); await page.reload(); hits.length = 0; primary = 'ok'; mirror = 'missing';
  r = await load();
  assert.equal(r.len, cw.length);
  assert.equal(hits.length, 1);

  // Both gone: the first error is reported, nothing cached
  await reset(); await page.reload(); hits.length = 0; primary = 'missing'; mirror = 'bad';
  r = await load();
  assert.equal(r.err, 'download failed (404)');
  assert.deepEqual(await cached(), []);

  assert.deepEqual(errors, []);
  await browser.close();
  console.log('test_hn_mirror: ok');
})().catch((e) => { console.error(e); process.exit(1); });
