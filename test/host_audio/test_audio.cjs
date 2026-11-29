/* SPDX-License-Identifier: MIT */
// The browser's saved audio-device selection survives a USB port/device-id change.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const page = fs.readFileSync(require('node:path').join(__dirname, '../../main/index.html'), 'utf8');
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
