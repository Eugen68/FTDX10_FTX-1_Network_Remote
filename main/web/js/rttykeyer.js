// SPDX-License-Identifier: GPL-3.0-only
// ---- RTTY keyer panel (FTDX10): macros M1–M8 and free text sent by the radio's own RTTY encoder, or keyed by the
// board as FSK. The page sends the text in pieces of at most 50 characters (binary type 6 with the RTTY flag) over the
// TX WebSocket; the board writes each into the RTTY message memory (EM) and sends it (EN), or (FSK flag) keys it at
// 45.45 baud on the Standard COM Port, the shift on one line and PTT on the other. Behind the TX password, the
// heartbeat, the TX time limit and SWR protection; STOP and every TX stop end it with TX0 (FSK: the lines low first).
// The macros are kept on the board with the CW keyer's (/cwcfg).

// Pure part (no DOM): the RTTY character set, the pieces and the frame
const RttyKeyerCore = (() => {
  const PIECE_MAX = 50, PIECES_MAX = 16;   // an RTTY message memory; the board's queue (main/cw_key.c)
  // Baudot as both the CCITT and US sets have it: A-Z, 0-9, space and - ? : ( ) . , ' /. A prosign in angle brackets
  // goes as its letters; other characters are left out.
  function text(t) {
    return String(t).toUpperCase().replace(/<([A-Z]+)>/g, '$1').replace(/[^A-Z0-9 \-?:().,'/]/g, '')
      .replace(/ +/g, ' ').trim();
  }
  function pieces(t) {
    const out = [];
    let rest = text(t);
    while (rest.length > PIECE_MAX) {
      let cut = rest.lastIndexOf(' ', PIECE_MAX);
      if (cut <= 0) cut = PIECE_MAX;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out.filter((p) => /[A-Z0-9\-?:().,'/]/.test(p));
  }
  // [6, flags | RTTY, memory 1-5, 0, n, n ASCII characters]; STOP has no text. FSK: [2] is the lines instead, the
  // shift (1 RTS, 2 DTR) in bits 0-1 and PTT, the other line, in bits 2-3
  const FLAG_RTTY = 8, FLAG_FSK = 16;
  function lines(shift) {
    const s = shift === 'rts' ? 1 : 2;
    return s | ((3 - s) << 2);
  }
  function frame(flags, memory, t, fsk) {
    const b = new Uint8Array(5 + t.length);
    b.set([6, flags | FLAG_RTTY | (fsk ? FLAG_FSK : 0), memory, 0, t.length]);
    for (let i = 0; i < t.length; i++) b[5 + i] = t.charCodeAt(i);
    return b;
  }
  // 45.45 baud: 165 ms a character, with the LTRS / FIGS shifts (an estimate, for the busy time only)
  function ms(t) {
    let n = 4, figures = false;
    for (const c of t) {
      if (c !== ' ') {
        const fig = !(c >= 'A' && c <= 'Z');
        if (fig !== figures) n++;
        figures = fig;
      }
      n++;
    }
    return n * 165;
  }
  return { text, pieces, frame, lines, ms, PIECES_MAX };
})();

const rtkSec = document.getElementById('rttyKeySec');
const rtkInfo = document.getElementById('rtkInfo');
const rtkState = document.getElementById('rtkState');
const rtkText = document.getElementById('rtkText');
const rtkCall = document.getElementById('rtkCall');
const rtkPanelBox = document.getElementById('rtkPanelShown');
const rtkForm = document.getElementById('rtkForm');
const rtkMacroBtns = [...document.querySelectorAll('[data-rtk-macro]')];
let rtkRun = null;          // text with the radio's RTTY encoder: {until} (page time, an estimate of its end)
let rtkLastSend = -Infinity, rtkSession = false;

// The default RTTY macros when the board has none (older settings)
function rtkMacros() {
  return Array.isArray(cwkCfg?.rmacros) && cwkCfg.rmacros.length === 8 ? cwkCfg.rmacros : null;
}

// From cwkApplyCfg (the settings, and each TX status of the board)
function rtkApplyCfg() {
  const macros = rtkMacros();
  if (!cwkCfg || !macros) { rtkSec.hidden = true; return; }
  // Shown with its check box, TX enabled, an FTDX10 and a receiver on the RTTY decoder (owner, 2026-12-22)
  rtkSec.hidden = !cwkCfg.rpanel || txPanel.hidden || lastCatState?.rig !== 'FTDX10' ||
    !document.body.classList.contains('uses-rtty');
  if (rtkSec.hidden && (rtkRun || rtkSession)) rtkStop('');
  rtkPanelBox.checked = !!cwkCfg.rpanel;
  rtkMacroBtns.forEach((btn) => {
    const i = Number(btn.dataset.rtkMacro);
    btn.textContent = macros[i].t || `M${i + 1}`;
    btn.title = cwkMacroTitle(macros[i].x);
    btn.disabled = !macros[i].x;
  });
  if (!rtkForm.contains(document.activeElement)) {
    const f = rtkForm.elements;
    macros.forEach((m, i) => { f[`t${i}`].value = m.t; f[`x${i}`].value = m.x; });
    f.rkey.value = rtkFsk() ? 'fsk' : 'radio';
    f.rshift.value = cwkCfg.rshift === 'rts' ? 'rts' : 'dtr';
  }
}

function rtkFsk() {
  return cwkCfg?.rkey === 'fsk';
}

function rtkBusy() {
  return rtkSession || (rtkRun !== null && performance.now() < rtkRun.until) || performance.now() - rtkLastSend < 2500;
}

function rtkExpand(t) {
  const call = rtkCall.value.trim().toUpperCase();
  return String(t).replace(/\{mycall\}/gi, decMyCall()).replace(/\{call\}/gi, call)
    .replace(/\{qth\}/gi, document.getElementById('stationQth').value.trim().toUpperCase())
    .replace(/\{name\}/gi, document.getElementById('stationName').value.trim().toUpperCase())
    .replace(/\{rig\}/gi, (lastCatState?.rig || '').replace('-', ''));
}

function rtkSendText(t) {
  if (!cwkCfg) return;
  if (/\{call\}/i.test(t) && !rtkCall.value.trim()) { rtkInfo.textContent = 'Enter the call (To) first'; return; }
  if (/\{mycall\}/i.test(t) && !decMyCall()) { rtkInfo.textContent = 'Set My call (Settings → Station) first'; return; }
  if (/\{qth\}/i.test(t) && !document.getElementById('stationQth').value.trim()) {
    rtkInfo.textContent = 'Set QTH (Settings → Station) first';
    return;
  }
  if (/\{name\}/i.test(t) && !document.getElementById('stationName').value.trim()) {
    rtkInfo.textContent = 'Set Name (Settings → Station) first';
    return;
  }
  if (lastCatState?.rig !== 'FTDX10') { rtkInfo.textContent = 'The RTTY keyer needs an FTDX10'; return; }
  if (!txAuthenticated || txSocket?.readyState !== WebSocket.OPEN) {
    rtkInfo.textContent = 'Authorize TX (TX panel) to transmit';
    return;
  }
  const pieces = RttyKeyerCore.pieces(rtkExpand(t));
  if (!pieces.length) { rtkInfo.textContent = 'Nothing the RTTY encoder can send'; return; }
  if (pieces.length > RttyKeyerCore.PIECES_MAX) { rtkInfo.textContent = 'Text too long for the RTTY keyer'; return; }
  if (rtkRun || rtkSession) rtkStop('');
  const fsk = rtkFsk();
  const mem = fsk ? RttyKeyerCore.lines(cwkCfg.rshift) : cwkCfg.mem || 5;
  pieces.forEach((p, i) => txSocket.send(RttyKeyerCore.frame(i ? 0 : CWK_FLAG_FIRST, mem, p, fsk)));
  rtkLastSend = performance.now();
  rtkRun = { until: rtkLastSend + pieces.reduce((sum, p) => sum + RttyKeyerCore.ms(p) + 300, 0) + 3000 };
  if (!txNetworkQuiet) txNetworkQuiet = true;
  const shift = cwkCfg.rshift === 'rts' ? 'RTS' : 'DTR';
  rtkInfo.textContent = fsk ? `Sending (RTTY FSK, shift ${shift}, PTT ${shift === 'RTS' ? 'DTR' : 'RTS'}): ${pieces.join(' ')}`
    : `Sending (RTTY, memory ${mem}): ${pieces.join(' ')}`;
}

// STOP: the board sends TX0, which stops the radio's encoder
function rtkStop(why) {
  if (txSocket?.readyState === WebSocket.OPEN && txAuthenticated) {
    txSocket.send(RttyKeyerCore.frame(CWK_FLAG_STOP, 0, '', rtkFsk()));
  }
  rtkRun = null;
  if (why !== undefined) rtkInfo.textContent = why;
}

// The board's TX state (from cwkTxState; null when the TX connection closes)
function rtkTxState(state) {
  if (!state) {
    rtkSession = false;
    rtkRun = null;
    rtkState.textContent = '';
    return;
  }
  rtkSession = state.cw === true && (state.cw_line === 'RTTY' || state.cw_line === 'FSK');
  if (state.error && (rtkRun || performance.now() - rtkLastSend < 2500)) rtkStop(state.error);
  if (rtkRun && !rtkSession && performance.now() - rtkLastSend > 2500) rtkRun = null;
  rtkState.textContent = rtkSession ? `sending · ${state.left_s} s` +
    (state.swr_x100 ? ` · SWR ${(state.swr_x100 / 100).toFixed(1)}` : '') : '';
}

// ---- Panel controls ----
rtkMacroBtns.forEach((btn) => {
  btn.addEventListener('click', () => { const m = rtkMacros(); if (m) rtkSendText(m[Number(btn.dataset.rtkMacro)].x); });
  const tip = () => { const m = rtkMacros(); if (m) btn.title = cwkMacroTitle(m[Number(btn.dataset.rtkMacro)].x); };
  btn.addEventListener('pointerenter', tip);
  btn.addEventListener('focus', tip);
});
document.getElementById('rtkSend').addEventListener('click', () => rtkSendText(rtkText.value));
rtkText.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); rtkSendText(rtkText.value); } });
document.getElementById('rtkStopBtn').addEventListener('click', () => rtkStop('Stopped'));
// A call clicked in a decoder's text goes into To
document.querySelectorAll('.cw-done').forEach((el) => el.addEventListener('click', (e) => {
  const span = e.target.closest && e.target.closest('.ham-call');
  if (span && !rtkSec.hidden) rtkCall.value = span.dataset.call;
}));
window.addEventListener('pagehide', () => { if (rtkRun || rtkSession) rtkStop(); });

// ---- Settings → TX / CW: the panel check box and the RTTY macros (saved with the CW keyer's settings) ----
rtkPanelBox.addEventListener('change', () => {
  if (!cwkCfg) return;
  cwkCfg.rpanel = rtkPanelBox.checked;
  if (!cwkCfg.rpanel && (rtkRun || rtkSession)) rtkStop('');
  rtkApplyCfg();
  cwkSave();
});
rtkForm.addEventListener('input', (e) => {
  if (!cwkCfg || !rtkMacros()) return;
  if (e.target.name === 'rkey' || e.target.name === 'rshift') {
    if (rtkRun || rtkSession) rtkStop('');
    cwkCfg[e.target.name] = e.target.value;
    rtkApplyCfg();
    cwkSave();
    return;
  }
  const f = rtkForm.elements;
  const clean = (v, max) => v.replace(/[^A-Za-z0-9 .,?/=+\-'():;@!&{}<>]/g, '').slice(0, max);
  cwkCfg.rmacros = cwkCfg.rmacros.map((m, i) => ({ t: clean(f[`t${i}`].value, 8), x: clean(f[`x${i}`].value, 120) }));
  const v = clean(e.target.value, e.target.maxLength);
  if (v !== e.target.value) e.target.value = v;
  rtkApplyCfg();
  cwkSave();
});
rtkForm.addEventListener('submit', (e) => e.preventDefault());
