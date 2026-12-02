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
        () => document.getElementById('decMyCall')?.closest('label')],
  tx: [() => document.getElementById('micInSel')?.closest('label'), () => document.getElementById('txPttKey')?.closest('label'),
       () => document.getElementById('txMicAdpcm')?.closest('label'), () => document.getElementById('txMicOptions')],
};

function settingsMove() {
  for (const [tab, items] of Object.entries(SETTINGS_ITEMS)) {
    const pane = settingsDlg.querySelector(`[data-pane="${tab}"]`);
    for (const get of items) {
      const el = get();
      if (!el) continue;
      el.classList.remove('dec-any-text');   // the decoders' call: shown whichever decoder is chosen
      el.classList.add('settings-item');
      pane.insertBefore(el, pane.querySelector('.settings-note'));
    }
  }
  // Labels that read better here
  const decCall = document.getElementById('decMyCall')?.closest('label');
  if (decCall?.firstChild?.nodeType === Node.TEXT_NODE) decCall.firstChild.textContent = 'My call (CW / RTTY) ';
  const ft8Call = document.getElementById('ft8TxCall')?.closest('label');
  if (ft8Call?.firstChild?.nodeType === Node.TEXT_NODE) ft8Call.firstChild.textContent = 'FT8 my call ';
  const ft8Grid = document.getElementById('ft8TxGrid')?.closest('label');
  if (ft8Grid?.firstChild?.nodeType === Node.TEXT_NODE) ft8Grid.firstChild.textContent = 'FT8 grid ';
}

function settingsShowTab(tab) {
  settingsDlg.querySelectorAll('[role="tab"]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  settingsDlg.querySelectorAll('.settings-pane').forEach((p) => { p.hidden = p.dataset.pane !== tab; });
  try { localStorage.setItem('ftx1.settingsTab', tab); } catch (e) {}
  clearInterval(settingsAboutTimer);
  settingsAboutTimer = null;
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
    ['Wi-Fi', d.rssi !== undefined ? `${d.rssi} dBm` : '?'],
    ['Internal RAM', d.int_free !== undefined ? `${kb(d.int_free)} free, lowest ${kb(d.int_min)}, largest block ${kb(d.int_block)}` : '?'],
    ['PSRAM heap', d.heap_free !== undefined ? `${(d.heap_free / 1048576).toFixed(1)} MB free` : '?'],
    ['Audio stream', d.stream ? `${d.stream.active ? 'on' : 'off'}, ${d.stream.rate / 1000} kHz` : '?'],
    ['ACC scope', d.acc ? (d.acc.enabled ? `${d.acc.fps} fps, ${d.acc.clients} client${d.acc.clients === 1 ? '' : 's'}` : 'off') : '?'],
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
document.getElementById('btnSettings').addEventListener('click', () => {
  let tab = 'page';
  try { tab = localStorage.getItem('ftx1.settingsTab') || 'page'; } catch (e) {}
  if (!settingsDlg.querySelector(`[data-pane="${tab}"]`)) tab = 'page';
  settingsDlg.showModal();
  settingsShowTab(tab);
});
document.getElementById('settingsClose').addEventListener('click', () => settingsDlg.close());
settingsDlg.addEventListener('close', () => { clearInterval(settingsAboutTimer); settingsAboutTimer = null; });
// A click on the backdrop (outside the dialog box) closes it
settingsDlg.addEventListener('click', (e) => { if (e.target === settingsDlg) settingsDlg.close(); });
settingsDlg.querySelectorAll('[role="tab"]').forEach((b) => b.addEventListener('click', () => settingsShowTab(b.dataset.tab)));
