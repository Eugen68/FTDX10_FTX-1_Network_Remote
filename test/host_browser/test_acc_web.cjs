/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the ACC Scope page on its own port (main/acc_web.html, from Yaesu ACC Spectrum).
// It opens the WebSocket at /ws on its own host and port, decodes an FTDX10 frame (3102 bytes as the radio sends
// them) and shows the radio, the VFO and span, and the board's /status line. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const html = fs.readFileSync(path.join(__dirname, '../../main/acc_web.html'), 'utf8');

// An FTDX10 frame: levels at 0 (inverted: 255 = floor), VFO at 3038 and left edge at 3046 (big-endian),
// span byte at 3030 (low bits: span index 4 = 20 kHz; top bits: placement 0 = Center), 3050-3101 zero
function ftdx10Frame(vfo) {
  const b = new Uint8Array(3102).fill(0);
  for (let i = 0; i < 850; i++) b[i] = i === 425 ? 40 : 230;   // a signal on the centre point
  for (let i = 1700; i < 1900; i++) b[i] = 220;                // audio scope
  const be = (o, v) => { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };
  be(3038, vfo); be(3046, vfo - 10000);
  b[3030] = 4;
  b[3026] = 0;
  for (let i = 3050; i < 3102; i++) b[i] = 0;
  return Buffer.from(b);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/status') return route.fulfill({ status: 200, contentType: 'text/plain', body: 'FTDX10 / FTX-1 Network Remote 1.9.157 · ACC on, 25 frames/s' });
    return route.fulfill({ status: 404, body: '' });
  });
  let wsUrl = '';
  await page.routeWebSocket(/.*/, (ws) => {
    wsUrl = ws.url();
    let n = 0;
    const timer = setInterval(() => { try { ws.send(ftdx10Frame(14074000)); } catch (e) { clearInterval(timer); } if (++n > 50) clearInterval(timer); }, 40);
  });
  await page.goto('http://localhost:8081/');
  await page.waitForFunction(() => document.getElementById('radio').textContent === 'FTDX10', null, { timeout: 5000 });
  assert.equal(wsUrl, 'ws://localhost:8081/ws', 'the WebSocket on the page\'s own port, at /ws');
  assert.equal(await page.textContent('#conntext'), 'Connected');
  assert.match(await page.textContent('#p-main .info'), /VFO 14,074\.00 kHz · span 20 kHz · Center/);
  assert.equal(await page.evaluate(() => document.getElementById('p-sub').classList.contains('hidden')), true, 'one receiver');
  await page.waitForFunction(() => /Network Remote 1\.9\.157/.test(document.getElementById('status').textContent));
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('ACC Scope page (WebSocket at /ws, FTDX10 frame) browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
