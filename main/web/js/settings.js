// SPDX-License-Identifier: GPL-3.0-only
// ---- Settings dialog: the controls that are set once and rarely changed, out of the way of the radio's controls.
// They are moved in here at startup (with their ids and listeners, so nothing else changes) and keep saving as
// before (this browser, or the board through /prefs). The About tab shows the board's state from /status.
const settingsDlg = document.getElementById('settingsDlg');
const settingsAbout = document.getElementById('settingsAbout');
let settingsAboutTimer = null;

// Each tab: the elements moved in (the label around a control, or a whole group)
const SETTINGS_ITEMS = {
  page: [() => document.querySelector('.vfo-font-select-wrap'), () => document.getElementById('resetUiPrefs')],
  audio: [() => document.getElementById('streamRateSel')?.closest('label'), () => document.getElementById('audioOutPanel'),
          () => document.getElementById('latencySel')?.closest('label')],
  ft8: [() => document.getElementById('ft8TxCall')?.closest('label'), () => document.getElementById('ft8TxGrid')?.closest('label'),
        () => document.getElementById('stationQth')?.closest('label')],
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
let audioDiagTimer = null, audioDiagBoard = null, audioDiagBoardErr = '';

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
    if (typeof rxDiagSession === 'object' && rxDiagSession.reloads) {
      rows.push(['Page reloads', `${rxDiagSession.reloads} (the browser closed the page, e.g. with the screen off)`]);
    }
    rows.push(['Received rate', d.hz ? `${d.hz} Hz` : 'measuring…']);
    rows.push(['This device\'s audio clock', `${d.playPpm} ppm`]);
    rows.push(['Page busy (longest)', `${Math.round(d.maxProcMs)} ms`]);
    if (d.opus) {
      rows.push(['Opus packets', `${d.opus.packets}, ${d.opus.gaps} gaps (${d.opus.lostMs} ms skipped), ${d.opus.errors} decode errors`]);
    }
    if (ctx && ctx.state !== 'closed') {
      const out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
      rows.push(['Output latency', out ? `${Math.round(out * 1000)} ms` : 'not reported']);
    }
  }
  if (typeof dataUseRow === 'function') rows.push(['Data received', dataUseRow()]);
  const net = navigator.connection;
  if (net && net.effectiveType) rows.push(['Network (browser)', `${net.type || '?'}, ${net.effectiveType}${net.rtt ? ', RTT ' + net.rtt + ' ms' : ''}`]);
  if (!b && audioDiagBoardErr) rows.push(['Board', `/status: ${audioDiagBoardErr}`]);
  if (b) {
    if (b.listeners !== undefined) {
      const kinds = (b.listenerList || []).map((x) => x.codec).join(', ');
      rows.push(['Board: listeners', `${b.listeners} of ${b.maxListeners}` + (kinds ? ` (${kinds})` : '') +
        (b.refused || b.lowRam ? `, refused: ${b.refused || 0} full, ${b.lowRam || 0} low internal RAM` : '')]);
    }
    if (b.intFree !== undefined) {
      // The scarce kind: below about 20 KB at its lowest, TLS and Wi-Fi start to fail
      rows.push(['Board: internal RAM', `${(b.intFree / 1024).toFixed(1)} KB free, lowest ${(b.intMin / 1024).toFixed(1)} KB, ` +
        `largest block ${(b.intBlock / 1024).toFixed(1)} KB`]);
      const lo = b.intLow;
      if (lo && lo.at_ms) {
        const t = lo.at_ms < 120000 ? `${(lo.at_ms / 1000).toFixed(1)} s` : `${Math.round(lo.at_ms / 60000)} min`;
        rows.push(['Board: internal RAM lowest at', `${t} after boot (${lo.tls_open} TLS connections, ` +
          `${lo.listeners} listeners${lo.opus ? ', Opus running' : ''})`]);
      }
    }
    rows.push(['Board: chunks / slow sends', `${b.chunks} / ${b.slow_sends}, longest send ${b.max_send_ms} ms`]);
    rows.push(['Board: buffer', `max ${b.buf_max_ms} of ${b.buf_ms} ms, ${b.overflows} overflows`]);
    if (b.backlog_max_ms !== undefined) {
      rows.push(['Board: waiting in TCP', `max ${b.backlog_max_ms} ms, ${(b.net_drop_ms / 1000).toFixed(1)} s skipped while the network was stuck` +
        (b.stuck_ends ? `, ${b.stuck_ends} streams ended (link stuck 4 s)` : '')]);
    }
    rows.push(['Board: USB in', `${b.usb_in_hz} Hz, ${b.usb_timeouts} timeouts`]);
    const ot = b.opusTask;
    if (ot && ot.running) {
      rows.push(['Board: Opus task per 20 ms', `busy ${(ot.busy_us / 1000).toFixed(1)} ms (decimate ${(ot.dec_us / 1000).toFixed(1)} ms), ` +
        `${ot.skips} catch-ups, ${(ot.skipped_ms / 1000).toFixed(1)} s skipped`]);
    }
    const ob = b.opusBench;
    if (ob && ob.done) {
      // The board's own Opus speed (once, a minute after boot): avg / max ms per 20 ms frame, complexity 0
      rows.push(['Board: Opus bench (ms per 20 ms, avg/max/min)', Object.entries(ob).filter(([, v]) => Array.isArray(v))
        .map(([k, v]) => `${k} ${v.map((x) => (x / 1000).toFixed(1)).join('/')}`).join(', ')]);
    }
    const o = b.opus;
    if (o && o.active) {
      rows.push(['Board: Opus encoder', `${o.rate / 1000} kHz ${o.channels} ch, ${o.bitrate / 1000} kbit/s, complexity ${o.complexity}`]);
      rows.push(['Board: Opus encode per 20 ms', `avg ${(o.enc_avg_us / 1000).toFixed(1)} ms, max ${(o.enc_max_us / 1000).toFixed(1)} ms (10 s), ` +
        `peak ${(o.enc_peak_us / 1000).toFixed(1)} ms; ${o.packets} packets, ${Math.round(o.bytes / 1024)} KB, ${o.dropped + o.errors} not sent`]);
    }
  }
  return rows;
}

async function audioDiagLoad() {
  try {
    // This page's own stream (X-Stream-Id): the board serves several listeners
    const id = window.audioStreamId;
    const res = await fetch('/status' + (id ? '?stream=' + encodeURIComponent(id) : ''), { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const s = res.ok ? await res.json() : null;
    audioDiagBoard = s && s.stream ? { ...s.stream, version: s.version, opus: s.opus, opusTask: s.opus_task, intFree: s.int_free, intMin: s.int_min, intBlock: s.int_block, intLow: s.int_low, opusBench: s.opus_bench, listeners: s.listeners,
      maxListeners: s.max_listeners, listenerList: s.listener_list, refused: s.listeners_refused, lowRam: s.listeners_low_ram } : null;
    audioDiagBoardErr = res.ok ? '' : 'HTTP ' + res.status;
  } catch (e) {
    audioDiagBoard = null;
    // Usually: this browser's connections to the board are all taken (6 per host, shared by its tabs)
    audioDiagBoardErr = e.name === 'TimeoutError' ? 'no answer in 5 s (too many tabs of this browser on the board?)' : e.message;
  }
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
  if (tab === 'users') authReady.then(usersLoad);
  clearInterval(wlTimer);
  wlTimer = null;
  if (tab === 'wavelog') authReady.then(() => { wlLoad(true); wlTimer = setInterval(wlLoad, 3000); });
  if (tab === 'about') {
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
    ...(d.eth_ip ? [['Ethernet', `${d.eth_ip} (preferred)`]] : []),
    ['Wi-Fi', d.rssi !== undefined ? `${d.rssi} dBm` + (d.wifi_ch ? `, ${d.ssid ? `"${d.ssid}", ` : ''}channel ${d.wifi_ch}, AP ${d.bssid}` : '') : '?'],
    ['Internal RAM', d.int_free !== undefined ? `${kb(d.int_free)} free, lowest ${kb(d.int_min)}, largest block ${kb(d.int_block)}` : '?'],
    ['PSRAM heap', d.heap_free !== undefined ? `${(d.heap_free / 1048576).toFixed(1)} MB free` : '?'],
    ['Audio stream', d.stream ? `${d.stream.active ? 'on' : 'off'}, ${d.stream.rate / 1000} kHz` : '?'],
    ['ACC scope', d.acc ? (d.acc.enabled ? `${d.acc.fps} fps, ${d.acc.clients} client${d.acc.clients === 1 ? '' : 's'}` : 'off') : '?'],
    ['IP', d.ip ? `${d.ip} (${location.hostname})` : location.hostname],
    ['NET rigctl', d.rigctld ? `${onOff(d.rigctld)}${d.rigctld.enabled ? ', TCP ' + d.rigctld.port : ''}` : '?'],
    ['Yaesu CAT', d.yaesu_cat ? `${onOff(d.yaesu_cat)}${d.yaesu_cat.enabled ? ', TCP ' + d.yaesu_cat.port : ''}` : '?'],
    ['HTTPS', d.conn_opened !== undefined ? `${d.conn_opened - d.conn_closed} open, ${d.tls_handshake_errors} handshake errors` : '?'],
    ['TX', d.tx ? `${d.tx.state}${d.tx.reason ? ' · ' + d.tx.reason : ''}` : '?'],
    ['FT8 clock', d.ft8_tx ? d.ft8_tx.clock : '?'],
  ];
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

settingsMove();
settingsDlg.querySelector('[data-pane="audio"]').appendChild(audioDiagBox);
document.getElementById('audioDiagCopy').addEventListener('click', audioDiagCopy);
document.getElementById('btnSettings').addEventListener('click', () => {
  let tab = 'page';
  try { tab = localStorage.getItem('ftx1.settingsTab') || 'page'; } catch (e) {}
  const tabBtn = settingsDlg.querySelector(`[role="tab"][data-tab="${tab}"]`);
  if (!settingsDlg.querySelector(`[data-pane="${tab}"]`) || !tabBtn || getComputedStyle(tabBtn).display === 'none') tab = 'page';
  settingsDlg.showModal();
  settingsShowTab(tab);
});
document.getElementById('settingsClose').addEventListener('click', () => settingsDlg.close());
settingsDlg.addEventListener('close', () => {
  clearInterval(wlTimer);
  wlTimer = null;
  clearInterval(settingsAboutTimer);
  settingsAboutTimer = null;
  clearInterval(audioDiagTimer);
  audioDiagTimer = null;
});
// A click on the backdrop (outside the dialog box) closes it
settingsDlg.addEventListener('click', (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
settingsDlg.querySelectorAll('[role="tab"]').forEach((b) => b.addEventListener('click', () => settingsShowTab(b.dataset.tab)));

// ---- Network: the board's network services (the owner's decision, 2026-12-04). Shown to admins (GET /netcfg) and
// changed with the TX password, checked on the board (POST /netcfg), also while remote TX is off (since 2026-12-06:
// before, the boxes waited for Authorize TX, which a board with remote TX off never allows). Saved on the board and
// used from the next restart. Wi-Fi, passwords, TX, its limits, the host name and Yaesu CAT full access stay in the
// serial menu.
const netForm = document.getElementById('netForm');
const netInfo = document.getElementById('netInfo');
const netRestart = document.getElementById('netRestart');
const NET_BOOLS = ['rigctl_on', 'rigctl_trace', 'rigctl_ro', 'yaesu_on', 'yaesu_trace', 'yaesu_ro', 'tci_on', 'tci_ro',
  'cat_console', 'acc_web_on'];
const NET_PORTS = ['rigctl_port', 'yaesu_port', 'tci_port', 'log_udp_port', 'acc_web_port'];
const NET_TEXTS = ['rigctl_allow', 'yaesu_allow', 'tci_allow', 'log_udp_ip'];

let netLoaded = false, netPassSet = false;

function netEditable() {
  const can = netLoaded && netPassSet;
  [...netForm.elements].forEach((el) => { if (el.id !== 'netRestart') el.disabled = !can; });
  if (netLoaded && !netPassSet) {
    netInfo.textContent = 'No TX password is set on the board: set one in the serial menu first (it protects these settings)';
  } else if (can && !netInfo.textContent) {
    netInfo.textContent = 'Change, enter the TX password, Save (remote TX may stay off)';
  }
  return can;
}

async function netLoad() {
  netRestart.hidden = true;
  try {
    const res = await fetch('/netcfg', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    netLoaded = true;
    netPassSet = (d.serial_only || {}).tx_pass_set !== false;   // an older board does not say: let it decide
    NET_BOOLS.forEach((k) => { netForm.elements[k].checked = !!d[k]; });
    NET_PORTS.forEach((k) => { netForm.elements[k].value = d[k]; });
    NET_TEXTS.forEach((k) => { netForm.elements[k].value = d[k] || ''; });
    const s = d.serial_only || {};
    document.getElementById('netSerialOnly').textContent =
      `Serial menu only: host name ${s.hostname || '?'}.local · remote TX ${s.tx_enabled ? 'on' : 'off'} · ` +
      `TX limit ${s.tx_max_seconds} s · SWR limit ${((s.swr_max_x10 || 0) / 10).toFixed(1)} · ` +
      `Yaesu CAT full access ${s.yaesu_full ? 'ON' : 'off'} · TCI transmit ${s.tci_tx ? 'ON' : 'off'} · Wi-Fi and passwords.`;
    netInfo.textContent = '';
  } catch (e) {
    netLoaded = false;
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
