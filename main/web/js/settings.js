// SPDX-License-Identifier: GPL-3.0-only
// ---- Settings dialog: the controls that are set once and rarely changed, out of the way of the radio's controls.
// They are moved in here at startup (with their ids and listeners, so nothing else changes) and keep saving as
// before (this browser, or the board through /prefs). The About tab shows the board's state from /status.
const settingsDlg = document.getElementById('settingsDlg');
const settingsAbout = document.getElementById('settingsAbout');
let settingsAboutTimer = null;
let clientsTimer = null;   // Clients tab refresh

// Each tab: the elements moved in (the label around a control, or a whole group)
const SETTINGS_ITEMS = {
  page: [() => document.querySelector('.vfo-font-select-wrap'), () => document.getElementById('resetUiPrefs')],
  audio: [() => document.getElementById('streamRateSel')?.closest('label'), () => document.getElementById('audioOutPanel'),
          () => document.getElementById('latencySel')?.closest('label')],
  ft8: [() => document.getElementById('ft8TxCall')?.closest('label'), () => document.getElementById('ft8TxGrid')?.closest('label'),
        () => document.getElementById('stationQth')?.closest('label'),
        () => document.getElementById('stationName')?.closest('label')],
  tx: [() => document.getElementById('micInSel')?.closest('label'), () => document.getElementById('txPttKey')?.closest('label'),
       () => document.getElementById('txMicAdpcm')?.closest('label'), () => document.getElementById('txMicOptions')],
};

function settingsMove() {
  for (const [tab, items] of Object.entries(SETTINGS_ITEMS)) {
    const pane = settingsDlg.querySelector(`[data-pane="${tab}"]`);
    for (const get of items) {
      const el = get();
      if (!el) continue;
      el.classList.add('settings-item');
      pane.insertBefore(el, pane.querySelector('.settings-note'));
    }
  }
  // Audio: LATENCY on the same line as the stream rate and codec, Audio out below them
  const audioPane = settingsDlg.querySelector('[data-pane="audio"]');
  const rate = document.getElementById('streamRateSel')?.closest('label');
  const latency = document.getElementById('latencySel')?.closest('label');
  if (rate && latency) {
    const row = document.createElement('div');
    row.className = 'settings-row';
    audioPane.prepend(row);
    row.append(rate, latency);
  }
  // Labels that read better here
  const ft8Grid = document.getElementById('ft8TxGrid')?.closest('label');
  if (ft8Grid?.firstChild?.nodeType === Node.TEXT_NODE) ft8Grid.firstChild.textContent = 'My grid ';
  // One My call for all decoders (rtty.js decMyCall()): the CW / RTTY field of the decoder row goes
  const decCall = document.getElementById('decMyCall')?.closest('label');
  if (decCall) decCall.hidden = true;
}

// ---- Decoders offered in the DECODER selectors (UI pref "decoders": bit 0 FT8, 1 CW, 2 RTTY; all by default).
// One turned off disappears from both selectors and stops on a receiver that uses it. Bit 3 hides the FT8 LOG
// table (a bit that hides, so the default, the pref absent or saved before, shows it).
const DEC_BITS = { ft8: 1, cw: 2, rtty: 4 };
const DEC_LOG_HIDDEN = 8;
const decBoxes = [...settingsDlg.querySelectorAll('[data-dec-kind]')];
const qsoLogShown = document.getElementById('qsoLogShown');
let decOffered = 7;

function decPrefValue() {
  return decBoxes.reduce((m, b) => (b.checked ? m | DEC_BITS[b.dataset.decKind] : m), 0) |
    (qsoLogShown.checked ? 0 : DEC_LOG_HIDDEN);
}

function decOffer(value) {
  const mask = value & 7;
  decOffered = mask;
  qsoLogShown.checked = !(value & DEC_LOG_HIDDEN);
  const wasHidden = qsoLogSec.hidden;
  qsoLogSec.hidden = !qsoLogShown.checked;
  if (wasHidden && !qsoLogSec.hidden) qsoLogLoad();   // shown again: read the log
  decBoxes.forEach((box) => { box.checked = !!(mask & DEC_BITS[box.dataset.decKind]); });
  decSels.forEach((sel) => {
    for (const opt of sel.options) {
      const off = opt.value !== 'off' && !(mask & DEC_BITS[opt.value]);
      opt.hidden = opt.disabled = off;
    }
  });
  [0, 1].forEach((idx) => {
    const kind = decCurrent(idx);
    if (kind !== 'off' && !(mask & DEC_BITS[kind])) decChoose(idx, 'off');
  });
}

uiPrefsFields.decoders = { valid: (v) => Number.isInteger(v) && v >= 0 && v <= 15, apply: decOffer };
[...decBoxes, qsoLogShown].forEach((box) => box.addEventListener('change', () => {
  const value = decPrefValue();
  decOffer(value);
  queueUiPref('decoders', value);
}));

// ---- Audio tab: the receive audio's statistics in this browser (window.audioDiag, rx.js) and the board's side of
// the stream (/status), refreshed while the tab is open, with Copy to send them as text (phones have no console).
const audioDiagBox = document.createElement('div');
audioDiagBox.className = 'audio-diag';
audioDiagBox.innerHTML = '<div class="audio-diag-head">Audio statistics <button type="button" id="audioDiagCopy">Copy</button>' +
  '<span class="audio-diag-copied" id="audioDiagCopied" hidden>Copied</span></div><dl class="settings-about" id="audioDiagList"></dl>';
let audioDiagTimer = null, audioDiagBoard = null;

function audioDiagRows(d, b) {
  const rows = [];
  if (!d) {
    rows.push(['Audio', 'not started']);
  } else {
    // Totals over the automatic reconnects since Play (rx.js rxDiagCarry); the board's rows cover its current stream
    const sum = (k) => d[k] + (d.prev ? d.prev[k] : 0);
    const now = performance.now();
    const min = Math.floor((now - (d.first || d.since)) / 60000);
    rows.push(['Stream', `${d.stream || '?'}, for ${min} min` +
      (d.prev ? `, this connection ${Math.floor((now - d.since) / 60000)} min` : '')]);
    rows.push(['Gaps (underruns)', String(sum('underruns'))]);
    rows.push(['Late reads (> 150 ms)', `${sum('slowReads')}, longest wait ` +
      `${Math.round(Math.max(d.maxReadMs, d.prev ? d.prev.maxReadMs : 0))} ms`]);
    rows.push(['Cushion now', `${Math.round(d.target * 1000)} ms` + (typeof playLead === 'number' ? `, ${Math.round(playLead * 1000)} ms queued` : '')]);
    if (d.engine === 'worklet') {
      rows.push(['Playout', 'engine: splices, no pitch change']);
      rows.push(['Cuts / catch-ups / slow-downs', `${sum('dropped')} / ${sum('catchups')} / ${sum('stretches')}`]);
    } else {
      if (d.engine) rows.push(['Playout', 'buffers (this browser has no AudioWorklet)']);
      rows.push(['Blocks skipped / catch-ups', `${sum('dropped')} / ${sum('catchups')}`]);
    }
    if (typeof rxReconnects === 'object' && rxReconnects.count) {
      rows.push(['Reconnects', `${rxReconnects.count}, ${rxReconnects.stalls} after ${STREAM_STALL_MS / 1000} s without audio`]);
    }
    if (typeof rxFreezes === 'object' && rxFreezes.count) {
      rows.push(['Page frozen by the browser', `${rxFreezes.count}, longest ${(rxFreezes.longestMs / 1000).toFixed(1)} s ` +
        '(Chrome: Settings → Performance, keep this site always active)']);
    }
    if (typeof rxOutStalls === 'object' && rxOutStalls.count) {
      rows.push(['Audio output stalls', `${rxOutStalls.count} (this device's output stood still), longest ` +
        `${(rxOutStalls.longestMs / 1000).toFixed(1)} s, reopened ${rxOutStalls.renewed}×`]);
    }
    if (typeof rxDiagSession === 'object' && rxDiagSession.reloads) {
      rows.push(['Page reloads', `${rxDiagSession.reloads} (the browser closed the page, e.g. with the screen off)`]);
    }
    rows.push(['Received rate', d.hz ? `${d.hz} Hz` : 'measuring…']);
    rows.push(['This device\'s audio clock', `${d.playPpm} ppm`]);
    rows.push(['Page busy (longest)', `${Math.round(d.maxProcMs)} ms`]);
    if (ctx && ctx.state !== 'closed') {
      const out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
      rows.push(['Output latency', out ? `${Math.round(out * 1000)} ms` : 'not reported']);
    }
  }
  if (typeof dataUseRow === 'function') rows.push(['Data received', dataUseRow()]);
  const net = navigator.connection;
  if (net && net.effectiveType) rows.push(['Network (browser)', `${net.type || '?'}, ${net.effectiveType}${net.rtt ? ', RTT ' + net.rtt + ' ms' : ''}`]);
  if (b) {
    rows.push(['Board: chunks / slow sends', `${b.chunks} / ${b.slow_sends}, longest send ${b.max_send_ms} ms`]);
    rows.push(['Board: buffer', `max ${b.buf_max_ms} of ${b.buf_ms} ms, ${b.overflows} overflows`]);
    if (b.backlog_max_ms !== undefined) {
      rows.push(['Board: waiting in TCP', `max ${b.backlog_max_ms} ms, ${(b.net_drop_ms / 1000).toFixed(1)} s skipped while the network was stuck` +
        (b.stuck_ends ? `, ${b.stuck_ends} streams ended (link stuck 4 s)` : '')]);
    }
    rows.push(['Board: USB in', `${b.usb_in_hz} Hz, ${b.usb_timeouts} timeouts`]);
  }
  return rows;
}

async function audioDiagLoad() {
  try {
    const res = await fetch('/status', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const s = res.ok ? await res.json() : null;
    audioDiagBoard = s && s.stream ? { ...s.stream, version: s.version } : null;
  } catch (e) { audioDiagBoard = null; }
  document.getElementById('audioDiagList').replaceChildren(...audioDiagRows(window.audioDiag, audioDiagBoard).flatMap(([k, v]) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    return [dt, dd];
  }));
}

function audioDiagText() {
  const lines = audioDiagRows(window.audioDiag, audioDiagBoard).map(([k, v]) => `${k}: ${v}`);
  return [`Audio statistics ${new Date().toLocaleString()}, firmware ${audioDiagBoard?.version || '?'}`,
    ...lines, `Settings: rate ${streamRateSel.value}, codec ${streamCodecSel.value}, latency ${latencySel.value}${mobileMode ? ', Mobile mode' : ''}`,
    navigator.userAgent].join('\n');
}

async function audioDiagCopy() {
  const text = audioDiagText();
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
    // No clipboard API (or refused): the old way, through a selected text area
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    audioDiagBox.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
  }
  const note = document.getElementById('audioDiagCopied');
  note.textContent = ok ? 'Copied' : 'Copy failed';
  note.hidden = false;
  setTimeout(() => { note.hidden = true; }, 2000);
}

function settingsShowTab(tab) {
  settingsDlg.querySelectorAll('[role="tab"]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  settingsDlg.querySelectorAll('.settings-pane').forEach((p) => { p.hidden = p.dataset.pane !== tab; });
  try { localStorage.setItem('ftx1.settingsTab', tab); } catch (e) {}
  clearInterval(settingsAboutTimer);
  settingsAboutTimer = null;
  clearInterval(audioDiagTimer);
  audioDiagTimer = null;
  if (tab === 'audio') {
    audioDiagLoad();
    audioDiagTimer = setInterval(audioDiagLoad, 2000);
  }
  if (tab === 'network') netLoad();
  clearInterval(clientsTimer);
  clientsTimer = null;
  if (tab === 'clients') {
    clientsLoad();
    clientsTimer = setInterval(clientsLoad, 3000);
  }
  if (tab === 'about') {
    settingsModelsLoad();
    settingsAboutLoad();
    settingsAboutTimer = setInterval(settingsAboutLoad, 3000);
  }
}

// About: the board's state in a few lines (the full JSON is one click away)
function settingsAboutRows(d) {
  const kb = (b) => (b / 1024).toFixed(1) + ' KB';
  const up = (s) => `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min`;
  const onOff = (x) => (x && x.enabled ? `on, ${x.clients} client${x.clients === 1 ? '' : 's'}` : 'off');
  return [
    ['Firmware', `${d.version || '?'} (${d.build || '?'})`],
    ['Up', d.uptime_s !== undefined ? up(d.uptime_s) : '?'],
    // Why the board last restarted; after a crash also where (the address and backtrace decode against the build)
    ['Last restart', d.restart ? `${d.restart.reason}${d.restart.panic ? ` · ${d.restart.panic} at ${d.restart.addr}` : ''}` +
      ` · ${d.restart.restarts} since power-on${d.restart.bt ? ` · backtrace ${d.restart.bt}` : ''}` : '?'],
    ['Wi-Fi', d.rssi !== undefined ? `${d.rssi} dBm` : '?'],
    ['Internal RAM', d.int_free !== undefined ? `${kb(d.int_free)} free, lowest ${kb(d.int_min)}, largest block ${kb(d.int_block)}` : '?'],
    ['PSRAM heap', d.heap_free !== undefined ? `${(d.heap_free / 1048576).toFixed(1)} MB free` : '?'],
    ['Audio stream', d.stream ? `${d.stream.active ? 'on' : 'off'}, ${d.stream.rate / 1000} kHz` : '?'],
    ['ACC scope', d.acc ? (d.acc.enabled ? `${d.acc.fps} fps, ${d.acc.clients} client${d.acc.clients === 1 ? '' : 's'}` : 'off') : '?'],
    ['IP', d.ip ? `${d.ip} (${location.hostname})` : location.hostname],
    ['NET rigctl', d.rigctld ? `${onOff(d.rigctld)}${d.rigctld.enabled ? ', TCP ' + d.rigctld.port : ''}` : '?'],
    ['Yaesu CAT', d.yaesu_cat ? `${onOff(d.yaesu_cat)}${d.yaesu_cat.enabled ? ', TCP ' + d.yaesu_cat.port : ''}` : '?'],
    ['HTTPS', d.conn_opened !== undefined ? `${d.conn_opened - d.conn_closed} open, ${d.tls_handshake_errors} handshake errors` +
      (d.tls_silent ? ` (${d.tls_silent} silent connections closed quickly)` : '') : '?'],
    // Where the failed handshakes come from: each can hold the board's web server up to 3 s
    ...(d.tls_err_peers && d.tls_err_peers.length ? [['Handshake errors from', d.tls_err_peers
      .slice().sort((a, b) => b.n - a.n).map(p => `${p.ip}: ${p.n} (last ${p.ago_s} s ago)`).join(' · ')]] : []),
    ['TX', d.tx ? `${d.tx.state}${d.tx.reason ? ' · ' + d.tx.reason : ''}` : '?'],
    ['FT8 clock', d.ft8_tx ? d.ft8_tx.clock : '?'],
    ...settingsTxStops(d.tx && d.tx.stops),
  ];
}

// The last transmissions the board stopped (a normal release is not listed): when, what was on the air, why
const TX_STOP_KINDS = { voice: 'voice', tone: 'PTT / tone', cw: 'CW', ft8: 'FT8' };
function settingsTxStops(stops) {
  if (!Array.isArray(stops)) return [];
  if (!stops.length) return [['TX stops', 'none since the board started']];
  const ago = (s) => s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` :
    `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min ago`;
  const why = (e) => e.swr !== null && e.swr !== undefined
    ? `SWR ${Number(e.swr).toFixed(2)}:1 (${e.reason === 'rise' ? 'rose' : e.reason === 'limit' ? 'above the limit' : e.reason})`
    : e.reason;
  return stops.map((e, i) => [i ? '' : 'TX stops',
    `${ago(e.ago_s)} · ${TX_STOP_KINDS[e.kind] || e.kind}, ${(e.on_ms / 1000).toFixed(1)} s on air · ${why(e)}`]);
}

async function settingsAboutLoad() {
  try {
    const res = await fetch('/status', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const rows = settingsAboutRows(await res.json());
    settingsAbout.replaceChildren(...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      return [dt, dd];
    }));
  } catch (e) {
    const dd = document.createElement('dd');
    dd.textContent = 'Board state unavailable';
    settingsAbout.replaceChildren(dd);
  }
}

// The files the page downloads from jsDelivr and keeps in this browser's Cache Storage (they are too large for
// the firmware): one row per cache, the file names and sizes. Read when the About tab opens, not polled.
const SETTINGS_CACHES = [
  ['hamnoise-v1', 'AI NR (HamNoise)'],
  ['deepcw-v1', 'CW decoder (DeepCW)'],
  ['hamcallsign-v1', 'RTTY callsigns'],
];
const settingsModels = document.getElementById('settingsModels');
const settingsModelsClear = document.getElementById('settingsModelsClear');
const settingsMb = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

async function settingsModelRows() {
  if (typeof caches === 'undefined') return null;
  const rows = [];
  for (const [name, label] of SETTINGS_CACHES) {
    let files = [];
    if (await caches.has(name)) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        const res = await cache.match(req);
        const size = res ? (await res.blob()).size : 0;
        files.push(decodeURIComponent(new URL(req.url).pathname.split('/').pop()) + ' ' + settingsMb(size));
      }
    }
    rows.push([label, files.length ? files.join(', ') : 'not downloaded']);
  }
  return rows;
}

async function settingsModelsLoad() {
  let rows = null;
  try { rows = await settingsModelRows(); } catch (e) { rows = null; }
  if (!rows) {
    const dd = document.createElement('dd');
    dd.textContent = 'Cache Storage is not available in this browser: the files are downloaded at each use';
    settingsModels.replaceChildren(dd);
    settingsModelsClear.hidden = true;
    return;
  }
  settingsModels.replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    return [dt, dd];
  }));
  settingsModelsClear.hidden = rows.every(([, v]) => v === 'not downloaded');
}

settingsModelsClear.addEventListener('click', async () => {
  const info = document.getElementById('settingsModelsInfo');
  try {
    for (const [name] of SETTINGS_CACHES) await caches.delete(name);
    info.textContent = 'Deleted. They are downloaded again at their next use.';
  } catch (e) {
    info.textContent = 'Could not delete: ' + (e && e.message || e);
  }
  settingsModelsLoad();
});

settingsMove();
settingsDlg.querySelector('[data-pane="audio"]').appendChild(audioDiagBox);
document.getElementById('audioDiagCopy').addEventListener('click', audioDiagCopy);
document.getElementById('btnSettings').addEventListener('click', () => {
  let tab = 'page';
  try { tab = localStorage.getItem('ftx1.settingsTab') || 'page'; } catch (e) {}
  if (!settingsDlg.querySelector(`[data-pane="${tab}"]`)) tab = 'page';
  settingsDlg.showModal();
  settingsShowTab(tab);
});
document.getElementById('settingsClose').addEventListener('click', () => settingsDlg.close());
settingsDlg.addEventListener('close', () => {
  clearInterval(settingsAboutTimer);
  settingsAboutTimer = null;
  clearInterval(audioDiagTimer);
  audioDiagTimer = null;
  clearInterval(clientsTimer);
  clientsTimer = null;
});
// A click on the backdrop (outside the dialog box) closes it
settingsDlg.addEventListener('click', (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
settingsDlg.querySelectorAll('[role="tab"]').forEach((b) => b.addEventListener('click', () => settingsShowTab(b.dataset.tab)));

// ---- Network: the board's network services (the owner's decision, 2026-12-04). Shown to anyone logged in; changed
// only after Authorize TX and with the TX password, checked on the board (POST /netcfg). Saved on the board and used
// from the next restart. Wi-Fi, passwords, TX, its limits, the host name and Yaesu CAT full access stay in the
// serial menu.
const netForm = document.getElementById('netForm');
const netInfo = document.getElementById('netInfo');
const netRestart = document.getElementById('netRestart');
const NET_BOOLS = ['rigctl_on', 'rigctl_trace', 'yaesu_on', 'yaesu_trace', 'cat_console', 'acc_web_on'];
const NET_PORTS = ['rigctl_port', 'yaesu_port', 'log_udp_port', 'acc_web_port'];
const NET_TEXTS = ['allowed_ip', 'log_udp_ip'];

function netEditable() {
  const can = txAuthenticated;
  [...netForm.elements].forEach((el) => { if (el.id !== 'netRestart') el.disabled = !can; });
  if (!can && !netInfo.textContent) netInfo.textContent = 'Authorize TX (TX & RX SETTINGS) to change these';
  return can;
}

async function netLoad() {
  netRestart.hidden = true;
  try {
    const res = await fetch('/netcfg', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    NET_BOOLS.forEach((k) => { netForm.elements[k].checked = !!d[k]; });
    NET_PORTS.forEach((k) => { netForm.elements[k].value = d[k]; });
    NET_TEXTS.forEach((k) => { netForm.elements[k].value = d[k] || ''; });
    const s = d.serial_only || {};
    document.getElementById('netSerialOnly').textContent =
      `Serial menu only: host name ${s.hostname || '?'}.local · remote TX ${s.tx_enabled ? 'on' : 'off'} · ` +
      `TX limit ${s.tx_max_seconds} s · SWR limit ${((s.swr_max_x10 || 0) / 10).toFixed(1)} · ` +
      (s.tx_heartbeat_x10 ? `TX heartbeat ${(s.tx_heartbeat_x10 / 10).toFixed(1)} s · ` : '') +
      `Yaesu CAT full access ${s.yaesu_full ? 'ON' : 'off'} · Wi-Fi and passwords.`;
    netInfo.textContent = '';
  } catch (e) {
    netInfo.textContent = 'Network settings unavailable';
  }
  netEditable();
}

netForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!netEditable() || !netForm.reportValidity()) return;
  const body = { pass: netForm.elements.pass.value };
  if (!body.pass) { netInfo.textContent = 'Enter the TX password'; return; }
  NET_BOOLS.forEach((k) => { body[k] = netForm.elements[k].checked; });
  NET_PORTS.forEach((k) => { body[k] = netForm.elements[k].valueAsNumber; });
  NET_TEXTS.forEach((k) => { body[k] = netForm.elements[k].value.trim(); });
  netInfo.textContent = 'Saving…';
  try {
    let res;
    for (let attempt = 0; ; ++attempt) {
      res = await fetch('/netcfg', { method: 'POST', headers: CAT_POST_HEADERS, body: JSON.stringify(body) });
      if (res.status !== 503 || attempt >= 20) break;
      netInfo.textContent = 'Saving after the transmission…';
      await new Promise((done) => setTimeout(done, 3000));
    }
    if (!res.ok) { netInfo.textContent = (await res.text()).trim() || 'HTTP ' + res.status; return; }
    netForm.elements.pass.value = '';
    netInfo.textContent = 'Saved on the board. Restart the board to apply.';
    netRestart.hidden = false;
  } catch (err) {
    netInfo.textContent = 'No connection to the board';
  }
});
netRestart.addEventListener('click', () => document.getElementById('btnReboot').click());

// ---- Clients: who is connected to the board (GET /clients), and disconnecting one (POST /clients). Anyone logged
// in to the page may disconnect (the owner's decision, 2026-12-15); with "Block 1 min" the board also refuses the page
// to that address for a minute (owner, 2026-12-16), e.g. a laptop left asleep with the page open.
const clientsBody = document.querySelector('#clientsTable tbody');
const clientsInfo = document.getElementById('clientsInfo');
const clientsBlock = document.getElementById('clientsBlock');
const CLIENT_WEB_KINDS = ['audio', 'tx', 'scope'];   // closed by address (a page's line); others go by id
const CLIENT_KINDS = {
  audio: 'Audio stream', tx: 'TX session', scope: 'ACC scope (this page)', rigctl: 'NET rigctl',
  yaesu: 'Yaesu CAT', accpage: 'ACC Scope page (http)',
};

function clientsDuration(s) {
  if (s < 60) return s + ' s';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

function clientsRow(label, ip, time, you, kick, ipKick, action = 'Disconnect') {
  const tr = document.createElement('tr');
  if (you) tr.classList.add('clients-you');
  [label, ip + (you ? ' (you)' : ''), time].forEach((t) => {
    const td = document.createElement('td');
    td.textContent = t;
    tr.append(td);
  });
  const td = document.createElement('td');
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = action;
  b.addEventListener('click', () => {
    // Block 1 min: by address (never one's own), which also closes that address's web connections
    const block = action === 'Disconnect' && clientsBlock.checked && ipKick && !you;
    clientsKick(block ? { ip, block: 60 } : kick, you, label + ' ' + ip, block);
  });
  td.append(b);
  tr.append(td);
  return tr;
}

async function clientsLoad() {
  try {
    const res = await fetch('/clients', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    const rows = [];
    (d.pages || []).forEach((p) => rows.push(clientsRow('Page (browser)', p.ip, p.ago < 2 ? 'now' : p.ago + ' s ago',
                                                         p.ip === d.you, { ip: p.ip }, true)));
    (d.list || []).forEach((c) => rows.push(clientsRow(CLIENT_KINDS[c.kind] || c.kind, c.ip,
                                                       c.s === undefined ? '' : clientsDuration(c.s), c.ip === d.you,
                                                       c.kind === 'accpage' ? { acc: c.acc } : { id: c.id },
                                                       CLIENT_WEB_KINDS.includes(c.kind))));
    (d.blocked || []).forEach((b) => rows.push(clientsRow('Blocked', b.ip, b.s + ' s left', b.ip === d.you,
                                                          { unblock: b.ip }, false, 'Unblock')));
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.textContent = 'Nobody connected';
      tr.append(td);
      rows.push(tr);
    }
    clientsBody.replaceChildren(...rows);
  } catch (e) {
    clientsInfo.textContent = 'Client list unavailable';
  }
}

async function clientsKick(body, you, what, block) {
  if (you && body.unblock === undefined && !confirm('This is your own connection (' + what + '). Disconnect it?')) return;
  try {
    const res = await fetch('/clients', { method: 'POST', headers: CAT_POST_HEADERS, body: JSON.stringify(body) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    clientsInfo.textContent = body.unblock !== undefined ? `Unblocked: ${body.unblock}`
      : block ? `Disconnected and blocked for 1 min: ${body.ip}`
      : d.closed ? `Disconnected: ${what}` : `Nothing to disconnect for ${what}`;
  } catch (e) {
    clientsInfo.textContent = 'Not done: no answer from the board';
  }
  setTimeout(clientsLoad, 500);
}
