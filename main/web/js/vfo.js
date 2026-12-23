// SPDX-License-Identifier: GPL-3.0-only
// VFO Frequency & Rotary Controller Logic
let curFreqMain = 0;
let curFreqSub = 0;
let lastUserChangeMain = 0;
let lastUserChangeSub = 0;
let isUserEditingMain = false;
let isUserEditingSub = false;


// REC: keeps the last REC_SECONDS of each receiver's audio (after the L/R correction)
// and saves it as a mono 16-bit WAV on demand.
const REC_SECONDS = 30;
const recBuf = [null, null];   // Float32Array ring per receiver
let recPos = [0, 0], recFilled = [0, 0], recRate = 0;
function recFeed(channels, rate) {
  if (rate !== recRate) {      // (re)allocate when the sample rate is first known or changes
    recRate = rate;
    for (let i = 0; i < 2; i++) { recBuf[i] = new Float32Array(Math.round(rate * REC_SECONDS)); recPos[i] = 0; recFilled[i] = 0; }
  }
  for (let i = 0; i < 2; i++) {
    const src = channels[Math.min(i, channels.length - 1)];
    if (!src) continue;
    const ring = recBuf[i], n = ring.length;
    let p = recPos[i];
    for (let k = 0; k < src.length; k++) { ring[p] = src[k]; if (++p === n) p = 0; }
    recPos[i] = p;
    recFilled[i] = Math.min(n, recFilled[i] + src.length);
  }
}
function recSnapshot(idx) {
  const ring = recBuf[idx], n = recFilled[idx];
  if (!ring || n === 0) return null;
  const out = new Float32Array(n);
  const start = (recPos[idx] - n + ring.length) % ring.length;
  for (let i = 0; i < n; i++) out[i] = ring[(start + i) % ring.length];
  return out;
}
function encodeWav16(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 32768 : x * 32767, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}
function recSave(idx) {
  const btn = document.getElementById(idx ? 'btnRecSub' : 'btnRecMain');
  const samples = recSnapshot(idx);
  if (!samples) { btn.title = 'Audio stream has not started yet'; return; }
  const t = new Date(), z = (n) => String(n).padStart(2, '0');
  const stamp = t.getFullYear() + z(t.getMonth() + 1) + z(t.getDate()) + '_' + z(t.getHours()) + z(t.getMinutes()) + z(t.getSeconds());
  const hz = rxFreq(idx);
  const mode = rxMode(idx);
  const name = 'ftx1_' + (idx ? 'sub' : 'main') + '_' + stamp + (hz > 0 ? '_' + (hz / 1e6).toFixed(3) + 'MHz' : '') + '_' + mode + '.wav';
  const url = URL.createObjectURL(encodeWav16(samples, recRate));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  btn.classList.add('flash');
  setTimeout(() => btn.classList.remove('flash'), 400);
  btn.title = name + ' (' + (samples.length / recRate).toFixed(1) + ' s) saved';
}
document.getElementById('btnRecMain').addEventListener('click', () => recSave(0));
document.getElementById('btnRecSub').addEventListener('click', () => recSave(1));

const USER_CHANGE_HOLD_MS = 1500;

const freqMainDisplay = document.getElementById('freqMainDisplay');
const freqSubDisplay = document.getElementById('freqSubDisplay');
const freqMainInput = document.getElementById('freqMainInput');
const freqSubInput = document.getElementById('freqSubInput');
const modeSelectMain = document.getElementById('modeSelectMain');
const modeSelectSub = document.getElementById('modeSelectSub');
const modeBadgeMain = document.getElementById('modeBadgeMain');
const modeBadgeSub = document.getElementById('modeBadgeSub');

// The scope shows the audio spectrum, so its useful width depends on the mode. When a channel's mode
// changes, its SPAN is set to that mode's default; a SPAN chosen by hand stays until the mode changes again.
function defaultSpanForMode(mode) {
  if (mode.startsWith('CW')) return 1000;
  if (mode.startsWith('AM') || mode.includes('FM')) return 6000;
  return 3500;
}
function followModeSpan() {
  [0, 1].forEach((i) => {
    const mode = rxMode(i);
    if (mode === scopes[i].lastMode) return;
    scopes[i].lastMode = mode;
    const key = i ? 'spanSub' : 'spanMain';
    scopes[i].setSpan(uiPrefValues[key] ?? defaultSpanForMode(mode));
  });
}

const PREF_STEP_VALUES = [10, 100, 500, 1000, 5000, 10000, 12500, 20000, 25000, 100000, 1000000];
const STEP_DEFAULT = { CW: 10, SSB: 100, DATA: 100, AM: 1000, FM: 12500 };

function stepGroup(mode) {
  if (/^CW(?:-|$)/.test(mode)) return 'CW';
  if (/^(?:FM(?:-|$)|DATA-FM(?:-|$)|C4FM(?:-|$))/.test(mode)) return 'FM';
  if (/^(?:DATA(?:-|$)|RTTY(?:-|$)|PSK(?:-|$))/.test(mode)) return 'DATA';
  if (/^AM(?:-|$)/.test(mode)) return 'AM';
  return 'SSB';
}

// The STEP chosen by hand holds for the mode it was chosen in: every mode change (on the page or the radio) puts the
// mode's default step back (the owner's choice), so it is not saved
const stepChosen = [null, null];   // per receiver: { mode, value }

function getStep(sub, mode = (sub ? modeBadgeSub : modeBadgeMain).textContent) {
  const chosen = stepChosen[sub ? 1 : 0];
  return chosen && chosen.mode === mode ? chosen.value : STEP_DEFAULT[stepGroup(mode)];
}

function refreshStep(sub, mode = (sub ? modeBadgeSub : modeBadgeMain).textContent) {
  const side = sub ? 'Sub' : 'Main';
  const group = stepGroup(mode);
  const chosen = stepChosen[sub ? 1 : 0];
  if (chosen && chosen.mode !== mode) stepChosen[sub ? 1 : 0] = null;   // the mode changed: back to its default
  document.getElementById('stepGroup' + side).textContent = group;
  const value = getStep(sub, mode);
  document.getElementById('stepSel' + side).value = String(value);
}

// The step per receiver, the mode group's default (CW / SSB / DATA / AM / FM) after every mode change.
function initStepSelect(sub) {
  const side = sub ? 'Sub' : 'Main';
  document.getElementById('stepSel' + side).addEventListener('change', (e) => {
    // FTDX10 with VFO-B active: the MAIN panel works on VFO-B (panelVfo is not defined in the host test)
    const vfo = typeof panelVfo === 'function' ? panelVfo(sub) : sub;
    const mode = (vfo ? modeBadgeSub : modeBadgeMain).textContent;
    stepChosen[vfo ? 1 : 0] = { mode, value: Number(e.target.value) };
    refreshStep(vfo);
    if (typeof renderPanel === 'function') renderPanel();
  });
  refreshStep(sub);
}
initStepSelect(false);
initStepSelect(true);

function formatFreq(hz) {
  if (!hz || hz <= 0) return '  --.---.---';
  const s = String(Math.max(0, hz)).padStart(9, '0');
  const mhzVal = parseInt(s.slice(0, -6), 10);
  const mhzLen = Math.max(3, s.slice(0, -6).length);
  const mhz = String(mhzVal).padStart(mhzLen, ' ');
  const khz = s.slice(-6, -3);
  const hz3 = s.slice(-3);
  return mhz + '.' + khz + '.' + hz3;
}

function renderFreq(el, hz, sub) {
  if (!hz || hz <= 0) {
    el.innerHTML = '<span class="freq-seg freq-blank" data-step="100000000">&nbsp;</span>' +
                   '<span class="freq-seg freq-blank" data-step="10000000">&nbsp;</span>' +
                   '<span class="freq-seg" data-step="1000000">-</span>' +
                   '<span class="freq-dot">.</span>' +
                   '<span class="freq-seg" data-step="100000">-</span>' +
                   '<span class="freq-seg" data-step="10000">-</span>' +
                   '<span class="freq-seg" data-step="1000">-</span>' +
                   '<span class="freq-dot">.</span>' +
                   '<span class="freq-seg" data-step="100">-</span>' +
                   '<span class="freq-seg" data-step="10">-</span>' +
                   '<span class="freq-seg" data-step="1">-</span>' +
                   '<span class="freq-unit">MHz</span>';
    return;
  }
  const s = String(Math.max(0, hz)).padStart(9, '0');
  const mhzRaw = s.slice(0, -6);
  const khz = s.slice(-6, -3);
  const hz3 = s.slice(-3);
  const mhzVal = parseInt(mhzRaw, 10);
  const mhzLen = Math.max(3, mhzRaw.length);
  const mhzStr = String(mhzVal).padStart(mhzLen, ' ');

  // One span per digit; the wheel moves the digit under the pointer by that digit's place value
  const digits = (str, firstPlace) => {
    let out = '';
    for (let i = 0; i < str.length; i++) {
      const place = Math.round(firstPlace / Math.pow(10, i));
      const ch = str[i];
      const isBlank = ch === ' ';
      const displayChar = isBlank ? '&nbsp;' : ch;
      const cls = isBlank ? 'freq-seg freq-blank' : 'freq-seg';
      out += '<span class="' + cls + '" data-step="' + place + '" title="Wheel: ±' + fmtPlace(place) + '">' + displayChar + '</span>';
    }
    return out;
  };

  const mhzFirstPlace = Math.pow(10, 6 + mhzLen - 1);
  el.innerHTML = digits(mhzStr, mhzFirstPlace) +
                 '<span class="freq-dot">.</span>' + digits(khz, 100000) +
                 '<span class="freq-dot">.</span>' + digits(hz3, 100) +
                 '<span class="freq-unit">MHz</span>';
}

function fmtPlace(step) {
  if (step >= 1000000) return (step / 1000000) + ' MHz';
  if (step >= 1000) return (step / 1000) + ' kHz';
  return step + ' Hz';
}

// The card's title also shows its frequency (on a phone the large display is often scrolled out of view)
function updateFreqDisplay(sub, hz) {
  renderFreq(sub ? freqSubDisplay : freqMainDisplay, hz, sub);
  const label = document.getElementById(sub ? 'cardFreqSub' : 'cardFreqMain');
  if (label) label.textContent = hz > 0 ? formatFreq(hz).trim() : '';
}

function parseFreqInput(val) {
  const v = val.trim().replace(/,/g, '');
  if (!v) return 0;
  if (v.includes('.')) {
    return Math.round(parseFloat(v) * 1e6);
  }
  const n = parseInt(v, 10);
  if (n < 10000) {
    return n * 1000000;
  }
  return n;
}

// Serialized CAT Command Queue with Request Coalescing.
// The page never builds CAT strings: it sends settings (freq, mode, vol, ...) and named actions
// ('swap', 'copy_main_to_sub', 'copy_sub_to_main'); the firmware turns them into CAT commands.
let catBusy = false;
const catQueue = {
  action: [],
  main: {},
  sub: {}
};

async function processCatQueue() {
  if (catBusy) return;

  let payloadToSend = null;
  if (catQueue.action.length > 0) {
    payloadToSend = { action: catQueue.action.shift() };
  } else if (Object.keys(catQueue.main).length > 0) {
    payloadToSend = { target: 'main', ...catQueue.main };
    catQueue.main = {};
  } else if (Object.keys(catQueue.sub).length > 0) {
    payloadToSend = { target: 'sub', ...catQueue.sub };
    catQueue.sub = {};
  }

  if (!payloadToSend) return;

  catBusy = true;
  const feedback = document.getElementById('catCommandError');
  try {
    const response = await fetch('/cat', {
      method: 'POST',
      headers: CAT_POST_HEADERS,
      body: JSON.stringify(payloadToSend)
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    feedback.hidden = true;
  } catch (e) {
    feedback.textContent = 'CAT command failed: ' + e.message;
    feedback.hidden = false;
    console.error('CAT command error:', e);
  } finally {
    catBusy = false;
    if (catQueue.action.length > 0 || Object.keys(catQueue.main).length > 0 || Object.keys(catQueue.sub).length > 0) {
      setTimeout(processCatQueue, 20);
    }
  }
}

function sendCatCommand(payload) {
  if (payload.action) {
    catQueue.action.push(payload.action);
  } else if (payload.target === 'sub') {
    Object.assign(catQueue.sub, payload);
  } else {
    Object.assign(catQueue.main, payload);
  }
  processCatQueue();
}

let sendTimerMain = null;
let sendTimerSub = null;
let pendingFreqMain = 0;
let pendingFreqSub = 0;

function queueFreqSend(sub, hz) {
  const now = Date.now();
  if (sub) {
    lastUserChangeSub = now;
    curFreqSub = hz;
    pendingFreqSub = hz;
    updateFreqDisplay(true, hz);
    if (!sendTimerSub) {
      sendTimerSub = setTimeout(() => {
        const toSend = pendingFreqSub;
        sendTimerSub = null;
        sendCatCommand({ target: 'sub', freq: toSend });
      }, 50);
    }
  } else {
    lastUserChangeMain = now;
    curFreqMain = hz;
    pendingFreqMain = hz;
    updateFreqDisplay(false, hz);
    if (!sendTimerMain) {
      sendTimerMain = setTimeout(() => {
        const toSend = pendingFreqMain;
        sendTimerMain = null;
        sendCatCommand({ target: 'main', freq: toSend });
      }, 50);
    }
  }
}

// LOCK by MAIN's frequency (the owner's request, 2026-12-16): on this page only, the dial, wheel, step arrows and
// clicks on the scope / waterfall no longer move the frequency MAIN's panel tunes. A BAND choice turns the lock off
// and changes band; SET (direct entry) still works and keeps the lock, even into another band. The radio's own
// knob and the CAT programs (Log4OM, OmniRig) are not affected.
const vfoLockBtn = document.getElementById('vfoLockMain');
let vfoLock = false;
function vfoLockSet(on) {
  vfoLock = on;
  vfoLockBtn.setAttribute('aria-pressed', String(on));
  vfoLockBtn.classList.toggle('is-on', on);
}
vfoLockBtn.addEventListener('click', () => vfoLockSet(!vfoLock));
function vfoLocked(sub) { return vfoLock && sub === panelB(); }
function vfoLockRefused() {
  vfoLockBtn.classList.remove('is-refused');
  void vfoLockBtn.offsetWidth;   // restart the flash
  vfoLockBtn.classList.add('is-refused');
}

// how: 'set' (direct entry) and 'band' (BAND) go through the lock, every other change stops at it
async function setFreq(sub, hz, how) {
  if (hz <= 0) return;
  if (vfoLocked(sub) && how !== 'set' && how !== 'band') { vfoLockRefused(); return; }
  queueFreqSend(sub, hz);
}

async function stepFreq(sub, delta) {
  const cur = sub ? curFreqSub : curFreqMain;
  if (cur > 0) {
    const next = Math.max(100000, cur + delta);
    setFreq(sub, next);
  }
}

// Step arrows on the scope edges: one tuning step (the receiver's STEP) per press, repeating while held,
// as the ◀ ▶ buttons by the frequency. MAIN follows the panel's VFO (A or B on the FTDX10).
(function scopeStepArrows() {
  const fmtStep = (hz) => hz >= 1000 ? (hz / 1000) + ' kHz' : hz + ' Hz';
  document.querySelectorAll('.wf-step').forEach((btn) => {
    const sub = () => btn.dataset.side === 'Sub' ? true : panelB();
    const dir = Number(btn.dataset.dir);
    let delay = null, repeat = null;
    const once = () => stepFreq(sub(), dir * getStep(sub()));
    const stop = () => {
      clearTimeout(delay); clearInterval(repeat); delay = repeat = null;
      btn.classList.remove('is-held');
    };
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      btn.setPointerCapture?.(e.pointerId);
      btn.classList.add('is-held');
      once();
      delay = setTimeout(() => { repeat = setInterval(once, 150); }, 400);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => btn.addEventListener(t, stop));
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); once(); } });
    btn.addEventListener('pointerenter', () => {
      btn.title = (dir < 0 ? 'Down ' : 'Up ') + fmtStep(getStep(sub())) + ' (the STEP of this receiver). Hold to repeat';
    });
  });
})();

// ZIN (CW AUTO ZERO IN): the radio tunes the receiver onto the CW signal. The FTDX10 has one receiver,
// so its MAIN panel (VFO-A or VFO-B) always sends ZI0; the SUB button exists on the FTX-1 only.
function zinRefresh() {
  const isCw = (mode) => /^CW/.test(mode || '');
  document.getElementById('zinMain').disabled = !isCw(rxMode(0));
  document.getElementById('zinSub').disabled = !isCw(modeBadgeSub.textContent);
}
['Main', 'Sub'].forEach((side) => document.getElementById('zin' + side).addEventListener('click', () => {
  sendCatCommand({ target: side === 'Sub' ? 'sub' : 'main', zero_in: true });
}));

function updateModeButtons(sub, mode) {
  refreshStep(sub, mode);
  if (typeof zinRefresh === 'function') zinRefresh();   // not defined in the host test
  const containerId = sub ? 'modeBtnsSub' : 'modeBtnsMain';
  const container = document.getElementById(containerId);
  if (!container) return;
  const btns = container.querySelectorAll('.rig-btn');
  btns.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode.split(' ').includes(mode));
  });
  if (typeof renderPanel === 'function') renderPanel();
}

async function setMode(sub, mode) {
  const now = Date.now();
  if (sub) {
    lastUserChangeSub = now;
    modeBadgeSub.textContent = mode;
    modeSelectSub.value = mode;
    updateModeButtons(true, mode);
  } else {
    lastUserChangeMain = now;
    modeBadgeMain.textContent = mode;
    modeSelectMain.value = mode;
    updateModeButtons(false, mode);
  }
  sendCatCommand({ target: sub ? 'sub' : 'main', mode: mode });
}

// CW follows the usual sideband convention: below 10 MHz lower side (CW-L), otherwise CW-U
function setCwMode(sub) {
  const hz = sub ? curFreqSub : curFreqMain;
  return setMode(sub, hz > 0 && hz < 10000000 ? 'CW-L' : 'CW-U');
}

// Band memory, as the radio's band stack (Giorgio, 2026-12-23): BAND returns to the frequency and mode last used on
// that band by that receiver, kept in this browser. The first time on a band, the button's own frequency and mode.
const BAND_MEM_KEY = 'ftx1.bandmem';
let bandMem = { main: {}, sub: {} };
try {
  const saved = JSON.parse(localStorage.getItem(BAND_MEM_KEY) || '{}');
  for (const rx of ['main', 'sub']) if (saved[rx] && typeof saved[rx] === 'object') bandMem[rx] = saved[rx];
} catch (e) {}
function bandOf(hz) {
  // BAND_EDGES: the band list's edges (tx.js, later in the same script; this runs only on a BAND choice or page hide)
  const b = Object.entries(BAND_EDGES).find(([, [lo, hi]]) => hz >= lo && hz <= hi);
  return b ? b[0] : null;
}
// Note where this receiver is now, under its band (nothing outside the amateur bands)
function bandMemNote(sub) {
  const hz = sub ? curFreqSub : curFreqMain, band = bandOf(hz);
  if (!band) return;
  const mode = (sub ? modeBadgeSub : modeBadgeMain).textContent.trim();
  const known = [...modeSelectMain.options].some((o) => o.value === mode);
  bandMem[sub ? 'sub' : 'main'][band] = known ? { hz, mode } : { hz };
  try { localStorage.setItem(BAND_MEM_KEY, JSON.stringify(bandMem)); } catch (e) {}
}
window.addEventListener('pagehide', () => { bandMemNote(false); bandMemNote(true); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { bandMemNote(false); bandMemNote(true); }
});

async function setBand(sub, freq, mode) {
  if (vfoLocked(sub)) vfoLockSet(false);   // a new band: the lock was for the old frequency
  bandMemNote(sub);                        // the band being left
  const band = bandOf(freq), last = band && bandMem[sub ? 'sub' : 'main'][band];
  if (last && bandOf(last.hz) === band) {
    freq = last.hz;
    if (last.mode) mode = last.mode;
  }
  setFreq(sub, freq, 'band');
  if (mode) {
    await setMode(sub, mode);
  }
}

// Dial Rotary Knob Controller
function makeVfoDial(svgId, sub) {
  const svg = document.getElementById(svgId);
  const cx = 50, cy = 50, r = 44;

  // Knob outer body
  svgEl('circle', { cx: cx, cy: cy, r: r, fill: '#0f172a', stroke: '#334155', 'stroke-width': 3 }, svg);
  svgEl('circle', { cx: cx, cy: cy, r: r - 5, fill: '#1e293b', stroke: '#475569', 'stroke-width': 1 }, svg);

  // Knurl notches
  const notchGroup = svgEl('g', {}, svg);
  for (let i = 0; i < 24; i++) {
    const a = (i * 15) * Math.PI / 180;
    const x1 = cx + (r - 4) * Math.cos(a), y1 = cy + (r - 4) * Math.sin(a);
    const x2 = cx + (r - 1) * Math.cos(a), y2 = cy + (r - 1) * Math.sin(a);
    svgEl('line', { x1: x1, y1: y1, x2: x2, y2: y2, stroke: '#64748b', 'stroke-width': 1.5 }, notchGroup);
  }

  // Finger dimple and center cap
  const dimpleGroup = svgEl('g', {}, svg);
  svgEl('circle', { cx: cx, cy: cy - 24, r: 7.5, fill: '#020617', stroke: '#38bdf8', 'stroke-width': 1.2 }, dimpleGroup);
  svgEl('circle', { cx: cx, cy: cy, r: 14, fill: '#0f172a', stroke: '#334155', 'stroke-width': 2 }, svg);

  let angle = 0;
  let lastAngle = null;
  let angleAcc = 0;
  const DEG_PER_STEP = 12;

  function setAngle(deg) {
    angle = deg % 360;
    notchGroup.setAttribute('transform', 'rotate(' + angle.toFixed(1) + ' ' + cx + ' ' + cy + ')');
    dimpleGroup.setAttribute('transform', 'rotate(' + angle.toFixed(1) + ' ' + cx + ' ' + cy + ')');
  }

  function getAngleFromClient(clientX, clientY) {
    const rect = svg.getBoundingClientRect();
    const x = clientX - (rect.left + rect.width / 2);
    const y = clientY - (rect.top + rect.height / 2);
    return Math.atan2(y, x) * 180 / Math.PI;
  }

  let pointerId = null;

  function onPointerDown(e) {
    e.preventDefault();
    pointerId = e.pointerId;
    svg.setPointerCapture(e.pointerId);
    lastAngle = getAngleFromClient(e.clientX, e.clientY);
    angleAcc = 0;
  }

  function onPointerMove(e) {
    if (pointerId === null || e.pointerId !== pointerId || lastAngle === null) return;
    e.preventDefault();
    const currentAngle = getAngleFromClient(e.clientX, e.clientY);
    let delta = currentAngle - lastAngle;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    lastAngle = currentAngle;

    setAngle(angle + delta);
    angleAcc += delta;

    const steps = Math.trunc(angleAcc / DEG_PER_STEP);
    if (steps !== 0) {
      angleAcc -= steps * DEG_PER_STEP;
      const target = typeof sub === 'function' ? sub() : sub;   // MAIN dial: the active VFO (FTDX10 A/B)
      stepFreq(target, steps * getStep(target));
    }
  }

  function onPointerUp(e) {
    if (pointerId !== null && e.pointerId === pointerId) {
      try { svg.releasePointerCapture(pointerId); } catch (err) {}
      pointerId = null;
      lastAngle = null;
      angleAcc = 0;
    }
  }

  svg.addEventListener('pointerdown', onPointerDown);
  svg.addEventListener('pointermove', onPointerMove);
  svg.addEventListener('pointerup', onPointerUp);
  svg.addEventListener('pointercancel', onPointerUp);

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? -1 : 1;
    setAngle(angle + dir * DEG_PER_STEP);
    // The MAIN dial's sub is a function (the active VFO, FTDX10 A/B): passing it on as it was moved the knob only
    const target = typeof sub === 'function' ? sub() : sub;
    stepFreq(target, dir * getStep(target));
  }, { passive: false });
}

makeVfoDial('dialMain', () => panelB());
makeVfoDial('dialSub', true);

// Mini Knob Component for AF GAIN (Volume) and Squelch
function makeMiniKnob(svgId, valElId, sub, type, onChange) {
  const svg = document.getElementById(svgId);
  const valEl = document.getElementById(valElId);
  const cx = 30, cy = 30, r = 24;
  const START_DEG = -135, END_DEG = 135, SWEEP_DEG = 270;
  const color = sub ? '#10b981' : '#38bdf8';

  const pt = (deg, radius) => {
    const rad = (deg - 90) * Math.PI / 180;
    return [cx + radius * Math.cos(rad), cy + radius * Math.sin(rad)];
  };

  const [bx0, by0] = pt(START_DEG, r - 3), [bx1, by1] = pt(END_DEG, r - 3);
  svgEl('path', {
    d: 'M ' + bx0.toFixed(1) + ' ' + by0.toFixed(1) + ' A ' + (r - 3) + ' ' + (r - 3) + ' 0 1 1 ' + bx1.toFixed(1) + ' ' + by1.toFixed(1),
    fill: 'none', stroke: '#1e293b', 'stroke-width': 3, 'stroke-linecap': 'round'
  }, svg);

  const activeArc = svgEl('path', {
    d: 'M ' + bx0.toFixed(1) + ' ' + by0.toFixed(1) + ' A ' + (r - 3) + ' ' + (r - 3) + ' 0 0 1 ' + bx0.toFixed(1) + ' ' + by0.toFixed(1),
    fill: 'none', stroke: color, 'stroke-width': 3, 'stroke-linecap': 'round'
  }, svg);

  svgEl('circle', { cx: cx, cy: cy, r: r - 6, fill: '#0f172a', stroke: '#334155', 'stroke-width': 1.5 }, svg);
  svgEl('circle', { cx: cx, cy: cy, r: r - 9, fill: '#1e293b', stroke: '#475569', 'stroke-width': 0.8 }, svg);

  const pointerGroup = svgEl('g', {}, svg);
  svgEl('line', { x1: cx, y1: cy - 7, x2: cx, y2: cy - (r - 9), stroke: color, 'stroke-width': 2, 'stroke-linecap': 'round' }, pointerGroup);

  let currentVal = 0;
  let maxVal = 255;          // squelch: 100 on the FTDX10 (see applyRigProfile)
  let lastY = null;
  let lastChangeTime = 0;
  let pointerId = null;

  function updateVisual(val) {
    currentVal = Math.max(0, Math.min(maxVal, Math.round(val)));
    const frac = currentVal / maxVal;
    const deg = START_DEG + frac * SWEEP_DEG;
    pointerGroup.setAttribute('transform', 'rotate(' + deg.toFixed(1) + ' ' + cx + ' ' + cy + ')');

    const [ax, ay] = pt(deg, r - 3);
    const largeArc = (deg - START_DEG) > 180 ? 1 : 0;
    activeArc.setAttribute('d', 'M ' + bx0.toFixed(1) + ' ' + by0.toFixed(1) + ' A ' + (r - 3) + ' ' + (r - 3) + ' 0 ' + largeArc + ' 1 ' + ax.toFixed(1) + ' ' + ay.toFixed(1));

    if (valEl) {
      valEl.textContent = type === 'vol' ? currentVal + ' (' + Math.round(frac * 100) + '%)' : currentVal;
    }
  }

  function setValue(val, triggerChange) {
    updateVisual(val);
    if (triggerChange) {
      lastChangeTime = Date.now();
      if (onChange) onChange(currentVal);
    }
  }

  function onPointerDown(e) {
    e.preventDefault();
    pointerId = e.pointerId;
    svg.setPointerCapture(e.pointerId);
    lastY = e.clientY;
  }

  function onPointerMove(e) {
    if (pointerId === null || e.pointerId !== pointerId || lastY === null) return;
    e.preventDefault();
    const dy = lastY - e.clientY;
    lastY = e.clientY;
    if (dy !== 0) {
      setValue(currentVal + dy * 2, true);
    }
  }

  function onPointerUp(e) {
    if (pointerId !== null && e.pointerId === pointerId) {
      try { svg.releasePointerCapture(pointerId); } catch (err) {}
      pointerId = null;
      lastY = null;
    }
  }

  svg.addEventListener('pointerdown', onPointerDown);
  svg.addEventListener('pointermove', onPointerMove);
  svg.addEventListener('pointerup', onPointerUp);
  svg.addEventListener('pointercancel', onPointerUp);

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? -5 : 5;
    setValue(currentVal + dir, true);
  }, { passive: false });

  updateVisual(0);

  return {
    setValue: (val, isExternal) => {
      if (isExternal && Date.now() - lastChangeTime < USER_CHANGE_HOLD_MS) return;
      updateVisual(val);
    },
    getValue: () => currentVal,
    setMax: (max) => {
      if (max > 0 && max !== maxVal) { maxVal = max; updateVisual(currentVal); }
    }
  };
}

let lastUserChangeSqMain = 0;
let lastUserChangeSqSub = 0;
let lastUserChangeVolMain = 0;
let lastUserChangeVolSub = 0;

function queueKnobSend(sub, type, val) {
  const now = Date.now();
  if (type === 'sq') {
    if (sub) lastUserChangeSqSub = now;
    else lastUserChangeSqMain = now;
  } else if (type === 'vol') {
    if (sub) lastUserChangeVolSub = now;
    else lastUserChangeVolMain = now;
  }
  const payload = { target: sub ? 'sub' : 'main' };
  payload[type] = val;
  sendCatCommand(payload);
}

const knobVolMain = makeMiniKnob('knobVolMain', 'valVolMain', false, 'vol', (v) => queueKnobSend(false, 'vol', v));
const knobSqMain = makeMiniKnob('knobSqMain', 'valSqMain', false, 'sq', (v) => queueKnobSend(false, 'sq', v));
const knobVolSub = makeMiniKnob('knobVolSub', 'valVolSub', true, 'vol', (v) => queueKnobSend(true, 'vol', v));
const knobSqSub = makeMiniKnob('knobSqSub', 'valSqSub', true, 'sq', (v) => queueKnobSend(true, 'sq', v));

