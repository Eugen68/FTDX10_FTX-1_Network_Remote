// SPDX-License-Identifier: GPL-3.0-only
// ============================================================================
// RTTY decoder: DeepRTTY (e04, MIT) in a Web Worker built from the CW worker's runtime plus
// <script id="rtty-worker-src">. 45.45 baud, 170 Hz shift. The worker moves the pair to where the model
// listens (800 Hz at 3200 Hz); the page tells it where the pair is: the lower tone ("Mark" in NOR) from a
// click / A-TUNE on this receiver, else the radio's MARK FREQUENCY (RIG), else the Mark field. Receive only.
// ============================================================================
var rttyReady = false;   // var: smPoll may run before this part of the script
const RTTY_PREFS_KEY = 'ftx1.rtty';
const RTTY_SHIFT = 170;
const rttySettings = { on: [false, false], stream: 'fast', mark: 2125, rev: false, rig: true };
try {
  const saved = JSON.parse(localStorage.getItem(RTTY_PREFS_KEY) || '{}');
  if (Array.isArray(saved.on)) rttySettings.on = [saved.on[0] === true, saved.on[1] === true];
  // Precise (12 s windows of the old model) is Normal now
  if (['turbo', 'fast', 'normal', 'precise'].includes(saved.stream)) rttySettings.stream = saved.stream === 'precise' ? 'normal' : saved.stream;
  if (saved.mark >= 300 && saved.mark <= 2800) rttySettings.mark = Math.round(saved.mark);
  if (typeof saved.rev === 'boolean') rttySettings.rev = saved.rev;
  if (typeof saved.rig === 'boolean') rttySettings.rig = saved.rig;
} catch (e) {}
const rttyRadio = { mark: null, rev: null, code: -1 };   // from GET /cat (rtty_mark_hz, rtty_rev)

const rttyStreamSel = document.getElementById('rttyStream');
const rttyMarkInput = document.getElementById('rttyMark');
const rttyRevBtn = document.getElementById('rttyRevBtn');
const rttyRigBtn = document.getElementById('rttyRigBtn');
const rttyStatusEl = document.getElementById('rttyStatus');
const rttyChans = ['Main', 'Sub'].map((name, idx) => {
  const box = document.getElementById('rttyText' + name);
  return {
    name, idx, box,
    doneEl: box.querySelector('.cw-done'),
    pendingEl: box.querySelector('.cw-pending'),
    toneEl: document.getElementById('rttyTone' + name),
    clearBtn: document.getElementById('rttyClearBtn' + name),
    atuneBtn: document.getElementById('rttyAtune' + name),
    infoEl: box.insertBefore(Object.assign(document.createElement('div'), { className: 'cw-info', hidden: true }), box.firstChild),
    rate: 0, lp: null, t: 0, prev: 0, lastAudio: 0,
    fixedLow: null,   // lower tone chosen by A-TUNE or a click on this receiver's scope
    rxFreq: 0, rxMode: ''
  };
});
const rttyState = { kind: 'off', progress: 0, error: '' };
let rttyWorker = null;

function rttySave() {
  try { localStorage.setItem(RTTY_PREFS_KEY, JSON.stringify(rttySettings)); } catch (e) {}
}

// The pair on receiver idx: the lower tone and whether Mark is the upper one
function rttyLowFor(idx) {
  return rttyChans[idx].fixedLow || (rttySettings.rig && rttyRadio.mark) || rttySettings.mark;
}
function rttyRevNow() {
  return rttySettings.rev !== (rttySettings.rig && rttyRadio.rev === true);
}
function rttyTonesFor(idx) {
  if (!rttySettings.on[idx]) return null;
  const low = rttyLowFor(idx), high = low + RTTY_SHIFT;
  return rttyRevNow() ? { mark: high, space: low } : { mark: low, space: high };
}

// RF frequency of an audio tone on receiver idx, for the FTDX10's ACC (RF) scope. In RTTY the radio shows
// the Mark frequency: its MARK FREQUENCY tone is the VFO, and the other tones go down in RF in RTTY-LSB
// (up in RTTY-USB). In SSB / DATA / CW the VFO is the carrier. null for other modes.
function rttyAudioToRf(mode, audioHz, vfoHz, markRef) {
  if (/^RTTY-L/.test(mode)) return vfoHz + (markRef - audioHz);
  if (/^RTTY-U/.test(mode)) return vfoHz + (audioHz - markRef);
  if (/^(USB|DATA-U|CW-U|PSK)/.test(mode)) return vfoHz + audioHz;
  if (/^(LSB|DATA-L|CW-L)/.test(mode)) return vfoHz - audioHz;
  return null;
}

function rttyWorkerSource() {
  // The CW worker's constants (CDN, assets, cache) and its runtime section, then the RTTY part
  const cw = document.getElementById('cw-worker-src').textContent;
  const cut = (a, b) => {
    const i = cw.indexOf(a), j = cw.indexOf(b, i + 1);
    if (i < 0 || j < 0) throw new Error('RTTY: the CW worker layout changed (' + a + ')');
    return cw.slice(i, j);
  };
  return cut('let CW_CDN', '// ---- FFT') +
         cut('// ---- Runtime and models ----', '// ---- Streaming, one state per receiver ----') +
         document.getElementById('rtty-worker-src').textContent;
}

function rttyGetWorker() {
  if (rttyWorker) return rttyWorker;
  rttyWorker = new Worker(URL.createObjectURL(new Blob([rttyWorkerSource()], { type: 'text/javascript' })));
  rttyWorker.onmessage = (e) => rttyOnMessage(e.data);
  rttyWorker.onerror = (e) => { console.error('RTTY worker error:', e.message); rttyStatusEl.textContent = 'ERROR'; };
  return rttyWorker;
}

function rttyOnMessage(m) {
  if (m.type === 'status') {
    if (m.model !== 'rtty') return;
    Object.assign(rttyState, { kind: m.state, progress: m.progress || 0, error: m.error || '' });
    if (m.state === 'loading') rttyStatusEl.textContent = 'LOADING ' + Math.round(m.progress * 100) + '%';
    else if (m.state === 'ready') rttyStatusEl.textContent = 'READY';
    else { rttyStatusEl.textContent = 'ERROR'; rttyStatusEl.title = m.error; console.warn('RTTY decoder:', m.error); }
    rttyShowInfo();
  } else if (m.type === 'text') {
    const c = rttyChans[m.ch];
    if (!c || !rttySettings.on[c.idx]) return;
    const nearBottom = c.box.scrollHeight - c.box.scrollTop - c.box.clientHeight < 24;
    let done = c.doneEl.textContent;
    if (m.brk && done && !done.endsWith('\n')) done = done.trimEnd() + '\n';
    if (m.commit) done = (done + m.commit).replace(/\n{2,}/g, '\n');
    if (done.length > CW_MAX_TEXT) {
      const trimmed = done.length - CW_MAX_TEXT;
      done = done.slice(trimmed);
      decCallState[c.idx].from = Math.max(0, decCallState[c.idx].from - trimmed);
    }
    if (done !== c.doneEl.textContent) c.doneEl.textContent = done;
    decRenderConfirmed(c.doneEl, done, c.idx);
    if (m.pending !== null && m.pending !== undefined) c.pendingEl.textContent = m.pending;
    rttyShowInfo();
    if (nearBottom) c.box.scrollTop = c.box.scrollHeight;
  } else if (m.type === 'perf') {
    rttyChans[m.ch].toneEl.dataset.ms = m.ms;
    rttyShowTone(rttyChans[m.ch]);
  }
}

function rttyShowInfo() {
  const now = performance.now();
  rttyChans.forEach((c) => {
    let msg = '', err = false;
    if (!rttySettings.on[c.idx]) msg = '';
    else if (rttyState.kind === 'error') {
      msg = 'RTTY decoder error: ' + rttyState.error + '. The decoder is downloaded from cdn.jsdelivr.net: check that this computer reaches it.';
      err = true;
    } else if (rttyState.kind !== 'ready') {
      msg = 'Downloading the RTTY decoder (first time only, about 6 MB)… ' + Math.round(rttyState.progress * 100) + '%';
    } else if (now - c.lastAudio > 3000) {
      msg = 'Decoder ready. Start the audio: it decodes the audio this page plays.';
    } else if (!c.doneEl.textContent && !c.pendingEl.textContent) {
      msg = 'Listening… 45.45 Bd / 170 Hz. Text is confirmed after a few seconds (grey until then). A-TUNE or a click on the scope tunes it.';
    }
    if (c.infoEl.textContent !== msg) c.infoEl.textContent = msg;
    c.infoEl.hidden = !msg;
    c.infoEl.classList.toggle('err', err);
  });
}
setInterval(rttyShowInfo, 1000);

function rttyShowTone(c) {
  const t = rttyTonesFor(c.idx);
  c.toneEl.textContent = t ? 'M ' + Math.round(t.mark) + ' / S ' + Math.round(t.space) : '—';
  c.toneEl.classList.toggle('cw-fixed', !!c.fixedLow);
  const src = c.fixedLow ? 'Tuned by A-TUNE or a click on the scope. Click here to go back to ' + (rttySettings.rig ? 'RIG' : 'Mark')
    : rttySettings.rig && rttyRadio.mark ? "From the radio's MARK FREQUENCY (RIG)" : 'From the Mark field';
  c.toneEl.title = src + (c.toneEl.dataset.ms ? '. Last decode took ' + c.toneEl.dataset.ms + ' ms' : '');
}

function rttyApply() {
  rttyStreamSel.value = rttySettings.stream;
  const fromRig = rttySettings.rig && rttyRadio.mark;
  rttyMarkInput.value = fromRig ? rttyRadio.mark : rttySettings.mark;
  rttyMarkInput.disabled = !!fromRig;
  rttyMarkInput.title = fromRig ? "From the radio's MARK FREQUENCY (menu value " + rttyRadio.code + ')'
    : rttySettings.rig ? "Radio's MARK FREQUENCY not read yet: this manual value is used"
    : "RTTY: the lower tone of the pair in the audio (Mark in NOR), normally the radio's MARK FREQUENCY";
  rttyRigBtn.classList.toggle('active', rttySettings.rig);
  rttyRevBtn.classList.toggle('active', rttyRevNow());
  rttyChans.forEach((c) => {
    if (!rttySettings.on[c.idx]) { c.pendingEl.textContent = ''; c.fixedLow = null; c.rxFreq = 0; c.rxMode = ''; }
    rttyShowTone(c);
  });
  rttyShowInfo();
  if (!rttySettings.on.some(Boolean) && !rttyWorker) { rttyStatusEl.textContent = 'OFF'; return; }
  if (!rttySettings.on.some(Boolean)) rttyStatusEl.textContent = 'OFF';
  else if (rttyStatusEl.textContent === 'OFF') { rttyStatusEl.textContent = 'LOADING'; Object.assign(rttyState, { kind: 'loading', progress: 0 }); }
  rttyGetWorker().postMessage({ type: 'config', stream: rttySettings.stream, usos: true,
    chans: [0, 1].map((i) => ({ enabled: rttySettings.on[i], centre: rttyLowFor(i) + RTTY_SHIFT / 2, rev: rttyRevNow() })) });
}

// The radio's MARK FREQUENCY and POLARITY-RX (FTDX10), read by the board (GET /cat)
function rttySetRadio(d) {
  const mark = d.connected && (d.rtty_mark_hz === 1275 || d.rtty_mark_hz === 2125) ? d.rtty_mark_hz : null;
  const rev = d.connected && (d.rtty_rev === 0 || d.rtty_rev === 1) ? d.rtty_rev === 1 : null;
  const code = Number.isInteger(d.rtty_mark_code) ? d.rtty_mark_code : -1;
  if (mark === rttyRadio.mark && rev === rttyRadio.rev && code === rttyRadio.code) return;
  Object.assign(rttyRadio, { mark, rev, code });
  rttyApply();
}

// ---- A-TUNE (port of AutoTune.FindCandidates from the owner's RttyDecoder): local maxima above the noise,
// paired 170 Hz apart; the lower tone of each pair, strongest first. Change: a peak must be the highest within
// +-localHz, so the keying sidebands around each tone (+-10 to 40 Hz) do not pair up as false RTTY signals, and
// the noise is the median of the radio's passband (see below), not of the whole band.
function rttyFindPairs(mag, binHz, minHz = 500, maxHz = 3000, shiftHz = RTTY_SHIFT, max = 8, localHz = 25, overNoise = 3.5) {
  const found = [];
  const first = Math.max(1, Math.ceil(minHz / binHz)), last = Math.min(mag.length - 2, Math.floor((maxHz + shiftHz) / binHz));
  if (first >= last) return found;
  const floor = Array.from(mag.slice(first, last + 1)).filter(Number.isFinite).map((x) => Math.max(0, x)).sort((a, b) => a - b);
  if (!floor.length) return found;
  // Noise: the median of the receiver's passband only (bins within 40 dB of the 95th percentile; a narrow RTTY
  // filter still covers more than 5 % of the band). Outside a narrow filter the band is nearly silent, and the
  // median of the whole band made the filtered noise look like signals.
  const ref = floor[Math.floor(0.95 * (floor.length - 1))];
  const passband = floor.filter((v) => v >= ref * 0.01);
  const noise = Math.max(1e-8, passband[passband.length >> 1]);
  const peaks = [];
  for (let i = first; i <= last; i++) {
    const v = mag[i];
    if (!Number.isFinite(v) || v < Math.max(1e-6, noise * overNoise) || v <= mag[i - 1] || v < mag[i + 1]) continue;
    const k = Math.max(1, Math.round(localHz / binHz));
    let highest = true;
    for (let j = Math.max(0, i - k); j <= Math.min(mag.length - 1, i + k) && highest; j++) highest = j === i || mag[j] < v;
    if (!highest) continue;
    const a = Math.log(Math.max(mag[i - 1], 1e-12)), b = Math.log(Math.max(v, 1e-12)), c = Math.log(Math.max(mag[i + 1], 1e-12));
    const den = a - 2 * b + c;
    const delta = den < 0 ? Math.min(0.5, Math.max(-0.5, 0.5 * (a - c) / den)) : 0;
    peaks.push({ hz: (i + delta) * binHz, amp: v });
  }
  const tol = Math.max(8, binHz * 1.1), pairs = [];
  peaks.forEach((lo, l) => {
    if (lo.hz < minHz || lo.hz > maxHz) return;
    peaks.forEach((hi, h) => {
      const error = Math.abs(hi.hz - lo.hz - shiftHz);
      if (error > tol || Math.min(lo.amp, hi.amp) < 0.02 * Math.max(lo.amp, hi.amp)) return;
      const score = Math.sqrt(lo.amp * hi.amp) * (1 - 0.5 * error / tol);
      const snr = 20 * Math.log10(Math.min(lo.amp, hi.amp) / noise);
      pairs.push({ l, h, score, low: (lo.hz + hi.hz - shiftHz) / 2, snr });
    });
  });
  const used = new Set();
  pairs.sort((x, y) => y.score - x.score).forEach((p) => {
    if (found.length >= max || used.has(p.l) || used.has(p.h)) return;
    used.add(p.l); used.add(p.h);
    found.push({ low: p.low, snr: p.snr, score: p.score });
  });
  return found;
}

// This receiver's current spectrum, from the scope's analyser (magnitudes)
function rttySpectrum(idx) {
  const an = scopeAnalysers[idx];
  if (!an || !ctx) return null;
  const db = new Float32Array(an.frequencyBinCount);
  an.getFloatFrequencyData(db);
  return { mag: Array.from(db, (v) => Number.isFinite(v) ? Math.pow(10, v / 20) : 0), binHz: ctx.sampleRate / an.fftSize };
}

// The spectrum averaged over about 1 s (RTTY keying moves its sidebands; the two tones stay)
function rttyAveragedSpectrum(idx, count = 10, everyMs = 100) {
  return new Promise((resolve) => {
    let sum = null, binHz = 0, n = 0;
    const take = () => {
      const s = rttySpectrum(idx);
      if (s) {
        if (!sum) sum = new Float64Array(s.mag.length);
        s.mag.forEach((v, i) => { sum[i] += v; });
        binHz = s.binHz; n++;
      }
      if (n >= count || !s) {
        if (!sum) { resolve(null); return; }
        // and smoothed over +-10 Hz (about the resolution of the owner's waterfall FFT), so a tone is one peak
        const k = Math.max(1, Math.round(10 / binHz)), avg = new Float64Array(sum.length);
        for (let i = 0; i < sum.length; i++) {
          let t = 0, m = 0;
          for (let j = Math.max(0, i - k); j <= Math.min(sum.length - 1, i + k); j++) { t += sum[j]; m++; }
          avg[i] = t / m / n;
        }
        resolve({ mag: Array.from(avg), binHz });
      }
      else setTimeout(take, everyMs);
    };
    take();
  });
}

function rttySetLow(idx, low) {
  const c = rttyChans[idx];
  c.fixedLow = low ? Math.round(low) : null;
  rttyApply();
}

// A-TUNE: the pair nearest to where the decoder listens now, among the pairs at least 5 % (-26 dB) of the best
const RTTY_ON_PAIR_HZ = 15;   // closer than this, the decoder is already on that pair
function rttyStrongPairs(pairs) {
  const top = pairs.reduce((m, p) => Math.max(m, p.score || 0), 0);
  return pairs.filter((p) => !top || (p.score || 0) >= 0.05 * top);
}
function rttyNearestPair(pairs, low) {
  return rttyStrongPairs(pairs).reduce((best, p) => !best || Math.abs(p.low - low) < Math.abs(best.low - low) ? p : best, null);
}
// Already on a pair: the next one up in frequency (after the highest, the lowest), so repeated presses step
// through the signals; otherwise the nearest
function rttyNextPair(pairs, low) {
  const near = rttyNearestPair(pairs, low);
  if (!near || Math.abs(near.low - low) > RTTY_ON_PAIR_HZ) return near;
  const up = rttyStrongPairs(pairs).sort((a, b) => a.low - b.low);
  return up.find((p) => p.low > low + RTTY_ON_PAIR_HZ) || up[0];
}

// ---- A-TUNE on the FTDX10's ACC scope: the RTTY pair nearest to where the decoder listens, found in the
// radio's RF spectrum (the whole span, not only the audio passband), then the radio is tuned onto it so the
// pair lands on the decoder's tones (RIG / Mark): in RTTY-L the VFO goes on its Mark, the upper RF tone.
const ACC_STEP_DB = 0.42;   // one ACC level step (see ACC_MIN_RANGE)

function rttyAccPick(levels, row, mode, markRef, lowAudio) {
  const f0 = row.center - 425 * row.span / 791, f1 = row.center + 424 * row.span / 791;
  const step = (f1 - f0) / (ACC_POINTS - 1);
  const mag = Array.from(levels, (v) => Math.pow(10, v * ACC_STEP_DB / 20));
  const pairs = rttyFindPairs(mag, step, 0, (ACC_POINTS - 1) * step - RTTY_SHIFT, RTTY_SHIFT, 16, 25, 2.5)
    .map((p) => ({ ...p, low: f0 + p.low }));                              // lower RF tone
  // Which RF tone is the decoder's lower audio tone, and where that tone sits for VFO = 0
  const at0 = rttyAudioToRf(mode, markRef, 0, markRef), up = rttyAudioToRf(mode, markRef + RTTY_SHIFT, 0, markRef) > at0;
  if (at0 === null) return null;
  const nowLowRf = rttyAudioToRf(mode, lowAudio, row.vfo, markRef);
  const nowCentre = up ? nowLowRf + RTTY_SHIFT / 2 : nowLowRf - RTTY_SHIFT / 2;
  const best = rttyNextPair(pairs.map((p) => ({ ...p, low: p.low + RTTY_SHIFT / 2 })), nowCentre);   // by centre
  if (!best) return { pairs: 0 };
  const lowRf = best.low - RTTY_SHIFT / 2;
  return { pairs: pairs.length, vfo: Math.round((up ? lowRf : lowRf + RTTY_SHIFT) - at0) };
}

async function rttyAtuneAcc() {
  const c = rttyChans[0], r0 = accState.row;
  const fail = (text) => { c.atuneBtn.textContent = text; setTimeout(() => { c.atuneBtn.textContent = 'A-TUNE'; }, 2000); };
  if (!r0) return fail('NO ACC');
  if (r0.span > 20000) return fail('SPAN <= 20k');
  c.atuneBtn.disabled = true;
  c.atuneBtn.textContent = '…';
  // About 1 s of the ACC levels (already a short running average), averaged again
  const sum = new Float64Array(ACC_POINTS);
  let n = 0;
  for (; n < 10; n++) {
    if (!accState.row || accState.row.center !== r0.center || accState.row.span !== r0.span) break;
    accState.refined.forEach((v, i) => { sum[i] += v; });
    await new Promise((res) => setTimeout(res, 100));
  }
  c.atuneBtn.disabled = false;
  c.atuneBtn.textContent = 'A-TUNE';
  if (n < 3) return fail('MOVED');
  const markRef = (rttySettings.rig && rttyRadio.mark) || rttySettings.mark;
  const pick = rttyAccPick(Array.from(sum, (v) => v / n), accState.row, rxMode(0), markRef, rttyLowFor(0));
  if (!pick || !pick.vfo) return fail(pick ? 'NO PAIR' : 'RTTY MODE');
  rttySetLow(0, null);             // the decoder goes back to RIG / Mark: the pair lands there after the QSY
  if (pick.vfo > 30000 && pick.vfo < 75000000) setFreq(false, pick.vfo);
}

async function rttyAtune(idx) {
  const c = rttyChans[idx];
  if (c.atuneBtn.disabled) return;
  if (idx === 0 && scopes[0] && scopes[0].source === 'acc') { rttyAtuneAcc(); return; }
  c.atuneBtn.disabled = true;
  c.atuneBtn.textContent = '…';
  const s = await rttyAveragedSpectrum(idx);
  c.atuneBtn.disabled = false;
  const pairs = s ? rttyFindPairs(s.mag, s.binHz, 500, 3000, RTTY_SHIFT, 16, 25, 2.5) : [];   // averaged: 2.5x the noise
  if (!pairs.length) {
    c.atuneBtn.textContent = 'NO PAIR';
    setTimeout(() => { c.atuneBtn.textContent = 'A-TUNE'; }, 1500);
    return;
  }
  c.atuneBtn.textContent = 'A-TUNE';
  rttySetLow(idx, rttyNextPair(pairs, rttyLowFor(idx)).low);
}

// Click on the scope: the RTTY pair nearest to the click (within 150 Hz of either tone), else the click is the Mark
async function rttyPick(idx, hz) {
  if (!rttySettings.on[idx] || hz < 200 || hz > 3200) return;
  const s = await rttyAveragedSpectrum(idx, 5);
  const pairs = s ? rttyFindPairs(s.mag, s.binHz, 200, 3200, RTTY_SHIFT, 16, 25, 2.5) : [];
  let best = null, bestD = 150;
  pairs.forEach((p) => {
    const d = Math.min(Math.abs(hz - p.low), Math.abs(hz - p.low - RTTY_SHIFT), hz > p.low && hz < p.low + RTTY_SHIFT ? 0 : Infinity);
    if (d <= bestD) { bestD = d; best = p; }
  });
  rttySetLow(idx, best ? best.low : (rttyRevNow() ? hz - RTTY_SHIFT : hz));
}

// ---- QSY: a change of frequency (150 Hz or more), mode or VFO starts a new line and forgets a tuned pair
function rttyTrackRx() {
  if (!rttyReady) return;
  [0, 1].forEach((idx) => {
    const f = rxFreq(idx), m = rxMode(idx);
    if (!rttySettings.on[idx] || !(f > 0) || !m) return;
    const c = rttyChans[idx];
    const changed = c.rxFreq > 0 && (Math.abs(f - c.rxFreq) >= CW_QSY_BREAK_HZ || m !== c.rxMode);
    if (changed) {
      decResetCall(idx, c.doneEl.textContent);
      c.pendingEl.textContent = '';
      if (c.fixedLow) { c.fixedLow = null; rttyApply(); }   // a new centre restarts the worker's stream
      else rttyWorker?.postMessage({ type: 'qsy', ch: idx });
    }
    if (changed || !c.rxFreq) { c.rxFreq = f; c.rxMode = m; }
  });
}

// The receiver audio, low-passed and resampled to 9600 Hz like the CW decoder's
function rttyFeedAudio(channels, rate) {
  if (!rttyWorker || channels.length === 0) return;
  rttyChans.forEach((c) => {
    if (!rttySettings.on[c.idx]) return;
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
      while (c.t <= 1 && n < out.length) { out[n++] = c.prev + (x - c.prev) * c.t; c.t += step; }
      c.t -= 1;
      c.prev = x;
    }
    const chunk = out.slice(0, n);
    rttyWorker.postMessage({ type: 'audio', ch: c.idx, samples: chunk }, [chunk.buffer]);
  });
}

rttyStreamSel.addEventListener('change', () => {
  rttySettings.stream = ['turbo', 'fast', 'normal'].includes(rttyStreamSel.value) ? rttyStreamSel.value : 'fast';
  rttySave(); rttyApply();
});
rttyMarkInput.addEventListener('change', () => {
  const v = Math.round(Number(rttyMarkInput.value) / 5) * 5;
  if (v >= 300 && v <= 2800) rttySettings.mark = v;
  rttyChans.forEach((c) => { c.fixedLow = null; });
  rttySave(); rttyApply();
});
rttyRevBtn.addEventListener('click', () => { rttySettings.rev = !rttySettings.rev; rttySave(); rttyApply(); });
rttyRigBtn.addEventListener('click', () => {
  rttySettings.rig = !rttySettings.rig;
  rttyChans.forEach((c) => { c.fixedLow = null; });
  rttySave(); rttyApply();
});
rttyChans.forEach((c) => {
  c.toneEl.addEventListener('click', () => { if (c.fixedLow) rttySetLow(c.idx, null); });
  c.atuneBtn.addEventListener('click', () => rttyAtune(c.idx));
  c.clearBtn.addEventListener('click', () => { c.doneEl.textContent = ''; c.pendingEl.textContent = ''; decResetCall(c.idx, ''); rttyShowInfo(); });
});

rttyReady = true;
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', rttyApply);
else rttyApply();

// ---- HamCallsign JavaScript port (MIT; source commit be00a709e2cc16dbb4eb59c16e0c491cfd89239f) ----
// Rule source: HamCallsign/Callsign.cs. The no-database format is the Android HomeCallRegex.
const HAMCALL_HOME_RE = /^(?:[A-Z]{1,2}|[0-9][A-Z])[0-9][A-Z]{1,4}$/;
const HAMCALL_LETTER_DIGIT_RE = /^[A-Z][0-9][0-9][A-Z]{1,4}$/;
const HAMCALL_DIGIT_LETTER_LETTER_RE = /^[0-9][A-Z]{2}[0-9][A-Z]{1,4}$/;
const HAMCALL_COUNTRY_PREFIX_RE = /^(?=.*[A-Z])[A-Z0-9]{1,4}$/;
const HAMCALL_NEUTRAL_SUFFIXES = new Set(['P','M','QRP','A','B','LH','J','R']);
const HAMCALL_MOBILE_SUFFIXES = new Set(['MM','AM']);
const HAMCALL_PUNCTUATION = ".,;:!?\'\"()< >-=+".replace(" ", "");
function hamCallTrim(word) {
  let a = 0, b = word.length;
  const punct = HAMCALL_PUNCTUATION;
  while (a < b && (punct.indexOf(word[a]) >= 0 || word[a] === '/')) a++;
  while (b > a && (punct.indexOf(word[b - 1]) >= 0 || word[b - 1] === '/')) b--;
  return { start: a, length: b - a };
}
function hamCallAndroidFormat(text) {
  return typeof text === 'string' && text.length >= 3 && text.length <= 10 && HAMCALL_HOME_RE.test(text);
}
function hamCallExtendedPrefixLength(part) {
  if (part.length < 4 || part.length > 10) return 0;
  if (HAMCALL_LETTER_DIGIT_RE.test(part)) return 2;
  if (HAMCALL_DIGIT_LETTER_LETTER_RE.test(part)) return 3;
  return 0;
}
function hamCallChangeDistrict(call, digit) {
  for (let i = 1; i < call.length; i++) {
    if (/[0-9]/.test(call[i])) return call.slice(0, i) + digit + call.slice(i + 1);
  }
  return call;
}
// Port of Callsign.PrefixLookupKey: /MM and /AM deliberately have no DXCC country.
function hamCallPrefixLookupKey(call) {
  if (call.suffix && HAMCALL_MOBILE_SUFFIXES.has(call.suffix)) return null;
  if (call.countryPrefix) return call.countryPrefix;
  if (call.suffix && /^[0-9]$/.test(call.suffix)) return hamCallChangeDistrict(call.homeCall, call.suffix);
  if (call.suffix && !HAMCALL_NEUTRAL_SUFFIXES.has(call.suffix) && HAMCALL_COUNTRY_PREFIX_RE.test(call.suffix)) return call.suffix;
  return call.homeCall;
}
function hamCallParse(word, cty) {
  if (typeof word !== 'string' || !word || word.length > 20) return null;
  const w = word.trim().toUpperCase();
  if (w.length < 3) return null;
  const isHome = (part) => hamCallAndroidFormat(part) ||
    (!!cty && hamCallExtendedPrefixLength(part) > 0 &&
      cty.prefixMatchLength(part) >= hamCallExtendedPrefixLength(part));
  if (w.indexOf('/') < 0) {
    if (!isHome(w)) return null;
    const c = { full:w, homeCall:w, countryPrefix:null, suffix:null };
    c.prefixLookupKey = hamCallPrefixLookupKey(c);
    return c;
  }
  const parts = w.split('/');
  if (parts.length > 3 || parts.some((p) => !p)) return null;
  let home = -1;
  for (let i = 0; i < parts.length; i++) {
    if (!isHome(parts[i])) continue;
    if (home < 0 || parts[i].length > parts[home].length) home = i;
  }
  if (home < 0) return null;
  let prefix = null, suffix = null;
  for (let i = 0; i < parts.length; i++) {
    if (i === home) continue;
    const p = parts[i];
    if (i < home) {
      if (prefix !== null || !HAMCALL_COUNTRY_PREFIX_RE.test(p) || p.length >= parts[home].length) return null;
      prefix = p;
    } else {
      const ok = HAMCALL_NEUTRAL_SUFFIXES.has(p) || HAMCALL_MOBILE_SUFFIXES.has(p) ||
        /^[0-9]$/.test(p) || (HAMCALL_COUNTRY_PREFIX_RE.test(p) && p.length < parts[home].length);
      if (!ok || suffix !== null) return null;
      suffix = p;
    }
  }
  const c = { full:w, homeCall:parts[home], countryPrefix:prefix, suffix };
  c.prefixLookupKey = hamCallPrefixLookupKey(c);
  return c;
}
// Port of CtyDatabase.cs: entity header, aliases, exact-call entries, zone overrides and longest prefix.
function hamCallParseAlias(alias) {
  let end = 0;
  while (end < alias.length && "()[]<>{}~".indexOf(alias[end]) < 0) end++;
  const key = alias.slice(0, end).toUpperCase();
  const between = (open, close) => {
    const a = alias.indexOf(open), b = alias.indexOf(close, a + 1);
    return a >= 0 && b > a ? alias.slice(a + 1, b) : null;
  };
  const cq = between('(', ')'), itu = between('[', ']'), cont = between('{', '}');
  return { key, cq: cq !== null && /^-?\d+$/.test(cq) ? Number(cq) : null,
    itu: itu !== null && /^-?\d+$/.test(itu) ? Number(itu) : null, continent:cont };
}
function hamCallLoadCty(text) {
  const db = { prefixes:new Map(), exact:new Map(), maxPrefixLength:0, entityCount:0 };
  let current = null, skip = false, aliases = '';
  const addAliases = (entity, list) => {
    list.replace(/;$/, '').split(',').forEach((raw) => {
      const a = hamCallParseAlias(raw.trim());
      if (!a.key) return;
      const e = Object.assign({}, entity, {
        cqZone:a.cq === null ? entity.cqZone : a.cq,
        ituZone:a.itu === null ? entity.ituZone : a.itu,
        continent:a.continent === null ? entity.continent : a.continent
      });
      if (a.key[0] === '=') {
        const exact = a.key.slice(1);
        if (exact !== 'VERSION') db.exact.set(exact, e);
      } else {
        db.prefixes.set(a.key, e);
        db.maxPrefixLength = Math.max(db.maxPrefixLength, a.key.length);
      }
    });
  };
  String(text || '').split(/\r?\n/).forEach((line) => {
    if (!line) return;
    if (!/^\s/.test(line)) {
      const c = line.split(':');
      if (c.length < 8) { current = null; return; }
      const prefix = c[7].trim();
      skip = prefix.startsWith('*');
      current = { name:c[0].trim(), primaryPrefix:prefix, continent:c[3].trim(),
        cqZone:parseInt(c[1],10)||0, ituZone:parseInt(c[2],10)||0,
        latitude:parseFloat(c[4])||0, longitude:-(parseFloat(c[5])||0), utcOffset:-(parseFloat(c[6])||0) };
      if (!skip) db.entityCount++;
      aliases = '';
    } else if (current) {
      aliases += line.trim();
      if (line.trimEnd().endsWith(';')) {
        if (!skip) addAliases(current, aliases);
        aliases = '';
      }
    }
  });
  db.prefixMatchLength = (call) => {
    if (db.exact.has(call)) return call.length;
    for (let n = Math.min(db.maxPrefixLength, call.length); n > 0; n--)
      if (db.prefixes.has(call.slice(0,n))) return n;
    return 0;
  };
  db.lookupPrefix = (text) => {
    if (typeof text !== 'string' || !text.trim()) return null;
    const call = text.trim().toUpperCase();
    if (db.exact.has(call)) return db.exact.get(call);
    for (let n = Math.min(db.maxPrefixLength, call.length); n > 0; n--)
      if (db.prefixes.has(call.slice(0,n))) return db.prefixes.get(call.slice(0,n));
    return null;
  };
  db.lookup = (call) => {
    if (typeof call === 'string') {
      const parsed = hamCallParse(call, db);
      return parsed ? db.lookup(parsed) : null;
    }
    if (!call) return null;
    if (db.exact.has(call.full)) return db.exact.get(call.full);
    const key = call.prefixLookupKey;
    if (key === null) return null;
    if (db.exact.has(key)) return db.exact.get(key);
    return db.lookupPrefix(key);
  };
  return db;
}
// Port of MasterScp.cs. Only # and ! lines are comments; no LoTW list is used in this page.
function hamCallLoadMaster(text) {
  const calls = new Set();
  String(text || '').split(/\r?\n/).forEach((line) => {
    const t = line.trim();
    if (t && t[0] !== '#' && t[0] !== '!') calls.add(t.toUpperCase());
  });
  return { calls, count:calls.size, contains:(call) => !!call && (calls.has(call.full) || calls.has(call.homeCall)) };
}
// Port of CallsignRecognizer.Recognize. A missing database means Android-format only.
function hamCallRecognize(word, myCall, data) {
  if (!word) return null;
  const trimmed = hamCallTrim(word);
  if (trimmed.length < 3) return null;
  const core = word.slice(trimmed.start, trimmed.start + trimmed.length);
  const call = hamCallParse(core, data && data.cty);
  if (!call) return null;
  const known = !!(data && data.master && data.master.contains(call));
  const mine = myCall ? hamCallParse(String(myCall).trim(), data && data.cty) : null;
  const status = mine && mine.homeCall === call.homeCall ? 'Own' : known ? 'Known' : 'FormatOnly';
  return { callsign:call, status, entity:data && data.cty ? data.cty.lookup(call) : null,
    start:trimmed.start, length:trimmed.length };
}
// Port of Words.Split + CallsignHighlighter: separators and punctuation stay as plain text.
function hamCallSplitText(text, myCall, data) {
  const source = String(text || ''), out = [];
  let last = 0, m;
  const re = /[^ \n\r\t]+/g;
  while ((m = re.exec(source))) {
    const match = hamCallRecognize(m[0], myCall, data);
    if (!match) continue;
    const a = m.index + match.start, b = a + match.length;
    if (a > last) out.push({ text:source.slice(last,a), match:null });
    out.push({ text:source.slice(a,b), match });
    last = b;
  }
  if (last < source.length) out.push({ text:source.slice(last), match:null });
  return out;
}
// ---- end of HamCallsign JavaScript port ----

const HAMCALL_COMMIT = 'be00a709e2cc16dbb4eb59c16e0c491cfd89239f';
const HAMCALL_ASSETS = {
  cty: { path:'/gh/Eugen68/HamCallsign@' + HAMCALL_COMMIT + '/src/HamCallsign/Data/cty.dat',
    sha:'a721943c597551a6c9b8bc358d10cd3767d507df68a55738b8a51923013ec487', size:104992 },
  master: { path:'/gh/Eugen68/HamCallsign@' + HAMCALL_COMMIT + '/src/HamCallsign/Data/master.scp',
    sha:'0e7cf17797bd02c3c652dcfdcab30fd0c69ddbefcadee265840d174eb5382c47', size:309364 }
};
const HAMCALL_CACHE = 'hamcallsign-v1';
let hamCallData = null, hamCallLoadPromise = null, hamCallLoadState = 'idle';
async function hamCallSha256(buf) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(hash, (b) => b.toString(16).padStart(2,'0')).join('');
}
async function hamCallFetchAsset(key) {
  const a = HAMCALL_ASSETS[key], url = 'https://cdn.jsdelivr.net' + a.path;
  let cache = null;
  try { cache = await caches.open(HAMCALL_CACHE); } catch (e) { /* Cache Storage unavailable: fetch and verify */ }
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        if (buf.byteLength === a.size && await hamCallSha256(buf) === a.sha) return new TextDecoder('utf-8').decode(buf);
        await cache.delete(url);
      }
    } catch (e) { /* network fallback */ }
  }
  const response = await fetch(url, { mode:'cors', credentials:'omit' });
  if (!response.ok) throw new Error(key + ' download failed (' + response.status + ')');
  const buf = await response.arrayBuffer();
  if (buf.byteLength !== a.size || await hamCallSha256(buf) !== a.sha)
    throw new Error(key + ': size or SHA-256 mismatch; data refused');
  if (cache) {
    try { await cache.put(url, new Response(buf.slice(0), { headers:{'Content-Type':'text/plain; charset=utf-8'} })); }
    catch (e) { /* cache full: verified data remains usable in this session */ }
  }
  return new TextDecoder('utf-8').decode(buf);
}
function hamCallRefreshVisible() {
  if (typeof cwChans !== 'undefined') cwChans.forEach(cwRender);
  if (typeof rttyChans !== 'undefined') rttyChans.forEach((c) => decRenderConfirmed(c.doneEl, c.doneEl.textContent, c.idx));
}
function hamCallEnsureData() {
  if (hamCallData || hamCallLoadPromise || hamCallLoadState === 'error') return hamCallLoadPromise;
  hamCallLoadState = 'loading';
  hamCallLoadPromise = Promise.all([hamCallFetchAsset('cty'), hamCallFetchAsset('master')]).then((files) => {
    const cty = hamCallLoadCty(files[0]), master = hamCallLoadMaster(files[1]);
    hamCallData = { cty, master };
    hamCallLoadState = 'ready';
    hamCallRefreshVisible();
    if (typeof cwShowInfo === 'function') cwShowInfo();
    if (typeof rttyShowInfo === 'function') rttyShowInfo();
    return hamCallData;
  }).catch((error) => {
    hamCallLoadState = 'error';
    hamCallLoadPromise = null;
    console.warn('HamCallsign country/callsign data unavailable; using Android-format recognition only:', error);
    hamCallRefreshVisible();
    if (typeof cwShowInfo === 'function') cwShowInfo();
    if (typeof rttyShowInfo === 'function') rttyShowInfo();
    return null;
  });
  return hamCallLoadPromise;
}

const DEC_CALL_KEY = 'ftx1.mycall';
const decCallState = [{from:0},{from:0}];
const decMyCallInput = document.getElementById('decMyCall');
// Your call for the CW / RTTY call scores: the one My call (FT8, kept on the board); the older field of this
// browser only while that is empty
function decMyCall() {
  return (ft8Tx.Call.value || decMyCallInput.value || '').trim().toUpperCase();
}
try { decMyCallInput.value = localStorage.getItem(DEC_CALL_KEY) || ''; } catch(e) {}
function decResetCall(idx, confirmedText) {
  decCallState[idx].from = String(confirmedText || '').length;
}
function decFindCalls(text) {
  const scores = new Map(), lastLine = new Map();
  let latestDeCall = null;
  const lines = String(text || '').toUpperCase().split(/[\r\n]+/);
  lines.forEach((line, lineNo) => {
    const tokens = line.match(/\S+/g) || [];
    const parsed = tokens.map((t) => hamCallRecognize(t, decMyCall(), hamCallData));
    let cqContext = -1;
    for (let i = 0; i < tokens.length; i++) {
      const bareTrim = hamCallTrim(tokens[i]);
      const bare = tokens[i].slice(bareTrim.start, bareTrim.start + bareTrim.length).toUpperCase();
      if (bare === 'CQ') { cqContext = i; continue; }
      const match = parsed[i], call = match && match.callsign.full;
      if (!call) continue;
      if (!scores.has(call)) scores.set(call, 0);
      lastLine.set(call, lineNo);
      let add = 1;
      const previousTrim = tokens[i - 1] ? hamCallTrim(tokens[i - 1]) : {start:0,length:0};
      const previous = tokens[i - 1] ? tokens[i - 1].slice(previousTrim.start, previousTrim.start + previousTrim.length).toUpperCase() : '';
      if (previous === 'DE') { add = 4; latestDeCall = call; }
      else if (cqContext >= 0 && i - cqContext <= 4) add = 2;
      else if (parsed[i - 1] && parsed[i - 1].callsign.full === call) add = 2;
      if (match.status === 'Own') add = -5;
      scores.set(call, scores.get(call) + add);
      cqContext = -1;
    }
  });
  const newest = lines.length - 1;
  const calls = Array.from(scores.entries()).map(([call,score]) => ({
    call, score:score * Math.pow(0.85, newest - (lastLine.get(call) || 0))
  })).sort((a,b) => b.score-a.score || a.call.localeCompare(b.call));
  const best = calls[0], explicit = latestDeCall && calls.find((c) => c.call === latestDeCall);
  const sender = explicit && explicit.score >= 4 ? explicit.call : best && best.score >= 4 ? best.call : null;
  return { sender, calls };
}
// from: where the sender score starts in this text, when it is not the decoded text (CW FIX)
function decRenderConfirmed(el, confirmedText, idx, from) {
  const text = String(confirmedText || '');
  const scoreStart = Math.max(from == null ? decCallState[idx].from : from, text.length - 400);
  const sender = decFindCalls(text.slice(scoreStart)).sender;
  const parts = hamCallSplitText(text, decMyCall(), hamCallData);
  const fragment = document.createDocumentFragment();
  let renderedAt = 0;
  parts.forEach((part) => {
    const partStart = renderedAt;
    renderedAt += part.text.length;
    if (!part.match) {
      fragment.appendChild(document.createTextNode(part.text));
      return;
    }
    const match = part.match, call = match.callsign;
    const span = document.createElement('span');
    span.className = 'ham-call ham-call-' + match.status.toLowerCase();
    if (sender && call.full === sender && partStart >= scoreStart) span.classList.add('ham-call-sender');
    span.textContent = part.text;
    span.dataset.call = call.full;
    span.dataset.home = call.homeCall;
    const entity = match.entity;
    const status = match.status === 'Known' ? 'in MASTER.SCP'
      : match.status === 'Own' ? 'your call' : 'unknown: maybe a decoding error';
    const country = entity
      ? 'Country: ' + entity.name + '; continent: ' + entity.continent + '; CQ zone: ' + entity.cqZone + '; ITU zone: ' + entity.ituZone
      : hamCallLoadState === 'ready' ? 'Country: unknown; no DXCC prefix match'
        : 'country data not loaded';
    span.title = country + '. Status: ' + status + '. Click: copy full callsign. Double-click: open QRZ.com.';
    span.setAttribute('role','link');
    fragment.appendChild(span);
  });
  el.replaceChildren(fragment);
}
function decBindCallActions(el) {
  if (el.dataset.hamCallActions === '1') return;
  el.dataset.hamCallActions = '1';
  el.addEventListener('click', (event) => {
    const span = event.target.closest && event.target.closest('.ham-call');
    if (!span || !el.contains(span) || !navigator.clipboard || !navigator.clipboard.writeText) return;
    navigator.clipboard.writeText(span.dataset.call).then(() => {
      span.classList.add('copied');
      setTimeout(() => span.classList.remove('copied'), 850);
    }).catch(() => {});
  });
  el.addEventListener('dblclick', (event) => {
    const span = event.target.closest && event.target.closest('.ham-call');
    if (!span || !el.contains(span)) return;
    event.preventDefault();
    if (span.dataset.home) window.open('https://www.qrz.com/db/' + span.dataset.home, '_blank', 'noopener,noreferrer');
  });
}
document.querySelectorAll('.cw-done').forEach(decBindCallActions);
decMyCallInput.addEventListener('change', () => {
  decMyCallInput.value = decMyCallInput.value.trim().toUpperCase().slice(0,20);
  try { localStorage.setItem(DEC_CALL_KEY, decMyCallInput.value); } catch(e) {}
  hamCallRefreshVisible();
});

