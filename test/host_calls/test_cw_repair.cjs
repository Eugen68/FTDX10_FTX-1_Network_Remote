/* SPDX-License-Identifier: GPL-3.0-only */
// CwTextRepair JavaScript port (main/web/js/cwrepair.js): the cases of CwDecoder's CwTextRepairTests.cs (real raw
// lines of 2026-11-12), with a fixed "known" set so they do not depend on MASTER.SCP; run without and, when run.sh
// could download it, with cty.dat (the extended prefixes).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const page = require('../page.cjs');
const cut = (from, to) => {
  const a = page.indexOf(from), b = page.indexOf(to, a);
  assert.ok(a >= 0 && b > a, from);
  return page.slice(a, b);
};
const port = cut('// ---- HamCallsign JavaScript port', '// ---- end of HamCallsign JavaScript port ----');
const repair = cut('// ---- CwTextRepair JavaScript port', '// ---- end of CwTextRepair JavaScript port ----');
const context = vm.createContext({ console, Math, Set, Map, TextDecoder });
vm.runInContext(port + '\nvar hamCallData=null;\n' + repair +
  '\nthis.api={cwrRepair,cwrRepairByTransmission,cwrEditDistance,set:(d)=>{hamCallData=d;},hamCallLoadCty};', context);
const api = context.api;

const known = new Set(['SQ3DQ', 'F6AUS']);
const cases = [
  // A known callsign inside a glued word is not cut into two invented shapes
  ['TUSQ8SQ3DQ 5NN', 'TU SQ8 SQ3DQ 5NN'],
  ['F6AF6AUS 5NNTU 3X4U', 'F6A F6AUS 5NN TU 3X4U'],
  // Gluing across spaces no longer borrows letters from the neighbouring words
  ['UPK9NU 5NNON6PV 5NN', 'UP K9NU 5NN ON6PV 5NN'],
  ['TUIZ7DJS 5NNC8KRD', 'TU IZ7DJS 5NN C8KRD'],
  ['UPHQ3F 5NNTU UA6EX', 'UP HQ3F 5NN TU UA6EX'],
  ['TUSQ3XBC 5NNSQ3XBC 5NN', 'TU SQ3XBC 5NN SQ3XBC 5NN'],
  // Common CW words come out of glued words
  ['5NNTU', '5NN TU'],
  // A glued repeat splits into equal repeats
  ['CQ F6BIIF6BII K', 'CQ F6BII F6BII K'],
  ['DE F6BIIF6BIIF6BII K', 'DE F6BII F6BII F6BII K'],
  ['5NNON5CD 5NNTUSM 5CWP', '5NN ON5CD 5NN TU SM5CWP'],
  // The older behaviour kept
  ['CQDEF6 BI I F6BII PF6BII', 'CQ DE F6BII F6BII F6BII'],
  ['F6 BI I F6BII', 'F6BII F6BII'],
  ['CQ CQ DE YO9 VA YO9VA K', 'CQ CQ DE YO9VA YO9VA K'],
  ['OV1CDXOV1CDX', 'OV1CDX OV1CDX'],
  ['R 5NN TU', 'R 5NN TU'],
  ['OM8SL 5NN', 'OM8SL 5NN'],
  ['SK', 'SK'],
];
const check = (label) => {
  for (const [raw, expected] of cases) assert.equal(api.cwrRepair(raw, (c) => known.has(c)), expected, label + ': ' + raw);
};
check('no cty.dat');
const ctyFile = path.join(__dirname, 'data', 'cty.dat');
if (fs.existsSync(ctyFile)) {
  api.set({ cty: api.hamCallLoadCty(fs.readFileSync(ctyFile, 'utf8')), master: null });
  check('cty.dat');
  // An extended prefix that cty.dat confirms is a callsign: S50A is glued back
  assert.equal(api.cwrRepair('CQ S5 0A S50A K', () => false), 'CQ S50A S50A K');
  api.set(null);
} else {
  console.log('host_calls: CwTextRepair with cty.dat skipped (offline)');
}

// By transmission: cut before a new CQ and after K, each memoized
const cache = new Map();
assert.equal(api.cwrRepairByTransmission('CQ F6BIIF6BII K CQDE F6 BI I K', () => false, cache),
  'CQ F6BII F6BII K CQ DE F6BII K');
assert.ok(cache.has('CQ F6BIIF6BII K'));
assert.equal(api.cwrEditDistance('F6BII', 'PF6BII'), 1);
assert.equal(api.cwrEditDistance('F6BII', 'F6BII'), 0);
console.log('CwTextRepair port: ' + cases.length + ' CwDecoder cases, by transmission and edit distance passed');
