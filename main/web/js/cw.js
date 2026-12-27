// SPDX-License-Identifier: GPL-3.0-only
// ============================================================================
// CW decoder: the DeepCW neural decoder (see <script id="cw-worker-src"> at the end of the page).
// The page feeds it the receiver audio at 9600 Hz and shows the text it returns. Receive only.
// ============================================================================
const CW_SAMPLE_RATE = 9600;
const CW_PREFS_KEY = 'ftx1.cw';
const CW_MAX_TEXT = 6000;   // characters kept per panel
const CW_STREAMS = { gap: 'Pauses', stitch: 'Stitch', fast: 'Rapid', normal: 'Normal', precise: 'Precise' };
const cwSettings = { model: 'narrow', auto: true, pitch: 700, rig: true, stream: 'gap', repair: true, on: [false, false] };
try {
  const saved = JSON.parse(localStorage.getItem(CW_PREFS_KEY) || '{}');
  if (saved.model === 'narrow' || saved.model === 'wide') cwSettings.model = saved.model;
  if (typeof saved.auto === 'boolean') cwSettings.auto = saved.auto;
  if (saved.pitch >= 300 && saved.pitch <= 1200) cwSettings.pitch = Math.round(saved.pitch);
  if (typeof saved.rig === 'boolean') cwSettings.rig = saved.rig;
  if (typeof saved.repair === 'boolean') cwSettings.repair = saved.repair;
  if (Object.prototype.hasOwnProperty.call(CW_STREAMS, saved.stream)) cwSettings.stream = saved.stream;
  if (Array.isArray(saved.on)) cwSettings.on = [saved.on[0] === true, saved.on[1] === true];
} catch (e) {}

const cwModelSel = document.getElementById('cwModel');
const cwStreamSel = document.getElementById('cwStream');
const cwAutoBtn = document.getElementById('cwAutoBtn');
const cwPitchInput = document.getElementById('cwPitch');
const cwRigBtn = document.getElementById('cwRigBtn');
const cwFixBtn = document.getElementById('cwFixBtn');
const cwStatusEl = document.getElementById('cwStatus');
const cwChans = ['Main', 'Sub'].map((name, idx) => {
  const box = document.getElementById('cwText' + name);
  return {
    name, idx, box,
    doneEl: box.querySelector('.cw-done'),
    raw: '',   // the confirmed text as decoded; the panel shows it repaired (FIX, cwrepair.js)
    pendingEl: box.querySelector('.cw-pending'),
    toneEl: document.getElementById('cwTone' + name),
    clearBtn: document.getElementById('cwClearBtn' + name),
    rate: 0, lp: null, t: 0, prev: 0,
    infoEl: box.insertBefore(Object.assign(document.createElement('div'), { className: 'cw-info', hidden: true }), box.firstChild),
    lastAudio: 0,   // performance.now() of the last audio fed to the decoder
    hz: null,       // tone being decoded, from the last result
    fixedHz: null,  // tone chosen by a click on this receiver's scope (see cwPickTone)
    rxFreq: 0,      // receiver frequency and mode last kept by cwTrackRx (0 / '' = none yet)
    rxMode: '',
    qsyBreak: false // a QSY was sent to the worker: the sender score restarts at its line break
  };
});
// What the decoder is doing, shown inside the panels (the status word in the header is easy to miss)
const cwState = { kind: 'off', progress: 0, error: '' };

let cwWorker = null;
function cwGetWorker() {
  if (cwWorker) return cwWorker;
  const src = document.getElementById('cw-worker-src').textContent;
  cwWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  cwWorker.onmessage = (e) => cwOnMessage(e.data);
  cwWorker.onerror = (e) => { console.error('CW worker error:', e.message); cwStatusEl.textContent = 'ERROR'; };
  return cwWorker;
}

function cwOnMessage(m) {
  if (m.type === 'status') {
    if (m.model !== cwSettings.model) return;
    Object.assign(cwState, { kind: m.state, progress: m.progress || 0, error: m.error || '' });
    if (m.state === 'loading') cwStatusEl.textContent = 'LOADING ' + Math.round(m.progress * 100) + '%';
    else if (m.state === 'ready') cwStatusEl.textContent = 'READY';
    else { cwStatusEl.textContent = 'ERROR'; cwStatusEl.title = m.error; console.warn('CW decoder:', m.error); }
    cwShowInfo();
  } else if (m.type === 'text') {
    const c = cwChans[m.ch];
    if (!c || !cwSettings.on[c.idx]) return;
    const nearBottom = c.box.scrollHeight - c.box.scrollTop - c.box.clientHeight < 24;
    let done = c.raw;
    if (m.brk && done && !done.endsWith('\n')) done = done.trimEnd() + '\n';
    // After a QSY the worker first confirms the old station's last characters, then breaks the line: the
    // sender score starts at that break, so they do not count for the new station
    if (m.brk && c.qsyBreak) { c.qsyBreak = false; decResetCall(c.idx, done); }
    // join: Stitch confirms character by character, so a commit may continue the last word
    if (m.commit) done += (done && !/\s$/.test(done) && !m.join ? ' ' : '') + m.commit;
    if (done.length > CW_MAX_TEXT) {
      const trimmed = done.length - CW_MAX_TEXT;
      done = done.slice(trimmed);
      decCallState[c.idx].from = Math.max(0, decCallState[c.idx].from - trimmed);
    }
    c.raw = done;
    cwRender(c);
    c.pendingEl.textContent = m.pending ? (done && !/\s$/.test(done) && !m.pjoin ? ' ' : '') + m.pending : '';
    c.hz = m.hz || null;
    cwShowTone(c);
    cwShowInfo();
    if (nearBottom) c.box.scrollTop = c.box.scrollHeight;
  } else if (m.type === 'perf') {
    cwChans[m.ch].toneEl.title = 'Tone being decoded. Last decode took ' + m.ms + ' ms (Stream: ' + CW_STREAMS[cwSettings.stream] + ')';
  }
}

// The confirmed text, repaired for display with FIX (CwTextRepair): the part before the last QSY / decoder change
// and the part after it apart, so the sender score keeps starting at that point
function cwRender(c) {
  const raw = c.raw;
  if (!cwSettings.repair) { decRenderConfirmed(c.doneEl, raw, c.idx); return; }
  const from = Math.min(decCallState[c.idx].from, raw.length);
  const head = cwrRepairText(raw.slice(0, from));
  decRenderConfirmed(c.doneEl, head + cwrRepairText(raw.slice(from)), c.idx, head.length);
}

function cwShowInfo() {
  const now = performance.now();
  cwChans.forEach((c) => {
    let msg = '', err = false;
    const hasText = !!(c.doneEl.textContent || c.pendingEl.textContent);
    if (!cwSettings.on[c.idx]) msg = '';
    else if (cwState.kind === 'error') {
      msg = 'CW decoder error: ' + cwState.error + '. The decoder is downloaded from cdn.jsdelivr.net: check that this computer reaches it.';
      err = true;
    } else if (cwState.kind !== 'ready') {
      msg = 'Downloading the CW decoder (first time only, about ' + (cwSettings.model === 'wide' ? 27 : 13) + ' MB)… ' +
            Math.round(cwState.progress * 100) + '%';
    } else if (now - c.lastAudio > 3000) {
      msg = 'Decoder ready. Start the audio: it decodes the audio this page plays.';
    } else if (!hasText) {
      msg = cwSettings.model === 'narrow' && cwSettings.auto && !c.hz
        ? 'Listening for a CW signal between 300 and 1200 Hz…'
        : 'Listening… the text appears word by word.';
    }
    if (c.infoEl.textContent !== msg) c.infoEl.textContent = msg;
    c.infoEl.hidden = !msg;
    c.infoEl.classList.toggle('err', err);
  });
}
setInterval(cwShowInfo, 1000);

// The tone badge next to the title: the tone being decoded; outlined when it was chosen on the scope
function cwShowTone(c) {
  const hz = c.fixedHz || c.hz;
  c.toneEl.textContent = !cwSettings.on[c.idx] ? '—' : hz ? Math.round(hz) + ' Hz'
    : (cwSettings.model === 'wide' ? '400-1200' : '—');
  c.toneEl.classList.toggle('cw-fixed', !!c.fixedHz);
  c.toneEl.title = c.fixedHz ? 'Tone chosen on the scope. Click here (or AUTO) to go back to AUTO / Hz'
                             : 'Tone being decoded. Click a signal on the audio scope to decode that one';
}

// A tone chosen on a receiver's scope (null: back to AUTO or the Hz field), for that receiver only
function cwSetTone(idx, hz) {
  const c = cwChans[idx];
  if ((c.fixedHz || null) === (hz || null)) return;
  c.fixedHz = hz || null;
  c.hz = null;
  if (cwWorker) cwWorker.postMessage({ type: 'tone', ch: idx, hz: c.fixedHz });
  cwShowTone(c);
}

function cwToneFor(idx) {
  const c = cwChans[idx];
  return cwSettings.on[idx] && cwSettings.model === 'narrow' ? (c.fixedHz || c.hz) : null;
}

// Click on the audio scope: decode the CW signal at that audio frequency, with the narrow model
function cwPickTone(idx, hz) {
  hz = Math.round(hz / 10) * 10;
  if (!cwSettings.on[idx] || hz < 200 || hz > 2400) return;
  if (cwSettings.model !== 'narrow') { cwSettings.model = 'narrow'; cwSave(); cwApply(); }
  cwSetTone(idx, hz);
}

// ---- New line at QSY: a change of frequency (CW_QSY_BREAK_HZ or more), mode or VFO on a receiver that
// decodes CW starts a new line and drops the audio of the old frequency (see the worker's 'qsy').
const CW_QSY_BREAK_HZ = 150;

function cwQsy(idx) {
  if (!cwReady || !cwSettings.on[idx] || !cwWorker) return;
  const c = cwChans[idx];
  decResetCall(idx, c.raw);
  c.qsyBreak = true;         // and again at the worker's line break, after the old station's last text
  c.fixedHz = null;          // a tone chosen on the scope belonged to the old station
  c.hz = null;
  c.pendingEl.textContent = '';
  cwWorker.postMessage({ type: 'qsy', ch: idx });
  cwShowTone(c);
}

// Called with every CAT poll. The kept frequency moves only at a break (or the first time), so several
// small tuning steps add up and break the line once they reach CW_QSY_BREAK_HZ together.
function cwTrackRx() {
  if (!cwReady) return;
  [0, 1].forEach((idx) => {
    const f = rxFreq(idx), m = rxMode(idx);
    if (!cwSettings.on[idx] || !(f > 0) || !m) return;
    const c = cwChans[idx];
    const changed = c.rxFreq > 0 && (Math.abs(f - c.rxFreq) >= CW_QSY_BREAK_HZ || m !== c.rxMode);
    if (changed) cwQsy(idx);
    if (changed || !c.rxFreq) { c.rxFreq = f; c.rxMode = m; }
  });
}
// ---- end of the QSY tracking

// ---- RIG: the Hz field follows the radio's CW pitch (KP, read by the board every 5 s, GET /cat key_pitch_hz).
// The manual value in cwSettings.pitch stays for RIG off.
var cwRadioPitch = null;   // var: smPoll may call cwSetRadioPitch at any time

function cwEffectivePitch() {
  return cwSettings.rig && cwRadioPitch ? cwRadioPitch : cwSettings.pitch;
}

function cwSetRadioPitch(hz) {
  hz = Number.isInteger(hz) && hz >= 300 && hz <= 1200 ? hz : null;
  if (hz === cwRadioPitch) return;
  const before = cwEffectivePitch();
  cwRadioPitch = hz;
  if (cwEffectivePitch() !== before) cwApply();
}
// ---- end of RIG

function cwApply() {
  cwModelSel.value = cwSettings.model;
  cwStreamSel.value = cwSettings.stream;
  cwAutoBtn.classList.toggle('active', cwSettings.auto);
  const fromRig = cwSettings.rig && cwRadioPitch;
  cwPitchInput.value = cwEffectivePitch();
  cwPitchInput.title = fromRig ? 'From the radio (KP)'
    : cwSettings.rig ? 'Radio pitch not read yet: this manual value is used'
    : "CW, narrow model with AUTO off: the audio tone to decode, normally the radio's CW pitch";
  cwRigBtn.classList.toggle('active', cwSettings.rig);
  cwFixBtn.classList.toggle('active', cwSettings.repair);
  const narrow = cwSettings.model === 'narrow';
  cwAutoBtn.disabled = !narrow;
  cwRigBtn.disabled = !narrow;
  cwPitchInput.disabled = !narrow || cwSettings.auto || !!fromRig;
  cwChans.forEach((c) => {
    if (!cwSettings.on[c.idx]) {
      c.pendingEl.textContent = '';
      cwSetTone(c.idx, null);
      c.rxFreq = 0;            // start tracking afresh when CW is turned on again
      c.rxMode = '';
    }
    cwShowTone(c);
  });
  cwShowInfo();
  if (!cwSettings.on.some(Boolean) && !cwWorker) { cwStatusEl.textContent = 'OFF'; return; }
  if (!cwSettings.on.some(Boolean)) cwStatusEl.textContent = 'OFF';
  else if (cwStatusEl.textContent === 'OFF') { cwStatusEl.textContent = 'LOADING'; Object.assign(cwState, { kind: 'loading', progress: 0 }); }
  cwGetWorker().postMessage({ type: 'config', model: cwSettings.model, auto: cwSettings.auto,
                              pitch: cwEffectivePitch(), stream: cwSettings.stream, enabled: cwSettings.on.slice() });
}

function cwSave() {
  try { localStorage.setItem(CW_PREFS_KEY, JSON.stringify(cwSettings)); } catch (e) {}
}

cwModelSel.addEventListener('change', () => {
  cwSettings.model = cwModelSel.value === 'wide' ? 'wide' : 'narrow';
  cwStatusEl.title = '';
  if (cwSettings.on.some(Boolean)) { cwStatusEl.textContent = 'LOADING'; Object.assign(cwState, { kind: 'loading', progress: 0 }); }
  cwSave(); cwApply();
});
cwStreamSel.addEventListener('change', () => {
  cwSettings.stream = Object.prototype.hasOwnProperty.call(CW_STREAMS, cwStreamSel.value) ? cwStreamSel.value : 'gap';
  cwSave(); cwApply();
});
cwAutoBtn.addEventListener('click', () => {
  // A tone chosen on the scope is left with AUTO: the first press only goes back to AUTO
  if (cwChans.some((c) => c.fixedHz)) cwSettings.auto = true;
  else cwSettings.auto = !cwSettings.auto;
  cwChans.forEach((c) => cwSetTone(c.idx, null));
  cwSave(); cwApply();
});
cwRigBtn.addEventListener('click', () => { cwSettings.rig = !cwSettings.rig; cwSave(); cwApply(); });
cwFixBtn.addEventListener('click', () => {
  cwSettings.repair = !cwSettings.repair;
  cwSave();
  cwFixBtn.classList.toggle('active', cwSettings.repair);
  cwChans.forEach(cwRender);
});
cwPitchInput.addEventListener('change', () => {
  const v = Math.round(Number(cwPitchInput.value) / 10) * 10;
  if (v >= 300 && v <= 1200) cwSettings.pitch = v;
  cwChans.forEach((c) => cwSetTone(c.idx, null));
  cwSave(); cwApply();
});
cwChans.forEach((c) => {
  c.toneEl.addEventListener('click', () => cwSetTone(c.idx, null));
  c.clearBtn.addEventListener('click', () => { c.raw = ''; c.qsyBreak = false; c.doneEl.textContent = ''; c.pendingEl.textContent = ''; decResetCall(c.idx, ''); cwShowInfo(); });
});

// 4th-order Butterworth low-pass (two biquads) against aliasing, then linear interpolation to 9600 Hz
function cwMakeLowpass(rate) {
  const fc = Math.min(3600, 0.45 * rate), w = 2 * Math.PI * fc / rate, cs = Math.cos(w);
  return [0.5412, 1.3066].map((q) => {
    const al = Math.sin(w) / (2 * q), a0 = 1 + al;
    return { b0: (1 - cs) / 2 / a0, b1: (1 - cs) / a0, b2: (1 - cs) / 2 / a0, a1: -2 * cs / a0, a2: (1 - al) / a0,
             x1: 0, x2: 0, y1: 0, y2: 0 };
  });
}

function cwFeedAudio(channels, rate) {
  if (!cwWorker || channels.length === 0) return;
  cwChans.forEach((c) => {
    if (!cwSettings.on[c.idx]) return;
    const samples = channels[Math.min(c.idx, channels.length - 1)];
    c.lastAudio = performance.now();
    if (c.rate !== rate) { c.rate = rate; c.lp = cwMakeLowpass(rate); c.t = 0; c.prev = 0; }
    const step = rate / CW_SAMPLE_RATE;
    const out = new Float32Array(Math.ceil(samples.length / step) + 2);
    let n = 0;
    for (let i = 0; i < samples.length; i++) {
      let x = samples[i];
      for (const f of c.lp) {
        const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
        f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y; x = y;
      }
      // Output samples falling between the previous input sample (t = 0) and this one (t = 1)
      while (c.t <= 1 && n < out.length) { out[n++] = c.prev + (x - c.prev) * c.t; c.t += step; }
      c.t -= 1;
      c.prev = x;
    }
    const chunk = out.slice(0, n);
    cwWorker.postMessage({ type: 'audio', ch: c.idx, samples: chunk }, [chunk.buffer]);
  });
}

cwReady = true;

// The worker's source is at the end of the page: restart a saved decoder only once the page is parsed
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', cwApply);
else cwApply();

