// SPDX-License-Identifier: GPL-3.0-only
// ---- Recent frequencies, left of the S-meter: the last 5 places the receiver stayed on (at least FH_DWELL_MS on
// the same frequency and mode), newest on top. A click tunes there, mode first. Kept in this browser.
const FH_MAX = 5, FH_DWELL_MS = 5000, FH_SAME_HZ = 1000, FH_KEY = 'ftx1.freqHistory';
let fhList = [];
let fhSeen = { hz: 0, mode: '', since: 0 };
try {
  const saved = JSON.parse(localStorage.getItem(FH_KEY) || '[]');
  if (Array.isArray(saved)) {
    fhList = saved.filter((e) => e && Number.isInteger(e.hz) && e.hz > 0 && typeof e.mode === 'string').slice(0, FH_MAX);
  }
} catch (e) { /* none kept */ }

const fhCard = document.createElement('div');
fhCard.className = 'freq-hist';
fhCard.id = 'freqHist';
fhCard.innerHTML = '<div class="freq-hist-title">RECENT</div><div class="freq-hist-list"></div>';
const fhListEl = fhCard.querySelector('.freq-hist-list');
// The S-meter row gets the card on its left: [recent | meters]
(function fhPlace() {
  const meters = document.getElementById('smeters');
  const row = document.createElement('div');
  row.className = 'meter-row';
  meters.before(row);
  row.append(fhCard, meters);
})();

const fhFormat = (hz) => {
  const s = String(hz).padStart(7, '0');
  return `${s.slice(0, -6)}.${s.slice(-6, -3)}.${s.slice(-3)}`;
};

function fhRender() {
  const curHz = rxFreq(0), curMode = rxMode(0);
  fhListEl.replaceChildren(...fhList.map((e) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'freq-hist-item';
    b.classList.toggle('current', Math.abs(e.hz - curHz) < FH_SAME_HZ && e.mode === curMode);
    b.title = `Tune to ${(e.hz / 1e6).toFixed(6)} MHz ${e.mode}`;
    const f = document.createElement('span');
    f.className = 'freq-hist-freq';
    f.textContent = fhFormat(e.hz);
    const m = document.createElement('span');
    m.className = 'freq-hist-mode';
    m.textContent = e.mode;
    b.append(f, m);
    b.addEventListener('click', () => fhTune(e));
    return b;
  }));
  if (!fhList.length) {
    const p = document.createElement('div');
    p.className = 'freq-hist-empty';
    p.textContent = 'Frequencies you stay on show here';
    fhListEl.appendChild(p);
  }
}

function fhTune(e) {
  const vfoB = panelB();
  if (e.mode && rxMode(0) !== e.mode) setMode(vfoB, e.mode);
  setFreq(vfoB, e.hz);
}

// A place counts once the receiver has stayed on it; the same place again moves to the top
function fhNote(hz, mode, now) {
  if (!(hz > 0) || !mode) return;
  if (Math.abs(hz - fhSeen.hz) >= 1 || mode !== fhSeen.mode) {
    fhSeen = { hz, mode, since: now };
    fhRender();
    return;
  }
  if (now - fhSeen.since < FH_DWELL_MS) return;
  const top = fhList[0];
  if (top && top.hz === hz && top.mode === mode) return;
  fhList = [{ hz, mode }, ...fhList.filter((e) => !(Math.abs(e.hz - hz) < FH_SAME_HZ && e.mode === mode))].slice(0, FH_MAX);
  try { localStorage.setItem(FH_KEY, JSON.stringify(fhList)); } catch (e) { /* not kept */ }
  fhRender();
}

setInterval(() => fhNote(rxFreq(0), rxMode(0), Date.now()), 1000);
fhRender();
