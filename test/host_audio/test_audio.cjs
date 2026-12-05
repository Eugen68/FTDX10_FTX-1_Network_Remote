/* SPDX-License-Identifier: GPL-3.0-only */
// The browser's saved audio-device selection survives a USB port/device-id change.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const page = require('../page.cjs');
const start = page.indexOf('function pickDevice(list, saved) {');
assert.ok(start >= 0, 'pickDevice() exists in the page');
const end = page.indexOf('\n}', start);
assert.ok(end > start, 'pickDevice() has a closing brace');
const source = page.slice(start, end + 2) + '\nthis.pickDevice = pickDevice;';
const context = vm.createContext({});
vm.runInContext(source, context);
const pick = context.pickDevice;
const devices = [
  {deviceId: 'usb-1', label: 'USB Audio'},
  {deviceId: 'built-in', label: 'Built-in Audio'}
];
assert.equal(pick(devices, {id: 'usb-1', label: 'USB Audio'}), 'usb-1', 'id present');
assert.equal(pick([{deviceId: 'usb-2', label: 'USB Audio'}], {id: 'usb-1', label: 'USB Audio'}), 'usb-2', 'id changed, label same');
assert.equal(pick(devices, {id: 'gone', label: 'Missing'}), '', 'no matching device');
assert.equal(pick([], {id: 'usb-1', label: 'USB Audio'}), '', 'empty list');
console.log('Audio devices: saved id, label fallback, missing device and empty list');

// LATENCY Auto's jitter (makeJitter): steady arrivals need no cushion, a late chunk does, and a stall longer than
// STALL_RESET_S (with its burst, or the audio the board skipped) does not hold the cushion up for the window.
{
  const from = page.indexOf('const AUTO_WINDOW_MS');
  const at = page.indexOf('function makeJitter() {');
  assert.ok(from >= 0 && at > from, 'makeJitter() follows autoLatency()');
  const to = page.indexOf('\n}\n', at);
  const ctx = vm.createContext({});
  vm.runInContext(page.slice(from, to + 2) + '\nthis.makeJitter = makeJitter;', ctx);
  const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
  // 40 ms chunks every 40 ms: no jitter
  let j = ctx.makeJitter(), t = 1000, v = 0;
  for (let i = 0; i < 100; i++, t += 40) v = j.add(t, 0.04);
  near(v, 0, 'steady');
  // One chunk 300 ms late, then the rest catch up: 0.3 s to cover
  t += 300; v = j.add(t, 0.04);
  near(v, 0.3, 'one late chunk');
  for (let i = 0; i < 8; i++) { t += 1; v = j.add(t, 0.04); }
  assert.ok(v >= 0.3, 'kept within the window');
  // A 9.5 s stall, then 8 s of audio in a burst (the old firmware): ignored while it settles, then a fresh start
  j = ctx.makeJitter(); t = 1000;
  for (let i = 0; i < 50; i++, t += 40) j.add(t, 0.04);
  t += 9500; v = j.add(t, 0.04);
  near(v, 0, 'the chunk after the stall');
  for (let i = 0; i < 100; i++) { t += 5; v = j.add(t, 0.08); }   // the burst, within STALL_SETTLE_MS
  near(v, 0, 'during the burst');
  t += 600;
  for (let i = 0; i < 50; i++, t += 40) v = j.add(t, 0.04);
  near(v, 0, 'steady again after the stall');
  // The board skipped the stuck audio: the stream goes on, later, with fresh audio
  j = ctx.makeJitter(); t = 1000;
  for (let i = 0; i < 50; i++, t += 40) j.add(t, 0.04);
  t += 4000;
  for (let i = 0; i < 80; i++, t += 40) v = j.add(t, 0.04);
  near(v, 0, 'after skipped audio');
  // A gap below STALL_RESET_S is still covered
  t += 900; v = j.add(t, 0.04);                                   // 940 ms after the last chunk
  near(v, 0.9, 'a 0.94 s gap is 0.9 s of jitter to cover');
  console.log('LATENCY Auto jitter: steady, late chunk, stall with burst, skipped audio, sub-second gap');
}
