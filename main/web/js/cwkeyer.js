// SPDX-License-Identifier: MIT
// ---- CW keyer panel (docs/cw-keyer-plan.md): paddles on the screen (or Ctrl left / right on a PC), macros M1–M8
// and free text. The keyer runs here and sends whole elements (start, length) over the TX WebSocket (binary type 5);
// the board plays them a fixed delay later on the DTR / RTS line of the radio's Standard COM Port, behind the TX
// password, the heartbeat, the TX time limit and SWR protection. The sidetone is played here at once.
// The iambic logic is a port of CwKeyer.java from YO9VA's Yaesu-FTX1-CAT-Control (MIT), see NOTICE.

// Pure part (no DOM): Morse table, text to elements, the iambic / straight keyer, the frame encoder.
const CwKeyerCore = (() => {
  const MORSE = {
    A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-',
    L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-',
    W: '.--', X: '-..-', Y: '-.--', Z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-',
    5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.', '.': '.-.-.-', ',': '--..--', '?': '..--..',
    '/': '-..-.', '=': '-...-', '+': '.-.-.', '-': '-....-', "'": '.----.', '(': '-.--.', ')': '-.--.-',
    ':': '---...', ';': '-.-.-.', '@': '.--.-.', '!': '-.-.--', '&': '.-...',
  };
  const DOWN_MAX_MS = 400, DOWN_MIN_MS = 10;   // the board's limits (main/cw_sched.h)
  const FRAME_MAX = 64, BURST_IDLE_MS = 1000;

  // Text to elements [{start, down}] in ms from the first, at wpm (PARIS: a dot is 1200 / wpm ms).
  // Unknown characters are skipped; spaces are word gaps.
  function textElements(text, wpm) {
    const dot = 1200 / wpm, out = [];
    let t = 0, gap = 0;
    for (const ch of String(text).toUpperCase()) {
      if (ch === ' ') { if (out.length) gap = 7 * dot; continue; }
      const code = MORSE[ch];
      if (!code) continue;
      if (out.length) t += Math.max(gap, 3 * dot);
      for (let i = 0; i < code.length; i++) {
        if (i) t += dot;
        const down = code[i] === '.' ? dot : 3 * dot;
        out.push({ start: t, down });
        t += down;
      }
      gap = 0;
    }
    return out;
  }

  // Iambic A / B and straight key. Times are performance.now() ms. paddle() and step() return the elements that
  // start (iambic: decided at their start; straight: known when the key comes up, or at the 400 ms cap).
  class Keyer {
    constructor() {
      this.dot = 60; this.modeB = true; this.rev = false; this.straight = false;
      this.left = false; this.right = false;
      this.dotIntent = false; this.dashIntent = false;   // a short touch is never lost
      this.memory = 0; this.last = 2; this.cur = 0;        // 1 dot, 2 dash
      this.busyUntil = 0; this.squeezed = false; this.keyDownAt = null;
    }
    setWpm(wpm) { this.dot = 1200 / wpm; }
    dotHeld() { return this.rev ? this.right : this.left; }
    dashHeld() { return this.rev ? this.left : this.right; }
    busy(t) { return this.cur !== 0 && t < this.busyUntil; }
    paddle(side, down, t) {
      if (side === 'L') this.left = down; else this.right = down;
      if (this.straight) {
        const held = this.left || this.right;
        if (held && this.keyDownAt === null) { this.keyDownAt = t; return []; }
        if (!held && this.keyDownAt !== null) {
          const start = this.keyDownAt;
          this.keyDownAt = null;
          if (start < 0) return [];   // already sent at the cap
          return [{ start, down: Math.min(DOWN_MAX_MS, Math.max(DOWN_MIN_MS, t - start)) }];
        }
        return [];
      }
      if (down) {
        const kind = (side === 'L') !== this.rev ? 1 : 2;
        if (kind === 1) this.dotIntent = true; else this.dashIntent = true;
        if (this.busy(t) && kind !== this.cur) this.memory = kind;   // the other paddle during an element
      }
      if (this.dotHeld() && this.dashHeld()) this.squeezed = true;
      return this.step(t);
    }
    // The next time step() must run, or null
    next() {
      if (this.straight) return this.keyDownAt !== null && this.keyDownAt >= 0 ? this.keyDownAt + DOWN_MAX_MS : null;
      return this.cur ? this.busyUntil : null;
    }
    step(t) {
      if (this.straight) {
        if (this.keyDownAt !== null && this.keyDownAt >= 0 && t >= this.keyDownAt + DOWN_MAX_MS) {
          const start = this.keyDownAt;
          this.keyDownAt = -1;   // capped: nothing more until the key comes up
          return [{ start, down: DOWN_MAX_MS }];
        }
        return [];
      }
      if (this.busy(t)) return [];
      const dotA = this.dotHeld() || this.dotIntent, dashA = this.dashHeld() || this.dashIntent;
      // Iambic B: a squeeze released during the element still sends the other element once
      if (this.modeB && this.squeezed && this.cur && !this.memory && !this.dotHeld() && !this.dashHeld()) {
        this.memory = this.cur === 1 ? 2 : 1;
      }
      let el = 0;
      if (dotA && dashA) el = this.last === 1 ? 2 : 1;
      else if (dotA) el = 1;
      else if (dashA) el = 2;
      else if (this.memory) el = this.memory;
      // Keep the rhythm when the timer ran a little late; after a pause, start now
      const start = this.cur && t - this.busyUntil < this.dot ? this.busyUntil : t;
      this.dotIntent = this.dashIntent = false;
      this.memory = 0;
      if (!el) { this.cur = 0; this.squeezed = false; return []; }
      this.cur = this.last = el;
      this.squeezed = this.dotHeld() && this.dashHeld();
      const down = el === 1 ? this.dot : 3 * this.dot;
      this.busyUntil = start + down + this.dot;
      return [{ start, down }];
    }
    release() { this.left = this.right = false; this.dotIntent = this.dashIntent = false; this.memory = 0; }
  }

  // One binary type-5 frame: [5, flags | line << 3 | d << 5, burst LE16, n, n × {start_ms LE32, down_ms LE16}]
  function frame(flags, line, delayMs, burst, elems) {
    const b = new Uint8Array(5 + 6 * elems.length), v = new DataView(b.buffer);
    b[0] = 5;
    b[1] = flags | (line << 3) | (Math.round((delayMs - 100) / 50) << 5);
    v.setUint16(2, burst & 0xffff, true);
    b[4] = elems.length;
    elems.forEach((e, i) => {
      v.setUint32(5 + 6 * i, e.start_ms, true);
      v.setUint16(9 + 6 * i, e.down_ms, true);
    });
    return b;
  }

  // Bursts: element times relative to the burst's first element, in whole ms, a space always left between two
  class Bursts {
    constructor() { this.id = 0; this.t0 = null; this.prevEnd = -1; this.lastEnd = -Infinity; }
    // Elements (page time) to wire elements; first = a new burst starts with them
    take(elems, forceNew) {
      const out = [];
      let first = false;
      for (const e of elems) {
        if (forceNew || this.t0 === null || e.start - this.lastEnd > BURST_IDLE_MS) {
          this.id = (this.id + 1) & 0xffff;
          this.t0 = e.start;
          this.prevEnd = -1;
          first = true;
          forceNew = false;
        }
        let start_ms = Math.round(e.start - this.t0);
        if (start_ms <= this.prevEnd) start_ms = this.prevEnd + 1;
        const down_ms = Math.min(DOWN_MAX_MS, Math.max(DOWN_MIN_MS, Math.round(e.down)));
        out.push({ start_ms, down_ms });
        this.prevEnd = start_ms + down_ms;
        this.lastEnd = Math.max(this.lastEnd, e.start + e.down);
      }
      return { first, elems: out };
    }
    close() { this.t0 = null; }
  }

  return { MORSE, textElements, Keyer, frame, Bursts, FRAME_MAX, DOWN_MAX_MS };
})();

// ---- Settings (GET / POST /cwcfg, kept on the board) ----
const CWK_FLAG_FIRST = 1, CWK_FLAG_LAST = 2, CWK_FLAG_STOP = 4;
const CWK_LINES = { auto: 0, rts: 1, dtr: 2 };
let cwkCfg = null;          // null until /cwcfg answered (an older firmware has none: no panel)
let cwkSaveTimer = null;
const cwkSec = document.getElementById('cwKeySec');
const cwkInfo = document.getElementById('cwkInfo');
const cwkState = document.getElementById('cwkState');
const cwkDit = document.getElementById('cwkDit');
const cwkDah = document.getElementById('cwkDah');
const cwkText = document.getElementById('cwkText');
const cwkCall = document.getElementById('cwkCall');
const cwkTraining = document.getElementById('cwkTraining');
const cwkWpmOut = document.getElementById('cwkWpm');
const cwkPanelBox = document.getElementById('cwkPanelShown');
const cwkForm = document.getElementById('cwkForm');
const cwkMacroBtns = [...document.querySelectorAll('[data-cwk-macro]')];

function cwkApplyCfg() {
  if (!cwkCfg) return;
  cwkSec.hidden = !cwkCfg.panel || txPanel.hidden;
  cwkPanelBox.checked = cwkCfg.panel;
  cwkKeyer.setWpm(cwkCfg.wpm);
  cwkKeyer.modeB = cwkCfg.mode === 'B';
  cwkKeyer.straight = cwkCfg.mode === 'S';
  cwkKeyer.rev = cwkCfg.rev;
  cwkWpmOut.textContent = `${cwkCfg.wpm} WPM`;
  cwkDit.textContent = cwkCfg.mode === 'S' ? 'KEY' : cwkCfg.rev ? 'DAH' : 'DIT';
  cwkDah.textContent = cwkCfg.mode === 'S' ? 'KEY' : cwkCfg.rev ? 'DIT' : 'DAH';
  cwkMacroBtns.forEach((btn) => {
    const i = Number(btn.dataset.cwkMacro);
    btn.textContent = cwkCfg.macros[i].t || `M${i + 1}`;
    btn.title = cwkCfg.macros[i].x;
    btn.disabled = !cwkCfg.macros[i].x;
  });
  if (cwkForm && !cwkForm.contains(document.activeElement)) cwkFillForm();
}

function cwkFillForm() {
  const f = cwkForm.elements;
  f.wpm.value = cwkCfg.wpm;
  f.mode.value = cwkCfg.mode;
  f.rev.checked = cwkCfg.rev;
  f.line.value = cwkCfg.line;
  f.delay.value = cwkCfg.delay;
  f.pitch.value = cwkCfg.pitch;
  f.vol.value = cwkCfg.vol;
  cwkCfg.macros.forEach((m, i) => { f[`t${i}`].value = m.t; f[`x${i}`].value = m.x; });
}

function cwkSave() {
  clearTimeout(cwkSaveTimer);
  cwkSaveTimer = setTimeout(async () => {
    cwkSaveTimer = null;
    if (cwkBusy()) { cwkSave(); return; }   // no flash write while keying (the board answers 503)
    try {
      const res = await fetch('/cwcfg', { method: 'POST', headers: CAT_POST_HEADERS, body: JSON.stringify(cwkCfg) });
      if (res.status === 503) { cwkSave(); return; }
      if (!res.ok) throw new Error(await res.text());
      document.getElementById('cwkSaved').textContent = 'Saved on the board';
    } catch (e) {
      document.getElementById('cwkSaved').textContent = `Not saved: ${e.message || e}`;
    }
  }, 600);
}

function cwkUnavailable() {
  cwkPanelBox.closest('label').hidden = true;
  settingsDlg.querySelector('[data-tab="cw"]').hidden = true;
}

async function cwkLoad() {
  try {
    const res = await fetch('/cwcfg', { cache: 'no-store' });
    if (res.status === 404) { cwkUnavailable(); return; }   // older firmware
    if (!res.ok) throw new Error(res.status);
    const cfg = await res.json();
    // A board without the CW keyer settings answers something else: no panel then
    if (!cfg || !Number.isInteger(cfg.wpm) || !Array.isArray(cfg.macros) || cfg.macros.length !== 8) {
      cwkUnavailable();
      return;
    }
    cwkCfg = cfg;
    cwkApplyCfg();
  } catch (e) {
    setTimeout(cwkLoad, 5000);
  }
}

// ---- Sidetone: an oscillator gated with 5 ms ramps, scheduled from the elements' page times ----
let cwkAudio = null, cwkGain = null;
function cwkSidetone(elems) {
  if (!cwkCfg || !cwkCfg.vol || !elems.length) return;
  try {
    if (!cwkAudio) {
      cwkAudio = new AudioContext();
      const osc = cwkAudio.createOscillator();
      cwkGain = cwkAudio.createGain();
      cwkGain.gain.value = 0;
      osc.connect(cwkGain).connect(cwkAudio.destination);
      osc.start();
      cwkAudio.osc = osc;
    }
    if (cwkAudio.state === 'suspended') cwkAudio.resume();
    cwkAudio.osc.frequency.value = cwkCfg.pitch;
    const level = 0.3 * cwkCfg.vol / 100, now = performance.now(), ct = cwkAudio.currentTime, g = cwkGain.gain;
    for (const e of elems) {
      const on = ct + Math.max(0, e.start - now) / 1000, off = on + e.down / 1000;
      g.setValueAtTime(0, on);
      g.linearRampToValueAtTime(level, on + 0.005);
      g.setValueAtTime(level, off);
      g.linearRampToValueAtTime(0, off + 0.005);
    }
  } catch (e) { /* no audio: the keyer still works */ }
}
// Straight key: the tone follows the key at once (its element is sent when the key comes up)
function cwkSidetoneGate(on) {
  if (!cwkCfg || !cwkCfg.vol) return;
  if (on) {
    cwkSidetone([{ start: performance.now(), down: CwKeyerCore.DOWN_MAX_MS }]);
  } else {
    cwkSidetoneStop();
  }
}
function cwkSidetoneStop() {
  if (!cwkGain) return;
  const g = cwkGain.gain, t = cwkAudio.currentTime;
  g.cancelScheduledValues(t);
  g.setValueAtTime(0, t);
}

// ---- Sending ----
const cwkKeyer = new CwKeyerCore.Keyer();
const cwkBursts = new CwKeyerCore.Bursts();
let cwkTimer = null, cwkMacro = null, cwkLastSend = -Infinity, cwkSession = false, cwkFeed = null;

function cwkCanSend() {
  return !cwkTraining.checked && txAuthenticated && txSocket?.readyState === WebSocket.OPEN;
}
// A CW session open on the board, a burst just sent or a macro running: keep the heartbeat and the network quiet
function cwkBusy() {
  return cwkSession || cwkMacro !== null || performance.now() - cwkLastSend < 2500;
}

function cwkSendFrame(flags, wire) {
  if (!cwkCanSend()) return false;
  const line = CWK_LINES[cwkCfg.line] ?? 0;
  txSocket.send(CwKeyerCore.frame(flags, line, cwkCfg.delay, cwkBursts.id, wire));
  cwkLastSend = performance.now();
  if (!txNetworkQuiet) txNetworkQuiet = true;
  return true;
}

function cwkEmit(elems) {
  if (!elems.length) return;
  if (!cwkKeyer.straight) cwkSidetone(elems);
  if (cwkTraining.checked) return;
  if (!cwkCanSend()) { cwkInfo.textContent = 'Authorize TX (TX panel) to transmit, or tick Training'; return; }
  const { first, elems: wire } = cwkBursts.take(elems, false);
  cwkSendFrame(first ? CWK_FLAG_FIRST : 0, wire);
}

function cwkSchedule() {
  clearTimeout(cwkTimer);
  const at = cwkKeyer.next();
  if (at === null) return;
  cwkTimer = setTimeout(() => { cwkEmit(cwkKeyer.step(performance.now())); cwkSchedule(); },
                        Math.max(0, at - performance.now()));
}

function cwkPaddle(side, down) {
  if (!cwkCfg) return;
  if (down && cwkMacro) cwkStop('Macro stopped by the paddles');
  const held = cwkKeyer.left || cwkKeyer.right;
  const elems = cwkKeyer.paddle(side, down, performance.now());
  if (cwkKeyer.straight && held !== (cwkKeyer.left || cwkKeyer.right)) cwkSidetoneGate(!held);
  cwkEmit(elems);
  cwkSchedule();
}

// Macros and free text: elements sent ahead in frames, about 3 s of CW at a time (the board's queue holds 512)
function cwkExpand(text) {
  const call = cwkCall.value.trim().toUpperCase();
  return String(text).replace(/\{mycall\}/gi, decMyCall()).replace(/\{call\}/gi, call)
    .replace(/\{rig\}/gi, (lastCatState?.rig || '').replace('-', ''));
}
function cwkSendText(text) {
  if (!cwkCfg) return;
  if (/\{call\}/i.test(text) && !cwkCall.value.trim()) { cwkInfo.textContent = 'Enter the call (To) first'; return; }
  if (/\{mycall\}/i.test(text) && !decMyCall()) { cwkInfo.textContent = 'Set My call (Settings → FT8) first'; return; }
  if (cwkMacro) cwkStop('');
  const elems = CwKeyerCore.textElements(cwkExpand(text), cwkCfg.wpm);
  if (!elems.length) return;
  if (!cwkTraining.checked && !cwkCanSend()) { cwkInfo.textContent = 'Authorize TX (TX panel) to transmit, or tick Training'; return; }
  const t0 = performance.now() + 50;
  cwkMacro = { elems: elems.map((e) => ({ start: t0 + e.start, down: e.down })), sent: 0, first: true };
  cwkInfo.textContent = `Sending: ${cwkExpand(text).toUpperCase()}`;
  cwkFeedMacro();
  if (!cwkFeed) cwkFeed = pageInterval(cwkFeedMacro, 250);
}
function cwkFeedMacro() {
  const m = cwkMacro;
  if (!m) return;
  const now = performance.now();
  if (m.sent >= m.elems.length) {
    const last = m.elems[m.elems.length - 1];
    if (now > last.start + last.down) { cwkMacro = null; clearPageInterval(cwkFeed); cwkFeed = null; }
    return;
  }
  const ahead = [];
  while (m.sent + ahead.length < m.elems.length && ahead.length < CwKeyerCore.FRAME_MAX &&
         m.elems[m.sent + ahead.length].start < now + 3000) ahead.push(m.elems[m.sent + ahead.length]);
  if (!ahead.length) return;
  cwkSidetone(ahead);
  m.sent += ahead.length;
  if (cwkTraining.checked) return;
  const { first, elems: wire } = cwkBursts.take(ahead, m.first);
  m.first = false;
  const flags = (first ? CWK_FLAG_FIRST : 0) | (m.sent >= m.elems.length ? CWK_FLAG_LAST : 0);
  if (!cwkSendFrame(flags, wire)) cwkStop('TX connection lost');
}

// STOP: the board empties its queue and raises the line at once; the macro and the sidetone end here
function cwkStop(why) {
  cwkMacro = null;
  clearPageInterval(cwkFeed);
  cwkFeed = null;
  cwkKeyer.release();
  clearTimeout(cwkTimer);
  cwkSidetoneStop();
  cwkBursts.close();
  if (txSocket?.readyState === WebSocket.OPEN && txAuthenticated) {
    txSocket.send(CwKeyerCore.frame(CWK_FLAG_STOP, 0, 200, cwkBursts.id, []));
  }
  if (why !== undefined) cwkInfo.textContent = why;
}

// The board's TX state (tx.js, each status message; null when the TX connection closes)
function cwkTxState(state) {
  if (!state) {
    cwkSession = false;
    if (cwkMacro) cwkStop('TX connection lost');
    cwkState.textContent = '';
    return;
  }
  cwkSession = state.cw === true;
  if (state.error && (cwkMacro || performance.now() - cwkLastSend < 2500)) {
    cwkStop(state.error);
  }
  const radio = state.cw_port === false ? 'no keying port' : state.cw_menu === 'OFF' ? 'PC KEYING OFF'
    : state.cw_menu ? `PC KEYING ${state.cw_menu}` : '';
  const bk = state.bk_in === 0 ? ' · BK-IN off' : '';
  cwkState.textContent = cwkSession
    ? `keying ${state.cw_line} · ${state.left_s} s` + (state.cw_late ? ` · ${state.cw_late} late` : '')
    : radio + bk;
  if (cwkSession && state.swr_x100) cwkState.textContent += ` · SWR ${(state.swr_x100 / 100).toFixed(1)}`;
}

// ---- Panel controls ----
function cwkBindPaddle(btn, side) {
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch (err) { /* not an active pointer */ }
    btn.classList.add('down');
    cwkPaddle(side, true);
  });
  const up = (e) => {
    if (!btn.classList.contains('down')) return;
    btn.classList.remove('down');
    cwkPaddle(side, false);
  };
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('lostpointercapture', up);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
cwkBindPaddle(cwkDit, 'L');
cwkBindPaddle(cwkDah, 'R');
cwkMacroBtns.forEach((btn) => btn.addEventListener('click', () => {
  if (cwkCfg) cwkSendText(cwkCfg.macros[Number(btn.dataset.cwkMacro)].x);
}));
document.getElementById('cwkSend').addEventListener('click', () => cwkSendText(cwkText.value));
cwkText.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); cwkSendText(cwkText.value); } });
document.getElementById('cwkStopBtn').addEventListener('click', () => cwkStop('Stopped'));
function cwkWpmStep(d) {
  if (!cwkCfg) return;
  cwkCfg.wpm = Math.min(35, Math.max(10, cwkCfg.wpm + d));
  cwkApplyCfg();
  cwkSave();
}
document.getElementById('cwkSlower').addEventListener('click', () => cwkWpmStep(-1));
document.getElementById('cwkFaster').addEventListener('click', () => cwkWpmStep(1));
cwkTraining.addEventListener('change', () => { if (cwkTraining.checked) cwkStop(''); });
// A call clicked in a decoder's text goes into To
document.querySelectorAll('.cw-done').forEach((el) => el.addEventListener('click', (e) => {
  const span = e.target.closest && e.target.closest('.ham-call');
  if (span && !cwkSec.hidden) cwkCall.value = span.dataset.call;
}));
// Ctrl left / right as paddles (USB paddle adapters send them), while the panel is shown and no field has focus
function cwkKey(e, down) {
  if (!cwkCfg || cwkSec.hidden || (e.code !== 'ControlLeft' && e.code !== 'ControlRight')) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
  if (down && e.repeat) return;
  e.preventDefault();
  cwkPaddle(e.code === 'ControlLeft' ? 'L' : 'R', down);
}
window.addEventListener('keydown', (e) => cwkKey(e, true));
window.addEventListener('keyup', (e) => cwkKey(e, false));
window.addEventListener('blur', () => { if (cwkKeyer.left || cwkKeyer.right) { cwkKeyer.release(); cwkSchedule(); } });
window.addEventListener('pagehide', () => { if (cwkBusy()) cwkStop(); });

// ---- Settings: TX / mic check box, TX / CW tab ----
cwkPanelBox.addEventListener('change', () => {
  if (!cwkCfg) return;
  cwkCfg.panel = cwkPanelBox.checked;
  if (!cwkCfg.panel) cwkStop('');
  cwkApplyCfg();
  cwkSave();
});
cwkForm.addEventListener('input', (e) => {
  if (!cwkCfg || !e.target.checkValidity()) return;
  const f = cwkForm.elements;
  cwkCfg.wpm = Number(f.wpm.value);
  cwkCfg.mode = f.mode.value;
  cwkCfg.rev = f.rev.checked;
  cwkCfg.line = f.line.value;
  cwkCfg.delay = Number(f.delay.value);
  cwkCfg.pitch = Number(f.pitch.value);
  cwkCfg.vol = Number(f.vol.value);
  // Macro text: the characters the board keeps (main/cw_cfg.c), in capitals
  const clean = (s, max) => s.replace(/[^A-Za-z0-9 .,?/=+\-'():;@!&{}]/g, '').slice(0, max);
  cwkCfg.macros = cwkCfg.macros.map((m, i) => ({ t: clean(f[`t${i}`].value, 8), x: clean(f[`x${i}`].value, 120) }));
  if (e.target.name[0] === 't' || e.target.name[0] === 'x') {
    const v = clean(e.target.value, e.target.maxLength);
    if (v !== e.target.value) e.target.value = v;
  }
  cwkApplyCfg();
  cwkSave();
});
cwkForm.addEventListener('submit', (e) => e.preventDefault());
cwkLoad();
