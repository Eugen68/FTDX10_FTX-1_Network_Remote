// SPDX-License-Identifier: GPL-3.0-only
// ---- FT8 LOG panel: the newest QSOs of the board's log (GET /log.json, the end of ft8.adi), newest on top.
// It opens and closes like the receiver sections (remembered). Loaded when opened, after each Log QSO and a few
// seconds after the page loads; the board answers 503 while transmitting (reading flash would cut the audio),
// then it tries again.
const qsoLogSec = document.getElementById('qsoLogSec');
const qsoLogBody = document.getElementById('qsoLogBody');
const qsoLogCount = document.getElementById('qsoLogCount');
const QSO_LOG_SHOWN = 100;
let qsoLogRetry = null;

// ---- Worked today: calls with a logged (so completed) QSO on this UTC day, per band, from the board's log. The
// decode list greys and strikes out their messages on that band, as WSJT-X marks stations already worked.
const qsoWorked = new Set();   // "YYYYMMDD|band|CALL"
let qsoWorkedLoaded = false;
const qsoUtcDay = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

function qsoWorkedAdd(call, band, date) {
  if (call && band && date) qsoWorked.add(`${date}|${band.toLowerCase()}|${call.toUpperCase()}`);
}

function qsoWorkedToday(call, band) {
  return !!call && !!band && qsoWorked.has(`${qsoUtcDay()}|${band}|${call}`);
}

// Mark (or unmark) the decode rows: each keeps the sender's call and band
function qsoWorkedMarkRows() {
  document.querySelectorAll('tr[data-ft8-call]').forEach((tr) => {
    tr.classList.toggle('ft8-worked', qsoWorkedToday(tr.dataset.ft8Call, tr.dataset.ft8Band));
  });
}

function qsoWorkedFromRecords(records) {
  qsoWorked.clear();
  for (const r of records || []) {
    const f = adifFields(r.a);
    qsoWorkedAdd(f.CALL, f.BAND, f.QSO_DATE);
  }
  qsoWorkedLoaded = true;
  qsoWorkedMarkRows();
}

// A QSO the board has just stored (the POST /log body): marked at once, without reading the log back
function qsoWorkedLogged(body) {
  qsoWorkedAdd(body.call, ft8BandOf(body.freq), String(body.on || '').slice(0, 8));
  qsoWorkedMarkRows();
}

// The fields of one ADIF record: {CALL: 'EY7BP', ...}
function adifFields(record) {
  const out = {};
  const re = /<([A-Za-z_]+):(\d+)(?::[A-Za-z])?>/g;
  let m;
  while ((m = re.exec(record))) {
    const len = Number(m[2]);
    out[m[1].toUpperCase()] = record.substr(re.lastIndex, len);
    re.lastIndex += len;
  }
  return out;
}

function qsoLogRender(d) {
  qsoLogEditing = null;
  const rows = (d.records || []).slice().reverse();
  qsoLogCount.textContent = d.count ? `· ${d.count} QSO${d.count === 1 ? '' : 's'}` +
    (d.count > rows.length ? ` (last ${rows.length})` : '') : '';
  qsoLogBody.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    tr.className = 'ft8-placeholder';
    const td = document.createElement('td');
    td.colSpan = 9;
    td.textContent = 'No QSOs logged yet';
    tr.appendChild(td);
    qsoLogBody.appendChild(tr);
    return;
  }
  for (const r of rows) {
    const f = adifFields(r.a);
    const date = f.QSO_DATE || '', time = f.TIME_ON || '';
    const tr = document.createElement('tr');
    tr.dataset.offset = r.o;
    tr.dataset.crc = r.c;
    tr.qso = f;
    const cells = [
      ['date', date.length === 8 ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` : date],
      ['utc', time.length >= 4 ? `${time.slice(0, 2)}:${time.slice(2, 4)}` + (time.length >= 6 ? ':' + time.slice(4, 6) : '') : time],
      ['call', f.CALL || ''], ['grid', f.GRIDSQUARE || ''], ['country', ''], ['band', f.BAND || ''],
      ['freq', f.FREQ ? Number(f.FREQ).toFixed(4) : ''], ['sent', f.RST_SENT || ''], ['rcvd', f.RST_RCVD || ''],
    ];
    for (const [cls, text] of cells) {
      const td = document.createElement('td');
      td.className = 'qso-' + cls;
      td.textContent = text;
      tr.appendChild(td);
    }
    // On a phone the received report goes after the sent one, in the same cell
    const both = document.createElement('span');
    both.className = 'qso-phone';
    both.textContent = f.RST_RCVD ? ' / ' + f.RST_RCVD : '';
    tr.querySelector('.qso-sent').appendChild(both);
    const country = tr.querySelector('.qso-country');
    country.classList.add('ft8-country');   // filled in when cty.dat has loaded, as in the decode list
    ft8ShowCountry(country, f.CALL || '');
    qsoLogBody.appendChild(tr);
  }
}

// ---- Edit / delete (only after Authorize TX): a tap on a QSO opens a card under it with its call, locator and
// reports; Delete needs a second tap within 4 s. The board finds the record by its offset and checksum, so a
// log that changed meanwhile is refused (409) and reloaded. While the radio transmits the board answers 503
// (no flash writes then); the page tries again after the frame.
let qsoLogEditing = null;   // the open edit row

function qsoLogCloseEdit() {
  if (qsoLogEditing) qsoLogEditing.remove();
  qsoLogEditing = null;
}

// The POST /log JSON for a stored record with the edited fields
function qsoLogEditJson(f, edit) {
  const t = (s) => (s || '').padEnd(6, '0').slice(0, 6);
  const body = {
    call: edit.call, sent: edit.sent, rcvd: edit.rcvd, freq: Math.round(Number(f.FREQ) * 1e6),
    on: (f.QSO_DATE || '') + t(f.TIME_ON), off: (f.QSO_DATE_OFF || f.QSO_DATE || '') + t(f.TIME_OFF || f.TIME_ON),
    mycall: f.STATION_CALLSIGN || '',
  };
  if (edit.grid) body.grid = edit.grid;
  if (f.MY_GRIDSQUARE) body.mygrid = f.MY_GRIDSQUARE;
  return body;
}

async function qsoLogSend(tr, del, body, info) {
  const url = `/log/edit?o=${tr.dataset.offset}&c=${tr.dataset.crc}` + (del ? '&del=1' : '');
  try {
    let res;
    for (let attempt = 0; ; ++attempt) {
      res = await fetch(url, del ? {method: 'POST', headers: {'X-Requested-With': 'ftx1'}}
                                 : {method: 'POST', headers: CAT_POST_HEADERS, body: JSON.stringify(body)});
      if (res.status !== 503 || attempt >= 20) break;
      info.textContent = 'Waiting for the transmission to end…';
      await new Promise((done) => setTimeout(done, 3000));
    }
    if (!res.ok) {
      info.textContent = (await res.text()).trim() || 'HTTP ' + res.status;
      if (res.status === 409) setTimeout(qsoLogLoad, 1500);
      return;
    }
    qsoLogCloseEdit();
    qsoLogLoad();
  } catch (e) {
    info.textContent = 'No connection to the board';
  }
}

function qsoLogOpenEdit(tr) {
  const open = qsoLogEditing && qsoLogEditing.previousSibling === tr;
  qsoLogCloseEdit();
  if (open || !txAuthenticated) return;
  const f = tr.qso;
  const row = document.createElement('tr');
  row.className = 'qso-edit';
  const td = document.createElement('td');
  td.colSpan = 9;
  const field = (label, value, size, cls) => {
    const l = document.createElement('label');
    l.textContent = label + ' ';
    const input = document.createElement('input');
    input.value = value || '';
    input.size = size;
    input.className = cls;
    input.autocapitalize = 'characters';
    input.spellcheck = false;
    l.appendChild(input);
    td.appendChild(l);
    return input;
  };
  const call = field('Call', f.CALL, 10, 'qso-edit-call');
  const grid = field('Grid', f.GRIDSQUARE, 4, 'qso-edit-grid');
  const sent = field('Sent', f.RST_SENT, 3, 'qso-edit-sent');
  const rcvd = field('Rcvd', f.RST_RCVD, 3, 'qso-edit-rcvd');
  const button = (text, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.className = cls;
    td.appendChild(b);
    return b;
  };
  const save = button('Save', 'qso-edit-save');
  const del = button('Delete', 'qso-edit-del');
  const cancel = button('Cancel', 'qso-edit-cancel');
  const info = document.createElement('span');
  info.className = 'qso-edit-info';
  td.appendChild(info);
  row.appendChild(td);
  tr.after(row);
  qsoLogEditing = row;
  save.addEventListener('click', () => {
    const edit = {call: call.value.trim().toUpperCase(), grid: grid.value.trim().toUpperCase(),
                  sent: sent.value.trim(), rcvd: rcvd.value.trim()};
    if (!FT8_CALL_RE.test(edit.call)) { info.textContent = 'Check the call'; return; }
    if (edit.grid && !/^[A-R]{2}[0-9]{2}$/.test(edit.grid)) { info.textContent = 'Locator: 4 characters, e.g. KN34'; return; }
    if (!/^[+-]\d{1,2}$/.test(edit.sent) || !/^[+-]\d{1,2}$/.test(edit.rcvd)) {
      info.textContent = 'Reports like -10 or +05';
      return;
    }
    info.textContent = 'Saving…';
    qsoLogSend(tr, false, qsoLogEditJson(f, edit), info);
  });
  let armed = null;
  del.addEventListener('click', () => {
    if (!armed) {
      // First tap: ask for a second one
      del.textContent = 'Tap again to delete';
      del.classList.add('armed');
      armed = setTimeout(() => { armed = null; del.textContent = 'Delete'; del.classList.remove('armed'); }, 4000);
      return;
    }
    clearTimeout(armed);
    del.disabled = true;
    info.textContent = 'Deleting…';
    qsoLogSend(tr, true, null, info);
  });
  cancel.addEventListener('click', qsoLogCloseEdit);
  call.focus({preventScroll: true});
}

qsoLogBody.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-offset]');
  if (tr) qsoLogOpenEdit(tr);
});

async function qsoLogLoad() {
  clearTimeout(qsoLogRetry);
  qsoLogRetry = null;
  // Read while the panel is open, and once for the worked-today marks even when it is closed
  const shown = qsoLogSec.open && !qsoLogSec.hidden;
  if (!shown && qsoWorkedLoaded) return;
  try {
    // The newest 200 QSOs (the board's maximum) cover a day of FT8; the panel shows the last 100 of them
    const res = await fetch('/log.json?last=200', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (res.status === 503) {
      // Transmitting: the board does not read flash now. Try again after the frame, not during the next one
      qsoLogRetry = setTimeout(qsoLogLoad, shown ? 3000 : 15000);
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    qsoWorkedFromRecords(d.records);
    if (shown) qsoLogRender({ count: d.count, records: (d.records || []).slice(-QSO_LOG_SHOWN) });
  } catch (e) {
    if (shown) qsoLogCount.textContent = '· log unavailable';
  }
}

qsoLogSec.addEventListener('toggle', () => { if (qsoLogSec.open) qsoLogLoad(); });
// Not with the page's first requests (each TLS handshake takes the board's internal RAM)
setTimeout(qsoLogLoad, 9000);
