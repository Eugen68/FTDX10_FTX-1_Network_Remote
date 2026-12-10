// SPDX-License-Identifier: GPL-3.0-only
// ---- Settings → Wavelog: the board's Wavelog client (GET / POST /wavelog). Everyone logged in sees the state (last
// radio status, last QSO upload, the queue in RAM); an operator can retry and send ADIF; an admin changes the settings
// and tests the connection. The API key is sent only when typed and never comes back (only its last 4 characters).
let wlTimer = null;
const wlForm = document.getElementById('wlForm');
const wlInfo = document.getElementById('wlInfo');
const wlStatusBox = document.getElementById('wlStatus');
const wlAdifForm = document.getElementById('wlAdifForm');
const wlAdifInfo = document.getElementById('wlAdifInfo');
const WL_BOOLS = ['enabled', 'radio_push', 'qso_upload', 'verify', 'qsy_on', 'ws_on', 'udp_on'];
const WL_PORTS = ['qsy_port', 'ws_port', 'udp_port'];
const WL_TEXTS = ['url', 'station', 'radio', 'allow'];
let wlFormFilled = false;
let wlStationsKey = '';
let wlStationTouched = false;   // the admin picked one: no default from Wavelog's active station
const wlStation = wlForm.elements.station;
wlStation.addEventListener('change', () => { wlStationTouched = true; });

// The station list from Wavelog (the board fetches it: the key stays on the board). The saved id stays selectable
// even when Wavelog cannot be reached; what the admin picked is kept across the 3 s refreshes. With none saved yet,
// Wavelog's active station is preselected.
function wlStationsShow(d, saved) {
  const list = Array.isArray(d.stations) ? d.stations : [];
  const active = list.find((s) => s.active);
  const keep = (saved !== undefined ? saved : wlStation.value) || (!wlStationTouched && active ? active.id : '');
  const key = JSON.stringify(list) + '|' + keep;
  if (key === wlStationsKey) return;
  wlStationsKey = key;
  const opts = [new Option('—', '')];
  for (const s of list) opts.push(new Option(`${s.name || '(no name)'} · ${s.call || '?'} · id ${s.id}${s.active ? ' (active)' : ''}`, s.id));
  if (keep && !list.some((s) => s.id === keep)) {
    opts.push(new Option(`id ${keep} (saved${d.stations ? ', not in Wavelog\'s list' : ''})`, keep));
  }
  wlStation.replaceChildren(...opts);
  wlStation.value = keep;
}

function wlAge(s) {
  if (s < 0) return 'never';
  if (s < 90) return s + ' s ago';
  if (s < 5400) return Math.round(s / 60) + ' min ago';
  return Math.round(s / 3600) + ' h ago';
}

function wlRows(d) {
  const rows = [];
  rows.push(['Uploads', !d.enabled ? 'off' : d.configured ? 'on' : 'on, but URL, key or station id missing']);
  if (d.enabled && d.radio_push) {
    rows.push(['Radio status', d.radio.age < 0 && !d.radio.why ? 'not sent yet'
      : (d.radio.ok ? 'sent ' + wlAge(d.radio.age) : 'failed: ' + d.radio.why) + ` (${d.radio.pushes} sent)`]);
  }
  if (d.qso.age >= 0) {
    rows.push(['Last QSO', `${d.qso.call || '?'} ${d.qso.ok ? 'uploaded' : 'not uploaded: ' + d.qso.why} ${wlAge(d.qso.age)}`]);
  }
  rows.push(['QSOs', `${d.qso.sent} uploaded, ${d.qso.failed} refused, ${d.qso.received} received`]);
  rows.push(['Queue (RAM)', `${d.queue} of ${d.queue_max} waiting` + (d.dropped ? `, ${d.dropped} lost (queue full)` : '')]);
  const listen = [];
  if (d.qsy.on) listen.push(`QSY :${d.qsy.port} (${d.qsy.count}` + (d.qsy.last ? `, last ${d.qsy.last} ${wlAge(d.qsy.age)}` : '') +
    (d.qsy.refused ? `, ${d.qsy.refused} refused` : '') + ')');
  if (d.ws.on) listen.push(`WebSocket :${d.ws.port} (${d.ws.clients} client${d.ws.clients === 1 ? '' : 's'})`);
  if (d.udp.on) listen.push(`UDP :${d.udp.port} (${d.udp.count} received)`);
  rows.push(['Listeners', listen.length ? listen.join(' · ') : 'off']);
  if (d.listen_err) rows.push(['Listener error', d.listen_err]);
  if (d.test && d.test.result) rows.push(['Test', d.test.result]);
  return rows;
}

function wlShow(d) {
  wlStatusBox.replaceChildren(...wlRows(d).flatMap(([k, v]) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    return [dt, dd];
  }));
  const admin = !!d.cfg;
  settingsDlg.querySelectorAll('[data-pane="wavelog"] .wl-admin').forEach((el) => { el.hidden = !admin; });
  wlAdifForm.hidden = !authRoleAtLeast('operator');
  document.getElementById('wlRetry').hidden = !authRoleAtLeast('operator');
  if (admin && !wlFormFilled) {
    const f = wlForm.elements;
    WL_BOOLS.forEach((k) => { f[k].checked = !!d.cfg[k]; });
    WL_PORTS.forEach((k) => { f[k].value = d.cfg[k]; });
    WL_TEXTS.forEach((k) => { if (k !== 'station') f[k].value = d.cfg[k] || ''; });
    f.key.value = '';
    f.key_clear.checked = false;
    f.key.placeholder = d.cfg.key_set ? `stored (…${d.cfg.key_hint}${d.cfg.key_v2 ? ', v2' : ''})` : 'not set';
    wlStationsShow(d, d.cfg.station || '');
    wlFormFilled = true;
  } else if (admin) {
    wlStationsShow(d);
  }
  if (admin) {
    const reload = document.getElementById('wlStationsReload');
    reload.disabled = !!d.stations_busy;
    wlStation.title = d.stations_busy ? 'Loading the station profiles …'
      : d.stations_err ? 'Station list: ' + d.stations_err : 'The station profile QSOs are logged to';
    if (d.stations_err && !d.stations_busy && wlInfo.textContent === 'Loading the station list …') wlInfo.textContent = d.stations_err;
  }
}

async function wlLoad(fresh) {
  if (fresh === true) {
    wlFormFilled = false;
    wlStationsKey = '';
    wlStationTouched = false;
    // Ask the board for Wavelog's station list each time the tab opens (admin; the answer comes with the refreshes)
    if (authRoleAtLeast('admin') && authMe) wlPost('/wavelog/op', { op: 'stations' }).catch(() => {});
  }
  try {
    const res = await fetch('/wavelog', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    wlShow(await res.json());
  } catch (e) {
    wlStatusBox.replaceChildren();
    wlInfo.textContent = 'Wavelog state unavailable';
  }
}

async function wlPost(url, body, type) {
  for (let attempt = 0; ; ++attempt) {
    const res = await fetch(url, {
      method: 'POST', cache: 'no-store',
      headers: type ? { ...CAT_POST_HEADERS, 'Content-Type': type } : CAT_POST_HEADERS,
      body: type ? body : JSON.stringify(body),
    });
    if (res.status === 503 && attempt < 20) { await new Promise((done) => setTimeout(done, 3000)); continue; }
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.ok === false) throw new Error(d.error || 'HTTP ' + res.status);
    return d;
  }
}

wlForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!wlForm.reportValidity()) return;
  const f = wlForm.elements;
  const body = {};
  WL_BOOLS.forEach((k) => { body[k] = f[k].checked; });
  WL_PORTS.forEach((k) => { body[k] = Number(f[k].value); });
  WL_TEXTS.forEach((k) => { body[k] = f[k].value.trim(); });
  if (f.key.value.trim()) body.key = f.key.value.trim();
  if (f.key_clear.checked) body.key_clear = true;
  wlInfo.textContent = '…';
  try {
    const d = await wlPost('/wavelog', body);
    wlFormFilled = false;
    wlShow(d);
    wlInfo.textContent = d.cfg && d.cfg.url && !d.cfg.station ? 'Saved. Now choose the station from the list (loading …) and save again' : 'Saved';
  } catch (err) {
    wlInfo.textContent = err.message;
  }
});

async function wlOp(op, done) {
  wlInfo.textContent = '…';
  try {
    wlShow(await wlPost('/wavelog/op', { op }));
    wlInfo.textContent = done;
  } catch (err) {
    wlInfo.textContent = err.message;
  }
}

document.getElementById('wlStationsReload').addEventListener('click', () => wlOp('stations', 'Loading the station list …'));
document.getElementById('wlTest').addEventListener('click', () => wlOp('test', 'Testing the saved settings …'));
document.getElementById('wlRetry').addEventListener('click', () => wlOp('retry', 'Retrying'));
document.getElementById('wlClear').addEventListener('click', () => {
  if (confirm('Forget the QSOs waiting for an upload to Wavelog?')) wlOp('clear', 'Queue emptied');
});

wlAdifForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = wlAdifForm.elements.adif.value.trim();
  if (!text) return;
  wlAdifInfo.textContent = '…';
  try {
    const d = await wlPost('/wavelog/qso', text, 'text/plain');
    wlAdifInfo.textContent = `${d.queued} QSO${d.queued === 1 ? '' : 's'} queued` + (d.skipped ? `, ${d.skipped} skipped (duplicate or no CALL)` : '');
    wlAdifForm.elements.adif.value = '';
    wlLoad();
  } catch (err) {
    wlAdifInfo.textContent = err.message;
  }
});
