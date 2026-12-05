// SPDX-License-Identifier: GPL-3.0-only
// ---- Recent frequencies, right of the S-meter: the last 5 frequencies the receiver stayed on (at least FH_DWELL_MS),
// newest on top, each with the mode it was used in (not shown). A click tunes there and sets that mode; ✕ removes one.
// Kept in this browser.
const FH_MAX = 5, FH_DWELL_MS = 5000, FH_SAME_HZ = 1000, FH_KEY = 'ftx1.freqHistory';
let fhList = [];
let fhSeen = { hz: 0, since: 0 };
try {
  const saved = JSON.parse(localStorage.getItem(FH_KEY) || '[]');
  if (Array.isArray(saved)) {
    fhList = saved.filter((e) => e && Number.isInteger(e.hz) && e.hz > 0)
      .map((e) => ({ hz: e.hz, mode: typeof e.mode === 'string' ? e.mode : '' })).slice(0, FH_MAX);
  }
} catch (e) { /* none kept */ }

const fhCard = document.createElement('div');
fhCard.className = 'freq-hist';
fhCard.id = 'freqHist';
fhCard.innerHTML = '<div class="freq-hist-title">RECENT</div><div class="freq-hist-list"></div>';
const fhListEl = fhCard.querySelector('.freq-hist-list');
// The S-meter row gets the card on its right: [meters | recent]
(function fhPlace() {
  const meters = document.getElementById('smeters');
  const row = document.createElement('div');
  row.className = 'meter-row';
  meters.before(row);
  row.append(meters, fhCard);
})();

const fhFormat = (hz) => {
  const s = String(hz).padStart(7, '0');
  return `${s.slice(0, -6)}.${s.slice(-6, -3)}.${s.slice(-3)}`;
};

// Only a mode the page offers is kept or set ('' for none, e.g. before CAT has reported one, or a list kept before)
const fhMode = (mode) => ([...modeSelectMain.options].some((o) => o.value === mode) ? mode : '');

function fhTune(e) {
  const sub = panelB();
  setFreq(sub, e.hz);
  const mode = fhMode(e.mode);
  if (mode && mode !== rxMode(0)) setMode(sub, mode);
}

function fhSave() {
  try { localStorage.setItem(FH_KEY, JSON.stringify(fhList)); } catch (e) { /* not kept */ }
}

function fhRender() {
  const curHz = rxFreq(0);
  fhListEl.replaceChildren(...fhList.map((e) => {
    const row = document.createElement('div');
    row.className = 'freq-hist-row';
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'freq-hist-item';
    b.classList.toggle('current', Math.abs(e.hz - curHz) < FH_SAME_HZ);
    b.title = `Tune to ${(e.hz / 1e6).toFixed(6)} MHz${fhMode(e.mode) ? ' ' + e.mode : ''}`;
    b.textContent = fhFormat(e.hz);
    b.addEventListener('click', () => fhTune(e));
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'freq-hist-del';
    x.textContent = '✕';
    x.title = 'Remove from the list';
    x.setAttribute('aria-label', `Remove ${fhFormat(e.hz)}`);
    x.addEventListener('click', () => {
      fhList = fhList.filter((other) => other !== e);
      fhSave();
      fhRender();
    });
    row.append(b, x);
    return row;
  }));
  if (!fhList.length) {
    const p = document.createElement('div');
    p.className = 'freq-hist-empty';
    p.textContent = 'Frequencies you stay on show here';
    fhListEl.appendChild(p);
  }
}

// A frequency counts once the receiver has stayed on it; the same one again (within 1 kHz) moves to the top.
// The mode is the one in use then; a mode change while staying on the top frequency updates it.
function fhNote(hz, now) {
  if (!(hz > 0)) return;
  if (hz !== fhSeen.hz) {
    fhSeen = { hz, since: now };
    fhRender();
    return;
  }
  if (now - fhSeen.since < FH_DWELL_MS) return;
  const mode = fhMode(rxMode(0));
  if (fhList[0] && fhList[0].hz === hz) {
    if (mode && fhList[0].mode !== mode) { fhList[0].mode = mode; fhSave(); fhRender(); }
    return;
  }
  fhList = [{ hz, mode }, ...fhList.filter((e) => Math.abs(e.hz - hz) >= FH_SAME_HZ)].slice(0, FH_MAX);
  fhSave();
  fhRender();
}

setInterval(() => fhNote(rxFreq(0), Date.now()), 1000);
fhRender();
