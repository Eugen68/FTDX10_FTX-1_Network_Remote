/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings → Network. Shows the board's network settings (GET /netcfg), editable when the
// board has a TX password (no Authorize TX needed: remote TX may be off), saved with the TX password (POST /netcfg, the board checks it), a 503 retried, the board's refusal
// shown, then "Restart the board now". Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

const cfg = { rigctl_on: true, rigctl_port: 4532, rigctl_trace: false, rigctl_ro: true, rigctl_allow: '192.168.1.0/24,10.8.0.5', yaesu_on: false,
  yaesu_port: 4533, yaesu_trace: false, yaesu_ro: false, yaesu_allow: '', tci_on: true, tci_port: 40001, tci_ro: false,
  tci_allow: '10.8.0.0/16', cat_console: false, log_udp_ip: '', log_udp_port: 2241, acc_web_on: true,
  acc_web_port: 8081, serial_only: { hostname: 'ftdx10-remote', tx_enabled: true, tx_max_seconds: 120, swr_max_x10: 30,
  yaesu_full: false, tci_tx: false, tx_pass_set: false } };

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  const posts = [];
  let busy = 1, refuse = false;
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/netcfg' && req.method() === 'POST') {
      posts.push({ body: JSON.parse(req.postData()), headers: req.headers() });
      if (busy > 0) { --busy; return route.fulfill({ status: 503, body: 'Transmitting' }); }
      if (refuse) return route.fulfill({ status: 403, body: 'Wrong TX password (or too many tries: wait a minute)' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"restart":true}' });
    }
    if (url.pathname === '/netcfg') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cfg) });
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="network"]');
  await page.waitForFunction(() => netForm.elements.rigctl_port.value === '4532');
  const f = (name) => page.evaluate((n) => { const el = netForm.elements[n]; return el.type === 'checkbox' ? el.checked : el.value; }, name);
  assert.equal(await f('rigctl_on'), true);
  assert.equal(await f('rigctl_allow'), '192.168.1.0/24,10.8.0.5');
  assert.equal(await f('rigctl_ro'), true);
  assert.equal(await f('acc_web_port'), '8081');
  assert.match(await page.textContent('#netSerialOnly'), /host name ftdx10-remote\.local · remote TX on · TX limit 120 s · SWR limit 3\.0 · Yaesu CAT full access off/);
  // No TX password on the board: read only, and the page says why
  assert.equal(await page.evaluate(() => netForm.elements.rigctl_port.disabled && document.getElementById('netSave').disabled), true);
  assert.match(await page.textContent('#netInfo'), /No TX password is set on the board/);
  // With one: editable without Authorize TX (remote TX off here), saved with the TX password; a 503 is retried
  cfg.serial_only.tx_pass_set = true;
  cfg.serial_only.tx_enabled = false;
  await page.click('.settings-tabs [data-tab="audio"]').catch(() => {});
  await page.click('.settings-tabs [data-tab="network"]');
  await page.waitForFunction(() => !netForm.elements.rigctl_port.disabled);
  assert.equal(await page.evaluate(() => txAuthenticated), false);
  assert.equal(await page.evaluate(() => netForm.elements.tci_on.disabled || document.getElementById('netSave').disabled), false);
  assert.match(await page.textContent('#netInfo'), /enter the TX password/);
  await page.check('input[name="yaesu_on"]');
  await page.fill('input[name="log_udp_ip"]', '192.168.1.10');
  await page.click('#netSave');
  assert.match(await page.textContent('#netInfo'), /TX password/);   // empty password: asked for, nothing sent
  assert.equal(posts.length, 0);
  await page.fill('input[name="pass"]', 'secret1');
  await page.click('#netSave');
  await page.waitForFunction(() => /Restart the board/.test(document.getElementById('netInfo').textContent), null, { timeout: 8000 });
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].body, { pass: 'secret1', rigctl_on: true, rigctl_trace: false, rigctl_ro: true, yaesu_on: true,
    yaesu_trace: false, yaesu_ro: false, tci_on: true, tci_ro: false, cat_console: false, acc_web_on: true, rigctl_port: 4532,
    yaesu_port: 4533, tci_port: 40001, log_udp_port: 2241, acc_web_port: 8081, rigctl_allow: '192.168.1.0/24,10.8.0.5',
    yaesu_allow: '', tci_allow: '10.8.0.0/16', log_udp_ip: '192.168.1.10' });
  assert.equal(posts[1].headers['x-requested-with'], 'ftx1');
  assert.equal(await page.evaluate(() => netForm.elements.pass.value), '', 'the password is not kept in the form');
  assert.equal(await page.isVisible('#netRestart'), true);
  // An invalid address is refused by the browser; the board's refusal is shown
  await page.fill('input[name="rigctl_allow"]', 'abc');
  await page.fill('input[name="pass"]', 'secret1');
  await page.click('#netSave');
  assert.equal(posts.length, 2);
  await page.fill('input[name="rigctl_allow"]', '');
  refuse = true;
  await page.click('#netSave');
  await page.waitForFunction(() => /Wrong TX password/.test(document.getElementById('netInfo').textContent));
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('Settings Network tab browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
