/* SPDX-License-Identifier: MIT */
// Browser regression test for the TX microphone chain: SSB processing, echo cancel /
// noise suppression (reopen, deferred during TX) and the monitor.
// Run with: sh test/host_browser/run.sh (Playwright + Chromium required).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const html = fs.readFileSync(path.join(__dirname, '../../main/index.html'), 'utf8');
const worklet = fs.readFileSync(path.join(__dirname, '../../main/tx_mic.js'), 'utf8');

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const errors = [];
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  // A real server: the AudioWorklet module fetch does not go through page.route().
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html);
    }
    if (url.pathname === '/tx_mic.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(worklet);
    }
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://localhost:' + server.address().port + '/';
  await page.goto(base);
  await page.evaluate(() => { localStorage.clear(); });
  await page.reload();

  // Defaults: echo cancel on, the rest off.
  assert.deepEqual(await page.evaluate(() => [micProc.checked, micAec.checked, micNs.checked, micMon.checked]),
    [false, true, false, false]);

  const open = async () => {
    await page.evaluate(() => { txAuthenticated = true; txTone.value = 'voice'; return enableMic(); });
    await page.waitForFunction(() => mic && !micOpening);
  };
  await open();
  const state = () => page.evaluate(() => ({
    chain: mic.chain ? mic.chain.map(n => n.constructor.name) : null,
    monitor: !!mic.monitor, aec: mic.aec, ns: mic.ns,
    level: micLevel.value,
  }));
  let s = await state();
  assert.equal(s.chain, null);
  assert.equal(s.monitor, false);
  assert.equal(s.aec, true);
  await page.waitForFunction(() => micLevel.value > -70, null, { timeout: 5000 });

  // SSB processing builds HPF x2, LPF x2, compressor, limiter and is remembered.
  await page.evaluate(() => { micProc.checked = true; micProc.dispatchEvent(new Event('change')); });
  s = await state();
  assert.deepEqual(s.chain, ['BiquadFilterNode', 'BiquadFilterNode', 'BiquadFilterNode', 'BiquadFilterNode',
    'DynamicsCompressorNode', 'DynamicsCompressorNode']);
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('ftx1.micOptions'))).proc, true);
  // Audio still reaches the worklet through the chain.
  await page.evaluate(() => { micLevel.value = -70; micLevelShown = -70; });
  await page.waitForFunction(() => micLevel.value > -70, null, { timeout: 5000 });

  // Monitor taps the chain and is not remembered.
  await page.evaluate(() => { micMon.checked = true; micMon.dispatchEvent(new Event('change')); });
  s = await state();
  assert.equal(s.monitor, true);
  assert.equal(s.chain.length, 6);
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('ftx1.micOptions'))).mon, undefined);

  // Echo cancel off reopens the microphone with the new constraint.
  const ctx1 = await page.evaluate(() => { window.__ctx1 = mic.ctx; return true; });
  assert.ok(ctx1);
  await page.evaluate(() => { micAec.checked = false; micAec.dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => mic && !micOpening && mic.ctx !== window.__ctx1, null, { timeout: 5000 });
  s = await state();
  assert.equal(s.aec, false);
  assert.equal(s.chain.length, 6, 'processing kept after reopen');
  assert.equal(s.monitor, true, 'monitor kept after reopen');

  // During TX the reopen waits.
  await page.evaluate(() => { window.__ctx2 = mic.ctx; txHeld = true; micNs.checked = true; micNs.dispatchEvent(new Event('change')); });
  assert.equal(await page.evaluate(() => mic.ctx === window.__ctx2 && pendingMicDeviceChange), true);
  await page.evaluate(() => { txHeld = false; maybeReopenMic(); });
  await page.waitForFunction(() => mic && !micOpening && mic.ctx !== window.__ctx2, null, { timeout: 5000 });
  assert.equal((await state()).ns, true);

  // Processing off returns to the direct path.
  await page.evaluate(() => { micProc.checked = false; micProc.dispatchEvent(new Event('change')); });
  assert.equal((await state()).chain, null);

  // Options survive a reload (monitor does not).
  await page.reload();
  assert.deepEqual(await page.evaluate(() => [micProc.checked, micAec.checked, micNs.checked, micMon.checked]),
    [false, false, true, false]);

  assert.deepEqual(errors, []);
  await browser.close();
  server.close();
  console.log('mic chain browser test passed');
}

main().catch(e => { console.error(e); process.exit(1); });
