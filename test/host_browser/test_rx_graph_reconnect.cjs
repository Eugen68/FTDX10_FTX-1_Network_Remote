/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: every automatic reconnect of the audio stream builds a new playback graph on the same
// AudioContext. The last stream's graph (limiter, speaker gains, analysers) and its HamNoise denoiser must be
// disconnected, or one more denoiser runs after every reconnect (its worklet never ends).
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const RATE = 16000;
const model = fs.readFileSync(path.join(__dirname, '../../models/hamnoise/67ba309/denoise-cw.wasm'));
const pcm = (secs) => Buffer.alloc(Math.round(secs * RATE) * 4);

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Count the nodes that still have outgoing connections: limiters and HamNoise worklets
  await page.addInitScript(() => {
    localStorage.setItem('ftx1.hn', JSON.stringify({ on: [true, false], model: ['cw', 'auto'] }));
    const out = new Map();
    window.liveNodes = (kind) => [...out.entries()].filter(([n, c]) => c > 0 && kind(n)).length;
    const connect = AudioNode.prototype.connect, disconnect = AudioNode.prototype.disconnect;
    AudioNode.prototype.connect = function (...a) { out.set(this, (out.get(this) || 0) + 1); return connect.apply(this, a); };
    AudioNode.prototype.disconnect = function (...a) {
      if (!a.length) out.set(this, 0); else out.set(this, Math.max(0, (out.get(this) || 0) - 1));
      return disconnect.apply(this, a);
    };
  });
  let starts = 0;
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'cdn.jsdelivr.net') {
      return route.fulfill({ status: 200, contentType: 'application/wasm', body: model, headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/stream.pcm') {
      starts++;
      // A short stream: it ends and the page reconnects, on the same context (same rate)
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: pcm(1.5),
        headers: { 'X-Sample-Rate': String(RATE), 'X-Channels': '2', 'X-Bytes-Per-Sample': '2' } });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnPlay');
  // The denoiser loads, then the stream reconnects several times; each time the denoiser is built again
  await page.waitForFunction(() => hnChan[0].state === 'on', null, { timeout: 15000 });
  const s0 = starts;
  for (let i = 0; i < 150 && starts < s0 + 4; i++) await page.waitForTimeout(100);
  assert.ok(starts >= s0 + 4, 'reconnected (' + starts + ' streams)');
  await page.waitForFunction(() => hnChan[0].state === 'on', null, { timeout: 15000 });
  const live = await page.evaluate(() => ({
    hn: liveNodes((n) => n instanceof AudioWorkletNode && n.numberOfInputs === 1),   // the playout engine has none
    limiters: liveNodes((n) => n instanceof DynamicsCompressorNode),
    reconnects: rxReconnects.count,
  }));
  assert.ok(live.reconnects >= 4, 'reconnects counted: ' + live.reconnects);
  assert.equal(live.hn, 1, 'one denoiser running after ' + live.reconnects + ' reconnects');
  assert.equal(live.limiters, 1, 'one playback limiter after ' + live.reconnects + ' reconnects');
  await page.evaluate(() => stop());
  assert.equal(await page.evaluate(() => liveNodes((n) => n instanceof DynamicsCompressorNode)), 0, 'stop disconnects the graph');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('RX graph reconnect browser test passed: one limiter and one denoiser after every reconnect');
})().catch((e) => { console.error(e); process.exit(1); });
