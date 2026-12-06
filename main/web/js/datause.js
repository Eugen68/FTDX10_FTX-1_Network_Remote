// SPDX-License-Identifier: GPL-3.0-only
// Data received by this page, per stream (Settings → Audio statistics, "Data received"): how much a phone on mobile
// data spends on what. The audio and ACC scope streams count their bytes as they read them (rx.js, scope.js); every
// other request (the /cat state, /status, the page and its files) is counted from the browser's Resource Timing,
// headers included. TLS and TCP add some 5-15 % on the wire. Kept in this tab over a reload (Chrome on a phone
// reloads a page it closed with the screen off), for at most an hour after the last save.
const DATA_USE_KEY = 'ftx1.dataUse', DATA_USE_MAX_MS = 3600000;
const DATA_USE_KINDS = ['audio', 'scope', 'cat', 'other'];
const dataUse = { audio: 0, scope: 0, cat: 0, other: 0, sinceWall: Date.now(), snaps: [] };

function dataUseAdd(kind, n) { dataUse[kind] += n; }

function dataUseTotal(o) { return DATA_USE_KINDS.reduce((s, k) => s + o[k], 0); }

function dataUseSave() {
  const rec = { saved: Date.now(), sinceWall: dataUse.sinceWall };
  for (const k of DATA_USE_KINDS) rec[k] = dataUse[k];
  try { sessionStorage.setItem(DATA_USE_KEY, JSON.stringify(rec)); } catch (e) {}
}

(function dataUseRestore() {
  let rec = null;
  try { rec = JSON.parse(sessionStorage.getItem(DATA_USE_KEY) || 'null'); } catch (e) {}
  if (!rec || !(Date.now() - rec.saved < DATA_USE_MAX_MS) || !(rec.sinceWall <= Date.now())) return;
  dataUse.sinceWall = rec.sinceWall;
  for (const k of DATA_USE_KINDS) dataUse[k] = Number(rec[k]) || 0;
})();

function dataUseCountEntry(e) {
  let path = '';
  try { path = new URL(e.name, location.href).pathname; } catch (err) { return; }
  if (path.startsWith('/stream') || path === '/scope.bin') return;   // counted while they are read
  const n = e.transferSize || e.encodedBodySize || 0;
  dataUseAdd(path === '/cat' || path === '/sm' ? 'cat' : 'other', n);
}
try {
  performance.getEntriesByType('navigation').forEach(dataUseCountEntry);   // the page itself
  new PerformanceObserver((list) => {
    list.getEntries().forEach(dataUseCountEntry);
    performance.clearResourceTimings();   // nothing else reads them; a full buffer would stop new entries
  }).observe({ type: 'resource' });
} catch (e) {}

// "Now": the rate over the last 10-15 s, from a snapshot taken every 5 s
setInterval(() => {
  const s = { t: performance.now() };
  for (const k of DATA_USE_KINDS) s[k] = dataUse[k];
  dataUse.snaps.push(s);
  if (dataUse.snaps.length > 3) dataUse.snaps.shift();
  dataUseSave();
}, 5000);
window.addEventListener('pagehide', dataUseSave);
document.addEventListener('freeze', dataUseSave);

// The settings row: total and average since this tab started counting, and the rate now, in KB/s (1 KB = 1000 bytes)
function dataUseRow() {
  const kb = (b, s) => (s > 0 ? (b / s / 1000).toFixed(1) : '0.0');
  const secs = (Date.now() - dataUse.sinceWall) / 1000;
  const total = dataUseTotal(dataUse);
  const per = (o, s) => `audio ${kb(o.audio, s)}, scope ${kb(o.scope, s)}, radio state ${kb(o.cat, s)}, other ${kb(o.other, s)}`;
  let text = `${(total / 1e6).toFixed(1)} MB in ${Math.floor(secs / 60)} min: ${kb(total, secs)} KB/s (${per(dataUse, secs)})`;
  const old = dataUse.snaps[0];
  if (old) {
    const s = (performance.now() - old.t) / 1000, d = {};
    for (const k of DATA_USE_KINDS) d[k] = dataUse[k] - old[k];
    text += `; now ${kb(dataUseTotal(d), s)} KB/s (${per(d, s)})`;
  }
  return text;
}
