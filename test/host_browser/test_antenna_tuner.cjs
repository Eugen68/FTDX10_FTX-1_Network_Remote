/* SPDX-License-Identifier: MIT */
// Browser regression test for the FTX-1 antenna / tuner controls.
// Run with: sh test/host_browser/run.sh (Playwright + Chromium required).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const html = fs.readFileSync(path.join(__dirname, '../../main/index.html'), 'utf8');
const makeCat = (rig = 'FTX-1', head = 2, txEnabled = true) => ({
  connected: true, rig, rig_id: rig === 'FTX-1' ? '0840' : '0761',
  dual_rx: rig === 'FTX-1', can_control: true, c4fm: true, sq_max: 255,
  freq_min: 30000, freq_max: 470000000, busy: false, tx: false,
  tx_cat: false, tx_radio: false, tx_radio_known: true,
  tune_active: false, tune_result: '', tune_swr: 0,
  antenna_select: 0, tuner_type: [0, 2], ant2_op: 1,
  tuner_select: 2, tuner_on: 0, head,
  s_main: 0, s_sub: 0, freq_main: 14074000, freq_sub: 7074000,
  mode_main: 'USB', mode_sub: 'USB', mode_main_raw: '2', mode_sub_raw: '2',
  vol_main: 50, vol_sub: 50, sq_main: 0, sq_sub: 0,
  notch_main: false, notch_sub: false, notch_hz_main: 0, notch_hz_sub: 0,
  age_ms: 0, devices: 1, cp210x: 1, answered: 1, waiting_for_cat: false,
  cat_usb_resets: 0, note: '', cat_console: false, tx_voice_source: 1,
  tx_enabled: txEnabled, rx_vfo: 'main', tx_vfo: 'main',
  write_error_seq: 0, write_error: '', pa_bands: 3, att_max: 1,
  preamp: [0, 0, 0], att: 0, rfg: [0, 0], agc: [0, 0],
  nb_switch: false, dnr_max: 10, nb: [0, 0], nb_level: [0, 0],
  dnr: [0, 0], dnr_level: [0, 0], dnf: [0, 0], ifs: [null, null],
  scope_level_x10: null, tx_power: 10, tx_power_max: 100,
  key_pitch_hz: 600, width: [null, null], roofing: -1,
  rtty_mark_hz: 2125, rtty_mark_code: 0, rtty_rev: 0
});

const status = {
  usb_in_hz: 48000, usb_bus_resets: 0, stream: { usb_in_hz: 48000, usb_bus_resets: 0 },
  tx: { audio_rate: 0, underruns: 0, written_bytes: 0 }
};

async function main() {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(e.message));
  let cat = makeCat();
  const calls = [];
  let slowTuner = false;   // the radio ignores the write
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), method = req.method();
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    if (url.pathname === '/cat' && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
    }
    if (url.pathname === '/status') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
    }
    if (url.pathname === '/ant' && method === 'POST') {
      calls.push(url.pathname + url.search);
      cat.antenna_select = Number(url.searchParams.get('n'));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    if (url.pathname === '/tuner' && method === 'POST') {
      calls.push(url.pathname + url.search);
      if (!slowTuner) cat.tuner_on = Number(url.searchParams.get('on'));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    if (url.pathname === '/tune' && method === 'POST') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    if (url.pathname === '/catlog') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"entries":[]}' });
    }
    if (url.pathname === '/stream.pcm' || url.pathname === '/stream.wav') {
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(0) });
    }
    if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  const open = async state => {
    cat = state;
    await page.goto('http://ftx1.test/');
    await page.waitForFunction(() => {
      const panel = document.getElementById('txPanel');
      const tune = document.getElementById('txTune');
      return panel && tune && (panel.hidden || !tune.hidden);
    }, null, { timeout: 10000 });
    await page.waitForTimeout(500);
  };
  const visible = id => page.locator('#' + id).evaluate(el => !el.hidden && getComputedStyle(el).display !== 'none');
  const disabled = id => page.locator('#' + id).evaluate(el => el.disabled);
  const title = id => page.locator('#' + id).getAttribute('title');

  // OPTIMA, TX enabled: selector and tuner are visible, with menu-derived labels.
  await open(makeCat('FTX-1', 2, true));
  assert.equal(await visible('antennaTunerRow'), true);
  assert.equal(await visible('ant1Button'), true);
  assert.equal(await visible('ant2Button'), true);
  assert.equal(await visible('tunerButton'), true);
  assert.equal(await page.locator('#ant1Button').textContent(), 'ANT1 · INT');
  assert.equal(await page.locator('#ant2Button').textContent(), 'ANT2 · EXT');
  assert.equal(await page.locator('#txTune').evaluate(el => el.hidden), false);

  // Clicks are explicit writes; the UI follows the next /cat response, never an optimistic highlight.
  await page.locator('#ant2Button').click();
  await page.waitForFunction(() => document.getElementById('ant2Button').classList.contains('is-selected'));
  assert.ok(calls.includes('/ant?n=1'));
  await page.locator('#tunerButton').click();
  await page.waitForFunction(() => document.getElementById('tunerButton').textContent === 'TUNER ON');
  assert.ok(calls.includes('/tuner?on=1'));

  // The row remains visible with TX disabled, while the TX panel and TUNE button disappear.
  await open(makeCat('FTX-1', 2, false));
  assert.equal(await visible('antennaTunerRow'), true);
  assert.equal(await page.locator('#txPanel').evaluate(el => el.hidden), true);
  assert.equal(await page.locator('#txTune').evaluate(el => el.hidden), true);

  // FIELD: one antenna only; TUNER is available and the TUNE button remains present.
  const field = makeCat('FTX-1', 1, true);
  field.tuner_select = 2;
  field.tuner_on = 1;
  await open(field);
  assert.equal(await visible('antennaTunerRow'), true);
  // FIELD: ANT1 only, as a fixed label with the tuner from TUNER SELECT; no ANT2
  assert.equal(await visible('ant1Button'), true);
  assert.equal(await disabled('ant1Button'), true);
  assert.equal(await page.locator('#ant1Button').textContent(), 'ANT1 · EXT');
  assert.equal(await visible('ant2Button'), false);
  assert.equal(await visible('tunerButton'), true);
  assert.equal(await page.locator('#tunerButton').textContent(), 'TUNER ON');
  assert.equal(await page.locator('#txTune').evaluate(el => el.hidden), false);
  // FIELD: TUNER OFF and back ON through /tuner
  await page.locator('#tunerButton').click();
  await page.waitForFunction(() => document.getElementById('tunerButton').textContent === 'TUNER OFF');
  assert.ok(calls.includes('/tuner?on=0'));
  await page.locator('#tunerButton').click();
  await page.waitForFunction(() => document.getElementById('tunerButton').textContent === 'TUNER ON');
  assert.ok(calls.filter(c => c === '/tuner?on=1').length >= 2);
  // A write the radio does not follow: the button stays pending (no second write), then frees itself
  slowTuner = true;
  const before = calls.length;
  await page.locator('#tunerButton').click();
  assert.equal(await disabled('tunerButton'), true);
  await page.waitForTimeout(1500);
  assert.equal(calls.length, before + 1, 'one write while pending');
  await page.waitForFunction(() => !document.getElementById('tunerButton').disabled, null, { timeout: 8000 });
  assert.equal(await page.locator('#tunerButton').textContent(), 'TUNER ON');
  slowTuner = false;

  // FTDX10: no new antenna / tuner controls.
  await open(makeCat('FTDX10', 0, true));
  assert.equal(await page.locator('#antennaTunerRow').evaluate(el => getComputedStyle(el).display), 'none');
  assert.equal(await page.locator('#ant1Button').evaluate(el => el.hidden), true);
  assert.equal(await page.locator('#ant2Button').evaluate(el => el.hidden), true);
  assert.equal(await page.locator('#tunerButton').evaluate(el => el.hidden), true);

  // Back to OPTIMA for interlocks, ATAS, and band gating.
  await open(makeCat('FTX-1', 2, true));
  cat.tx_cat = true;
  await page.waitForFunction(() => document.getElementById('ant2Button').disabled);
  assert.equal(await disabled('tunerButton'), true);
  assert.equal(await title('ant2Button'), 'not during transmit');
  assert.equal(await title('tunerButton'), 'not during transmit');

  cat.tx_cat = false;
  cat.tune_active = true;
  await page.waitForFunction(() => document.getElementById('ant2Button').disabled);
  assert.equal(await disabled('tunerButton'), true);

  cat.tune_active = false;
  cat.antenna_select = 0;
  cat.tuner_type[0] = -1;
  cat.tuner_on = -1;
  await page.waitForFunction(() => document.getElementById('tunerButton').textContent === 'TUNER ?');
  assert.equal(await disabled('tunerButton'), true);
  cat.tuner_type[0] = 3;
  cat.tuner_on = 0;
  // the button is already disabled (state unknown): wait for the ATAS reason itself
  await page.waitForFunction(() => document.getElementById('tunerButton').title === 'ATAS is not supported');
  assert.equal(await disabled('tunerButton'), true);
  assert.equal(await disabled('txTune'), true);

  cat.tuner_type[0] = 0;
  cat.freq_main = 145000000;
  // 144 MHz: the antenna switch stays usable (V/UHF has its own port); the tuner and TUNE do not
  await page.waitForFunction(() => document.getElementById('tunerButton').title === 'tuner: HF/50 MHz only');
  assert.equal(await disabled('tunerButton'), true);
  assert.equal(await disabled('ant1Button'), false);
  assert.equal(await disabled('txTune'), true);
  cat.freq_main = 50313000;
  await page.waitForFunction(() => !document.getElementById('tunerButton').disabled);
  assert.equal(await disabled('txTune'), false);

  // A completed TUNE result is cleared (white) as soon as the active antenna changes.
  cat.freq_main = 14074000;
  cat.tune_active = true;
  await page.waitForFunction(() => document.getElementById('txTune').textContent.includes('TUNING'));
  cat.tune_active = false;
  cat.tune_result = 'ok';
  await page.waitForFunction(() => document.getElementById('txTune').classList.contains('tune-ok'));
  cat.antenna_select = 1;
  await page.waitForFunction(() => !document.getElementById('txTune').classList.contains('tune-ok'));
  assert.equal(await page.locator('#txTune').textContent(), 'TUNE');

  assert.deepEqual(errors, [], 'no browser page errors');
  await browser.close();
  console.log('FTX-1 antenna/tuner browser UI: OPTIMA, FIELD, FTDX10, TX-disabled visibility, writes, interlocks, ATAS, tuner HF/50 only, TUNE reset');
}

main().catch(e => { console.error(e); process.exit(1); });
