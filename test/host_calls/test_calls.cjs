/* SPDX-License-Identifier: MIT */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const page = fs.readFileSync(path.join(__dirname, '../../main/index.html'), 'utf8');
const start = page.indexOf('const DEC_CALL_CORE_RE');
const end = page.indexOf('const DEC_CALL_KEY', start);
assert.ok(start >= 0 && end > start, 'callsign function section');
const context = vm.createContext({});
vm.runInContext(page.slice(start, end) + '\nthis.find = decFindCalls; this.split = decSplitCalls; this.core = decCallCore;', context);
const find = (text, mine) => context.find(text, mine);
const check = (text, expected, mine) => assert.equal(find(text, mine).sender, expected);
const split = (text, mine, sender) => Array.from(context.split(text, mine, sender), s => ({text:s.text,kind:s.kind}));
const kinds = (text, mine, sender) => split(text,mine,sender).filter(s=>s.kind!=='plain').map(s=>[s.text,s.kind]);
check('CQ CQ CQ DE YO9VA YO9VA YO9VA PSE K', 'YO9VA');
{ const r=find('YO9VA DE DL1ABC UR 599 001 001 BK'); assert.equal(r.sender,'DL1ABC'); assert.ok(r.calls.some(c=>c.call==='YO9VA')); }
{ const r=find('YO9VA DE DL1ABC UR 599 001 001 BK','YO9VA'); assert.equal(r.sender,'DL1ABC'); assert.ok(r.calls.find(c=>c.call==='YO9VA').score<0); }
{ const r=find('CQ DE YO9VA/P YO9VA/P','YO9VA'); assert.ok(r.calls.find(c=>c.call==='YO9VA/P').score<0); }
{ const r=find('CQ DE YO9VA/P YO9VA/P','YO9VA/P'); assert.ok(r.calls.find(c=>c.call==='YO9VA/P').score<0); }
check('CQ TEST OK2XYZ OK2XYZ','OK2XYZ');
{ const r=find('5NN 599 001 TU 73 QTH PLOIESTI'); assert.equal(r.sender,null); assert.equal(r.calls.length,0); }
check('CQ DE DL/YO9VA/P','DL/YO9VA/P');
check('TU YO9VA TU',null);
check('CQ DE YO9VA K\nYO9VA DE DL1ABC K','DL1ABC');
for(const c of ['S50A','4X1AB','A61BK','9A1A','E73A','2E0ABC']) check('CQ DE '+c,c);
for(const c of ['5NN','599','QRZ','ABC','1234']) check('CQ DE '+c,null);
assert.deepEqual(kinds('CQ DE YO9VA', '', 'YO9VA'), [['YO9VA','sender']]);
assert.deepEqual(kinds('YO9VA DE DL1ABC', '', 'DL1ABC'), [['YO9VA','call'],['DL1ABC','sender']]);
assert.deepEqual(kinds('CQ DE YO9VA', 'YO9VA', 'YO9VA'), [['YO9VA','mine']]);
assert.deepEqual(split('599 5NN 73'), [{text:'599 5NN 73',kind:'plain'}]);
assert.deepEqual(kinds('DL/YO9VA/P', '', 'YO9VA/P'), [['DL/YO9VA/P','sender']]);
console.log('host_calls: scoring and text segmentation tests passed');
