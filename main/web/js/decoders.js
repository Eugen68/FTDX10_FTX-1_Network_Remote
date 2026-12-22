// SPDX-License-Identifier: GPL-3.0-only
// ============================================================================
// Decoder selector: one decoder per receiver (OFF, FT8, CW, RTTY). Choosing one starts it.
// FT8 keeps its ON/OFF in the board's UI prefs (decoderMain / decoderSub), CW in this browser; the
// selector keeps them exclusive. The FT8 TX controls are not part of this and always stay visible.
// ============================================================================
const decSels = ['Main', 'Sub'].map((name) => document.getElementById('decSel' + name));
const decPanels = ['Main', 'Sub'].map((name) => document.getElementById('decPanel' + name));

function decCurrent(idx) {
  return ft8Chans[idx].enabled ? 'ft8' : cwSettings.on[idx] ? 'cw' : rttySettings.on[idx] ? 'rtty' : 'off';
}

function decRefresh() {
  [0, 1].forEach((idx) => {
    const kind = decCurrent(idx);
    decSels[idx].value = kind;
    decPanels[idx].dataset.dec = kind;
  });
  const used = (kind) => [0, 1].some((idx) => decCurrent(idx) === kind &&
    (idx === 0 || !document.body.classList.contains('single-rx')));
  document.body.classList.toggle('uses-ft8', used('ft8'));
  // The FT8 TX row (and its Halt) is hidden without an FT8 decoder: never leave FT8 TX armed behind it
  if (!used('ft8')) { try { haltFt8('no FT8 decoder chosen'); } catch (e) { /* TX state not set up yet (page start) */ } }
  document.body.classList.toggle('uses-cw', used('cw'));
  document.body.classList.toggle('uses-rtty', used('rtty'));
  // The CW / RTTY keyer panels follow these (cwkeyer.js, rttykeyer.js, loaded later)
  document.dispatchEvent(new Event('decoders-changed'));
}

// FT8 was turned on or off from the board's prefs or the radio profile: CW on the same receiver stops
function decFt8Changed(idx) {
  if (ft8Chans[idx].enabled && cwSettings.on[idx]) {
    cwSettings.on[idx] = false;
    cwSave();
    cwApply();
  }
  if (ft8Chans[idx].enabled && rttySettings.on[idx]) {
    rttySettings.on[idx] = false;
    rttySave();
    rttyApply();
  }
  decRefresh();
}

function decChoose(idx, kind) {
  if (kind === 'cw' || kind === 'rtty') hamCallEnsureData();
  const current = decCurrent(idx);
  if (current !== kind) {
    const text = kind === 'rtty' ? rttyChans[idx].doneEl.textContent
      : kind === 'cw' ? cwChans[idx].doneEl.textContent
      : current === 'rtty' ? rttyChans[idx].doneEl.textContent : cwChans[idx].doneEl.textContent;
    decResetCall(idx, text);
  }
  const f = ft8Chans[idx];
  if (f.enabled !== (kind === 'ft8')) {
    setFt8Decoder(f, kind === 'ft8');
    queueUiPref('decoder' + f.name, f.enabled);
  }
  if (cwSettings.on[idx] !== (kind === 'cw')) {
    cwSettings.on[idx] = kind === 'cw';
    cwSave();
    cwApply();
  }
  if (rttySettings.on[idx] !== (kind === 'rtty')) {
    rttySettings.on[idx] = kind === 'rtty';
    rttySave();
    rttyApply();
  }
  decRefresh();
}

decSels.forEach((sel, idx) => sel.addEventListener('change', () => {
  const kind = ['off', 'ft8', 'cw', 'rtty'].includes(sel.value) ? sel.value : 'off';
  decChoose(idx, kind);
  if (kind === 'ft8') openFt8Map();   // must run inside the user's event or popup blockers reject it
}));

decReady = true;
decRefresh();

