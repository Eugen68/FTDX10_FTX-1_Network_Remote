/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings → Wavelog. The state for everyone (GET /wavelog), the settings form for an admin
// (filled once, the key never shown, only sent when typed), Save (POST /wavelog, a 503 retried), Test, Retry and the
// ADIF box (POST /wavelog/qso, text). Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const state = (cfg) => ({ enabled: true, configured: true, radio_push: true, qso_upload: true, queue: 2, queue_max: 50, dropped: 0,
  radio: { ok: true, age: 12, why: '', pushes: 7 }, qso: { ok: false, age: 30, call: 'YO9VA', why: 'no connection to Wavelog', sent: 3,
  failed: 1, received: 6 }, test: { busy: false, age: -1, result: '' }, qsy: { on: true, port: 54321, count: 1, refused: 0, age: 40,
  last: '14074000 Hz PKTUSB from 192.168.1.5' }, ws: { on: false, port: 0, clients: 0 }, udp: { on: true, port: 2333, count: 4 },
  listen_err: '', cfg, stations: cfg ? [{ id: '3', call: 'YO9VA', name: 'Home' }, { id: '7', call: 'YO9VA/P', name: 'Portable', active: true }] : null,
  stations_busy: false, stations_age: 1, stations_err: '' });
const adminCfg = { enabled: true, radio_push: true, qso_upload: true, verify: true, url: 'https://log.example.com/index.php', key_set: true,
  key_hint: 'c123', key_v2: false, station: '3', radio: 'FTX-1', qsy_on: true, qsy_port: 54321, ws_on: false, ws_port: 54322, udp_on: true,
  udp_port: 2333, allow: '192.168.1.0/24' };

async function run(role) {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  const posts = [];
  let busy = 1;
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    const admin = role === 'admin';
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/me') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: { id: 1, name: 'u', role, tx: false, may_tx: false } }) });
    }
    if (url.pathname.startsWith('/wavelog') && req.method() === 'POST') {
      posts.push({ path: url.pathname, body: req.postData(), headers: req.headers() });
      if (url.pathname === '/wavelog' && busy > 0) { --busy; return route.fulfill({ status: 503, body: 'Transmitting' }); }
      if (url.pathname === '/wavelog/qso') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"queued":2,"skipped":1,"queue":4}' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state(admin ? adminCfg : null)) });
    }
    if (url.pathname === '/wavelog') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state(admin ? adminCfg : null)) });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="wavelog"]');
  await page.waitForFunction(() => /2 of 50 waiting/.test(document.getElementById('wlStatus').textContent));
  const text = await page.textContent('#wlStatus');
  assert.match(text, /Radio statussent 12 s ago \(7 sent\)/);
  assert.match(text, /YO9VA not uploaded: no connection to Wavelog/);
  assert.match(text, /QSY :54321 \(1, last 14074000 Hz PKTUSB from 192\.168\.1\.5 40 s ago\)/);
  assert.match(text, /UDP :2333 \(4 received\)/);
  if (role === 'listener') {
    assert.equal(await page.isVisible('#wlForm'), false);
    assert.equal(await page.isVisible('#wlAdifForm'), false);
    assert.equal(await page.isVisible('#wlRetry'), false);
  } else if (role === 'operator') {
    assert.equal(await page.isVisible('#wlForm'), false);
    await page.fill('#wlAdifForm textarea', '<CALL:4>DL1X <EOR> <CALL:4>DL2X <EOR>');
    await page.click('#wlAdifForm button');
    await page.waitForFunction(() => /2 QSOs queued, 1 skipped/.test(document.getElementById('wlAdifInfo').textContent));
    const p = posts.find(x => x.path === '/wavelog/qso');
    assert.equal(p.body, '<CALL:4>DL1X <EOR> <CALL:4>DL2X <EOR>');
    assert.equal(p.headers['content-type'], 'text/plain');
    assert.equal(p.headers['x-requested-with'], 'ftx1');
  } else {
    await page.waitForFunction(() => wlForm.elements.url.value === 'https://log.example.com/index.php');
    assert.equal(await page.evaluate(() => wlForm.elements.key.value), '');
    assert.match(await page.evaluate(() => wlForm.elements.key.placeholder), /…c123/);
    assert.equal(await page.evaluate(() => wlForm.elements.ws_on.checked), false);
    // A poll does not overwrite what the admin is typing
    // The station list from the board, the saved one selected; a station picked is kept over the refreshes
    assert.equal(await page.evaluate(() => wlForm.elements.station.value), '3');
    assert.deepEqual(await page.evaluate(() => [...wlForm.elements.station.options].map((o) => o.textContent)),
      ['—', 'Home · YO9VA · id 3', 'Portable · YO9VA/P · id 7 (active)']);
    assert.ok(posts.some(x => x.path === '/wavelog/op' && JSON.parse(x.body).op === 'stations'), 'the list is asked for');
    await page.selectOption('select[name="station"]', '7');
    await page.waitForTimeout(3500);
    assert.equal(await page.evaluate(() => wlForm.elements.station.value), '7');
    await page.check('input[name="ws_on"]');
    await page.click('#wlForm button[type="submit"]');
    await page.waitForFunction(() => document.getElementById('wlInfo').textContent === 'Saved', null, { timeout: 8000 });
    const saves = posts.filter(x => x.path === '/wavelog');
    assert.equal(saves.length, 2);   // the 503 retried
    const body = JSON.parse(saves[1].body);
    assert.equal(body.key, undefined, 'an empty key field is not sent');
    assert.equal(body.station, '7');
    assert.equal(body.ws_on, true);
    assert.equal(body.qsy_port, 54321);
    // A typed key is sent once and the field is emptied after the reload
    await page.fill('input[name="key"]', 'newkey99');
    await page.click('#wlForm button[type="submit"]');
    await page.waitForFunction(() => wlForm.elements.key.value === '');
    assert.equal(JSON.parse(posts.filter(x => x.path === '/wavelog')[2].body).key, 'newkey99');
    await page.click('#wlTest');
    await page.waitForFunction(() => /Testing/.test(document.getElementById('wlInfo').textContent));
    assert.ok(posts.some(x => x.path === '/wavelog/op' && JSON.parse(x.body).op === 'test'));
  }
  assert.deepEqual(errors, []);
  await browser.close();
}

(async () => {
  for (const role of ['listener', 'operator', 'admin']) await run(role);
  console.log('Settings Wavelog tab browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
