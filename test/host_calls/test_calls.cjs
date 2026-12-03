/* SPDX-License-Identifier: GPL-3.0-only */
// HamCallsign JavaScript port parity tests. Database files are fetched by run.sh when online.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const page = require('../page.cjs');
const portStart = page.indexOf('// ---- HamCallsign JavaScript port');
const portEnd = page.indexOf('// ---- end of HamCallsign JavaScript port ----', portStart);
assert.ok(portStart >= 0 && portEnd > portStart, 'HamCallsign port markers');
const port = page.slice(portStart, portEnd);
const scoreStart = page.indexOf('function decFindCalls(text)', portEnd);
const scoreEnd = page.indexOf('function decRenderConfirmed', scoreStart);
assert.ok(scoreStart > portEnd && scoreEnd > scoreStart, 'sender scoring section');
const context = vm.createContext({ console, Math, Set, Map, TextDecoder });
vm.runInContext(port + '\nlet hamCallData=null;\nconst decMyCallInput={value:""};\nfunction decMyCall(){return decMyCallInput.value;}\n' +
  page.slice(scoreStart, scoreEnd) +
  '\nthis.api={hamCallParse,hamCallAndroidFormat,hamCallLoadCty,hamCallLoadMaster,hamCallRecognize,hamCallSplitText,decFindCalls};', context);
const api = context.api;
for (const c of ['YO9VA','W6IWI','K1A','3B8CF','9A1A','OH2BH','S50A']) {
  if (c === 'S50A') assert.equal(api.hamCallAndroidFormat(c), false);
  else assert.equal(api.hamCallAndroidFormat(c), true, c);
}
for (const c of ['CQ','DE','599','5NN','TEST','RYRYRY','I00P','YO9','YO9VABCDE','1234567890'])
  assert.equal(api.hamCallAndroidFormat(c), false, c);
const portable = [
  ['YO9VA/P','YO9VA','YO9VA'],
  ['W6IWI/QRP','W6IWI','W6IWI'],
  ['DL/YO9VA','YO9VA','DL'],
  ['KH6/W6IWI','W6IWI','KH6'],
  ['DL/YO9VA/P','YO9VA','DL'],
  ['W6IWI/4','W6IWI','W4IWI'],
  ['YO3ABC/8','YO3ABC','YO8ABC'],
  ['DL1ABC/EA8','DL1ABC','EA8'],
  ['OH2BH/MM','OH2BH',null],
  ['OH2BH/AM','OH2BH',null]
];
for (const [word,home,key] of portable) {
  const c = api.hamCallParse(word, null);
  assert.ok(c, word);
  assert.equal(c.homeCall, home);
  assert.equal(c.prefixLookupKey, key);
}
assert.equal(api.hamCallParse('DL/YO/YO9VA', null), null);
assert.equal(api.hamCallParse('YO9VA/P/QRP/X', null), null);
assert.equal(api.hamCallParse('YO9VA/XYZW1', null), null);
const fallback = api.hamCallRecognize('(YO9VA),', '', null);
assert.equal(fallback.status, 'FormatOnly');
assert.equal(fallback.callsign.full, 'YO9VA');
assert.equal(api.hamCallRecognize('599', '', null), null);
assert.equal(api.hamCallParse('S50A', null), null);
assert.equal(api.hamCallRecognize('S50A', '', null), null);
assert.equal(api.hamCallRecognize('DL/YO9VA', '', null).entity, null);
assert.equal(api.hamCallRecognize('DL/YO9VA', '', null).status, 'FormatOnly');
const fallbackSegments = Array.from(api.hamCallSplitText('CQ DE YO9VA, 599\n73', '', null),
  x => [x.text, x.match && x.match.status]);
assert.deepEqual(fallbackSegments, [
  ['CQ DE ',null], ['YO9VA','FormatOnly'], [', 599\n73',null]
]);
const senderCtx = vm.createContext({ console, Math, Set, Map });
vm.runInContext(port + '\nlet hamCallData=null;\nconst decMyCallInput={value:"YO9VA"};\nfunction decMyCall(){return decMyCallInput.value;}\n' +
  page.slice(scoreStart, scoreEnd) + '\nthis.find=decFindCalls;', senderCtx);
const find = (text) => senderCtx.find(text);
assert.equal(find('CQ CQ TEST DE DL1ABC DL1ABC K').sender, 'DL1ABC');
assert.equal(find('CQ DL1ABC DL1ABC K').sender, 'DL1ABC');
assert.equal(find('599 5NN 73 QTH PLOIESTI').sender, null);
assert.equal(find('CQ DE YO9VA YO9VA K').sender, null);
assert.equal(find('CQ DE DL/YO9VA/P').sender, null);
assert.equal(find('CQ DE DL1ABC K\nDL1ABC DE W6IWI K').sender, 'W6IWI');
const dataDir = path.join(__dirname, 'data');
const ctyPath = path.join(dataDir, 'cty.dat'), scpPath = path.join(dataDir, 'master.scp');
if (fs.existsSync(ctyPath) && fs.existsSync(scpPath)) {
  const cty = api.hamCallLoadCty(fs.readFileSync(ctyPath, 'utf8'));
  const master = api.hamCallLoadMaster(fs.readFileSync(scpPath, 'utf8'));
  assert.ok(cty.entityCount >= 330 && cty.entityCount <= 360);
  assert.ok(master.count >= 45000 && master.count <= 60000);
  const data = { cty, master };
  const expected = [
    ['YO9VA','Romania','YO','EU'], ['W6IWI','United States','K','NA'],
    ['3B8CF','Mauritius','3B8','AF'], ['DL/YO9VA','Fed. Rep. of Germany','DL','EU'],
    ['KH6/W6IWI','Hawaii','KH6','OC'], ['DL1ABC/EA8','Canary Islands','EA8','AF'],
    ['YO9VA/P','Romania','YO','EU'], ['4U1ITU','ITU HQ','4U1I','EU']
  ];
  for (const [call,name,prefix,continent] of expected) {
    const e = cty.lookup(call);
    assert.ok(e, call);
    assert.equal(e.name, name, call);
    assert.equal(e.primaryPrefix, prefix, call);
    assert.equal(e.continent, continent, call);
  }
  assert.equal(cty.lookup('OH2BH/MM'), null);
  assert.equal(cty.lookup('GB100RSGB'), null);
  assert.equal(cty.lookupPrefix('GB100RSGB').name, 'England');
  assert.equal(cty.lookup('YO9VA').cqZone, 20);
  assert.equal(cty.lookup('YO9VA').ituZone, 28);
  assert.equal(cty.lookup('AA0BY').cqZone, 3);
  assert.equal(cty.lookup('AA0BY').ituZone, 6);
  assert.equal(master.contains(api.hamCallParse('YO9VA/P', cty)), true);
  assert.equal(master.contains(api.hamCallParse('OH2BH', cty)), true);
  assert.equal(master.contains(api.hamCallParse('YO9QQQ', cty)), false);
  for (const [call,country] of [
    ['S50A','Slovenia'],['S51DX','Slovenia'],['A61BK','United Arab Emirates'],
    ['A71A','Qatar'],['A92GE','Bahrain'],['A41A','Oman'],['E73A','Bosnia-Herzegovina'],
    ['Z35T','North Macedonia'],['Z60A','Republic of Kosovo'],['T77C','San Marino'],
    ['V51AS','Namibia'],['V85A','Brunei Darussalam'],['H44MS','Solomon Islands'],
    ['P29VR','Papua New Guinea'],['J28AA','Djibouti'],['3DA0RS','Kingdom of Eswatini'],
    ['DL/S50A','Fed. Rep. of Germany'],['S50A/P','Slovenia']
  ]) assert.equal(api.hamCallRecognize(call, '', data).entity.name, country, call);
  for (const call of ['I00P','K00A','W12AB','F55A','Q11A','1AA0A','S50'])
    assert.equal(api.hamCallRecognize(call, '', data), null, call);
  assert.equal(api.hamCallRecognize('S50A/P','S50A',data).status, 'Own');
  assert.equal(api.hamCallRecognize('YO9VA','',data).status, 'Known');
  const goldenPath = path.join(dataDir, 'android_callsigns.txt');
  if (fs.existsSync(goldenPath)) {
    const golden = fs.readFileSync(goldenPath,'utf8').split(/\r?\n/).filter(Boolean);
    assert.ok(golden.length >= 200, 'Android golden data has at least 200 rows');
    let checked = 0;
    for (const row of golden) {
      const [word,valid,prefix] = row.split('|');
      if (!word || word.includes('/')) continue;
      assert.equal(!!api.hamCallParse(word, cty), valid === '1', word);
      const parsed = api.hamCallParse(word, cty);
      if (parsed) assert.equal(cty.lookup(parsed)?.primaryPrefix || '-', prefix, word);
      checked++;
    }
    assert.ok(checked >= 200);
    console.log('host_calls: Android golden parity passed (' + checked + ' rows)');
  } else console.log('host_calls: SKIP Android golden parity (offline: golden file unavailable)');
  console.log('host_calls: cty.dat, MASTER.SCP, portable calls and extended prefixes passed');
} else {
  console.log('host_calls: SKIP cty.dat / MASTER.SCP integration tests (offline: data files unavailable)');
}
console.log('host_calls: Android format, portable calls, highlighter segments and sender scoring passed');
