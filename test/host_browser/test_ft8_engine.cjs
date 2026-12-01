/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the FT8 worker loads the WSJT-X decoder (/ft8.wasm, ft8-rs) and decodes with it;
// without /ft8.wasm it keeps the built-in decoder. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const html = require('../page.cjs');
const wasm = fs.readFileSync(path.join(__dirname, '../../main/ft8.wasm'));

async function run(withWasm) {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/ft8.wasm') {
      return withWasm ? route.fulfill({ status: 200, contentType: 'application/wasm', body: wasm })
                      : route.fulfill({ status: 404, body: '' });
    }
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav') return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.evaluate(() => ft8GetWorker());
  await page.waitForFunction(() => ft8Engine !== 'built-in', null, { timeout: 15000 });
  // Decode a silent slot through the worker: the engine answers with no messages and no error
  const out = await page.evaluate(() => new Promise((done) => {
    const w = ft8GetWorker();
    const prev = w.onmessage;
    w.onmessage = (e) => { if (e.data.idx === 0) { w.onmessage = prev; done({ n: e.data.results.length, ms: e.data.ms }); } };
    const audio = new Float32Array(FT8_SLOT_SAMPLES);
    w.postMessage({ idx: 0, utc: '12:00:00', dialHz: 14074000, audio, quick: false, opts: {}, slotMs: Date.now(),
                    ap: { my: 'YO9VA', dx: '', progress: 0, rxHz: 1500, txHz: 1500 } }, [audio.buffer]);
  }));
  const engine = await page.evaluate(() => [ft8Engine, ft8Chans[0].syncBadge.title]);
  await browser.close();
  return { engine, out, errors };
}

(async () => {
  const a = await run(true);
  assert.match(a.engine[0], /^ft8-rs \d/);
  assert.match(a.engine[1], /FT8 decoder: ft8-rs/);
  assert.equal(a.out.n, 0);
  assert.deepEqual(a.errors, []);
  const b = await run(false);
  assert.equal(b.engine[0], 'built-in (ft8.wasm not loaded)');
  assert.equal(b.out.n, 0);
  assert.deepEqual(b.errors, []);
  console.log(`FT8 engine browser test passed (${a.engine[0]}, silent slot ${a.out.ms} ms)`);
})().catch(e => { console.error(e); process.exit(1); });
