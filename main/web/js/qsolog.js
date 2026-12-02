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

async function qsoLogLoad() {
  clearTimeout(qsoLogRetry);
  qsoLogRetry = null;
  // Read while the panel is open, and once for the worked-today marks even when it is closed
  if (!qsoLogSec.open && qsoWorkedLoaded) return;
  try {
    // The newest 200 QSOs (the board's maximum) cover a day of FT8; the panel shows the last 100 of them
    const res = await fetch('/log.json?last=200', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (res.status === 503) {
      // Transmitting: the board does not read flash now. Try again after the frame, not during the next one
      qsoLogRetry = setTimeout(qsoLogLoad, qsoLogSec.open ? 3000 : 15000);
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    qsoWorkedFromRecords(d.records);
    if (qsoLogSec.open) qsoLogRender({ count: d.count, records: (d.records || []).slice(-QSO_LOG_SHOWN) });
  } catch (e) {
    if (qsoLogSec.open) qsoLogCount.textContent = '· log unavailable';
  }
}

qsoLogSec.addEventListener('toggle', () => { if (qsoLogSec.open) qsoLogLoad(); });
// Not with the page's first requests (each TLS handshake takes the board's internal RAM)
setTimeout(qsoLogLoad, 9000);
