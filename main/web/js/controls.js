// SPDX-License-Identifier: GPL-3.0-only
// ---- Front end (CAT PA / RA / RG / GT): pre-amp, attenuator, RF gain, AGC ----
// FTDX10: one receiver, IPO/AMP1/AMP2 and ATT 6/12/18 dB. FTX-1: RF gain and AGC per receiver, ATT ON/OFF, and
// the pre-amp per band (HF/50: IPO/AMP1/AMP2, VHF and UHF: OFF/ON, chosen from MAIN's frequency). The FTX-1
// keeps a separate IPO for SUB, but CAT "PA" reaches MAIN only (tested on the radio), so SUB has no AMP here.
const fe = {bands: 0, attMax: 0, last: {}};
const feEls = {
  ampMain: document.getElementById('feAmpMain'),
  att: document.getElementById('feAttMain'),
  agcMain: document.getElementById('feAgcMain'), agcSub: document.getElementById('feAgcSub'),
};
const knobRfgMain = makeMiniKnob('knobRfgMain', 'valRfgMain', false, 'rfg', (v) => queueKnobSend(false, 'rfg', v));
const knobRfgSub = makeMiniKnob('knobRfgSub', 'valRfgSub', true, 'rfg', (v) => queueKnobSend(true, 'rfg', v));
const FE_AGC = ['OFF', 'FAST', 'MID', 'SLOW', 'AUTO'];

function feBandOf(hz) {
  if (fe.bands < 3 || !(hz > 0)) return 0;
  return hz < 100e6 ? 0 : hz < 300e6 ? 1 : 2;
}

function feFill(sel, labels) {
  if (sel.dataset.labels === labels.join('|')) return;
  sel.dataset.labels = labels.join('|');
  sel.replaceChildren(...labels.map((l, i) => new Option(l, String(i))));
}

// Show a value from the radio unless this control was just changed here (the radio's answer follows).
function feShow(sel, key, value, label) {
  if (value === undefined || value === null || value < 0) { sel.disabled = true; return; }
  sel.disabled = false;
  if (document.activeElement === sel || Date.now() - (fe.last[key] || 0) < USER_CHANGE_HOLD_MS) return;
  const v = String(Math.min(value, sel.options.length - 1));
  if (sel.value !== v) sel.value = v;
  if (label) sel.options[sel.selectedIndex].textContent = label;
}

function feApply(d) {
  fe.bands = d.connected && Number.isInteger(d.pa_bands) ? d.pa_bands : 0;
  fe.attMax = Number.isInteger(d.att_max) ? d.att_max : 0;
  document.body.classList.toggle('has-fe', fe.bands > 0);
  if (!fe.bands) return;
  const band = feBandOf(d.freq_main);
  feEls.ampMain.dataset.band = band;
  feFill(feEls.ampMain, band === 0 ? ['IPO', 'AMP1', 'AMP2'] : ['OFF', 'ON']);
  feShow(feEls.ampMain, 'ampMain', Array.isArray(d.preamp) ? d.preamp[band] : -1);
  feFill(feEls.att, fe.attMax >= 3 ? ['OFF', '6 dB', '12 dB', '18 dB'] : ['OFF', 'ON']);
  feShow(feEls.att, 'att', d.att);
  [['agcMain', 0], ['agcSub', 1]].forEach(([k, i]) => {
    feFill(feEls[k], FE_AGC);
    const a = Array.isArray(d.agc) ? d.agc[i] : -1;
    // The radio answers AUTO as AUTO-FAST / -MID / -SLOW (4-6): show which one under AUTO.
    feEls[k].options[4].textContent = a >= 4 ? 'AUTO-' + ['FAST', 'MID', 'SLOW'][a - 4] : 'AUTO';
    feShow(feEls[k], k, a);
  });
  if (Array.isArray(d.rfg)) {
    if (d.rfg[0] >= 0) knobRfgMain.setValue(d.rfg[0], true);
    if (d.rfg[1] >= 0) knobRfgSub.setValue(d.rfg[1], true);
  }
}

feEls.ampMain.addEventListener('change', () => feSend('ampMain', false));
feEls.att.addEventListener('change', () => feSend('att', false));
feEls.agcMain.addEventListener('change', () => feSend('agcMain', false));
feEls.agcSub.addEventListener('change', () => feSend('agcSub', true));

function feSend(key, sub) {
  const sel = feEls[key];
  const v = Number(sel.value);
  fe.last[key] = Date.now();
  if (key.startsWith('amp')) {
    // The pre-amp is set per band on the FTX-1 (MAIN's band); pa_band is left out on the FTDX10.
    const band = Number(sel.dataset.band) || 0;
    sendCatCommand(fe.bands > 1 ? { target: 'main', preamp: v, pa_band: band } : { target: 'main', preamp: v });
  } else if (key === 'att') {
    sendCatCommand({ target: 'main', att: v });
  } else {
    sendCatCommand({ target: sub ? 'sub' : 'main', agc: v });
  }
}

// ---- Noise / IF (CAT NB NL NR RL BC IS): noise blanker, DNR, auto notch (DNF), IF shift per receiver ----
// FTDX10: NB and DNR have an ON/OFF switch plus a level (NB 0-10, DNR 1-15). FTX-1: the level is the switch
// (NB 1-10, DNR 1-10, 0 = OFF) and every control is separate for MAIN and SUB.
const nr = {max: 0, sw: false, last: {}, ifsTimer: [null, null]};
const nrEls = ['Main', 'Sub'].map(S => ({
  nb: document.getElementById('nrNb' + S), dnr: document.getElementById('nrDnr' + S),
  dnf: document.getElementById('nrDnf' + S), ifs: document.getElementById('nrIfs' + S),
  ifsVal: document.getElementById('nrIfsVal' + S), ifsZero: document.getElementById('nrIfsZero' + S),
}));

function nrLevels(first, last) {
  const out = [['-1', 'OFF']];
  for (let i = first; i <= last; i++) out.push([String(i), String(i)]);
  return out;
}

function nrFill(sel, items) {
  const key = items.map(i => i[0]).join('|');
  if (sel.dataset.items === key) return;
  sel.dataset.items = key;
  sel.replaceChildren(...items.map(([v, l]) => new Option(l, v)));
}

const nrHeld = key => Date.now() - (nr.last[key] || 0) < USER_CHANGE_HOLD_MS;
const ifsLabel = hz => (hz > 0 ? '+' : '') + hz + ' Hz';

function nrApply(d) {
  nr.max = d.connected && Number.isInteger(d.dnr_max) ? d.dnr_max : 0;
  nr.sw = d.nb_switch === true;
  document.body.classList.toggle('has-nr', nr.max > 0);
  if (!nr.max) return;
  nrEls.forEach((el, i) => {
    nrFill(el.nb, nrLevels(nr.sw ? 0 : 1, 10));
    nrFill(el.dnr, nrLevels(1, nr.max));
    const at = (k, arr) => Array.isArray(d[k]) ? d[k][i] : -1;
    const show = (sel, key, on, level) => {
      sel.disabled = on < 0;
      if (on < 0 || document.activeElement === sel || nrHeld(key + i)) return;
      const v = on > 0 && level >= 0 ? String(level) : '-1';
      if ([...sel.options].some(o => o.value === v)) sel.value = v;
    };
    show(el.nb, 'nb', at('nb'), at('nb_level'));
    show(el.dnr, 'dnr', at('dnr'), at('dnr_level'));
    const dnf = at('dnf');
    el.dnf.disabled = dnf < 0;
    if (dnf >= 0 && !nrHeld('dnf' + i)) {
      el.dnf.classList.toggle('active', dnf === 1);
      el.dnf.setAttribute('aria-pressed', dnf === 1 ? 'true' : 'false');
      el.dnf.textContent = dnf === 1 ? 'ON' : 'OFF';
    }
    const ifs = Array.isArray(d.ifs) ? d.ifs[i] : null;
    el.ifs.disabled = el.ifsZero.disabled = !Number.isInteger(ifs);
    if (Number.isInteger(ifs) && document.activeElement !== el.ifs && !nrHeld('ifs' + i)) {
      el.ifs.value = ifs;
      el.ifsVal.textContent = ifsLabel(ifs);
    }
  });
  fltApply(d);
}

nrEls.forEach((el, i) => {
  const target = i ? 'sub' : 'main';
  const level = (sel, key) => {
    const v = Number(sel.value);
    nr.last[key + i] = Date.now();
    const cmd = { target };
    cmd[key] = v >= 0 ? 1 : 0;
    if (v >= 0) cmd[key + '_level'] = v;
    sendCatCommand(cmd);
  };
  el.nb.addEventListener('change', () => level(el.nb, 'nb'));
  el.dnr.addEventListener('change', () => level(el.dnr, 'dnr'));
  el.dnf.addEventListener('click', () => {
    if (el.dnf.disabled) return;
    const on = el.dnf.getAttribute('aria-pressed') !== 'true';
    nr.last['dnf' + i] = Date.now();
    el.dnf.classList.toggle('active', on);
    el.dnf.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.dnf.textContent = on ? 'ON' : 'OFF';
    sendCatCommand({ target, dnf: on ? 1 : 0 });
  });
  const sendIfs = (hz) => {
    nr.last['ifs' + i] = Date.now();
    el.ifsVal.textContent = ifsLabel(hz);
    clearTimeout(nr.ifsTimer[i]);
    // One CAT write per pause while dragging, not one per 20 Hz step.
    nr.ifsTimer[i] = setTimeout(() => sendCatCommand({ target, ifs: hz }), 150);
  };
  el.ifs.addEventListener('input', () => sendIfs(Number(el.ifs.value)));
  const zero = () => { if (!el.ifs.disabled) { el.ifs.value = 0; sendIfs(0); } };
  el.ifs.addEventListener('dblclick', zero);
  el.ifsZero.addEventListener('click', zero);
});

// ---- Filter (CAT SH, RF): the width per receiver, as a step of the radio's bandwidth chart (code 1-23,
// 0 = the mode's default), and the FTDX10's roofing filter. The chart depends on the mode: SSB up to 4 kHz,
// CW / RTTY / DATA / PSK up to 4 kHz in narrower steps; AM and FM have fixed widths (no slider).
const FLT_SSB_HZ = [0, 300, 400, 600, 850, 1100, 1200, 1500, 1650, 1800, 1950, 2100, 2250, 2400, 2450, 2500,
                    2600, 2700, 2800, 2900, 3000, 3200, 3500, 4000];
const FLT_NARROW_HZ = [0, 50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800, 1200, 1400, 1700, 2000,
                       2400, 3000, 3200, 3500, 4000];
const fltChart = mode => /^(LSB|USB)$/.test(mode || '') ? FLT_SSB_HZ
  : /^(CW|RTTY|DATA-[LU]SB|PSK)/.test(mode || '') ? FLT_NARROW_HZ : null;
const fltLabel = (chart, code) => !chart ? 'fixed' : code === 0 ? 'default' : chart[code] + ' Hz';
const flt = {timer: [null, null], chart: [null, null]};
const fltEls = ['Main', 'Sub'].map(S => ({
  width: document.getElementById('fltWidth' + S), val: document.getElementById('fltWidthVal' + S),
}));
const fltRoof = document.getElementById('fltRoof');
const fltRoofBox = document.getElementById('fltRoofBox');
let fltRoofRadio = -1, fltRoofOpen = false;   // the radio's roofing filter; its list open (below)
// After a WIDTH move ROOF shows nothing (it no longer matches the width) until a ROOF pick or the radio's own change
let fltRoofLoose = -1;   // the radio's filter when WIDTH moved; -1 = ROOF shown normally

function fltApply(d) {
  fltEls.forEach((el, i) => {
    // FTDX10: one receiver, the active VFO's mode (MD0 / MD1 come as VFO-A / VFO-B)
    const mode = i ? d.mode_sub : d.dual_rx === false && d.rx_vfo === 'sub' ? d.mode_sub : d.mode_main;
    const code = Array.isArray(d.width) ? d.width[i] : -1;
    const chart = fltChart(mode);
    flt.chart[i] = chart;
    el.width.disabled = !chart || !Number.isInteger(code) || code < 0;
    if (chart) el.width.max = chart.length - 1;
    if (!Number.isInteger(code) || code < 0) { el.val.textContent = '--'; return; }
    if (nrHeld('w' + i)) return;   // not 'while focused': a slider keeps focus after a drag
    if (code > 0) el.width.value = Math.min(code, chart ? chart.length - 1 : 23);
    el.val.textContent = fltLabel(chart, code);
  });
  // FTDX10 roofing filter (the FTX-1 has no RF command: -1, hidden)
  const roof = Number.isInteger(d.roofing) ? d.roofing : -1;
  fltRoofBox.hidden = roof < 0;
  fltRoofRadio = roof;
  if (fltRoofLoose >= 0 && roof !== fltRoofLoose) fltRoofLoose = -1;   // changed on the radio: show it
  if (fltRoofLoose >= 0) { if (!fltRoofOpen) fltRoof.selectedIndex = -1; return; }
  if (roof > 0 && !nrHeld('roof') && !fltRoofOpen) fltRoof.value = String(roof);
}

fltEls.forEach((el, i) => {
  el.width.addEventListener('input', () => {
    const code = Number(el.width.value);
    nr.last['w' + i] = Date.now();
    el.val.textContent = fltLabel(flt.chart[i], code);
    if (!i && !fltRoofBox.hidden && fltRoofRadio > 0) { fltRoofLoose = fltRoofRadio; fltRoof.selectedIndex = -1; }
    clearTimeout(flt.timer[i]);
    // One CAT write per pause while dragging
    flt.timer[i] = setTimeout(() => sendCatCommand({ target: i ? 'sub' : 'main', width: code }), 150);
  });
});
// A drop-down sends no change when the filter already shown is picked again; the operator may want it sent again
// (after the WIDTH slider, for example). So while the list is open nothing is selected, and any pick, the same filter
// too, is a change that sends RF. Closed without a pick, it shows the radio's filter again (or nothing after a WIDTH move).
function fltRoofShow() {
  fltRoofOpen = false;
  if (fltRoof.selectedIndex < 0 && fltRoofRadio > 0 && fltRoofLoose < 0) fltRoof.value = String(fltRoofRadio);
}
fltRoof.addEventListener('pointerdown', () => { fltRoofOpen = true; fltRoof.selectedIndex = -1; });
fltRoof.addEventListener('blur', fltRoofShow);
fltRoof.addEventListener('cancel', fltRoofShow);   // the list closed without a pick, where the browser says so
fltRoof.addEventListener('change', () => {
  fltRoofOpen = false;
  if (fltRoof.selectedIndex < 0) return;
  fltRoofLoose = -1;
  nr.last.roof = Date.now();
  fltRoof.blur();
  sendCatCommand({ target: 'main', roofing: Number(fltRoof.value) });
});

// ---- Manual notch (CAT BP): ON/OFF button + frequency knob (10-3200 Hz, 10 Hz steps) ----
const NOTCH_MIN_HZ = 10, NOTCH_MAX_HZ = 3200;
let lastUserChangeNotchMain = 0;
let lastUserChangeNotchSub = 0;

function makeNotchKnob(svgId, valElId, sub, onChange) {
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
  const activeArc = svgEl('path', { d: '', fill: 'none', stroke: color, 'stroke-width': 3, 'stroke-linecap': 'round' }, svg);
  svgEl('circle', { cx: cx, cy: cy, r: r - 6, fill: '#0f172a', stroke: '#334155', 'stroke-width': 1.5 }, svg);
  svgEl('circle', { cx: cx, cy: cy, r: r - 9, fill: '#1e293b', stroke: '#475569', 'stroke-width': 0.8 }, svg);
  const pointerGroup = svgEl('g', {}, svg);
  svgEl('line', { x1: cx, y1: cy - 7, x2: cx, y2: cy - (r - 9), stroke: color, 'stroke-width': 2, 'stroke-linecap': 'round' }, pointerGroup);

  let hz = 1000, lastY = null, pointerId = null, lastChangeTime = 0;
  let pending = 0;                        // drag distance not yet turned into a step

  // The knob scale is logarithmic: a notch is tuned over a wide range but needs fine steps in the speech band
  const toFrac = (f) => Math.log(f / NOTCH_MIN_HZ) / Math.log(NOTCH_MAX_HZ / NOTCH_MIN_HZ);
  const fromFrac = (x) => NOTCH_MIN_HZ * Math.pow(NOTCH_MAX_HZ / NOTCH_MIN_HZ, Math.max(0, Math.min(1, x)));
  const snap = (f) => Math.max(NOTCH_MIN_HZ, Math.min(NOTCH_MAX_HZ, Math.round(f / 10) * 10));

  function updateVisual(f) {
    hz = snap(f);
    const frac = toFrac(hz);
    const deg = START_DEG + frac * SWEEP_DEG;
    pointerGroup.setAttribute('transform', 'rotate(' + deg.toFixed(1) + ' ' + cx + ' ' + cy + ')');
    const [ax, ay] = pt(deg, r - 3);
    const largeArc = (deg - START_DEG) > 180 ? 1 : 0;
    activeArc.setAttribute('d', 'M ' + bx0.toFixed(1) + ' ' + by0.toFixed(1) + ' A ' + (r - 3) + ' ' + (r - 3) + ' 0 ' + largeArc + ' 1 ' + ax.toFixed(1) + ' ' + ay.toFixed(1));
    svg.setAttribute('aria-valuenow', String(hz));
    if (valEl) valEl.textContent = hz + ' Hz';
  }

  function userSet(f) {
    const n = snap(f);
    if (n === hz) return;
    updateVisual(n);
    lastChangeTime = Date.now();
    if (onChange) onChange(hz);
  }

  // Drag: 1 px = 1/180 of the scale; wheel / arrow keys: one 10 Hz step (shift = x10)
  svg.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    pointerId = e.pointerId;
    svg.setPointerCapture(e.pointerId);
    lastY = e.clientY;
    pending = 0;
  });
  svg.addEventListener('pointermove', (e) => {
    if (pointerId === null || e.pointerId !== pointerId || lastY === null) return;
    e.preventDefault();
    pending += (lastY - e.clientY) / 180;
    lastY = e.clientY;
    const next = fromFrac(toFrac(hz) + pending);
    if (snap(next) !== hz) {
      pending = 0;
      userSet(next);
    }
  });
  const end = (e) => {
    if (pointerId !== null && e.pointerId === pointerId) {
      try { svg.releasePointerCapture(pointerId); } catch (err) {}
      pointerId = null;
      lastY = null;
      pending = 0;
    }
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    userSet(hz + (e.deltaY > 0 ? -10 : 10) * (e.shiftKey ? 10 : 1));
  }, { passive: false });
  svg.setAttribute('tabindex', '0');
  svg.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 100 : 10;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); userSet(hz + step); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); userSet(hz - step); }
  });

  updateVisual(hz);
  return {
    setValue(f, isExternal) {
      if (isExternal && Date.now() - lastChangeTime < USER_CHANGE_HOLD_MS) return;
      updateVisual(f);
    },
    getValue: () => hz
  };
}

function makeNotchControl(name, sub) {
  const btn = document.getElementById('notchBtn' + name);
  let on = false, lastBtnChange = 0, supported = true;
  const mark = notchMarks[sub ? 1 : 0];
  function show(v) {
    on = v;
    mark.on = v;
    btn.textContent = v ? 'ON' : 'OFF';
    btn.classList.toggle('active', v);
    btn.setAttribute('aria-pressed', v ? 'true' : 'false');
  }
  const knob = makeNotchKnob('knobNotch' + name, 'valNotch' + name, sub, (hz) => {
    mark.hz = hz;
    if (sub) lastUserChangeNotchSub = Date.now(); else lastUserChangeNotchMain = Date.now();
    sendCatCommand({ target: sub ? 'sub' : 'main', notch_hz: hz });
  });
  btn.addEventListener('click', () => {
    if (!supported) return;
    lastBtnChange = Date.now();
    show(!on);
    sendCatCommand({ target: sub ? 'sub' : 'main', notch: on ? 1 : 0 });
  });
  // mark.hz stays 0 (no line) until the radio has told us the real frequency
  return {
    // The manual notch does not exist in FM-type modes (the radio ignores BP there)
    setMode(modeName) {
      const ok = !/FM|C4FM/.test(modeName || '');
      if (ok === supported) return;
      supported = ok;
      btn.disabled = !ok;
      btn.title = ok ? '' : 'Manual notch is not available in FM modes';
      if (!ok) { show(false); mark.hz = 0; }
    },
    apply(isOn, hz) {
      if (!supported) return;
      if (isOn !== undefined && Date.now() - lastBtnChange > USER_CHANGE_HOLD_MS) show(!!isOn);
      if (hz) {
        knob.setValue(hz, true);
        mark.hz = knob.getValue();       // what the knob actually shows (it holds the user's value for a moment)
      }
    }
  };
}

const notchMain = makeNotchControl('Main', false);
const notchSub = makeNotchControl('Sub', true);

// After a VFO swap/copy the audio already buffered for a channel belongs to the old
// frequency: drop the FT8 slot audio and the waterfall history so nothing is
// decoded or displayed under the wrong dial frequency.
function resetChannelAudio(idx) {
  ft8Chans[idx].ring.fill(0);
  ft8Chans[idx].resampleAcc = 0;
  ft8Chans[idx].resampleSum = 0;
  ft8Chans[idx].resampleCount = 0;
  scopes[idx].clearWaterfall();
  // CW: new line, old audio dropped; the next CAT poll keeps the new frequency without a second break
  cwQsy(idx);
  if (cwReady) cwChans[idx].rxFreq = 0;
}

// FTDX10 (one receiver): the A/B key (VS) selects the VFO the radio receives and transmits on. The MAIN panel
// then shows and changes that VFO; the VFO-B card is hidden. The FTX-1 keeps its MAIN and SUB cards.
// Function declarations (hoisted): updateModeButtons may call renderPanel while the page script still loads.
function singleRx() { return document.body.classList.contains('single-rx'); }
function panelB() { return singleRx() && catRxVfo === 'sub'; }
function panelVfo(sub) { return sub || panelB(); }
// The receiver's frequency and mode for channel idx (0 = what the radio plays on MAIN)
function rxFreq(idx) { return (idx || panelB()) ? curFreqSub : curFreqMain; }
function rxMode(idx) { return ((idx || panelB()) ? modeBadgeSub : modeBadgeMain).textContent; }
var panelShownB = null;

function renderPanel() {
  try {
    renderPanelNow();
    zinRefresh();
  } catch (e) {
    if (!(e instanceof ReferenceError)) throw e;   // called before the page script finished loading
  }
}

// SWAP, A -> B and A <- B act on a double click (onDoubleClick below); their tooltips say so
const DOUBLE_HINT = ' (double-click or double-tap)';

function renderPanelNow() {
  const single = singleRx(), b = panelB();
  const card = document.querySelector('.main-card');
  card.classList.toggle('focus-b', b);
  document.getElementById('cardTitleMain').textContent = single ? (b ? 'VFO-B (A/B)' : 'VFO-A') : 'MAIN VFO-A';
  document.getElementById('vfdBezelMain').classList.toggle('vfo-active', single && !b && catRxVfo === 'main');
  document.getElementById('vfdBezelSub').classList.toggle('vfo-active', b);
  const swap = document.getElementById('btnSwapVfo');
  swap.innerHTML = single ? '<span class="vfo-op-icon">&#8645;</span> A / B' : '<span class="vfo-op-icon">&#8596;</span> SWAP (A &#8596; B)';
  // FTDX10: CAT VS moved the display but left the receiver on the old frequency, so A / B swaps the VFOs (SV)
  swap.title = (single ? 'A / B: swap VFO-A and VFO-B (SV). You hear the other frequency, and VFO-A, which remote PTT uses, takes it'
                       : 'Swap frequency and mode between MAIN and SUB (SV;)') + DOUBLE_HINT;
  if (!b) {
    if (panelShownB) {                 // back to VFO-A: repaint the panel with A's mode and step
      panelShownB = false;
      updateModeButtons(false, modeBadgeMain.textContent);
      if (document.activeElement !== modeSelectMain) modeSelectMain.value = modeBadgeMain.textContent;
    }
    panelShownB = false;
    return;
  }
  panelShownB = true;
  // VFO-B active: paint the MAIN panel with B's mode and step
  const mode = modeBadgeSub.textContent;
  document.querySelectorAll('#modeBtnsMain .rig-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode.split(' ').includes(mode));
  });
  if (document.activeElement !== modeSelectMain) modeSelectMain.value = mode;
  document.getElementById('stepGroupMain').textContent = stepGroup(mode);
  document.getElementById('stepSelMain').value = String(getStep(true, mode));
  if (!isUserEditingMain && !freqMainInput.value && curFreqSub > 0) freqMainInput.placeholder = (curFreqSub / 1e6).toFixed(3);
}

// The receiver moved to the other VFO: what MAIN plays (audio, FT8, scope) changes, so start them over
function panelVfoChanged() {
  resetChannelAudio(0);
  renderPanel();
}

// SWAP, A -> B and A <- B overwrite a VFO: they act on a double click (a double tap on a phone), a second click
// within DOUBLE_MS of the first, so a stray click or touch changes nothing. The first click only marks the button.
const DOUBLE_MS = 500;
function onDoubleClick(id, fn) {
  const btn = document.getElementById(id);
  let first = 0, timer = 0;
  const disarm = () => { first = 0; clearTimeout(timer); btn.classList.remove('dbl-armed'); };
  btn.addEventListener('click', () => {
    const now = performance.now();
    if (first && now - first <= DOUBLE_MS) { disarm(); fn(); return; }
    disarm();
    first = now;
    btn.classList.add('dbl-armed');
    timer = setTimeout(disarm, DOUBLE_MS);
  });
}

onDoubleClick('btnSwapVfo', () => {
  resetChannelAudio(0);
  resetChannelAudio(1);
  lastUserChangeMain = Date.now();
  lastUserChangeSub = Date.now();
  const tf = curFreqMain; curFreqMain = curFreqSub; curFreqSub = tf;
  updateFreqDisplay(false, curFreqMain);
  updateFreqDisplay(true, curFreqSub);
  const tm = modeBadgeMain.textContent;
  modeBadgeMain.textContent = modeBadgeSub.textContent;
  modeSelectMain.value = modeBadgeMain.textContent;
  updateModeButtons(false, modeBadgeMain.textContent);
  modeBadgeSub.textContent = tm;
  modeSelectSub.value = tm;
  updateModeButtons(true, tm);
  sendCatCommand({ action: 'swap' });
});

onDoubleClick('btnCopyAtoB', () => {
  resetChannelAudio(1);
  lastUserChangeSub = Date.now();
  curFreqSub = curFreqMain;
  updateFreqDisplay(true, curFreqSub);
  modeBadgeSub.textContent = modeBadgeMain.textContent;
  modeSelectSub.value = modeBadgeMain.textContent;
  updateModeButtons(true, modeBadgeMain.textContent);
  sendCatCommand({ action: 'copy_main_to_sub' });
});

onDoubleClick('btnCopyBtoA', () => {
  resetChannelAudio(0);
  lastUserChangeMain = Date.now();
  curFreqMain = curFreqSub;
  updateFreqDisplay(false, curFreqMain);
  modeBadgeMain.textContent = modeBadgeSub.textContent;
  modeSelectMain.value = modeBadgeSub.textContent;
  updateModeButtons(false, modeBadgeSub.textContent);
  sendCatCommand({ action: 'copy_sub_to_main' });
});

// Split: the radio's transmitter selection (FT), read back every 500 ms, so the button also follows
// the radio's own SPLIT key. Unknown (no CAT yet) leaves both buttons disabled.
const btnSplit = document.getElementById('btnSplit');
const btnSplitUp = document.getElementById('btnSplitUp');

function updateSplitButtons() {
  const known = catTxVfo === 'main' || catTxVfo === 'sub';
  btnSplit.disabled = btnSplitUp.disabled = !known;
  btnSplit.setAttribute('aria-pressed', catTxVfo === 'sub' ? 'true' : 'false');
  btnSplit.textContent = catTxVfo === 'sub' ? 'SPLIT ON' : 'SPLIT';
  btnSplit.title = (catTxVfo === 'sub' ? 'Split ON: transmitting on SUB. ' : 'Split OFF: transmitting on MAIN. ') +
    'Click to toggle (FT). Follows the radio\'s own SPLIT key. Selecting the transmitter never keys the radio';
}

btnSplit.addEventListener('click', () => {
  if (btnSplit.disabled) return;
  const on = catTxVfo !== 'sub';
  catTxVfo = on ? 'sub' : 'main';   // shown at once; the next CAT poll confirms it
  updateSplitButtons();
  sendCatCommand({ action: on ? 'split_on' : 'split_off' });
});

btnSplitUp.addEventListener('click', () => {
  if (btnSplitUp.disabled || !(curFreqMain > 0)) return;
  document.getElementById('btnCopyAtoB').click();   // SUB = MAIN, same mode
  curFreqSub = curFreqMain + 1000;
  updateFreqDisplay(true, curFreqSub);
  sendCatCommand({ target: 'sub', freq: curFreqSub });
  catTxVfo = 'sub';
  updateSplitButtons();
  sendCatCommand({ action: 'split_on' });
});

// VFO Display Font Persistence & Selector
const vfoFontSelect = document.getElementById('vfoFontSelect');
const vfdBezelMain = document.getElementById('vfdBezelMain');
const vfdBezelSub = document.getElementById('vfdBezelSub');
const FONT_CLASSES = ['font-chakra', 'font-chakra-italic', 'font-jetbrains', 'font-rajdhani', 'font-sharetech', 'font-system'];

function applyVfoFont(fontClass) {
  const elements = [vfdBezelMain, vfdBezelSub, freqMainDisplay, freqSubDisplay].filter(Boolean);
  FONT_CLASSES.forEach(c => {
    elements.forEach(el => el.classList.remove(c));
  });
  const targetClass = FONT_CLASSES.includes(fontClass) ? fontClass : 'font-chakra';
  elements.forEach(el => el.classList.add(targetClass));
  if (vfoFontSelect) vfoFontSelect.value = targetClass;
}

applyVfoFont('font-chakra');
vfoFontSelect.addEventListener('change', () => {
  const selected = vfoFontSelect.value;
  applyVfoFont(selected);
  queueUiPref('font', selected);
});

modeSelectMain.addEventListener('change', () => setMode(panelB(), modeSelectMain.value));
modeSelectSub.addEventListener('change', () => setMode(true, modeSelectSub.value));

function handleFreqWheel(e, sub) {
  e.preventDefault();
  const dir = e.deltaY < 0 ? 1 : -1;
  // The digit under the pointer decides the step (10 MHz ... 1 Hz); off the digits the step buttons apply
  const seg = e.target.closest ? e.target.closest?.('[data-step]') : null;
  let step = seg ? parseInt(seg.dataset.step, 10) : getStep(sub);
  if (!step || isNaN(step) || step <= 0) step = getStep(sub);
  stepFreq(sub, dir * step);
}

freqMainDisplay.addEventListener('wheel', (e) => handleFreqWheel(e, false), { passive: false });
freqSubDisplay.addEventListener('wheel', (e) => handleFreqWheel(e, true), { passive: false });

document.getElementById('formFreqMain').addEventListener('submit', (e) => {
  e.preventDefault();
  const hz = parseFreqInput(freqMainInput.value);
  if (hz > 0) {
    setFreq(panelB(), hz, 'set');   // SET goes through LOCK
    freqMainInput.value = '';
    freqMainInput.blur();
  }
});

document.getElementById('formFreqSub').addEventListener('submit', (e) => {
  e.preventDefault();
  const hz = parseFreqInput(freqSubInput.value);
  if (hz > 0) {
    setFreq(true, hz);
    freqSubInput.value = '';
    freqSubInput.blur();
  }
});

freqMainInput.addEventListener('focus', () => { isUserEditingMain = true; });
freqMainInput.addEventListener('blur', () => { isUserEditingMain = false; });
freqSubInput.addEventListener('focus', () => { isUserEditingSub = true; });
freqSubInput.addEventListener('blur', () => { isUserEditingSub = false; });

// ---- CAT console (in the CAT LOG): type commands, SEND. The board checks each against the allow-list and
// never transmits from here; the radio's answers show up in the log below. Up / Down recall earlier lines.
(function catConsole() {
  const form = document.getElementById('catConsoleForm');
  const input = document.getElementById('catConsoleInput');
  const info = document.getElementById('catConsoleInfo');
  const history = [];
  let pos = 0;
  form.addEventListener('submit', async () => {
    let line = input.value.trim().toUpperCase().replace(/\s+/g, '');
    if (!line) return;
    if (!line.endsWith(';')) line += ';';
    info.className = '';
    info.textContent = 'Sending…';
    try {
      const res = await fetch('/cat', { method: 'POST', headers: CAT_POST_HEADERS, body: JSON.stringify({ raw: line }) });
      const d = await res.json().catch(() => ({}));
      if (res.ok) {
        info.textContent = 'Sent ' + line;
        if (history[history.length - 1] !== line) history.push(line);
        if (history.length > 30) history.shift();
        pos = history.length;
        input.value = '';
      } else {
        info.className = 'err';
        info.textContent = 'Refused: ' + (d.message || ('HTTP ' + res.status));
      }
    } catch (e) {
      info.className = 'err';
      info.textContent = 'No connection to the board';
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (!history.length) return;
    e.preventDefault();
    pos = Math.max(0, Math.min(history.length, pos + (e.key === 'ArrowUp' ? -1 : 1)));
    input.value = pos < history.length ? history[pos] : '';
  });
})();

// ---- CAT LOG panel: polls GET /catlog once a second while the panel is open ----
(function catLog() {
  const section = document.getElementById('catLogSection');
  const list = document.getElementById('catLogList');
  const showPolls = document.getElementById('catLogPolls');
  const pause = document.getElementById('catLogPause');
  const info = document.getElementById('catLogInfo');
  const KIND = ['cmd', 'poll', 'answer', 'BLOCKED', 'WRITE ERROR'];
  const MAX_ROWS = 600;
  let seq = 0, busy = false, firstLoad = true;
  try { showPolls.checked = localStorage.getItem('ftx1.catLogPolls') === '1'; } catch (e) {}

  function fmt(ms) {
    const s = ms / 1000;
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = (s % 60).toFixed(3).padStart(6, '0');
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + sec;
  }
  function applyFilter() {
    for (const row of list.children) row.style.display = (!showPolls.checked && row.dataset.k === '1') ? 'none' : '';
  }
  function add(e) {
    const [s, ms, dir, kind, text] = e;
    const row = document.createElement('div');
    row.className = 'catlog-row k' + kind;
    row.dataset.k = String(kind);
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = fmt(ms) + '  ';
    row.appendChild(t);
    row.appendChild(document.createTextNode((dir === 'R' ? '\u2190 ' : '\u2192 ') + text +
      (kind === 3 || kind === 4 ? '   [' + KIND[kind] + ']' : '')));
    if (!showPolls.checked && kind === 1) row.style.display = 'none';
    list.appendChild(row);
  }
  async function poll() {
    if (rebooting || txNetworkQuiet || busy || !section.open || pause.checked) return;
    busy = true;
    try {
      const nearBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 20;
      for (let i = 0; i < 4; i++) {   // catch up after a pause, 64 entries per answer
        if (rebooting) return;
        const d = await pollDeviceJson('/catlog?since=' + seq);
        if (!d) break;
        if (d.seq < seq) { list.textContent = ''; }          // the device rebooted: start over
        d.e.forEach(add);
        seq = d.seq;
        if (d.e.length < 64) break;
      }
      while (list.children.length > MAX_ROWS) list.removeChild(list.firstChild);
      if (nearBottom || firstLoad) list.scrollTop = list.scrollHeight;
      firstLoad = false;
      info.textContent = list.children.length + ' entries (time = device uptime)';
    } catch (e) {
      info.textContent = 'CAT log unavailable: ' + e.message;
    } finally {
      busy = false;
    }
  }
  showPolls.addEventListener('change', () => {
    try { localStorage.setItem('ftx1.catLogPolls', showPolls.checked ? '1' : '0'); } catch (e) {}
    applyFilter();
    list.scrollTop = list.scrollHeight;
  });
  document.getElementById('catLogClear').addEventListener('click', () => { list.textContent = ''; });
  section.addEventListener('toggle', () => { if (section.open) poll(); });
  setInterval(poll, 1000);
})();


// ---- Mouse wheel on every slider (a PC with a mouse): one notch moves it one step, up = more. It works as a drag
// does (the input and change events), so each slider sends or saves what it would after a drag. A touch screen
// keeps its own behaviour. A trackpad's small deltas are added up to one notch.
const SLIDER_WHEEL_NOTCH = 50;   // pixels of deltaY in one wheel notch (pixel mode; a line or page mode is one notch)
const sliderWheelOk = window.matchMedia ? window.matchMedia('(hover: hover) and (pointer: fine)') : { matches: true };
const sliderWheelSum = new WeakMap();
document.addEventListener('wheel', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || el.type !== 'range' || el.disabled || !sliderWheelOk.matches) return;
  e.preventDefault();   // the page does not scroll under a slider
  let sum = (sliderWheelSum.get(el) || 0) + (e.deltaMode === 0 ? e.deltaY : Math.sign(e.deltaY) * SLIDER_WHEEL_NOTCH);
  const notches = Math.trunc(sum / SLIDER_WHEEL_NOTCH);
  sum -= notches * SLIDER_WHEEL_NOTCH;
  sliderWheelSum.set(el, sum);
  if (!notches) return;
  const before = el.value;
  if (notches < 0) el.stepUp(-notches); else el.stepDown(notches);
  if (el.value === before) return;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, { passive: false, capture: true });
