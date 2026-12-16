/* SPDX-License-Identifier: GPL-3.0-only */
// Browser regression test: Settings -> Clients lists who is connected (pages, the audio stream, TX, NET rigctl,
// the ACC Scope page), marks the viewer's own address, and sends the right POST /clients for Disconnect
// (by id, by address for a page, by socket for an ACC Scope page viewer), asking first for one's own connection.
// Run with: sh test/host_browser/run.sh
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = require('../page.cjs');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  const posts = [];
  let list = {
    you: '192.168.1.10',
    list: [
      { id: 3, kind: 'audio', ip: '192.168.1.10', s: 75 },
      { id: 4, kind: 'tx', ip: '10.8.0.6', s: 3725 },
      { id: 5, kind: 'rigctl', ip: '192.168.1.30', s: 12 },
      { acc: 9, kind: 'accpage', ip: '192.168.1.44' },
    ],
    pages: [{ ip: '192.168.1.10', ago: 0 }, { ip: '10.8.0.6', ago: 4 }],
  };
  await page.route('**/*', (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    if (url.pathname === '/clients') {
      if (req.method() === 'POST') {
        posts.push({ body: JSON.parse(req.postData()), hdr: req.headers()['x-requested-with'] });
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"closed":1}' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(list) });
    }
    if (url.pathname.startsWith('/stream') || url.pathname === '/ft8.wasm' || url.pathname === '/scope.bin') {
      return route.fulfill({ status: 404, body: '' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('http://localhost/');
  await page.click('#btnSettings');
  await page.click('.settings-tabs [data-tab="clients"]');
  await page.waitForFunction(() => document.querySelectorAll('#clientsTable tbody tr').length === 6);
  const rows = await page.$$eval('#clientsTable tbody tr', (trs) => trs.map((tr) =>
    [...tr.cells].slice(0, 3).map((c) => c.textContent).join(' | ') + (tr.classList.contains('clients-you') ? ' *' : '')));
  assert.deepEqual(rows, [
    'Page (browser) | 192.168.1.10 (you) | now *',
    'Page (browser) | 10.8.0.6 | 4 s ago',
    'Audio stream | 192.168.1.10 (you) | 1 min *',
    'TX session | 10.8.0.6 | 1 h 02 min',
    'NET rigctl | 192.168.1.30 | 12 s',
    'ACC Scope page (http) | 192.168.1.44 | ',
  ]);

  const kick = async (row) => {
    const before = posts.length;
    await page.click(`#clientsTable tbody tr:nth-child(${row}) button`);
    for (let i = 0; i < 50 && posts.length === before; ++i) await page.waitForTimeout(50);
    await page.waitForFunction(() => /^Disconnected: /.test(document.getElementById('clientsInfo').textContent));
    await page.waitForSelector('#clientsTable tbody tr:nth-child(6)');   // the list is back after its refresh
  };
  await kick(2);   // a page: by address
  await kick(4);   // TX session: by id
  await kick(6);   // ACC Scope page viewer: by socket
  // One's own connection: asks first; Cancel sends nothing
  let asked = 0;
  page.once('dialog', (d) => { asked++; d.dismiss(); });
  await page.click('#clientsTable tbody tr:nth-child(3) button');
  await page.waitForTimeout(300);
  assert.equal(asked, 1);
  assert.deepEqual(posts.map((p) => p.body), [{ ip: '10.8.0.6' }, { id: 4 }, { acc: 9 }]);
  assert.ok(posts.every((p) => p.hdr === 'ftx1'));   // the CSRF header the board checks

  // Block 1 min: a web line goes by address with block 60, NET rigctl still by id, one's own never blocked;
  // a blocked address is listed with Unblock
  await page.check('#clientsBlock');
  const post = async (row) => {
    const before = posts.length;
    await page.click(`#clientsTable tbody tr:nth-child(${row}) button`);
    for (let i = 0; i < 50 && posts.length === before; ++i) await page.waitForTimeout(50);
    return posts[posts.length - 1].body;
  };
  assert.deepEqual(await post(2), { ip: '10.8.0.6', block: 60 });
  await page.waitForFunction(() => /blocked for 1 min: 10\.8\.0\.6/.test(document.getElementById('clientsInfo').textContent));
  assert.deepEqual(await post(4), { ip: '10.8.0.6', block: 60 });   // TX session: its address
  assert.deepEqual(await post(5), { id: 5 });                       // NET rigctl: not a web connection
  page.once('dialog', (d) => d.accept());
  assert.deepEqual(await post(3), { id: 3 });                       // own audio: disconnect only
  list = { ...list, blocked: [{ ip: '10.8.0.6', s: 42 }] };
  await page.waitForFunction(() => /Blocked10\.8\.0\.642 s leftUnblock/.test(document.querySelector('#clientsTable tbody').textContent),
                             null, { timeout: 5000 });
  assert.deepEqual(await post(7), { unblock: '10.8.0.6' });
  await page.waitForFunction(() => /Unblocked: 10\.8\.0\.6/.test(document.getElementById('clientsInfo').textContent));

  // Nobody connected; and the list refreshes while the tab is open
  list = { you: '192.168.1.10', list: [], pages: [] };
  await page.waitForFunction(() => /Nobody connected/.test(document.querySelector('#clientsTable tbody').textContent),
                             null, { timeout: 5000 });
  assert.deepEqual(errors, []);
  await browser.close();
  console.log('test_clients: ok');
})().catch((e) => { console.error(e); process.exit(1); });
