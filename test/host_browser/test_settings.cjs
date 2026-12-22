/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: the settings dialog. The rarely changed controls are moved into its tabs (same ids, still
// saving), the tabs switch, About shows the board's state from /status, it closes with the button, Esc and the
// backdrop, and on a phone it fills the screen. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const status = { ip: '192.168.1.42', version: '1.9.150-yo9va', build: 'Dec  2 2026', uptime_s: 3720, rssi: -61, int_free: 74455, int_min: 40088,
  int_block: 31732, heap_free: 5769299, conn_opened: 21, conn_closed: 17, tls_handshake_errors: 3,
  tls_err_peers: [{ ip: '192.168.1.7', n: 1, ago_s: 40 }, { ip: '192.168.1.20', n: 2, ago_s: 1 }],
  stream: { active: true, rate: 16000 }, acc: { enabled: true, fps: 25, clients: 1 },
  rigctld: { enabled: true, clients: 1, port: 4532 }, yaesu_cat: { enabled: false, clients: 0, port: 4533 },
  tx: { state: 'IDLE', reason: '' }, ft8_tx: { clock: 'sntp' },
  restart: { reason: 'crash (panic)', restarts: 2, panic: 'LoadProhibited', addr: '0x42012345', bt: '0x42012345 0x4200abcd' } };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const prefPosts = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/prefs' && route.request().method() === 'POST') {
      prefPosts.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (url.pathname === '/prefs') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"decoders":5}' });
    if (url.pathname === '/status') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  // Decoders offered: from the board's prefs (5 = FT8 and RTTY), CW hidden in both selectors
  await page.waitForFunction(() => decOffered === 5);
  const offered = () => page.evaluate(() => decSels.map((sel) => [...sel.options].filter((o) => !o.hidden).map((o) => o.value)));
  assert.deepEqual(await offered(), [['off', 'ft8', 'rtty'], ['off', 'ft8', 'rtty']]);
  // Moved, with their ids
  const where = await page.evaluate(() => Object.fromEntries(
    ['vfoFontSelect', 'resetUiPrefs', 'streamRateSel', 'streamCodecSel', 'audioOutSel', 'latencySel', 'ft8TxCall', 'ft8TxGrid',
     'micInSel', 'txPttKey', 'txMicAdpcm', 'txMicProc', 'txMicMon']
      .map((id) => [id, document.getElementById(id).closest('.settings-pane')?.dataset.pane || 'page body'])));
  assert.deepEqual(where, { vfoFontSelect: 'page', resetUiPrefs: 'page', streamRateSel: 'audio', streamCodecSel: 'audio',
    audioOutSel: 'audio', latencySel: 'audio', ft8TxCall: 'ft8', ft8TxGrid: 'ft8', micInSel: 'tx',
    txPttKey: 'tx', txMicAdpcm: 'tx', txMicProc: 'tx', txMicMon: 'tx' });
  // Not visible until opened; the radio's controls (Hold to talk, mic gain) stay on the page
  assert.equal(await page.isVisible('#latencySel'), false);
  assert.equal(await page.evaluate(() => !!document.getElementById('txMicGain').closest('.settings-pane')), false);

  await page.click('#btnSettings');
  assert.equal(await page.isVisible('#vfoFontSelect'), true);
  await page.click('.settings-tabs [data-tab="audio"]');
  assert.equal(await page.isVisible('#latencySel'), true);
  // LATENCY on the line of the stream rate and codec
  const tops = await page.evaluate(() => ['streamCodecSel', 'latencySel', 'audioOutSel']
    .map((id) => Math.round(document.getElementById(id).getBoundingClientRect().top)));
  assert.ok(Math.abs(tops[0] - tops[1]) < 6 && tops[2] > tops[1] + 10, `rate, latency, then audio out: ${tops}`);
  assert.equal(await page.isVisible('#vfoFontSelect'), false);
  await page.selectOption('#latencySel', 'safe');                     // still saved as before
  assert.equal(await page.evaluate(() => localStorage.getItem('ftx1.latency')), 'safe');
  assert.equal(await page.textContent('.settings-tabs [data-tab="ft8"]'), 'Station', 'the My call tab is named Station');
  await page.click('.settings-tabs [data-tab="ft8"]');
  await page.fill('#ft8TxCall', 'YO9VA');
  // Station: My call, My grid (6 characters allowed), then QTH and Name
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-pane="ft8"] input')].map((i) => i.id)),
    ['ft8TxCall', 'ft8TxGrid', 'stationQth', 'stationName']);
  assert.equal(await page.getAttribute('#ft8TxGrid', 'maxlength'), '6');
  // One My call for every decoder: the CW / RTTY field is gone, the decoders use the FT8 one
  assert.equal(await page.evaluate(() => document.getElementById('decMyCall').closest('label').hidden), true);
  assert.equal(await page.evaluate(() => decMyCall()), 'YO9VA');
  // Decoders tab: RTTY in use on MAIN, then turned off here: it stops, and the choice goes to the board
  await page.evaluate(() => { hamCallLoadState = 'loading'; decChoose(0, 'rtty'); });
  await page.click('.settings-tabs [data-tab="decoders"]');
  assert.deepEqual(await page.evaluate(() => decBoxes.map((b) => b.checked)), [true, false, true]);
  await page.click('[data-dec-kind="rtty"]');
  assert.equal(await page.evaluate(() => decCurrent(0)), 'off');
  assert.deepEqual(await offered(), [['off', 'ft8'], ['off', 'ft8']]);
  await page.click('[data-dec-kind="cw"]');
  assert.deepEqual(await offered(), [['off', 'ft8', 'cw'], ['off', 'ft8', 'cw']]);
  await page.waitForFunction(() => true);
  for (let i = 0; i < 40 && !prefPosts.some((p) => p.decoders === 3); ++i) await page.waitForTimeout(100);
  assert.ok(prefPosts.some((p) => p.decoders === 3), 'the choice is saved on the board');
  // The FT8 LOG table: shown by default, hidden with its tick (bit 3 of the same pref), shown again
  assert.equal(await page.evaluate(() => qsoLogSec.hidden), false);
  await page.click('#qsoLogShown');
  assert.equal(await page.evaluate(() => qsoLogSec.hidden), true);
  for (let i = 0; i < 40 && !prefPosts.some((p) => p.decoders === 11); ++i) await page.waitForTimeout(100);
  assert.ok(prefPosts.some((p) => p.decoders === 11), 'decoders FT8 + CW, log table hidden');
  await page.click('#qsoLogShown');
  assert.equal(await page.evaluate(() => qsoLogSec.hidden), false);
  assert.equal(await page.textContent('.settings-tabs [data-tab="decoders"]'), 'Decoders & Log');
  await page.click('.settings-tabs [data-tab="about"]');
  await page.waitForFunction(() => /1\.9\.150-yo9va/.test(document.getElementById('settingsAbout').textContent));
  const about = await page.textContent('#settingsAbout');
  assert.match(about, /Internal RAM72\.7 KB free, lowest 39\.1 KB, largest block 31\.0 KB/);
  // Where the failed TLS handshakes come from, most first (owner, 2026-12-22)
  assert.match(about, /Handshake errors from192\.168\.1\.20: 2 \(last 1 s ago\) · 192\.168\.1\.7: 1 \(last 40 s ago\)/);
  assert.match(about, /NET rigctlon, 1 client, TCP 4532/);
  assert.match(about, /Yaesu CAToff/);
  assert.match(about, /ACC scope25 fps, 1 clientIP192\.168\.1\.42 \(localhost\)/);
  assert.match(about, /Up1 h 2 min/);
  // Why the board last restarted, and after a crash where
  assert.match(about, /Last restartcrash \(panic\) · LoadProhibited at 0x42012345 · 2 since power-on · backtrace 0x42012345 0x4200abcd/);
  await page.click('#settingsClose');
  assert.equal(await page.evaluate(() => settingsDlg.open), false);
  // Opens on the last tab; Esc closes it
  await page.click('#btnSettings');
  assert.equal(await page.isVisible('#settingsAbout'), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => settingsDlg.open), false);
  await page.waitForFunction(() => settingsAboutTimer === null, null, { timeout: 2000 });   // no /status polling once closed
  // Backdrop click closes it
  await page.click('#btnSettings');
  await page.mouse.click(5, 5);
  assert.equal(await page.evaluate(() => settingsDlg.open), false);

  // Phone: the whole screen
  await page.setViewportSize({ width: 390, height: 800 });
  await page.click('#btnSettings');
  const box = await page.evaluate(() => { const r = settingsDlg.getBoundingClientRect(); return [r.width, r.height]; });
  assert.deepEqual(box, [390, 800]);
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('settings dialog browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
