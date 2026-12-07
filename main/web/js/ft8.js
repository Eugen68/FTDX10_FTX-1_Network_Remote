// SPDX-License-Identifier: GPL-3.0-only
// ============================================================================
// FT8 Full-Stack Real-Time Browser-Side Decoder Module
// JavaScript implementation written for this project, with the specifications and
// implementations of the open-source projects below as reference.
//
// Protocol constants and data tables are derived from the following
// open-source projects — gratitude to their authors:
//
//   ft8_lib  by Karlis Goba (YL3JG)
//     https://github.com/kgoba/ft8_lib  (MIT License)
//     Source of: LDPC(174,91) parity-check matrices (NM / MN), CRC-14
//     polynomial (0x2757), 8-FSK Gray code mapping, and 77-bit message
//     unpacking tables.
//
//   WSJT-X  by Joe Taylor (K1JT), Steve Franke (K9AN), Bill Somerville (G4WJS)
//     et al.  https://wsjt.sourceforge.io/  (GNU GPL v3)
//     Source of: FT8 protocol specification — Costas array [3,1,4,0,6,5,2],
//     77-bit message format, LDPC(174,91) code parameters, and
//     15-second transmission timing.
//
// To the best of the author's knowledge no source code from either project
// was copied verbatim; the signal-processing logic (STFT, sync search, LLR
// extraction, BP decoder) was written for this project.  The protocol
// constants above are re-used because interoperability requires exact
// agreement with the specification.  See the NOTICE file.
// ============================================================================
//
// Algorithms implemented:
// - STFT / Costas Pattern 2D Sync (Time Offset DT & Frequency Fine Search)
// - 8-FSK Gray Demodulation & Soft Log-Likelihood Ratio (LLR) Extraction
// - LDPC(174, 91) Belief Propagation Decoder (Sum-Product / Parity Checks)
// - CRC-14 Validation & Standard 77-bit Message Unpacking (Std/Free/Telemetry)
// ============================================================================

const FT8_SAMPLE_RATE = 6400; // 6400 Hz downsampled audio (1024-point FFT = exactly 6.25 Hz/bin)
const FT8_PERIOD_SEC = 15;
const FT8_SLOT_SAMPLES = FT8_SAMPLE_RATE * FT8_PERIOD_SEC; // 96,000 samples @ 6.4kHz

// DT correction: the audio's delay on its way here, subtracted from the DT shown (not from decoding)
const ft8DtCorrInput = document.getElementById('ft8DtCorr');
function ft8DtCorrection() {
  const v = parseFloat(ft8DtCorrInput.value);
  return isFinite(v) ? Math.max(-1, Math.min(2, v)) : 0;
}

// Median raw DT of recent decodes: a robust estimate of the audio delay, offered for DT corr.
// One station with a wrong clock moves a mean, not the median.
const FT8_DT_SLOTS = 4, FT8_DT_MIN_STATIONS = 5;
const ft8DtMedianEl = document.getElementById('ft8DtMedian');
const ft8DtApplyBtn = document.getElementById('ft8DtApply');
let ft8RawDts = [];   // { utc, dt }
let ft8DtMedianValue = null;
function ft8NoteRawDt(utc, dt) {
  if (!isFinite(dt)) return;
  ft8RawDts.push({ utc, dt });
  const slots = [...new Set(ft8RawDts.map(e => e.utc))].slice(-FT8_DT_SLOTS);   // arrival order: safe at midnight
  ft8RawDts = ft8RawDts.filter(e => slots.includes(e.utc));
  const dts = ft8RawDts.map(e => e.dt).sort((a, b) => a - b);
  const n = dts.length, mid = n >> 1;
  ft8DtMedianValue = n >= FT8_DT_MIN_STATIONS ? (n % 2 ? dts[mid] : (dts[mid - 1] + dts[mid]) / 2) : null;
  ft8DtMedianEl.textContent = ft8DtMedianValue === null ? 'med —'
    : `med ${ft8DtMedianValue >= 0 ? '+' : ''}${ft8DtMedianValue.toFixed(2)} (${n})`;
  ft8DtApplyBtn.disabled = ft8DtMedianValue === null;
}
ft8DtApplyBtn.addEventListener('click', () => {
  if (ft8DtMedianValue === null) return;
  const v = Math.max(-1, Math.min(2, Math.round(ft8DtMedianValue * 10) / 10));
  ft8DtCorrInput.value = v.toFixed(1);
  ft8DtCorrInput.dispatchEvent(new Event('input'));   // saved like a typed value
});

let decReady = false;   // the decoder selector below (after the CW decoder) is set up

// One independent decoder state per receiver channel (left = MAIN, right = SUB)
const ft8Chans = ['Main', 'Sub'].map((name, idx) => {
  const f = {
    name, idx,
    enabled: false,
    ring: new Float32Array(FT8_SLOT_SAMPLES),
    ringIdx: 0,
    decodedInPeriod: false,
    resampleAcc: 0,
    resampleSum: 0,
    resampleCount: 0,
    clearBtn: document.getElementById('ft8ClearBtn' + name),
    syncBadge: document.getElementById('ft8SyncBadge' + name),
    progressFill: document.getElementById('ft8ProgressFill' + name),
    msgBody: document.getElementById('ft8MsgBody' + name),
    emptyRow: document.getElementById('ft8EmptyRow' + name)
  };
  f.clearBtn.addEventListener('click', () => {
    f.msgBody.innerHTML = '';
    f.msgBody.appendChild(f.emptyRow);
  });
  return f;
});

function setFt8Decoder(f, enabled) {
  f.enabled = enabled;
  if (decReady) decFt8Changed(f.idx);
}

// Low-pass filtered decimation audio feeder (any input rate -> 6400Hz)
function ft8FeedAudio(f, samples, inRate) {
  if (!f.enabled || !samples || samples.length === 0) return;
  const ratio = inRate / FT8_SAMPLE_RATE;
  for (let i = 0; i < samples.length; i++) {
    f.resampleSum += samples[i];
    f.resampleCount++;
    f.resampleAcc += 1.0;
    if (f.resampleAcc >= ratio) {
      f.resampleAcc -= ratio;
      const val = f.resampleSum / f.resampleCount;
      f.resampleSum = 0;
      f.resampleCount = 0;
      f.ring[f.ringIdx] = val;
      f.ringIdx = (f.ringIdx + 1) % FT8_SLOT_SAMPLES;
    }
  }
}

// FT8 Sync & Period Tracking (15s UTC Interval). Paced by pageInterval (audio.js), which keeps running with the
// page in the background: the quick pass has to start within about a second of its time.
pageInterval(() => {
  const now = new Date();
  const sec = now.getUTCSeconds() + now.getUTCMilliseconds() / 1000;
  const periodSec = sec % FT8_PERIOD_SEC;

  ft8Chans.forEach((f) => {
    f.progressFill.style.width = ((periodSec / FT8_PERIOD_SEC) * 100).toFixed(1) + '%';
    f.syncBadge.textContent = 'SYNC: ' + Math.floor(periodSec).toString().padStart(2, '0') + 's';

    // Trigger decode at 14.0s of the 15s window. A transmission starts 0.5s into the slot and
    // lasts 12.64s (ends at 13.14s for DT=0), so decoding earlier would cut off late signals.
    if (f.enabled && periodSec >= 14.0 && !f.decodedInPeriod) {
      f.decodedInPeriod = true;
      runFt8Decode(f, now, periodSec);
    } else if (periodSec < 2.0) {
      f.decodedInPeriod = f.quickFound = false;
      f.quickRuns = 0;
      f.quickRetryAt = 0;
    }
    // Quick pass of an automatic QSO, in the other station's slots: see ft8QuickPass(). A second, wider one
    // follows when the first found no reply to us and there is still time (ft8QuickRetry).
    const attempt = f.quickRuns || 0;
    const quick = f.enabled && !f.decodedInPeriod && !f.quickFound && attempt < 2 &&
      (attempt === 0 || (f.quickRetryAt && periodSec >= f.quickRetryAt)) ? ft8QuickPass(now, periodSec, attempt) : null;
    if (quick) {
      f.quickRuns = attempt + 1;
      f.quickRetryAt = 0;
      runFt8Decode(f, now, periodSec, quick);
    }
  });
}, 100);

// Hand the slot audio to the decoder worker (see <script id="ft8-worker-src"> at the end of the page).
let ft8Worker = null;
let ft8Engine = 'built-in';
function ft8ShowEngine() {
  ft8Chans.forEach((f) => { f.syncBadge.title = 'FT8 decoder: ' + ft8Engine; });
}

// A priori information for the WSJT-X decoder, as WSJT-X gives it: our call, the QSO partner and which
// message we send (progress 0 CQ / none, 1 call with grid, 2 report, 3 R+report, 4 RRR / RR73, 5 73).
function ft8ApContext() {
  const my = ft8Tx.Call.value.trim().toUpperCase();
  if (!FT8_CALL_RE.test(my)) return null;
  const q = ft8Qso && !ft8Qso.done ? ft8Qso : null;
  const extra = (ft8Armed || ft8Pending) && !ft8ArmedMessage.startsWith('CQ ') ? ft8ArmedMessage.split(' ')[2] || '' : '';
  const progress = !extra ? 0 : extra === '73' ? 5 : extra === 'RR73' || extra === 'RRR' ? 4
    : /^R[+-]\d+$/.test(extra) ? 3 : /^[+-]\d+$/.test(extra) ? 2 : 1;
  const tx = ft8Tx.Hz.valueAsNumber || 1500;
  return { my, dx: q ? q.call : '', progress, rxHz: q && q.dxHz ? q.dxHz : tx, txHz: tx };
}

function ft8GetWorker() {
  if (ft8Worker) return ft8Worker;
  const src = document.getElementById('ft8-worker-src').textContent;
  ft8Worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  // The WSJT-X decoder (ft8-rs, WebAssembly) from the board; until it has loaded, or without it, the
  // built-in decoder runs.
  fetch('/ft8.wasm', { cache: 'no-cache' }).then((r) => r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status)))
    .then((buf) => ft8Worker.postMessage({ wasm: buf }, [buf]))
    .catch(() => { ft8Engine = 'built-in (ft8.wasm not loaded)'; ft8ShowEngine(); });
  ft8Worker.onmessage = (e) => {
    const r = e.data;
    if (r.engine) {
      ft8Engine = r.engine + (r.error ? ` (${r.error})` : '');
      ft8ShowEngine();
      return;
    }
    const f = ft8Chans[r.idx];
    if (r.quick) {
      // Quick pass: only the replies to us drive the automatic QSO; the full decode fills the list later.
      // Its timing goes in the tooltip of the Auto line, to check it against the board's deadline (14.5 s FTX-1,
      // 14.7 s FTDX10).
      ft8QuickLast = `quick pass ready at ${((Date.now() / 1000) % FT8_PERIOD_SEC).toFixed(2)} s into the slot, ` +
        `${r.ms} ms, ${r.results.length} decodes`;
      ft8Tx.Next.title = ft8QuickLast;
      const me = ft8Tx.Call.value.trim().toUpperCase();
      let found = false;
      for (const m of r.results) {
        if (!me || m.msg.split(' ')[0] !== me) continue;
        found = true;
        const q = ft8LogDecoded(m.msg, m.snr, r.utc);
        if (q) { q.dxHz = m.freq; q.dxDt = m.dt; }
        ft8AutoSequence(q, m.msg);
      }
      if (f) ft8QuickRetry(f, found, (Date.now() / 1000) % FT8_PERIOD_SEC);
      return;
    }
    for (const m of r.results) addFt8Message(f, r.utc, m.snr, m.dt, m.freq, m.msg, r.dialHz);
  };
  ft8Worker.onerror = (e) => { console.error('FT8 worker error:', e.message); };
  return ft8Worker;
}

// The quick pass of an automatic QSO (as WSJT-X decodes its QSO partner first). The full decode runs at
// 14.0 s and takes 1-2 s, so a reply was only known about a second into our own slot and our next message
// went out 30 s later. In the other station's slots, as soon as its last data symbol (72, ends 12.02 s +
// its DT) has arrived, a short decode of its frequency (+/- 80 Hz; the whole band, fewer candidates, while
// our CQ waits for a caller) finds the reply in time for the board to prepare our next frame.
const FT8_QUICK_DATA_END = 0.5 + 72 * 0.16;
// Where and when each station was last heard (audio Hz, raw DT): the quick pass listens there for a reply.
const ft8LastHeard = new Map();
let ft8QuickLast = '';
function ft8NoteHeard(call, hz, rawDt) {
  if (!call || call.startsWith('<')) return;
  ft8LastHeard.delete(call);
  ft8LastHeard.set(call, { hz, dt: rawDt });
  if (ft8LastHeard.size > 400) ft8LastHeard.delete(ft8LastHeard.keys().next().value);
}

// After a quick pass: none found a reply to us, so try once more a little later (more of the partner's audio has
// arrived: the stream delays it by up to a second or so), wider. Not after 13.8 s: the full decode starts at
// 14.0 s, and the board keys the next frame at about 14.5-14.7 s.
const FT8_QUICK_RETRY_S = 0.4, FT8_QUICK_LAST_S = 13.8;
function ft8QuickRetry(f, found, periodSec) {
  if (found) { f.quickFound = true; return; }
  if (f.quickRuns !== 1 || periodSec < 2.0 || periodSec >= FT8_QUICK_LAST_S) return;
  f.quickRetryAt = Math.min(periodSec + FT8_QUICK_RETRY_S, FT8_QUICK_LAST_S);
}

function ft8QuickPass(now, periodSec, attempt = 0) {
  if (!ft8Auto || !txAuthenticated || !ft8Tx.Auto.checked) return null;
  const odd = Math.floor(now.getTime() / (FT8_PERIOD_SEC * 1000)) % 2 === 1;
  if (odd === (ft8Tx.Slot.value === 'odd')) return null;          // our own slot: nothing to hear
  const q = ft8Qso && !ft8Qso.done ? ft8Qso : null;
  const heard = q ? ft8LastHeard.get(q.call) : null;
  const hz = q && q.dxHz ? q.dxHz : heard ? heard.hz : 0;
  const dt = q && Number.isFinite(q.dxDt) ? q.dxDt : heard ? heard.dt : (ft8DtMedianValue ?? 0.5);
  const at = Math.min(13.9, Math.max(12.3, FT8_QUICK_DATA_END + Math.max(0, dt) + 0.15));
  if ((attempt === 0 && periodSec < at) || periodSec >= 14.0) return null;
  // Its frequency (+/- 150 Hz) when known: tens of ms. The whole band (our CQ waiting for any caller) at
  // depth 2, the faster one, so the reply is still known before the board prepares our next frame.
  // The second try looks wider and at more candidates.
  if (attempt > 0) return hz ? { fMin: hz - 300, fMax: hz + 300, maxCand: 24 } : { maxCand: 60, depth: 2 };
  return hz ? { fMin: hz - 150, fMax: hz + 150, maxCand: 12 } : { maxCand: 40, depth: 2 };
}

function runFt8Decode(f, utcDate, periodSec, quick = null) {
  // Snapshot 15.0 seconds of contiguous audio aligned precisely to second 0.0 of this cycle
  const samplesSinceSlotStart = Math.round(periodSec * FT8_SAMPLE_RATE);
  const slotStartIdx = (f.ringIdx - samplesSinceSlotStart + FT8_SLOT_SAMPLES) % FT8_SLOT_SAMPLES;

  // Only audio received so far is valid; the rest of the ring still holds the previous slot's
  // tail, which would put stale tones on top of the last symbols, so leave it at zero.
  const audio = new Float32Array(FT8_SLOT_SAMPLES);
  const validSamples = Math.min(FT8_SLOT_SAMPLES, samplesSinceSlotStart);
  for (let i = 0; i < validSamples; i++) {
    audio[i] = f.ring[(slotStartIdx + i) % FT8_SLOT_SAMPLES];
  }

  const slotStartMs = Math.floor(utcDate.getTime() / (FT8_PERIOD_SEC * 1000)) * (FT8_PERIOD_SEC * 1000);
  const utc = new Date(slotStartMs).toISOString().substr(11, 8);
  ft8GetWorker().postMessage({ idx: f.idx, utc, dialHz: rxFreq(f.idx), audio, quick: !!quick, opts: quick || {},
                               slotMs: slotStartMs, ap: ft8ApContext() }, [audio.buffer]);
}

// The station that sent a decoded message: the caller of a CQ ("CQ [DX|NA|123] CALL [GRID]"), otherwise the
// second word ("TO FROM ..."). Hashed calls ("<...>") and free text give none.
function ft8SenderCall(msg) {
  const w = msg.split(' ');
  const isCall = (t) => /^[A-Z0-9/]{3,}$/.test(t || '') && /[0-9]/.test(t) && /[A-Z]/.test(t);
  if (w[0] === 'CQ') return isCall(w[1]) ? w[1] : isCall(w[2]) ? w[2] : '';
  return w.length >= 2 ? w[1] : '';
}

// Country column: the DXCC entity from cty.dat (the same verified file CW and RTTY use, fetched once and
// cached). Rows decoded before it has loaded are filled in when it arrives.
function ft8CountryOf(call) {
  if (!call || !/^[A-Z0-9/]{3,}$/.test(call) || !/[0-9]/.test(call)) return null;
  return hamCallData && hamCallData.cty ? hamCallData.cty.lookup(call) : null;
}
function ft8ShowCountry(td, call) {
  td.dataset.call = call || '';
  const e = ft8CountryOf(call);
  td.textContent = e ? e.name : '';
  td.title = e ? `${e.name} · ${e.continent} · CQ ${e.cqZone} · ITU ${e.ituZone}` : '';
  if (!e && call && !hamCallData && hamCallLoadState === 'idle') {
    hamCallEnsureData()?.then(() => document.querySelectorAll('.ft8-country').forEach((c) => {
      if (!c.textContent) ft8ShowCountry(c, c.dataset.call);
    }));
  }
}

// The list, newest on top, in blocks per 15 s slot as WSJT-X shows them: each block starts with a separator
// row carrying the slot's UTC, and the decodes (and our transmission) of that slot go under it.
const FT8_LIST_ROWS = 120;
// Seconds of "HH:MM:SS"; later() also works across midnight (slots on the list are minutes apart, not hours)
const ft8UtcSec = (utc) => { const [h, m, sec] = utc.split(':').map(Number); return h * 3600 + m * 60 + sec; };
const ft8Later = (a, b) => { const d = ft8UtcSec(a) - ft8UtcSec(b); return d > 43200 ? false : d < -43200 ? true : d > 0; };
function ft8InsertRow(f, tr, utc) {
  // The slot's separator: already on the list (our transmission comes before the decode of the slot
  // before it finishes), or a new one placed by time, newest on top
  const seps = [...f.msgBody.querySelectorAll('tr.ft8-slot-sep')];
  let head = seps.find((h) => h.dataset.utc === utc);
  if (!head) {
    head = document.createElement('tr');
    head.className = 'ft8-slot-sep';
    head.dataset.utc = utc;
    const td = document.createElement('td');
    td.colSpan = f.msgBody.closest('table').tHead.rows[0].cells.length;
    td.textContent = utc;
    head.appendChild(td);
    const older = seps.find((h) => ft8Later(utc, h.dataset.utc));
    f.msgBody.insertBefore(head, older || null);
  }
  f.msgBody.insertBefore(tr, head.nextSibling);
  while (f.msgBody.children.length > FT8_LIST_ROWS) f.msgBody.removeChild(f.msgBody.lastChild);
  // A separator left alone at the bottom (its decodes trimmed) goes too
  while (f.msgBody.lastChild && f.msgBody.lastChild.classList?.contains('ft8-slot-sep')) {
    f.msgBody.removeChild(f.msgBody.lastChild);
  }
}

// One of our own transmissions, as a red row on top of the decode list of the receiver we transmit on
// (SUB on the FTX-1 in split, MAIN otherwise): slot UTC, "TX" for dB, the audio Hz and the message.
function ft8ShowOwnTx(message, hz) {
  const f = ft8Chans[catTxVfo === 'sub' && !document.body.classList.contains('single-rx') ? 1 : 0];
  if (!f || !message) return;
  if (f.emptyRow.parentNode) f.emptyRow.parentNode.removeChild(f.emptyRow);
  const slotMs = Math.floor(Date.now() / (FT8_PERIOD_SEC * 1000)) * FT8_PERIOD_SEC * 1000;
  const dial = catTxVfo === 'sub' ? curFreqSub : curFreqMain;
  const tr = document.createElement('tr');
  tr.className = 'ft8-own-tx';
  tr.title = 'Your transmission';
  const cells = [new Date(slotMs).toISOString().substr(11, 8), 'TX', '', dial > 0 ? (dial / 1e6).toFixed(3) : '--',
                 String(hz), message];
  const columns = f.msgBody.closest('table').tHead.rows[0].cells.length;
  while (cells.length < columns) cells.push('');
  for (const text of cells) {
    const td = document.createElement('td');
    td.textContent = text;
    tr.appendChild(td);
  }
  ft8InsertRow(f, tr, new Date(slotMs).toISOString().substr(11, 8));
}

// FT8 messages come off the air, so they are untrusted: escape everything that is put into markup
function escapeHtml(v) {
  return String(v).replace(/[&<>"'`]/g, (c) => '&#' + c.charCodeAt(0) + ';');
}

function addFt8Message(f, utc, db, dt, freq, msg, dialHz) {
  if (f.emptyRow.parentNode) {
    f.emptyRow.parentNode.removeChild(f.emptyRow);
  }

  const tr = document.createElement('tr');
  let msgClass = '';
  if (msg.startsWith('CQ')) msgClass = 'ft8-msg-cq';
  else if (msg.includes(' 73') || msg.includes(' RR73')) msgClass = 'ft8-msg-73';
  else if (msg.includes(' +') || msg.includes(' -') || msg.includes(' R+')) msgClass = 'ft8-msg-report';
  // A station calling us (the message starts with our call): its own colour, as WSJT-X marks them
  const myCall = ft8Tx.Call.value.trim().toUpperCase();
  const toMe = !!myCall && msg.split(' ')[0] === myCall;
  if (toMe) tr.className = 'ft8-to-me';

  const dial = dialHz > 0 ? dialHz : 0;
  const dialStr = dial > 0 ? (dial / 1e6).toFixed(3) : '--';
  const rfTitle = dial > 0 ? `RF: ${((dial + freq) / 1e6).toFixed(6)} MHz (${(dial / 1e6).toFixed(3)} MHz + ${freq} Hz)` : `Audio: ${freq} Hz`;

  ft8NoteRawDt(utc, dt);
  const rawDt = dt;
  ft8NoteHeard(ft8SenderCall(msg), freq, rawDt);
  dt = dt - ft8DtCorrection();
  tr.innerHTML = `
    <td>${escapeHtml(utc)}</td>
    <td>${db >= 0 ? '+' : ''}${escapeHtml(db)}</td>
    <td>${dt >= 0 ? '+' : ''}${escapeHtml(dt.toFixed(1))}</td>
    <td style="color:#38bdf8; font-weight:600;" title="${escapeHtml(rfTitle)}">${escapeHtml(dialStr)}</td>
    <td title="${escapeHtml(rfTitle)}">${escapeHtml(freq)}</td>
    <td class="${msgClass}">${escapeHtml(msg)}</td>
    <td class="ft8-country"></td>
  `;
  ft8ShowCountry(tr.lastElementChild, ft8SenderCall(msg));
  // Worked today on this band (a logged QSO): greyed and struck out (qsolog.js)
  tr.dataset.ft8Call = ft8SenderCall(msg);
  tr.dataset.ft8Band = ft8BandOf(dial);
  if (qsoWorkedToday(tr.dataset.ft8Call, tr.dataset.ft8Band)) tr.classList.add('ft8-worked');

  const cq = /^CQ(?: [A-Z]{1,4}| [0-9]{3})? ([A-Z0-9/]+)(?: [A-R]{2}[0-9]{2})?$/.exec(msg);
  if (cq && /[0-9]/.test(cq[1])) {
    const answer = document.createElement('button');
    answer.type = 'button';
    answer.className = 'ft8-btn';
    answer.textContent = msg;
    answer.title = 'Fill an FT8 reply';
    answer.addEventListener('click', () => {
      if (!txAuthenticated || ft8Armed || ft8Pending) return;
      const call = ft8Tx.Call.value.trim().toUpperCase();
      const grid = ft8Tx.Grid.value.trim().toUpperCase().slice(0, 4);   // FT8 sends 4 characters of a 6-character grid
      if (!/^[A-Z0-9/]{3,11}$/.test(call) || !/[0-9]/.test(call) || !/^[A-R]{2}[0-9]{2}$/.test(grid)) {
        ft8Tx.Info.textContent = 'Enter your callsign and grid';
        return;
      }
      ft8Tx.Message.value = `${cq[1]} ${call} ${grid}`;
      if (!ft8Tx.Auto.checked) ft8Tx.Message.focus();
      const cqGrid = msg.split(' ').pop();
      ft8Qso = null;
      const q = ft8QsoWith(cq[1]);
      q.grid = FT8_GRID_RE.test(cqGrid) ? cqGrid : '';
      q.dxHz = freq;
      q.dxDt = rawDt;
      q.dxOdd = ft8SlotIsOdd(utc);
      ft8Tx.Slot.value = q.dxOdd ? 'even' : 'odd';
      showFt8Qso();
      if (ft8Tx.Auto.checked) {
        // As a double click in WSJT-X: answer at once and run the QSO automatically
        ft8Auto = true;
        ft8AutoNext = '';
        ft8NoReply = 0;
        showFt8Next(ft8Tx.Message.value);
        ft8ArmMessage(ft8Tx.Message.value.trim().toUpperCase());
      } else {
        showFt8Next(ft8Tx.Message.value);
      }
    });
    tr.children[5].replaceChildren(answer);   // the Message cell (Country follows it)
  }
  ft8InsertRow(f, tr, utc);

  ft8PublishSpot(f, msg, db, dial);
  const q = ft8LogDecoded(msg, db, utc);
  if (q) { q.dxHz = freq; q.dxDt = rawDt; }   // where and when to listen for its next frame (quick pass)
  ft8AutoSequence(q, msg);
}

// Serve shared choices from the board. Send only edited fields so two clients
// cannot overwrite each other's unrelated choices with old page state.
const uiPrefsFields = Object.create(null);
const uiPrefsFeedback = document.getElementById('uiPrefsFeedback');
const resetUiPrefs = document.getElementById('resetUiPrefs');
const wfSourceLegacy = 'ftx1.wfSource';
const intRange = (min, max) => value => Number.isInteger(value) && value >= min && value <= max;
const oneOf = choices => value => choices.includes(value);

function bindUiPref(name, element, valid, {event = 'change', read = () => element.value,
                     apply = value => { element.value = value; }} = {}) {
  uiPrefsFields[name] = {valid, apply};
  element.addEventListener(event, () => queueUiPref(name, read()));
}

for (const [side, idx] of [['Main', 0], ['Sub', 1]]) {
  // The step is no longer saved (the mode's default after every mode change): an older page's value is accepted, unused
  for (const group of Object.keys(STEP_DEFAULT)) {
    uiPrefsFields['step' + side + group] = { valid: oneOf(PREF_STEP_VALUES), apply: () => {} };
  }
  uiPrefsFields['span' + side] = {
    valid: oneOf([1000, 3500, 6000]), apply: value => scopes[idx].setSpan(value)
  };
  // WF BASE starts at 0 on every load: a value an older page saved on the board is accepted and not applied
  uiPrefsFields['wfBase' + side] = { valid: intRange(0, 200), apply: () => {} };
  uiPrefsFields['decoder' + side] = {
    valid: value => typeof value === 'boolean',
    apply: value => setFt8Decoder(ft8Chans[idx], value && (!idx ||
      (!!rigProfileKey && !document.body.classList.contains('single-rx'))))
  };
}

function numericPref(name, input, min, max, event = 'change', update = false) {
  bindUiPref(name, input, intRange(min, max), {
    event,
    read: () => input.valueAsNumber,
    apply: value => {
      input.value = value;
      if (update) input.dispatchEvent(new Event('input'));
    }
  });
}

bindUiPref('txTone', txTone, oneOf(['off', 'single', 'dual', 'voice']), {
  apply: value => { txTone.value = value; updateTxControls(); }
});
numericPref('txLevel', txLevel, -60, -6, 'input');
numericPref('micGain', micGain, -60, 0, 'input', true);
numericPref('ft8Hz', ft8Tx.Hz, 200, 3000, 'input');
numericPref('ft8Level', ft8Tx.Level, -60, -6, 'input', true);
bindUiPref('ft8Slot', ft8Tx.Slot, oneOf(['even', 'odd']));
bindUiPref('ft8Call', ft8Tx.Call, value => typeof value === 'string' && /^[A-Z0-9/]{0,11}$/.test(value), {
  event: 'input', read: () => ft8Tx.Call.value.trim().toUpperCase()
});
bindUiPref('ft8Grid', ft8Tx.Grid, value => typeof value === 'string' && /^(?:[A-R]{2}[0-9]{2}(?:[A-X]{2})?)?$/.test(value), {
  event: 'input', read: () => ft8Tx.Grid.value.trim().toUpperCase()
});
// Settings → Station: QTH and Name, free text (the board refuses quotes, backslashes and a leading space)
const stationQth = document.getElementById('stationQth');
const stationName = document.getElementById('stationName');
const stationText = value => typeof value === 'string' && value.length <= 19 && /^(?! )[ -~]*$/.test(value) &&
  !/["\\]/.test(value);
for (const [name, input] of [['qth', stationQth], ['name', stationName]]) {
  bindUiPref(name, input, stationText, { event: 'input', read: () => input.value.trim().toUpperCase(),
    apply: value => { input.value = value.toUpperCase(); } });
}
// Every Station field in capital letters as it is typed (the caret stays where it was)
for (const input of [ft8Tx.Call, ft8Tx.Grid, stationQth, stationName]) {
  input.addEventListener('input', () => {
    const up = input.value.toUpperCase();
    if (up === input.value) return;
    const { selectionStart: start, selectionEnd: end } = input;
    input.value = up;
    try { input.setSelectionRange(start, end); } catch (e) {}
  });
}
bindUiPref('dtCorrTenths', ft8DtCorrInput, intRange(-10, 20), {
  event: 'input', read: () => ft8DtCorrInput.validity.valid ? Math.round(ft8DtCorrInput.valueAsNumber * 10) : NaN,
  apply: value => { ft8DtCorrInput.value = (value / 10).toFixed(1); }
});
uiPrefsFields.wfSource = {
  valid: oneOf(['auto', 'audio', 'acc']),
  apply: value => { wfSourceSel.value = value; accManage(); }
};
uiPrefsFields.font = {valid: oneOf(FONT_CLASSES), apply: applyVfoFont};

function uiPrefsMessage(message) {
  uiPrefsFeedback.textContent = message;
  uiPrefsFeedback.hidden = !message;
}

function queueUiPref(name, value) {
  if (uiPrefsApplying || uiPrefsResetting || !uiPrefsFields[name]?.valid(value)) return;
  if (uiPrefValues[name] === value) return;
  uiPrefValues[name] = value;
  uiPrefPending[name] = value;
  scheduleUiPrefs();
}

function scheduleUiPrefs(delay = 1000) {
  clearTimeout(uiPrefsTimer);
  uiPrefsTimer = setTimeout(flushUiPrefs, delay);
}

async function postUiPrefs(body) {
  const res = await fetch('/prefs', { method: 'POST', headers: CAT_POST_HEADERS,
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
}

function flushUiPrefs() {
  if (uiPrefsResetting || uiPrefsWrite || !Object.keys(uiPrefPending).length) return;
  if (!uiPrefsReady || txNetworkQuiet || rebooting) {
    scheduleUiPrefs();
    return;
  }
  const patch = { ...uiPrefPending };
  Object.keys(patch).forEach(key => delete uiPrefPending[key]);
  let delay = 1000;
  uiPrefsWrite = postUiPrefs(patch).then(() => {
    if (Object.hasOwn(patch, 'wfSource')) {
      try { localStorage.removeItem(wfSourceLegacy); } catch (e) {}
    }
    if (!uiPrefsResetting) uiPrefsMessage('');
  }).catch((error) => {
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(uiPrefPending, key)) uiPrefPending[key] = value;
    }
    // 503: transmitting, the board writes after the frame (no message for that)
    delay = error?.status === 503 ? 3000 : 5000;
    if (!uiPrefsResetting && error?.status !== 503) uiPrefsMessage('UI settings not saved · retrying');
  }).finally(() => {
    uiPrefsWrite = null;
    if (!uiPrefsResetting && Object.keys(uiPrefPending).length) scheduleUiPrefs(delay);
  });
}

async function loadUiPrefs() {
  if (uiPrefsResetting) return;
  try {
    const saved = await pollDeviceJson('/prefs');
    if (!saved || uiPrefsResetting) {
      if (!uiPrefsResetting) setTimeout(loadUiPrefs, 1000);
      return;
    }
    uiPrefsApplying = true;
    try {
      for (const [key, value] of Object.entries(saved)) {
        const field = uiPrefsFields[key];
        if (!field?.valid(value) || Object.hasOwn(uiPrefPending, key)) continue;
        uiPrefValues[key] = value;
        field.apply(value);
      }
    } finally { uiPrefsApplying = false; }
    uiPrefsReady = true;
    if (uiPrefsFields.wfSource.valid(saved.wfSource)) {
      try { localStorage.removeItem(wfSourceLegacy); } catch (e) {}
    } else if (!Object.hasOwn(uiPrefPending, 'wfSource')) {
      let legacy;
      try { legacy = localStorage.getItem(wfSourceLegacy); } catch (e) {}
      if (uiPrefsFields.wfSource.valid(legacy)) {
        uiPrefsFields.wfSource.apply(legacy);
        queueUiPref('wfSource', legacy);
      }
    }
    if (Object.keys(uiPrefPending).length) scheduleUiPrefs();
    uiPrefsMessage('');
  } catch (e) {
    uiPrefsMessage('UI settings unavailable · retrying');
    setTimeout(loadUiPrefs, 5000);
  }
}

resetUiPrefs.addEventListener('click', async () => {
  if (uiPrefsResetting || rebooting) return;
  if (txNetworkQuiet) {
    uiPrefsMessage('Stop TX before resetting UI settings');
    return;
  }
  uiPrefsResetting = resetUiPrefs.disabled = true;
  clearTimeout(uiPrefsTimer);
  try {
    await uiPrefsWrite;
    if (txNetworkQuiet || rebooting) throw new Error('TX active');
    await postUiPrefs({reset: true});
    const keys = [...SPEAKER_VOL_KEYS, STREAM_RATE_KEY, 'ftx1.latency', 'ftx1.catLogPolls',
      wfSourceLegacy, 'wf_base_v1_Main', 'wf_base_v1_Sub', 'vfo_font_style_v1', 'ftx1.ft8DtCorr', STREAM_CODEC_KEY, MOBILE_KEY, MOBILE_PREV_KEY,
      ...[...document.querySelectorAll('details.rx-sec')].map((d) => RX_SEC_KEY + d.dataset.sec)];
    try { keys.forEach(key => localStorage.removeItem(key)); } catch (e) {}
    location.reload();
  } catch (e) {
    uiPrefsResetting = resetUiPrefs.disabled = false;
    uiPrefsMessage('Could not reset UI settings');
    if (!uiPrefsReady) loadUiPrefs();
    if (Object.keys(uiPrefPending).length) scheduleUiPrefs();
  }
});

loadUiPrefs();

// ---- Firmware build time (shown in the rig header) ----
pollDeviceJson('/status')
  .then((s) => {
    if (typeof s?.build === 'string' && /^[A-Za-z0-9 :]{1,32}$/.test(s.build)) {
      const ver = typeof s.version === 'string' && /^[A-Za-z0-9.-]{1,32}$/.test(s.version) ? ' · v' + s.version : '';
      document.getElementById('buildInfo').textContent = 'BUILD ' + s.build + ver;
    }
  })
  .catch(() => { /* build time is informational only */ });


// ---- World map window (/map): plots stations whose Maidenhead grid was received ----
const FT8_MAP_CHANNEL = 'ftx1-ft8-map';
const FT8_SPOT_GRID_RE = /^[A-R]{2}[0-9]{2}$/;
const FT8_SPOT_CALL_RE = /^[A-Z0-9]{1,3}[0-9][A-Z0-9]{0,3}[A-Z](\/[A-Z0-9]{1,4})?$/;
const ft8MapChannel = new BroadcastChannel(FT8_MAP_CHANNEL);
const ft8Spots = new Map(); // callsign -> latest spot, replayed to a map window opened later
let ft8MapWin = null;

function openFt8Map() {
  if (ft8MapWin && !ft8MapWin.closed) return;
  ft8MapWin = window.open('/map', 'ftx1_ft8_map', 'popup=yes,width=1100,height=680');
}

// The sender is the callsign directly before the grid ("CQ DX JA1XXX PM95", "JA1YYY JA1XXX R PM95").
// "RR73" also looks like a grid square, so it is excluded explicitly.
function ft8ParseSpot(msg) {
  const tok = msg.trim().split(/\s+/);
  if (tok.length < 3) return null;
  const grid = tok[tok.length - 1];
  if (grid === 'RR73' || !FT8_SPOT_GRID_RE.test(grid)) return null;
  let ci = tok.length - 2;
  if (tok[ci] === 'R' && ci > 0) ci--;
  const call = tok[ci];
  if (!FT8_SPOT_CALL_RE.test(call)) return null;
  return { call, grid };
}

// A directed message is "<to> <from> <payload>". A link (who is working whom) exists when both are real callsigns.
// "<JA1XXX>" (hashed call that was resolved) is accepted; "<...>" (unresolved) and CQ/QRZ/DE are not.
function ft8ParseLink(msg) {
  const tok = msg.trim().split(/\s+/);
  if (tok.length < 3) return null;
  const strip = (s) => s.replace(/^<(.+)>$/, '$1');
  const to = strip(tok[0]), from = strip(tok[1]);
  if (!FT8_SPOT_CALL_RE.test(to) || !FT8_SPOT_CALL_RE.test(from) || to === from) return null;
  return { a: from, b: to };
}

const ft8Links = new Map(); // "A|B" (sorted) -> latest link, replayed to a map window opened later

// Band name of a dial frequency, "" when it is outside the amateur bands the map knows (map.html colours by this)
const FT8_BANDS = [
  ['160m', 1800000, 2000000], ['80m', 3500000, 3805000], ['60m', 5351500, 5366500], ['40m', 7000000, 7200000],
  ['30m', 10100000, 10150000], ['20m', 14000000, 14350000], ['17m', 18068000, 18168000], ['15m', 21000000, 21450000],
  ['12m', 24890000, 24990000], ['10m', 28000000, 29700000], ['6m', 50000000, 54000000], ['2m', 144000000, 146000000],
  ['70cm', 430000000, 440000000]
];
function ft8BandOf(hz) {
  for (const b of FT8_BANDS) if (hz >= b[1] && hz <= b[2]) return b[0];
  return '';
}

function ft8PublishSpot(f, msg, snr, dialHz) {
  const now = Date.now();
  const p = ft8ParseSpot(msg);
  if (p) {
    const spot = { call: p.call, grid: p.grid, snr, ch: f.name, t: now, band: ft8BandOf(dialHz) };
    ft8Spots.set(spot.call, spot);
    if (ft8Spots.size > 500) ft8Spots.delete(ft8Spots.keys().next().value);
    ft8MapChannel.postMessage({ type: 'spot', spot });
  }
  const l = ft8ParseLink(msg);
  if (l) {
    const key = [l.a, l.b].sort().join('|');
    const link = { a: l.a, b: l.b, t: now };
    ft8Links.delete(key);   // re-insert so the oldest entry is always first
    ft8Links.set(key, link);
    if (ft8Links.size > 1000) ft8Links.delete(ft8Links.keys().next().value);
    ft8MapChannel.postMessage({ type: 'link', link });
  }
}

ft8MapChannel.onmessage = (e) => {
  if (e.data && e.data.type === 'hello') {
    ft8MapChannel.postMessage({ type: 'snapshot', spots: [...ft8Spots.values()], links: [...ft8Links.values()] });
  }
};

// The CW section below is set up (var, not const: resetChannelAudio may test it at any time)
var cwReady = false;

