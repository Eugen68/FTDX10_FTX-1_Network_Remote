/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: BOARD LOG. Hidden while the board keeps no log (404), shown when it does; while open it
// reads /syslog from where it stopped (X-Log-Next) and adds the new text; a command goes to /syscmd as text with
// the CSRF header and its reply is shown. Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const run = async (logOn) => {
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    page.on('pageerror', e => errors.push(e.message));
    let log = 'I (100) main: boot\n';
    const asked = [], cmds = [];
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (url.pathname === '/syslog') {
        if (!logOn) return route.fulfill({ status: 404, body: 'Board log off' });
        const since = Number(url.searchParams.get('since'));
        asked.push(since);
        return route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'X-Log-Next': String(log.length) }, body: log.slice(since) });
      }
      if (url.pathname === '/syscmd') {
        cmds.push({ body: req.postData(), csrf: req.headers()['x-requested-with'] });
        return route.fulfill({ status: 200, contentType: 'text/plain', body: 'Log level: debug' });
      }
      if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
        return route.fulfill({ status: 404, body: '' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://localhost/');
    await page.evaluate(() => boardLogPoll(true));
    return { page, asked, cmds, addLog: (t) => { log += t; } };
  };

  // Off on the board: the panel stays hidden
  const off = await run(false);
  assert.equal(await off.page.evaluate(() => boardLogSection.hidden), true);
  await off.page.close();

  // On: shown; opened, it reads the log and then only what is new
  const on = await run(true);
  await on.page.waitForFunction(() => !boardLogSection.hidden);
  await on.page.evaluate(() => { boardLogSection.open = true; });
  await on.page.waitForFunction(() => /main: boot/.test(boardLogText.textContent));
  on.addLog('W (2000) wifi: rssi low\n');
  await on.page.waitForFunction(() => /rssi low/.test(boardLogText.textContent), null, { timeout: 4000 });
  assert.equal((await on.page.textContent('#boardLogText')).match(/main: boot/g).length, 1, 'no text twice');
  assert.ok(on.asked.includes(19), `asked from where it stopped: ${on.asked}`);
  // A command
  await on.page.fill('#boardCmdInput', 'log debug');
  await on.page.click('#boardCmdForm button');
  await on.page.waitForFunction(() => /> log debug\nLog level: debug/.test(boardLogText.textContent));
  assert.deepEqual(on.cmds, [{ body: 'log debug', csrf: 'ftx1' }]);
  assert.equal(await on.page.inputValue('#boardCmdInput'), '');
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('BOARD LOG browser test passed');
})().catch(e => { console.error(e); process.exit(1); });
