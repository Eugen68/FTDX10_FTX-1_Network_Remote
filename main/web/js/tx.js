// SPDX-License-Identifier: GPL-3.0-only
// ---- Radio profile (from GET /cat): FTX-1 (two receivers) or FTDX10 (one receiver, VFO-A / VFO-B) ----
// Applied once per change of the reported radio. Nothing here is a safety check: the firmware enforces
// the frequency range, the squelch range and which receiver exists on its own.
let rigProfileKey = '';
let txTuneEnabled = false;
let tuneUnsupported = false;
const txPanel = document.getElementById('txPanel');
const txPass = document.getElementById('txPass');
const txConnect = document.getElementById('txConnect');
const ptt = document.getElementById('txPtt');
const tuneButton = document.getElementById('txTune');
const tuneInfo = document.getElementById('txTuneInfo');
const antennaTunerRow = document.getElementById('antennaTunerRow');
const ant1Button = document.getElementById('ant1Button');
const ant2Button = document.getElementById('ant2Button');
const tunerButton = document.getElementById('tunerButton');
const antennaTunerInfo = document.getElementById('antennaTunerInfo');
let antennaPending = null, tunerPending = null;
// A write stays pending until /cat shows the radio's new state, or for at most this long (radio refused)
const ANT_TUNER_PENDING_MS = 4000;
let antennaPendingTimer = null, tunerPendingTimer = null;
function clearAntennaPending() { antennaPending = null; clearTimeout(antennaPendingTimer); antennaPendingTimer = null; }
function clearTunerPending() { tunerPending = null; clearTimeout(tunerPendingTimer); tunerPendingTimer = null; }
const FTX1_TUNER_MAX_HZ = 54000000;   // the FTX-1 tuner works on HF and 50 MHz; V/UHF has its own antenna port
const tunerNames = ['INT', 'INT FAST', 'EXT', 'ATAS'];
let tuneActive = false;
// The last tune result, kept until the TX frequency moves more than TUNE_KEEP_HZ, the antenna changes
// (FTX-1) or the radio is lost. Not saved: a reload starts white.
const TUNE_KEEP_HZ = 10000;
let tuneMark = null;   // { result: 'ok' | 'hi-swr', hz, ant }
const txInfo = document.getElementById('txInfo');
const txTone = document.getElementById('txTone');
const txLevel = document.getElementById('txLevel');
const txMeters = document.getElementById('txMeters');
const micControls = document.getElementById('txMicControls');
const micToggle = document.getElementById('txMicToggle');
const micGain = document.getElementById('txMicGain');
const micGainValue = document.getElementById('txMicGainValue');
const micLevel = document.getElementById('txMicLevel');
const micLevelValue = document.getElementById('txMicLevelValue');
let micLevelShown = -70, micLevelAt = 0;
const micInfo = document.getElementById('txMicInfo');
const micAdpcm = document.getElementById('txMicAdpcm');
const MIC_ADPCM_KEY = 'ftx1.micAdpcm';
let micAdpcmState = {predictor: 0, index: 0};
try { micAdpcm.checked = localStorage.getItem(MIC_ADPCM_KEY) === '1'; } catch (e) {}
micAdpcm.addEventListener('change', () => {
  try { localStorage.setItem(MIC_ADPCM_KEY, micAdpcm.checked ? '1' : '0'); } catch (e) {}
});
const micProc = document.getElementById('txMicProc');
const micAec = document.getElementById('txMicAec');
const micNs = document.getElementById('txMicNs');
const micMon = document.getElementById('txMicMon');
// Mic options are per browser: {proc, aec, ns, mon}. Monitor starts off on every load (feedback).
const MIC_OPTS_KEY = 'ftx1.micOptions';
try {
  const o = JSON.parse(localStorage.getItem(MIC_OPTS_KEY) || '{}');
  if (typeof o.proc === 'boolean') micProc.checked = o.proc;
  if (typeof o.aec === 'boolean') micAec.checked = o.aec;
  if (typeof o.ns === 'boolean') micNs.checked = o.ns;
} catch (e) {}
function saveMicOptions() {
  try { localStorage.setItem(MIC_OPTS_KEY, JSON.stringify({proc: micProc.checked, aec: micAec.checked, ns: micNs.checked})); } catch (e) {}
}
const micSource = document.getElementById('txMicSource');
let txSocket = null;
let txAuthenticated = false;
let txHeld = false;
let lastCatState = null;
let txHeartbeat = null;
let txPress = 0;
let txKeyRequested = false;

let txKeyed = false;
let txStopping = false;
let txOwnsKey = false;
let voiceSource = 0;
let mic = null;
let micOpening = false;
let micGeneration = 0;
let pendingMicFrame = null;
// Speech captured between the press and the confirmed key (green button) is kept, up to 400 ms,
// and sent once keyed, so early first syllables still reach the radio. Leading silence is dropped,
// and the delay this adds is caught up by skipping silent frames (pauses between words).
const MIC_BACKLOG_MAX = 20;
const MIC_GATE_MIN = 10 ** (-55 / 20);
const MIC_GATE_MAX = 10 ** (-45 / 20);
let micBacklog = [];
let micDebt = 0;
let micGate = MIC_GATE_MIN;

const ft8Tx = Object.fromEntries(['Controls', 'Message', 'Hz', 'Slot', 'Level', 'LevelValue', 'Alc', 'AlcValue', 'Arm', 'Halt', 'Call', 'Grid', 'Info', 'Auto', 'Next', 'Clear']
  .map(k => [k, document.getElementById('ft8Tx' + k)]));
let ft8Armed = false, ft8Pending = false, ft8Clock = 'none';
let ft8ArmedMessage = '', ft8WasOnAir = false;
let ft8SentLevel = null;
let ft8Probe = null, ft8ProbeRound = null, ft8LastProbe = 0;
// Voice PTT needs the page in front (visible and focused). FT8 does not (owner, 2026-12-01): it goes on while
// another window (a logger) has the focus or the page is hidden. Closing the page or losing the heartbeat
// still stops it on the board.
const activeTxPage = () => !document.hidden && document.hasFocus();

function probeFt8Clock() {
  const now = performance.now();
  if (!txAuthenticated) return;
  if (ft8Probe && now - ft8Probe.monotonic < 700) return;
  if (ft8Probe) {
    ft8Probe = ft8ProbeRound = null;
    ft8LastProbe = now;
    return;
  }
  if (!ft8ProbeRound && now - ft8LastProbe < 5000) return;
  if (!ft8ProbeRound) ft8ProbeRound = {count: 0, best: null};
  ft8Probe = {monotonic: now, utc: Date.now()};
  sendTx({t: 'ft8_ping'});
}

function ft8Pong(mono) {
  if (!ft8Probe || !ft8ProbeRound || !Number.isSafeInteger(mono)) return;
  const rtt = Math.ceil(performance.now() - ft8Probe.monotonic);
  const elapsedUtc = Date.now() - ft8Probe.utc;
  if (rtt >= 0 && rtt <= 160 && Math.abs(elapsedUtc - rtt) < 30 &&
      (!ft8ProbeRound.best || rtt < ft8ProbeRound.best.rtt)) {
    ft8ProbeRound.best = {rtt, offset: Math.round(ft8Probe.utc + rtt / 2 - mono)};
  }
  ft8Probe = null;
  if (++ft8ProbeRound.count === 3) {
    if (ft8ProbeRound.best) sendTx({t: 'ft8_clock', ...ft8ProbeRound.best});
    ft8ProbeRound = null;
    ft8LastProbe = performance.now();
  }
}

// Why the page halted FT8, shown after the board's "FT8 halted" (the board cannot tell the causes apart)
let ft8HaltWhy = '';
// Auto seq halts an obsolete message only after the frame on the air: the decode that makes it obsolete
// arrives about 0.5-1 s into our slot, and cutting that frame looked like a fault ("goes on air, stops").
let ft8HaltAfterFrame = '', ft8FrameActive = false;
// The frame on the air still carries the message before the last change (board: ft8_stale)
let ft8FrameStale = false;
// Automatic QSO (Auto seq, as WSJT-X): one Enable TX (or a click on a CQ) starts it; from then on the page
// arms each next message itself, until the QSO ends, no reply comes, or the operator halts. Any halt that
// is not the sequence's own (Halt, page hidden / unfocused / closed, decoder off) ends it.
let ft8Auto = false;          // an automatic QSO is running
let ft8AutoNext = '';         // message to arm as soon as the board is free
let ft8NoReply = 0;           // our frames since the QSO partner was last heard
let ft8AutoQuietSince = 0;    // nothing armed in the automatic QSO since (ms)
let ft8AutoRetries = 0;
const FT8_NO_REPLY_FRAMES = 5;     // a QSO message sent this often without an answer: stop (owner, 2026-12-01)
const FT8_AUTO_IDLE_MS = 90000;    // waiting after our RR73 / for an answer with nothing armed: give up
// After the last try the other station still has its slot to answer it: the automatic QSO waits that long
const FT8_LAST_REPLY_MS = 20000;
let ft8LastTryAt = 0, ft8LastTryNote = '';

function endFt8Auto(note) {
  ft8Auto = false;
  ft8LastTryAt = 0;
  ft8AutoNext = '';
  ft8NoReply = 0;
  showFt8Next('');
  ft8Tx.Next.textContent = note;
  ft8Tx.Next.hidden = !note;
}

function haltFt8(why = 'Halt', keepAuto = false) {
  ft8HaltAfterFrame = '';
  if (!keepAuto) { ft8Auto = false; ft8AutoNext = ''; }
  if (ft8Armed || ft8Pending) {
    sendTx({t: 'ft8_halt'});
    ft8HaltWhy = why;
  }
  ft8Armed = ft8Pending = false;
  updateTxControls();
}
function haltFt8AfterFrame(why) {
  if (ft8FrameActive) ft8HaltAfterFrame = why;
  else haltFt8(why, true);
}

function showFt8Alc(raw = null) {
  ft8Tx.Alc.value = raw ?? 0;
  ft8Tx.Alc.style.opacity = raw === null ? '0.35' : '';
  ft8Tx.AlcValue.textContent = raw ?? '—';
}

ft8Tx.Level.addEventListener('input', () => {
  ft8Tx.LevelValue.value = ft8Tx.Level.value + ' dBFS';
});
ft8Tx.Halt.addEventListener('click', () => haltFt8('Halt pressed'));
// Arm one FT8 message (Enable TX, a click on a CQ, or the automatic QSO). The page must be in front.
async function ft8ArmMessage(message, automatic = false) {
  if (!txAuthenticated || ft8Pending || ft8Armed || txHeld || txKeyed || txStopping ||
      ft8Clock === 'none' || !message || !ft8Tx.Hz.validity.valid || !ft8Tx.Level.validity.valid) return false;
  const socket = txSocket;
  ft8Pending = txNetworkQuiet = true;
  ft8Tx.Info.textContent = "Preparing FT8…";
  updateTxControls();
  // As for PTT: wait for the poll in flight at most PTT_POLL_WAIT_MS. On a slow link (VPN, 48 kHz audio)
  // a poll can take seconds, and FT8 could then miss its slot. The automatic QSO does not wait: its next
  // message is decided about a second before the board has to prepare the frame.
  if (!automatic) await Promise.race([devicePoll, new Promise((done) => setTimeout(done, PTT_POLL_WAIT_MS))]);
  if (!ft8Pending || socket !== txSocket) {
    ft8Pending = false;
    txNetworkQuiet = txKeyed || txStopping;
    updateTxControls();
    return false;
  }
  ft8SentLevel = ft8Tx.Level.valueAsNumber;
  sendTx({t: 'ft8_arm', msg: message, hz: ft8Tx.Hz.valueAsNumber,
          odd: ft8Tx.Slot.value === 'odd', dbfs: ft8SentLevel});
  ft8ArmedMessage = message;
  ft8HaltWhy = ft8HaltAfterFrame = '';
  ft8AutoQuietSince = 0;
  ft8LogTransmitted(message, ft8Tx.Hz.valueAsNumber);
  return true;
}

ft8Tx.Arm.addEventListener('click', () => {
  if (ft8Tx.Arm.disabled) return;
  const message = ft8Tx.Message.value.trim().toUpperCase();
  // With Auto seq this one press runs the whole QSO (or the CQ and the QSO that follows)
  ft8Auto = ft8Tx.Auto.checked;
  ft8AutoNext = '';
  ft8NoReply = 0;
  showFt8Next('');
  // Inside our own slot already (a late start): do not wait for the CAT poll, every 0.1 s counts
  const slotOdd = Math.floor(Date.now() / 15000) % 2 === 1;
  ft8ArmMessage(message, slotOdd === (ft8Tx.Slot.value === 'odd'));
});

// Replace the armed message with the automatic QSO's next one (the board keeps TX acquired, see ft8_tx_arm).
// A refusal (the board still rendering the previous frame) comes back as an error and is retried.
function ft8ReplaceArmed(message) {
  ft8Pending = true;
  ft8SentLevel = ft8Tx.Level.valueAsNumber;
  sendTx({t: 'ft8_arm', msg: message, hz: ft8Tx.Hz.valueAsNumber, odd: ft8Tx.Slot.value === 'odd', dbfs: ft8SentLevel});
  ft8ArmedMessage = message;
  ft8HaltWhy = '';
  ft8AutoQuietSince = 0;
  ft8LogTransmitted(message, ft8Tx.Hz.valueAsNumber);
  updateTxControls();
}

// The automatic QSO, on each TX state message: arm the waiting message once the board is free, and end the
// QSO when it has gone quiet.
function ft8AutoTick() {
  if (!ft8Auto) return;
  if (!ft8Tx.Auto.checked || !txAuthenticated) { endFt8Auto(''); return; }
  if (ft8LastTryAt && (ft8Armed || ft8Pending || ft8AutoNext)) ft8LastTryAt = 0;   // answered: the QSO goes on
  if (ft8LastTryAt && Date.now() - ft8LastTryAt > FT8_LAST_REPLY_MS) { endFt8Auto(`FT8 halted: ${ft8LastTryNote}`); return; }
  const busy = ft8Armed || ft8Pending || txKeyed || txStopping || txHeld;
  if (ft8AutoNext && !busy) {
    const next = ft8AutoNext;
    ft8AutoNext = '';
    ft8ArmMessage(next, true).then((ok) => { if (!ok && ft8Auto && !ft8AutoNext) ft8AutoNext = next; });
    return;
  }
  // Our older message is armed and its frame is not on the air: the board replaces it in place (no release
  // and new arming, which waited for the radio's receive confirmation and could miss the next slot)
  if (ft8AutoNext && ft8Armed && !ft8Pending && !ft8FrameActive && !ft8HaltAfterFrame && !txHeld) {
    const next = ft8AutoNext;
    ft8AutoNext = '';
    ft8ReplaceArmed(next);
    return;
  }
  if (!busy && !ft8AutoNext) {
    if (!ft8AutoQuietSince) ft8AutoQuietSince = Date.now();
    else if (Date.now() - ft8AutoQuietSince > FT8_AUTO_IDLE_MS) endFt8Auto('Auto seq: QSO over');
  }
}

// Each of our frames that has left the air: count the ones without an answer.
function ft8AutoFrameSent() {
  if (!ft8Auto || ft8ArmedMessage.startsWith('CQ ')) return;   // CQ repeats until answered or halted
  if (++ft8NoReply >= FT8_NO_REPLY_FRAMES) {
    // No more frames, but the automatic QSO goes on for the other station's next slot: its answer to this
    // last try (often decoded just after it) still continues the QSO
    const call = ft8ArmedMessage.split(' ')[0];
    ft8LastTryNote = `no answer from ${call} after ${ft8NoReply} tries`;
    haltFt8(ft8LastTryNote, true);
    ft8LastTryAt = Date.now();
    ft8Tx.Next.textContent = `Waiting for a last answer from ${call}…`;
    ft8Tx.Next.hidden = false;
  }
}

// FT8 QSO log. The QSO in progress is followed from what we transmit and from the decodes addressed to us,
// as WSJT-X does; the operator checks the fields and stores it with "Log QSO" (ADIF file on the board).
const ft8Log = Object.fromEntries(['Entry', 'Call', 'Grid', 'Sent', 'Rcvd', 'Save', 'Clear', 'Download', 'Info']
  .map(k => [k, document.getElementById('ft8Log' + k)]));
const FT8_CALL_RE = /^(?=[A-Z0-9/]*[0-9])(?=[A-Z0-9/]*[A-Z])[A-Z0-9][A-Z0-9/]{1,9}[A-Z0-9]$/;
const FT8_GRID_RE = /^[A-R]{2}[0-9]{2}$/;
const MY_GRID_RE = /^[A-R]{2}[0-9]{2}(?:[A-X]{2})?$/;   // Settings → Station: 4 or 6 characters (the log keeps 6)
const FT8_REPORT_RE = /^R?([+-][0-9]{1,2})$/;
let ft8Qso = null;
// The QSO in the log row keeps another caller out only while it is alive: an unfinished one until it has
// had no news for FT8_QSO_STALE_MS, a finished one not yet logged for FT8_QSO_LOG_HOLD_MS (time to press
// Log QSO). Otherwise one abandoned QSO would block every later caller (and Auto seq with it).
const FT8_QSO_STALE_MS = 180000;
const FT8_QSO_LOG_HOLD_MS = 60000;

const ft8UtcStamp = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);
const ft8MyCall = () => ft8Tx.Call.value.trim().toUpperCase();

function ft8QsoWith(call) {
  const now = Date.now();
  if (!ft8Qso || ft8Qso.call !== call) {
    if (ft8Qso && ft8Qso.done && !ft8Qso.logged) ft8Log.Info.textContent = `QSO with ${ft8Qso.call} was not logged`;
    ft8Qso = {call, grid: '', sent: '', rcvd: '', on: now, off: null, freq: 0, done: false};
  }
  ft8Qso.last = now;
  return ft8Qso;
}

function ft8QsoHolds(q, now) {
  if (!q) return false;
  if (q.done) return !q.logged && now - q.off < FT8_QSO_LOG_HOLD_MS;
  return !!(q.sent || q.rcvd) && now - q.last < FT8_QSO_STALE_MS;
}

function showFt8Qso() {
  const q = ft8Qso;
  ft8Log.Call.value = q ? q.call : '';
  ft8Log.Grid.value = q ? q.grid : '';
  ft8Log.Sent.value = q ? q.sent : '';
  ft8Log.Rcvd.value = q ? q.rcvd : '';
  ft8Log.Save.classList.toggle('ft8-log-ready', !!(q && q.done && !q.logged));
  if (q && q.done && !q.logged) ft8Log.Info.textContent = `QSO with ${q.call} complete: Log QSO`;
  // Auto seq logs a finished QSO by itself, once (as WSJT-X does without "Prompt me to log QSO")
  if (q && q.done && !q.logged && ft8Tx.Auto.checked) ft8AutoLog(q);
}

function ft8AutoLog(q) {
  const myCall = ft8MyCall(), myGrid = ft8Tx.Grid.value.trim().toUpperCase();
  if (!/^[+-][0-9]{1,2}$/.test(q.sent) || !/^[+-][0-9]{1,2}$/.test(q.rcvd) || !(q.freq > 0) ||
      !FT8_CALL_RE.test(myCall) || (myGrid && !MY_GRID_RE.test(myGrid))) return;
  q.logged = true;
  ft8PostLog({call: q.call, grid: q.grid, sent: q.sent, rcvd: q.rcvd, freq: Math.round(q.freq),
              on: ft8UtcStamp(q.on), off: ft8UtcStamp(q.off || Date.now()), mycall: myCall, mygrid: myGrid})
    .then((ok) => { if (!ok) q.logged = false; showFt8Qso(); });
}

// POST /log; true when the board stored it
async function ft8PostLog(body) {
  try {
    let res;
    // 503: the board does not write to flash while a frame is on the air or due (it would cut the USB
    // audio); try again after it, for up to a minute
    for (let attempt = 0; ; ++attempt) {
      res = await fetch('/log', {method: 'POST', headers: CAT_POST_HEADERS, body: JSON.stringify(body)});
      if (res.status !== 503 || attempt >= 20) break;
      ft8Log.Info.textContent = `Logging ${body.call} after the transmission…`;
      await new Promise((done) => setTimeout(done, 3000));
    }
    if (!res.ok) {
      ft8Log.Info.textContent = `Not logged: ${(await res.text()).trim() || res.status}`;
      return false;
    }
    const d = await ft8LogStats(res);
    ft8Log.Info.textContent = `Logged ${body.call}` + (d ? ` (${d.count} QSOs)` : '');
    qsoWorkedLogged(body);   // its call is now worked today on this band
    qsoLogLoad();   // the FT8 LOG panel
    return true;
  } catch (e) {
    ft8Log.Info.textContent = 'Not logged: no connection to the board';
    return false;
  }
}

// Our message "<DX> <MYCALL> <report | R+report | RR73 | 73 | grid>", armed at audio offset hz
function ft8LogTransmitted(msg, hz) {
  // A new CQ: an unfinished QSO is given up (a finished one stays, to be logged)
  if (msg.startsWith('CQ ') && ft8Qso && !ft8Qso.done) {
    ft8Qso = null;
    showFt8Qso();
    return;
  }
  const [to, from, extra = '', more] = msg.split(' ');
  if (more !== undefined || from !== ft8MyCall() || !FT8_CALL_RE.test(to)) return;
  const q = ft8QsoWith(to);
  const dial = catTxVfo === 'sub' ? curFreqSub : curFreqMain;
  if (dial > 0) q.freq = dial + hz;
  const report = FT8_REPORT_RE.exec(extra);
  if (report) q.sent = report[1];
  if ((extra === 'RR73' || extra === '73') && q.sent && q.rcvd) {
    q.off = Date.now();
    q.done = true;
  }
  showFt8Qso();
}

// A decoded message "<MYCALL> <DX> <grid | report | R+report | RRR | RR73 | 73>", heard at snr dB in the
// slot that started at utc ("HH:MM:SS"). Returns the QSO it belongs to, or null.
function ft8LogDecoded(msg, snr, utc) {
  const [to, from, extra = '', more] = msg.split(' ');
  const me = ft8MyCall();
  if (more !== undefined || !me || to !== me || !FT8_CALL_RE.test(from)) return null;
  // Someone new calling us starts a QSO, unless one with another station is under way or waits to be logged.
  if (ft8Qso && ft8Qso.call !== from && ft8QsoHolds(ft8Qso, Date.now())) return null;
  const q = ft8QsoWith(from);
  if (Number.isFinite(snr)) q.snr = snr;
  if (utc) q.dxOdd = ft8SlotIsOdd(utc);
  const report = FT8_REPORT_RE.exec(extra);
  if (FT8_GRID_RE.test(extra) && extra !== 'RR73') q.grid = extra;
  else if (report) q.rcvd = report[1];
  else if ((extra === 'RR73' || extra === 'RRR' || extra === '73') && q.sent && q.rcvd) {
    q.off = Date.now();
    q.done = true;
  }
  showFt8Qso();
  return q;
}

// QSO sequence (phase 5c), as WSJT-X does. From each decode of the QSO partner, work out our next message and
// the slot opposite the partner. During an automatic QSO (see ft8Auto) the page arms it after the frame on
// the air; otherwise it only fills the message field for Enable TX.
const ft8SlotIsOdd = utc => Number(utc.slice(6, 8)) % 30 === 15;
const ft8FormatReport = snr => {
  const v = Math.max(-50, Math.min(49, Math.round(snr)));
  return (v < 0 ? '-' : '+') + String(Math.abs(v)).padStart(2, '0');
};

function showFt8Next(message) {
  ft8Tx.Next.textContent = !message ? '' : ft8Auto ? `Auto: ${message}` : `Next: ${message} · press Enable TX`;
  ft8Tx.Next.hidden = !message;
  ft8Tx.Arm.classList.toggle('ft8-next', !!message && !ft8Auto);
}

// Enter or Space then arms the message, unless the operator is typing in another field.
function focusFt8Arm() {
  const el = document.activeElement;
  if (!el || el === ft8Tx.Message || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) ft8Tx.Arm.focus();
}

function ft8NextMessage(q, extra) {
  const head = `${q.call} ${ft8MyCall()}`;
  const report = q.snr === undefined ? '' : ft8FormatReport(q.snr);
  if (extra === '' || (FT8_GRID_RE.test(extra) && extra !== 'RR73')) return report && `${head} ${report}`;
  if (/^[+-][0-9]{1,2}$/.test(extra)) return report && `${head} R${report}`;
  if (/^R[+-][0-9]{1,2}$/.test(extra)) return `${head} RR73`;
  if (extra === 'RR73' || extra === 'RRR') return `${head} 73`;
  return '';   // 73: the QSO is over
}

function ft8AutoSequence(q, msg) {
  if (!q || !ft8Tx.Auto.checked || !txAuthenticated) return;
  const extra = msg.split(' ')[2] || '';
  const next = ft8NextMessage(q, extra);
  const armed = ft8Armed || ft8Pending;
  const armedForPartner = armed && ft8ArmedMessage.split(' ')[0] === q.call;
  const armedCq = armed && ft8ArmedMessage.startsWith('CQ ');
  if (ft8Auto && (armedForPartner || armedCq || ft8AutoNext.split(' ')[0] === q.call || !armed)) ft8NoReply = 0;
  if (!next) {
    // The partner sent 73: the QSO is over. Stop repeating our RR73 / 73.
    if (extra === '73') {
      if (armedForPartner) haltFt8AfterFrame('QSO complete: 73 received');
      showFt8Next('');
      if (ft8Auto) endFt8Auto('Auto seq: QSO complete');
    }
    return;
  }
  if (armed) {
    if (ft8ArmedMessage === next) return;              // already sending it
    if (!armedForPartner && !armedCq) return;          // busy with something the operator chose
  }
  if (q.dxOdd !== undefined) ft8Tx.Slot.value = q.dxOdd ? 'even' : 'odd';
  ft8Tx.Message.value = next;
  if (ft8Auto) {
    if (armed && ft8FrameActive && !ft8Pending && !ft8HaltAfterFrame) {
      // Our older message is already keyed: the board restarts the frame with the new one, late in this slot
      // (up to about 2 s in, as WSJT-X), or sends it in the next slot when that is too late
      ft8AutoNext = '';
      ft8ReplaceArmed(next);
      showFt8Next(next);
      return;
    }
    ft8AutoNext = next;
    showFt8Next(next);
    ft8AutoTick();   // at once: after a quick-pass reply the board has about a second to prepare the frame
    return;
  }
  if (armed) haltFt8AfterFrame('Auto seq: next message ready');
  showFt8Next(next);
  focusFt8Arm();
}

async function ft8LogStats(response) {
  try {
    const d = await (response || await fetch('/log', {cache: 'no-store'})).json();
    ft8Log.Download.textContent = `ADIF log (${d.count})`;
    ft8Log.Download.hidden = !d.ready;
    return d;
  } catch (e) {
    return null;
  }
}

ft8Tx.Message.addEventListener('input', () => showFt8Next(''));
ft8Tx.Clear.addEventListener('click', () => {
  if ((ft8Armed || ft8Pending) && !ft8ArmedMessage.startsWith('CQ ')) haltFt8('QSO cleared');
  endFt8Auto('');
  ft8Qso = null;
  showFt8Qso();
  ft8Log.Info.textContent = '';
  const call = ft8MyCall(), grid = ft8Tx.Grid.value.trim().toUpperCase().slice(0, 4);   // FT8 sends 4 characters
  ft8Tx.Message.value = FT8_CALL_RE.test(call) ? `CQ ${call}${FT8_GRID_RE.test(grid) ? ' ' + grid : ''}` : '';
});
ft8Log.Clear.addEventListener('click', () => {
  ft8Qso = null;
  showFt8Next('');
  showFt8Qso();
  ft8Log.Info.textContent = '';
});

ft8Log.Save.addEventListener('click', async () => {
  const call = ft8Log.Call.value.trim().toUpperCase();
  const grid = ft8Log.Grid.value.trim().toUpperCase();
  const sent = ft8Log.Sent.value.trim(), rcvd = ft8Log.Rcvd.value.trim();
  const myCall = ft8MyCall(), myGrid = ft8Tx.Grid.value.trim().toUpperCase();
  const report = /^[+-][0-9]{1,2}$/;
  const q = ft8Qso && ft8Qso.call === call ? ft8Qso : null;
  const dial = catTxVfo === 'sub' ? curFreqSub : curFreqMain;
  const freq = q && q.freq ? q.freq : dial > 0 ? dial + ft8Tx.Hz.valueAsNumber : 0;
  if (!FT8_CALL_RE.test(call) || (grid && !FT8_GRID_RE.test(grid)) || !report.test(sent) || !report.test(rcvd)) {
    ft8Log.Info.textContent = 'Check the call, grid and reports (e.g. -10, +05)';
    return;
  }
  if (!FT8_CALL_RE.test(myCall) || (myGrid && !MY_GRID_RE.test(myGrid))) {
    ft8Log.Info.textContent = 'Enter your callsign and grid in the TX panel';
    return;
  }
  if (!(freq > 0)) {
    ft8Log.Info.textContent = 'No radio frequency yet (CAT)';
    return;
  }
  const now = Date.now();
  const body = {call, grid, sent, rcvd, freq: Math.round(freq), on: ft8UtcStamp(q ? q.on : now),
                off: ft8UtcStamp(q && q.off ? q.off : now), mycall: myCall, mygrid: myGrid};
  ft8Log.Save.disabled = true;
  if (await ft8PostLog(body)) {
    ft8Qso = null;
    showFt8Qso();
  }
  ft8Log.Save.disabled = false;
});
// Not at page load: the page already opens several HTTPS connections then, and each TLS handshake
// takes internal RAM on the board. The count can wait a few seconds.
setTimeout(ft8LogStats, 8000);

// TX power (CAT PC): shown from /cat; changed only over the authorized TX connection (message "power")
const txPower = document.getElementById('txPower');
const txPowerVal = document.getElementById('txPowerVal');
let txPowerChanged = 0;
txPower.addEventListener('input', () => {
  txPowerChanged = Date.now();
  txPowerVal.textContent = txPower.value + ' W';
});
txPower.addEventListener('change', () => {
  txPowerChanged = Date.now();
  if (txAuthenticated) sendTx({t: 'power', w: Number(txPower.value)});
});
function txPowerApply(d) {
  const known = Number.isInteger(d.tx_power) && d.tx_power_max > 0;
  document.getElementById('txPowerRow').hidden = !known;
  if (!known) return;
  txPower.max = d.tx_power_max;
  if (document.activeElement === txPower || Date.now() - txPowerChanged < 3000) return;
  txPower.value = d.tx_power;
  txPowerVal.textContent = d.tx_power + ' W';
}

// TX authorized in a browser that does not hear the radio: the audio went to another device (TAKE AUDIO) or is off
// here. Keying stays possible (listening on one device and keying from another is allowed); the page says so.
function txAudioHint() {
  const el = document.getElementById('txNoAudio');
  if (!el) return;
  let text = '', authorized = false;
  try { authorized = txAuthenticated; } catch (e) { /* rx.js calls this before tx.js has run */ }
  if (authorized) {
    if (streamBusy) text = 'No audio here: the radio is heard on ' + (streamBusyFrom || 'another device');
    else if (!abort) text = 'Audio is off here: press PLAY to hear the radio';
  }
  el.textContent = text;
  el.hidden = !text;
}

function updateTxControls() {
  txAudioHint();
  const voice = txTone.value === 'voice';
  tuneButton.disabled = !txTuneEnabled || tuneUnsupported || tuneActive || txHeld || txKeyed || txStopping;
  ptt.disabled = !txAuthenticated || tuneActive || txStopping || ft8Pending || ft8Armed ||
    (voice && !txHeld && (!mic || voiceSource !== 2));
  micControls.hidden = !voice;
  document.getElementById('txToneLevel').hidden = voice || txTone.value === 'off';
  micToggle.disabled = !txAuthenticated || micOpening;
  txPower.disabled = !txAuthenticated || txStopping;
  ft8Tx.Controls.hidden = !txAuthenticated;
  ft8Log.Entry.hidden = !txAuthenticated;
  // FT8 LOG: QSOs can be edited only while TX is authorized (qsolog.js comes later in the page: no consts here)
  document.getElementById('qsoLogSec').classList.toggle('qso-editable', txAuthenticated);
  try { netEditable(); } catch (e) { /* settings.js not run yet (page start) */ }
  if (!txAuthenticated) document.querySelectorAll('#qsoLogBody tr.qso-edit').forEach((row) => row.remove());
  ft8Tx.Arm.disabled = !txAuthenticated || ft8Pending || ft8Armed || txHeld || txKeyed || txStopping || ft8Clock === 'none';
  ft8Tx.Halt.disabled = !ft8Pending && !ft8Armed;
  ft8Tx.Level.disabled = !txAuthenticated;
  if (lastCatState) renderAntennaTuner(lastCatState);
}

function stopMic() {
  ++micGeneration;
  pendingMicFrame = null;
  micBacklog = [];
  micDebt = 0;
  if (mic) {
    mic.node.port.onmessage = null;
    mic.stream.getTracks().forEach(track => track.stop());
    mic.ctx.close().catch(() => {});
    mic = null;
  }
  micLevel.value = -70;
  micLevelShown = -70;
  micLevelValue.value = '— dBFS';
  micToggle.textContent = 'Enable microphone';
  updateTxControls();
}

// Voice packet: 3 = two 16-bit PCM frames; 4 = the same as one mono ADPCM block (main/adpcm.h).
// Each block carries its start state, so a pair dropped under backpressure does not disturb the next.
function micPacket(first, pcm) {
  const n = first.length + pcm.length;
  if (micAdpcm.checked) {
    const data = new Uint8Array(2 + 8 + (n >> 1));
    data.set([4, 2, 0x41, 1, n & 255, n >> 8, micAdpcmState.predictor & 255, (micAdpcmState.predictor >> 8) & 255,
      micAdpcmState.index, 0]);
    adpcmEncodeMono(micAdpcmState, first, data, 10, 0);
    adpcmEncodeMono(micAdpcmState, pcm, data, 10, first.length);
    return data.buffer;
  }
  const data = new ArrayBuffer(2 + 2 * n);
  const view = new DataView(data);
  view.setUint8(0, 3);
  view.setUint8(1, 2);
  for (let i = 0; i < first.length; ++i) view.setInt16(2 + i * 2, first[i], true);
  for (let i = 0; i < pcm.length; ++i) view.setInt16(2 + (first.length + i) * 2, pcm[i], true);
  return data;
}

function sendMicFrame(pcm, peak) {
  // dBFS: the useful peaks are far below full scale (the radio's USB gain is high), so a linear bar stayed empty
  // Rise at once, fall about 20 dB/s (like a VU meter), so the bar and the number can be read
  const db = peak > 0 ? Math.max(-70, Math.min(0, 20 * Math.log10(peak))) : -70;
  const now = performance.now();
  micLevelShown = db >= micLevelShown ? db : Math.max(db, micLevelShown - 0.02 * (now - micLevelAt));
  micLevelAt = now;
  micLevel.value = micLevelShown;
  micLevelValue.value = micLevelShown <= -69.5 ? '— dBFS' : Math.round(micLevelShown) + ' dBFS';
  if (!txHeld || !txOwnsKey || !txKeyed || txStopping || document.hidden || !document.hasFocus() ||
      txTone.value !== 'voice' || txSocket?.readyState !== WebSocket.OPEN) {
    if (txHeld && !txKeyed && !txStopping && txTone.value === 'voice' && !document.hidden) {
      micBacklog.push({pcm, peak});
      if (micBacklog.length > MIC_BACKLOG_MAX) micBacklog.shift();
    }
    return;
  }
  if (micBacklog.length) flushMicBacklog();
  if (micDebt > 0 && peak < micGate) { --micDebt; return; }
  queueMicFrame(pcm, false);
}

function flushMicBacklog() {
  const frames = micBacklog;
  micBacklog = [];
  // The gate follows the room: twice the quietest captured frame, between −55 and −45 dBFS
  // (speech that started at the press leaves no quiet frame).
  micGate = Math.min(MIC_GATE_MAX, Math.max(MIC_GATE_MIN, 2 * Math.min(...frames.map(f => f.peak))));
  const onset = frames.findIndex(f => f.peak >= micGate);
  if (onset < 0) return;
  const start = Math.max(0, onset - 1);
  for (let i = start; i < frames.length; ++i) queueMicFrame(frames[i].pcm, true);
  micDebt = frames.length - start;
}

function queueMicFrame(pcm, burst) {
  // Send two consecutive 20 ms captures in one TLS/WebSocket message.
  // Keep at most one capture locally and discard a pair under backpressure.
  if (!pendingMicFrame) {
    pendingMicFrame = pcm;
    return;
  }
  const first = pendingMicFrame;
  pendingMicFrame = null;
  const data = micPacket(first, pcm);
  // The backlog burst may queue several messages; a dropped pair also pays back the delay.
  if (!burst && txSocket.bufferedAmount >= data.byteLength * (1 + Math.ceil(micDebt / 2))) {
    micDebt = Math.max(0, micDebt - 2);
    return;
  }
  txSocket.send(data);
}

async function enableMic() {
  if (!txAuthenticated || micOpening || mic) return;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
    micInfo.textContent = 'Microphone requires trusted HTTPS and AudioWorklet support';
    return;
  }
  const generation = ++micGeneration;
  micOpening = true;
  updateTxControls();
  let stream, captureContext;
  try {
    captureContext = new AudioContext();
    // Mobile Chrome expects resume() to originate in the button gesture.
    const ready = captureContext.resume();
    ready.catch(() => {});
    const audioConstraints = micConstraints();
    const requestedMicId = micInSel.value;
    if (requestedMicId) audioConstraints.deviceId = { exact: requestedMicId };
    let micFallback = false;
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio: audioConstraints});
    } catch (error) {
      if (!requestedMicId || !['OverconstrainedError', 'NotFoundError'].includes(error.name)) throw error;
      stream = await navigator.mediaDevices.getUserMedia({audio: micConstraints()});
      micFallback = true;
    }
    await ready;
    await captureContext.audioWorklet.addModule('/tx_mic.js');
    if (generation !== micGeneration || !txAuthenticated || txTone.value !== 'voice' || document.hidden) return;
    const node = new AudioWorkletNode(captureContext, 'tx-microphone', {
      channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
    });
    const source = captureContext.createMediaStreamSource(stream);
    node.port.onmessage = ({data}) => {
      if (generation === micGeneration) sendMicFrame(data.pcm, data.peak);
    };
    // Keep the capture graph rendering. The worklet writes silence to its output.
    node.connect(captureContext.destination);
    mic = {ctx: captureContext, stream, node, source, chain: null, monitor: null,
      aec: audioConstraints.echoCancellation, ns: audioConstraints.noiseSuppression,
      deviceId: stream.getAudioTracks()[0]?.getSettings?.().deviceId || ''};
    connectMicChain();
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', () => {
      releasePtt();
      stopMic();
      micDeviceFallback = true;
      micInfo.textContent = 'Microphone disconnected; switching to the default';
      if (audioTxActive()) pendingMicDeviceChange = true;
      else enableMic();
    }, {once: true}));
    micGain.dispatchEvent(new Event('input'));
    micInfo.textContent = micFallback || micDeviceFallback ? 'The chosen microphone is not connected: using the default' : 'Microphone ready';
    micDeviceFallback = false;
    micToggle.textContent = 'Disable microphone';
  } catch (error) {
    if (generation === micGeneration) {
      micInfo.textContent = error.name === 'NotAllowedError' ? 'Microphone permission denied'
        : 'Microphone unavailable: ' + error.name;
    }
  } finally {
    if (mic?.ctx !== captureContext) {
      stream?.getTracks().forEach(track => track.stop());
      captureContext?.close().catch(() => {});
    }
    micOpening = false;
    updateTxControls();
  }
}

micToggle.addEventListener('click', () => {
  if (mic) {
    releasePtt();
    stopMic();
    micInfo.textContent = '';
  } else {
    enableMic();
  }
});
function micConstraints() {
  return {channelCount: 1, echoCancellation: micAec.checked, noiseSuppression: micNs.checked, autoGainControl: false};
}
// source -> [HPF 150 Hz -> LPF 2.8 kHz -> compressor -> limiter] -> worklet (mic gain, 16 kHz)
// The optional monitor taps the same point. Mic gain stays after the chain, so the
// compressor sees the raw microphone and Mic level shows what is sent.
function connectMicChain() {
  if (!mic) return;
  const c = mic.ctx;
  mic.source.disconnect();
  if (mic.chain) mic.chain.forEach(n => n.disconnect());
  if (mic.monitor) mic.monitor.disconnect();
  mic.chain = mic.monitor = null;
  let tail = mic.source;
  if (micProc.checked) {
    const hpf = new BiquadFilterNode(c, {type: 'highpass', frequency: 150, Q: 0.707});
    const hpf2 = new BiquadFilterNode(c, {type: 'highpass', frequency: 150, Q: 0.707});
    const lpf = new BiquadFilterNode(c, {type: 'lowpass', frequency: 2800, Q: 0.707});
    const lpf2 = new BiquadFilterNode(c, {type: 'lowpass', frequency: 2800, Q: 0.707});
    // Speech compressor; the node adds its own make-up gain.
    const comp = new DynamicsCompressorNode(c, {threshold: -30, knee: 6, ratio: 4, attack: 0.003, release: 0.15});
    const limiter = new DynamicsCompressorNode(c, {threshold: -3, knee: 0, ratio: 20, attack: 0.001, release: 0.05});
    mic.chain = [hpf, hpf2, lpf, lpf2, comp, limiter];
    tail.connect(hpf).connect(hpf2).connect(lpf).connect(lpf2).connect(comp).connect(limiter);
    tail = limiter;
  }
  tail.connect(mic.node);
  if (micMon.checked) {
    mic.monitor = new GainNode(c, {gain: 1});
    tail.connect(mic.monitor).connect(c.destination);
  }
}
// AEC/NS need a new getUserMedia stream: reopen now, or after the transmission ends.
function micConstraintsChanged() {
  saveMicOptions();
  if (!mic || (mic.aec === micAec.checked && mic.ns === micNs.checked)) return;
  pendingMicDeviceChange = true;
  maybeReopenMic();
}
micProc.addEventListener('change', () => { saveMicOptions(); connectMicChain(); });
micMon.addEventListener('change', connectMicChain);
micAec.addEventListener('change', micConstraintsChanged);
micNs.addEventListener('change', micConstraintsChanged);
micGain.addEventListener('input', () => {
  micGainValue.value = micGain.value + ' dB';
  mic?.node.port.postMessage({gain: 10 ** (micGain.valueAsNumber / 20)});
});
txTone.addEventListener('change', () => {
  if (txTone.value !== 'voice') stopMic();
  updateTxControls();
});

function muteReceptionForTx(muted) {
  if (remoteTxMuted === muted) return;
  remoteTxMuted = muted;
  speakerGains.forEach((_, i) => applySpeakerMute(i));
  bgAudio.muted = muted;
}

// The Hold to talk button counts down the TX time limit while our voice PTT is keyed, and after a stop the
// operator did not ask for (time limit, heartbeat lost, SWR, connection lost…) it says why for a few seconds:
// on a slow mobile link it was not clear what had ended the transmission.
const PTT_LABEL = ptt.textContent;
const PTT_LOW_S = 10;          // the last seconds are shown in yellow
const PTT_STOP_SHOW_MS = 6000;
let pttStopTimer = null, pttCounting = false;
function pttShowCountdown(leftS) {
  if (leftS === null) {
    if (pttCounting) {
      pttCounting = false;
      ptt.classList.remove('is-low');
      if (!pttStopTimer) ptt.textContent = PTT_LABEL;
    }
    return;
  }
  clearTimeout(pttStopTimer);
  pttStopTimer = null;
  ptt.classList.remove('is-stopped');
  pttCounting = true;
  ptt.textContent = `TX · ${leftS} s`;
  ptt.classList.toggle('is-low', leftS <= PTT_LOW_S);
}
function pttShowStop(reason) {
  pttCounting = false;
  ptt.classList.remove('is-low');
  ptt.classList.add('is-stopped');
  ptt.textContent = `Stopped: ${reason}`;
  clearTimeout(pttStopTimer);
  pttStopTimer = setTimeout(() => {
    pttStopTimer = null;
    ptt.classList.remove('is-stopped');
    if (!pttCounting) ptt.textContent = PTT_LABEL;
  }, PTT_STOP_SHOW_MS);
}

function showTransmitState(onAir, txVfo) {
  if (onAir && ptt.classList.contains('is-keying')) {
    ptt.classList.remove('is-keying');
    if (pttPressAt) pttKeyMs = performance.now() - pttPressAt;   // the measured delay, for the release tail
    pttPressAt = 0;
  }
  ptt.classList.toggle('is-transmitting', onAir);
  freqMainDisplay.classList.toggle('is-transmitting', onAir && txVfo === 'main');
  freqSubDisplay.classList.toggle('is-transmitting', onAir && txVfo === 'sub');
}

// Every control message carries this page's send time: the board refuses a PTT press that a stalled link delivered
// late (it measures the link's normal delay from these)
function sendTx(message) {
  if (txSocket?.readyState === WebSocket.OPEN) {
    txSocket.send(JSON.stringify({...message, at: Math.round(performance.now())}));
  }
}
let txLastReplyAt = 0;   // when the board's last TX status arrived (performance.now)
const PTT_ANSWER_MS = 1500;

// Release tail: after the operator lets go, TX stays on for about the audio's own delay (the time the
// radio took to come on the air after the press, PTT_TAIL_MIN_MS to PTT_TAIL_MAX_MS), so the last words
// still reach it. Pressing again during the tail just goes on transmitting. Faults, blur and page close
// release at once (releasePtt). The TX time limit, heartbeat and SWR protection are unchanged.
const PTT_TAIL_MIN_MS = 150, PTT_TAIL_MAX_MS = 500;
let pttTailTimer = null, pttPressAt = 0, pttKeyMs = 300;
function endPttTail() {
  if (pttTailTimer) clearTimeout(pttTailTimer);
  pttTailTimer = null;
  ptt.classList.remove('is-ending');
}
function userReleasePtt() {
  if (!txHeld || pttTailTimer) return;
  if (!(txKeyed && txOwnsKey && !txStopping)) { releasePtt(); return; }
  ptt.classList.add('is-ending');
  const tail = Math.min(PTT_TAIL_MAX_MS, Math.max(PTT_TAIL_MIN_MS, pttKeyMs));
  pttTailTimer = setTimeout(() => { pttTailTimer = null; releasePtt(); }, tail);
}

function releasePtt() {
  endPttTail();
  ptt.classList.remove('is-keying');
  if (!txHeld) return;
  txHeld = false;
  pendingMicFrame = null;
  micBacklog = [];
  micDebt = 0;
  ++txPress;
  ptt.setAttribute('aria-pressed', 'false');
  if (txKeyRequested) {
    sendTx({t: 'ptt', on: false});
  } else {
    txNetworkQuiet = txKeyed || txStopping;
  }
  maybeReopenMic();
}

const PTT_POLL_WAIT_MS = 300;
async function pressPtt() {
  if (pttTailTimer && txHeld) { endPttTail(); return; }   // pressed again during the tail: keep transmitting
  if (!txAuthenticated || ptt.disabled || txHeld || !document.hasFocus() || document.hidden) return;
  const tone = txTone.value;
  const isTestTone = tone === 'single' || tone === 'dual';
  if (isTestTone && (!txLevel.value || !txLevel.validity.valid)) {
    txInfo.textContent = 'Enter a level from −60 to −6 dBFS';
    return;
  }
  const dbfs = isTestTone ? txLevel.valueAsNumber : -24;
  const press = ++txPress;
  const socket = txSocket;
  txHeld = true;
  txNetworkQuiet = true;
  ptt.setAttribute('aria-pressed', 'true');
  ptt.classList.add('is-keying');   // green until the radio is confirmed on the air (then red: speak)
  pttPressAt = performance.now();

  // New HTTPS sessions can block the ESP32's WebSocket handler during TLS handshake.
  // Let the current poll finish, then keep PTT and status on the open WebSocket. Wait at most
  // PTT_POLL_WAIT_MS: on a slow link (VPN, 48 kHz audio) a poll can take seconds, and PTT was then
  // never sent while the button was held. The WebSocket is already open, so no handshake is pending.
  txInfo.textContent = 'Keying…';
  await Promise.race([devicePoll, new Promise((done) => setTimeout(done, PTT_POLL_WAIT_MS))]);
  if (press !== txPress) {
    if (txInfo.textContent === 'Keying…') txInfo.textContent = 'Ready';
    return;
  }
  if (socket !== txSocket || socket?.readyState !== WebSocket.OPEN || ptt.disabled ||
      tone !== txTone.value || !document.hasFocus() || document.hidden) {
    releasePtt();
    return;
  }
  txKeyRequested = true;
  muteReceptionForTx(true);
  sendTx({t: 'ptt', on: true, tone, dbfs});
  // The board answers every message at once: no answer means the link (or the board) is stalled, and the press
  // may reach it late (it is then refused there)
  const sentAt = performance.now();
  setTimeout(() => {
    if (txLastReplyAt < sentAt && socket === txSocket) {
      txInfo.textContent = 'Board not answering: PTT not confirmed (slow link)';
    }
  }, PTT_ANSWER_MS);
}

// Authorize TX holds while the page stays open: when the TX connection closes (the phone suspended the browser with
// the screen off or another app in front, Wi-Fi dropped), the page authorizes again by itself, at once when it is
// visible again, with the password typed once. The password stays only in this page's memory (never stored); Revoke
// TX, a refused password, TX disabled on the board or closing the page forget it. Every TX safety stop still applies:
// the board drops PTT, FT8 and CW when the connection closes, and nothing is re-armed.
let txRememberedPass = '';
let txReauthTimer = null;
let txReauthTries = 0;
let txRevoked = false;
let txRevokeWhy = '';   // shown instead of "TX authorization revoked" when the board's audio moved away
const TX_REAUTH_DELAYS = [500, 2000, 5000, 10000];

function txConnectLabel() {
  txConnect.textContent = txRememberedPass || txAuthenticated ? 'Revoke TX' : 'Authorize TX';
}
// The audio this page had was taken by another device: revoke TX as the Revoke button does (the password is forgotten,
// no automatic re-authorization), so nobody keys the radio from a browser that cannot hear it
function txAudioTaken(from) {
  if (!txSocket && !txRememberedPass) return;
  txRevoked = true;
  txRevokeWhy = 'TX revoked: the audio moved to ' + (from || 'another device') + '. Authorize TX again to key from here';
  txForget();
  if (txSocket) {
    releasePtt();
    txSocket.close();
  } else {
    txInfo.textContent = txRevokeWhy;
  }
}

function txForget() {
  txRememberedPass = '';
  clearTimeout(txReauthTimer);
  txReauthTimer = null;
  txReauthTries = 0;
  txConnectLabel();
}
function txScheduleReauth() {
  if (!txRememberedPass || txSocket || txReauthTimer || document.hidden || txPanel.hidden) return;
  const delay = TX_REAUTH_DELAYS[Math.min(txReauthTries++, TX_REAUTH_DELAYS.length - 1)];
  txReauthTimer = setTimeout(() => {
    txReauthTimer = null;
    if (txRememberedPass && !txSocket && !document.hidden && !txPanel.hidden) txOpen(txRememberedPass);
  }, delay);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  txReauthTries = 0;
  clearTimeout(txReauthTimer);
  txReauthTimer = null;
  txScheduleReauth();
});
window.addEventListener('online', () => txScheduleReauth());

txConnect.addEventListener('click', () => {
  if (txSocket || txRememberedPass) {
    // Revoke TX: close the connection and forget the password
    txRevoked = true;
    txRevokeWhy = '';
    txForget();
    if (txSocket) {
      releasePtt();
      txSocket.close();
    } else {
      txInfo.textContent = 'TX authorization revoked';
    }
    txConnect.disabled = false;
    return;
  }
  if (txPass.value.length < txPass.minLength) return;
  const pass = txPass.value;
  txPass.value = '';
  txOpen(pass);
});

function txOpen(typed) {
  const url = new URL('/ws?csrf=ftx1', location.href);
  url.protocol = 'wss:';
  const socket = new WebSocket(url);
  txSocket = socket;
  txRevoked = false;
  txRevokeWhy = '';
  const again = typed === txRememberedPass;
  // Disabled while the first authorization runs; a reconnection can be revoked at once
  txConnect.disabled = !again;
  txInfo.textContent = again ? 'Reconnecting TX…' : 'Connecting…';
  let pass = typed;
  socket.addEventListener('open', () => {
    txInfo.textContent = 'Authorizing TX…';
    sendTx({t: 'tx_auth', pass});
    pass = '';
  });
  socket.addEventListener('message', event => {
    const state = JSON.parse(event.data);
    if (state.t === 'ft8_pong') { ft8Pong(state.mono); return; }
    if (state.t !== 'tx') return;
    txLastReplyAt = performance.now();
    txAuthenticated = state.auth;
    if (state.auth && socket === txSocket && !txRevoked) {
      if (typed) txRememberedPass = typed;
      typed = '';
      txReauthTries = 0;
      txConnect.disabled = false;
    } else if (!state.auth) {
      txForget();   // refused (wrong or changed password, lockout): never retried with it
    }
    txConnectLabel();
    if (txAuthenticated && txHeartbeat === null) ft8LastProbe = -5000;
    ft8Armed = state.ft8_owned === true;
    const onAir = state.on_air === true;
    // Our FT8 frame has gone on the air: show it in the decode list, in red (as WSJT-X shows its Tx)
    if (!ft8WasOnAir && onAir && ft8Armed) ft8ShowOwnTx(ft8ArmedMessage, ft8Tx.Hz.valueAsNumber);
    // The frame restarted with the changed message: show it too
    else if (ft8WasOnAir && onAir && ft8Armed && ft8FrameStale && state.ft8_stale === false) {
      ft8ShowOwnTx(ft8ArmedMessage, ft8Tx.Hz.valueAsNumber);
    }
    if (ft8WasOnAir && !onAir && ft8Armed && ft8FrameStale) {
      // That frame carried our previous message (the change came too late for it): the new one goes next
    } else if (ft8WasOnAir && !onAir && ft8Armed) {
      // One of our frames has left the air. A final RR73 / 73 goes out once; after RR73 an automatic QSO
      // waits for the partner's 73 (or a repeat of its report), after our 73 it is over.
      if (/ (RR)?73$/.test(ft8ArmedMessage)) {
        const our73 = / 73$/.test(ft8ArmedMessage);
        haltFt8('RR73 / 73 sent once', true);
        if (our73 && ft8Auto) endFt8Auto('Auto seq: QSO complete');
      } else {
        ft8AutoFrameSent();
      }
    }
    ft8WasOnAir = onAir && ft8Armed;
    if (onAir) ft8FrameStale = state.ft8_stale === true;
    else if (!ft8Armed || state.ft8_stale !== true) ft8FrameStale = false;
    ft8FrameActive = ft8Armed && (onAir || (state.state === 'KEYED' && state.owner === true));
    if (ft8HaltAfterFrame && !ft8FrameActive) haltFt8(ft8HaltAfterFrame, true);
    // The board refused an automatic arming (TX still busy just after a frame): try again, a few times
    if (state.error && ft8Pending && ft8Auto && ft8AutoRetries < 5) {
      ++ft8AutoRetries;
      ft8AutoNext = ft8ArmedMessage;
    }
    if (ft8Armed || state.error) ft8Pending = false;
    if (ft8Armed) ft8AutoRetries = 0;
    ft8Clock = state.ft8_clock || 'none';
    ft8Tx.Info.textContent = state.error || ((ft8Pending || (ft8Armed && state.ft8_preparing))
      ? 'Preparing FT8…' : state.ft8_reason
      ? (state.ft8_reason === 'FT8 halted' && ft8HaltWhy ? `FT8 halted: ${ft8HaltWhy}` : state.ft8_reason) +
        (ft8HaltAfterFrame ? ' · stops after this frame' : '') + (ft8Armed ? ` · ${state.ft8_sent} sent · ${ft8Clock}` : '')
      : `Clock: ${ft8Clock}`);
    showFt8Alc(ft8Armed && state.alc_valid ? state.alc_raw : null);
    const wasKeyedByUs = txKeyed && txOwnsKey;
    const wasVoice = wasKeyedByUs && (txHeld || txKeyRequested);
    txKeyed = state.state === 'KEYED';
    txStopping = state.stopping === true;
    txOwnsKey = state.owner === true;
    // Our voice PTT: the seconds left on the button; a stop we did not ask for: why
    if (txKeyed && txOwnsKey && !txStopping && (txHeld || txKeyRequested)) pttShowCountdown(state.left_s);
    else if (wasVoice && (txStopping || !txKeyed) && state.reason && state.reason !== 'PTT released') pttShowStop(state.reason);
    else if (wasVoice && state.error) pttShowStop(state.error);
    else pttShowCountdown(null);
    if (!txKeyed || !txOwnsKey || txStopping) pendingMicFrame = null;
    const receptionReady = state.rx_confirmed === true && state.rx_paused === false;
    muteReceptionForTx(state.on_air === true || (!receptionReady && (txKeyed || txStopping)));
    updateTxControls();
    maybeReopenMic();
    ft8AutoTick();
    showTransmitState(state.on_air === true, state.tx_vfo);
    txTone.disabled = txLevel.disabled = state.state === 'KEYED';
    txMeters.textContent = state.state === 'KEYED' || state.po_raw || state.swr_raw
      ? `SWR ${state.swr_x100 ? (state.swr_x100 / 100).toFixed(2) + ':1' : '—'} · RM6 ${state.swr_raw} · PO ${state.po_raw}`
      : '';
    txInfo.textContent = state.error || state.reason || (state.state === 'KEYED'
      ? `${state.left_s} s left` : state.auth ? 'Ready' : 'TX authorization required');
    if (!state.auth) {
      socket.close();
    } else if (!txHeartbeat) {
      // pageInterval (audio.js): the heartbeat keeps its pace with the page in the background
      txHeartbeat = pageInterval(() => {
        sendTx({t: (txHeld && txKeyRequested && activeTxPage()) || ft8Armed || ft8Pending || cwkBusy() ? 'hb' : 'status'});
        const level = ft8Tx.Level.valueAsNumber;
        if (ft8Armed && !txStopping && level !== ft8SentLevel) {
          sendTx({t: 'ft8_level', dbfs: level});
          ft8SentLevel = level;
        }
        probeFt8Clock();
      }, 250);
    }
    if (state.error || txStopping || (wasKeyedByUs && !txKeyed)) releasePtt();
    if (!txHeld && !txKeyed && !txStopping) txKeyRequested = false;
    // Quiet only while the radio is (being) keyed. Not for all the time FT8 stays armed: the automatic QSO
    // keeps it armed for minutes, and the ACC scope stream (reopened only when not quiet) and the CAT polls
    // then stopped until Halt. Between our frames the radio receives and the page works as usual.
    txNetworkQuiet = txHeld || txKeyRequested || txKeyed || txStopping || ft8Pending || cwkBusy();
    cwkTxState(state);
  });
  socket.addEventListener('close', () => {
    if (txKeyed && txOwnsKey && (txHeld || txKeyRequested)) pttShowStop('TX connection lost');
    clearPageInterval(txHeartbeat);
    txHeartbeat = null;
    txSocket = null;
    pass = '';
    typed = '';
    txAuthenticated = txKeyed = txStopping = txOwnsKey = false;
    ft8Armed = ft8Pending = false;
    ft8Probe = ft8ProbeRound = null;
    ft8Clock = 'none';
    showFt8Alc();
    updateTxControls();
    releasePtt();
    txKeyRequested = txNetworkQuiet = false;
    cwkTxState(null);
    stopMic();
    muteReceptionForTx(false);
    showTransmitState(false);
    txTone.disabled = txLevel.disabled = false;
    txMeters.textContent = '';
    ptt.disabled = true;
    txConnect.disabled = false;
    txConnectLabel();
    if (txRevoked) txInfo.textContent = txRevokeWhy || 'TX authorization revoked';
    else if (txRememberedPass) txInfo.textContent = 'TX connection lost · reconnecting';
    else if (txInfo.textContent === 'Connecting…') txInfo.textContent = 'TX connection failed';
    else if (txInfo.textContent === 'Authorizing TX…') txInfo.textContent = 'TX authorization connection closed';
    else if (txInfo.textContent !== 'TX authorization refused') txInfo.textContent = 'TX disconnected';
    txScheduleReauth();
  });
}

ptt.addEventListener('pointerdown', e => {
  if (e.button === 0) {
    e.preventDefault();
    if (e.pointerType === 'touch' || e.pointerType === 'pen') ptt.setPointerCapture(e.pointerId);
    pressPtt();
  }
});
ptt.addEventListener('pointerleave', e => {
  if (!ptt.hasPointerCapture(e.pointerId)) userReleasePtt();
});
ptt.addEventListener('lostpointercapture', userReleasePtt);
ptt.addEventListener('contextmenu', e => e.preventDefault());
window.addEventListener('pointerup', userReleasePtt);
window.addEventListener('pointercancel', releasePtt);
window.addEventListener('blur', releasePtt);
window.addEventListener('pagehide', () => {
  releasePtt();
  haltFt8('page closed');
  txSocket?.close();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    releasePtt();
    stopMic();
    micInfo.textContent = '';
  }
});
// PTT keys: Space, and optionally one clicker key (a Bluetooth / USB clicker or foot switch reaches the page
// as an ordinary key, on a phone too; phone volume keys never do). Held = transmit, as Hold to talk.
const PTT_KEY_STORE = 'ftx1.pttKey';
const pttKeySel = document.getElementById('txPttKey');
try { const k = localStorage.getItem(PTT_KEY_STORE); if (k !== null && [...pttKeySel.options].some(o => o.value === k)) pttKeySel.value = k; } catch (e) {}
pttKeySel.addEventListener('change', () => { try { localStorage.setItem(PTT_KEY_STORE, pttKeySel.value); } catch (e) {} pttKeySel.blur(); });
function pttKeyKind(e) {
  if (e.code === 'Space') return 'space';
  const k = pttKeySel.value;
  return k && (e.code === k || e.key === k) ? 'clicker' : null;
}
window.addEventListener('keydown', e => {
  const kind = pttKeyKind(e);
  if (!kind || e.repeat || !txAuthenticated) return;
  // Space and Enter must not also press a focused button (Enter arms FT8 on Enable TX, and its release
  // would send PTT off, which halts FT8); another clicker key only skips text fields and lists
  const skip = kind === 'space' || e.key === 'Enter' ? 'input,select,textarea,button,[contenteditable="true"]'
                                                     : 'input,select,textarea,[contenteditable="true"]';
  if (e.target !== ptt && e.target.closest?.(skip)) return;
  e.preventDefault();
  pressPtt();
});
window.addEventListener('keyup', e => {
  if (pttKeyKind(e) && txHeld) {
    e.preventDefault();
    userReleasePtt();
  }
});


// BAND list: built from the band buttons the radio has (they stay, hidden, and do the work); it shows
// the band of the frequency this panel tunes, or — outside the amateur bands
const BAND_EDGES = { '160m': [1.8e6, 2.0e6], '80m': [3.5e6, 4.0e6], '60m': [5.25e6, 5.45e6], '40m': [7.0e6, 7.3e6],
  '30m': [10.1e6, 10.15e6], '20m': [14.0e6, 14.35e6], '17m': [18.068e6, 18.168e6], '15m': [21.0e6, 21.45e6],
  '12m': [24.89e6, 24.99e6], '10m': [28.0e6, 29.7e6], '6m': [50e6, 54e6], '4m': [70e6, 70.5e6],
  '2m': [144e6, 148e6], '70cm': [430e6, 440e6] };
['Main', 'Sub'].forEach((side) => {
  const sel = document.getElementById('bandPick' + side);
  const btns = [...document.querySelectorAll('#bandBtns' + side + ' .rig-btn')];
  const sync = () => {
    const shown = btns.filter((b) => b.style.display !== 'none');
    const sig = shown.map((b) => b.textContent).join('|');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.replaceChildren(new Option('—', ''));
      sel.options[0].disabled = true;
      shown.forEach((b) => sel.add(new Option(b.textContent.trim(), String(btns.indexOf(b)))));
    }
    if (document.activeElement === sel) return;   // do not move it under the operator's finger
    const hz = side === 'Sub' || panelB() ? curFreqSub : curFreqMain;
    const hit = shown.find((b) => { const e = BAND_EDGES[b.textContent.trim()]; return e && hz >= e[0] && hz <= e[1]; });
    sel.value = hit ? String(btns.indexOf(hit)) : '';
  };
  sel.addEventListener('change', () => {
    const b = btns[Number(sel.value)];
    if (b) b.click();
    sel.blur();
  });
  sync();
  setInterval(sync, 500);
});

// Receiver sections open / closed, remembered in this browser (open by default)
const RX_SEC_KEY = 'ftx1.sec.';
document.querySelectorAll('details.rx-sec').forEach((d) => {
  try { if (localStorage.getItem(RX_SEC_KEY + d.dataset.sec) === '0') d.open = false; } catch (e) {}
  d.addEventListener('toggle', () => {
    try { localStorage.setItem(RX_SEC_KEY + d.dataset.sec, d.open ? '1' : '0'); } catch (e) {}
  });
});

// FTDX10 (one receiver): a "TX & RX SETTINGS" card holds the TX panel and the receiver settings rows
// (FRONT END, NOISE / DNR / DNF, WIDTH / IF SHIFT) moved from the MAIN panel. It sits in the left column under
// the VFO-A card (owner's layout; the right column, the FTX-1's SUB card, stays empty). The elements themselves
// are moved, so their handlers keep working; on another radio they go back to where they were.
const rightColumn = { card: null, moved: [], stack: null };
function layoutRightColumn(single) {
  if (single && !rightColumn.card) {
    const card = document.createElement('div');
    card.className = 'control-card tx-card';
    card.innerHTML = '<div class="card-title"><span>TX &amp; RX SETTINGS</span></div>';
    // Left column: VFO-A and this card stacked in one grid cell (a phone shows them one after the other)
    const main = document.querySelector('.main-card');
    const stack = document.createElement('div');
    stack.className = 'left-stack';
    main.before(stack);
    stack.append(main, card);
    rightColumn.stack = stack;
    // AF GAIN / SQL and MANUAL NOTCH go in too, above FRONT END (owner's layout)
    // (Audio out is in the settings dialog: settings.js)
    const items = [document.getElementById('txPanel'),
                   document.querySelector('.main-card details[data-sec="afsqlMain"]'),
                   document.querySelector('.main-card details[data-sec="notchMain"]'),
                   ...document.querySelectorAll('.main-card .fe-only, .main-card .nr-only')];
    for (const el of items) {
      if (!el) continue;
      const mark = document.createComment('moved to the right column');
      el.before(mark);
      rightColumn.moved.push([el, mark]);
      card.appendChild(el);
    }
    rightColumn.card = card;
  } else if (!single && rightColumn.card) {
    for (const [el, mark] of rightColumn.moved) mark.replaceWith(el);
    rightColumn.moved = [];
    rightColumn.card.remove();
    rightColumn.card = null;
    rightColumn.stack.replaceWith(document.querySelector('.main-card'));
    rightColumn.stack = null;
  }
}

function tuneTxHz(d) {
  return d.tx_vfo === 'sub' ? d.freq_sub : d.freq_main;
}
function renderTuneButton() {
  tuneButton.classList.toggle('is-tuning', tuneActive);
  tuneButton.classList.toggle('tune-ok', !tuneActive && tuneMark?.result === 'ok');
  tuneButton.classList.toggle('tune-hiswr', !tuneActive && tuneMark?.result === 'hi-swr');
  tuneButton.textContent = tuneActive ? 'TUNING…' : tuneMark ? (tuneMark.result === 'ok' ? 'TUNE OK' : 'HI-SWR') : 'TUNE';
  tuneInfo.classList.toggle('is-tuning', tuneActive);
}
function updateTuneState(d) {
  const hz = tuneTxHz(d), ant = d.antenna_select ?? -1;
  if (d.tune_active === true) {
    tuneActive = true;
    tuneMark = null;
    tuneInfo.textContent = 'TUNING…';
  } else if (tuneActive) {
    tuneActive = false;
    const result = d.tune_result;
    if (result === 'ok' || result === 'hi-swr') {
      tuneMark = { result, hz, ant, swr: d.tune_swr || 0 };
      tuneInfo.textContent = '';
    } else {
      tuneInfo.textContent = result === 'no-start' ? 'TUNE did not start' : '';
    }
  }
  // Back to white: another frequency area or band, another antenna, or the radio lost
  if (tuneMark && (d.connected !== true || !hz || Math.abs(hz - tuneMark.hz) > TUNE_KEEP_HZ || ant !== tuneMark.ant)) {
    tuneMark = null;
  }
  // The measured SWR is shown only with the red button (the tune failed); it goes with it
  if (!tuneActive && tuneInfo.textContent.startsWith('SWR ') && tuneMark?.result !== 'hi-swr') tuneInfo.textContent = '';
  if (!tuneActive && tuneMark?.result === 'hi-swr' && tuneMark.swr > 0) {
    tuneInfo.textContent = 'SWR ' + (tuneMark.swr / 100).toFixed(1);
  }
  renderTuneButton();
  updateTxControls();
}

tuneButton.addEventListener('click', async () => {
  if (!txTuneEnabled || tuneActive || txHeld || txKeyed || txStopping || tuneButton.disabled) return;
  tuneButton.disabled = true;
  tuneInfo.textContent = 'Starting TUNE…';
  try {
    const res = await fetch('/tune', {method: 'POST', headers: CAT_POST_HEADERS, cache: 'no-store'});
    const data = await res.json();
    if (!res.ok || data.ok !== true) throw new Error(data.error || ('HTTP ' + res.status));
    tuneActive = true;
    tuneMark = null;
    tuneInfo.textContent = 'TUNING…';
  } catch (error) {
    tuneInfo.textContent = error.message || 'TUNE failed';
  }
  renderTuneButton();
  updateTxControls();
});

// TUNE and its note: after TUNER ON / OFF on the FTX-1, next to Hold to talk elsewhere (FTDX10)
const txActionRow = document.querySelector('#txPanel .tx-action-row');
function placeTuneControls(inRow) {
  if (inRow && tuneButton.parentElement !== antennaTunerRow) {
    antennaTunerRow.insertBefore(tuneButton, antennaTunerInfo);
    antennaTunerRow.insertBefore(tuneInfo, antennaTunerInfo);
  } else if (!inRow && tuneButton.parentElement !== txActionRow) {
    txActionRow.appendChild(tuneButton);
    txActionRow.after(tuneInfo);
  }
  if (screenOnLabel.previousElementSibling !== tuneButton) tuneButton.after(screenOnLabel);   // next to TUNE
}

// Phone: keep the screen on (Screen Wake Lock) while the page is in front. The browser drops the lock when
// the page is hidden; it is taken again when the page comes back. Saved in this browser.
const SCREEN_ON_KEY = 'ftx1.screenOn';
const screenOnLabel = document.getElementById('screenOnLabel');
const screenOn = document.getElementById('screenOn');
let screenWakeLock = null;
screenOnLabel.hidden = !('wakeLock' in navigator) || !window.matchMedia('(pointer: coarse)').matches;
try { screenOn.checked = !screenOnLabel.hidden && localStorage.getItem(SCREEN_ON_KEY) === '1'; } catch (e) {}
async function applyScreenOn() {
  if (!screenOn.checked || document.hidden) {
    if (screenWakeLock) { screenWakeLock.release().catch(() => {}); screenWakeLock = null; }
    return;
  }
  if (screenWakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    screenWakeLock = lock;
    lock.addEventListener('release', () => { if (screenWakeLock === lock) screenWakeLock = null; });
    screenOnLabel.title = "Keep this phone's screen on while this page is open and in front";
  } catch (e) {
    screenOn.checked = false;
    screenOnLabel.title = 'The browser refused to keep the screen on: ' + (e.message || e.name);
  }
}
screenOn.addEventListener('change', () => {
  try { localStorage.setItem(SCREEN_ON_KEY, screenOn.checked ? '1' : '0'); } catch (e) {}
  applyScreenOn();
});
document.addEventListener('visibilitychange', applyScreenOn);
applyScreenOn();
function renderAntennaTuner(d) {
  const ftx1 = d.rig === 'FTX-1' && d.connected === true;
  placeTuneControls(ftx1);
  antennaTunerRow.style.display = ftx1 ? 'flex' : 'none';
  if (!ftx1) { clearAntennaPending(); clearTunerPending(); return; }
  const optima = d.head === 2, field = d.head === 1;
  const txVfoKnown = d.tx_vfo === 'main' || d.tx_vfo === 'sub';
  const hz = txVfoKnown ? tuneTxHz(d) : NaN;
  const hf50 = txVfoKnown && Number.isFinite(hz) && hz >= 30000 && hz < FTX1_TUNER_MAX_HZ;
  // OPTIMA: ANT1 and ANT2. FIELD: one antenna, ANT1 shown as a fixed label with its tuner.
  ant1Button.hidden = !(optima || field);
  ant2Button.hidden = !optima;
  const selected = Number.isInteger(d.antenna_select) ? d.antenna_select : -1;
  const tuner1 = d.tuner_type?.[0] ?? -1, tuner2 = d.tuner_type?.[1] ?? -1;
  ant1Button.textContent = 'ANT1 · ' + (tunerNames[field ? d.tuner_select : tuner1] || '?');
  ant2Button.textContent = 'ANT2 · ' + (tunerNames[tuner2] || '?');
  ant1Button.classList.toggle('is-selected', field || selected === 0);
  ant1Button.classList.toggle('is-fixed', field);
  ant2Button.classList.toggle('is-selected', selected === 1);
  const transmitting = d.tx_cat === true || d.tx_radio === true || d.tx === true || txHeld || txKeyed || txStopping;
  const locked = transmitting || d.tune_active === true || tuneActive;
  if (antennaPending !== null && selected === antennaPending) clearAntennaPending();
  ant1Button.disabled = ant2Button.disabled = !optima || locked || antennaPending !== null || selected < 0;
  const opNames = ['TRX', 'TX-ANT1 / RX-ANT2', 'TRX-ANT1 / RX-ANT2'];
  const tuner = optima ? (selected >= 0 ? d.tuner_type?.[selected] : -1) : field ? d.tuner_select : -1;
  const atas = tuner === 3, known = tuner >= 0 && tuner <= 3, on = d.tuner_on;
  tunerButton.hidden = false;
  tunerButton.textContent = known && Number.isInteger(on) && on >= 0 ? (on ? 'TUNER ON' : 'TUNER OFF') : 'TUNER ?';
  tunerButton.classList.toggle('tuner-on', on === 1);
  if (tunerPending !== null && on === tunerPending) clearTunerPending();
  tunerButton.disabled = !known || !Number.isInteger(on) || on < 0 || atas || locked || !hf50 || tunerPending !== null;
  tunerButton.title = atas ? 'ATAS is not supported' : locked ? 'not during transmit' : !hf50 ? 'tuner: HF/50 MHz only'
    : !known || !Number.isInteger(on) || on < 0 ? 'Waiting for tuner state' : 'Switch tuner ON / OFF';
  const antTooltip = (opNames[d.ant2_op] || 'ANT2 OPERATION unknown') + '; the tuner for each antenna is set in the radio menu';
  const vuNote = hf50 ? '' : ' (ANT1/ANT2 apply to HF/50 MHz; V/UHF has its own antenna port)';
  ant1Button.title = field ? 'FTX-1 field: one antenna (ANT1); its tuner is TUNER SELECT in the radio menu'
    : locked ? 'not during transmit' : antTooltip + vuNote;
  ant2Button.title = locked ? 'not during transmit' : antTooltip + vuNote;
  antennaTunerInfo.textContent = locked ? 'not during transmit' : '';
}

ant1Button.addEventListener('click', () => setAntenna(0));
ant2Button.addEventListener('click', () => setAntenna(1));
async function setAntenna(n) {
  if (ant1Button.disabled || ant2Button.disabled) return;
  antennaPending = n;
  antennaPendingTimer = setTimeout(() => {
    clearAntennaPending();
    antennaTunerInfo.textContent = 'The radio did not switch the antenna';
    renderAntennaTuner(lastCatState || {});
  }, ANT_TUNER_PENDING_MS);
  renderAntennaTuner(lastCatState || {});
  try {
    const res = await fetch('/ant?n=' + n, {method:'POST', headers:CAT_POST_HEADERS, cache:'no-store'});
    const data = await res.json();
    if (!res.ok || data.ok !== true) throw new Error(data.error || ('HTTP ' + res.status));
  } catch (e) {
    clearAntennaPending();
    antennaTunerInfo.textContent = e.message || 'Antenna change failed';
    renderAntennaTuner(lastCatState || {});
  }
}
tunerButton.addEventListener('click', async () => {
  if (tunerButton.disabled) return;
  const want = lastCatState?.tuner_on === 1 ? 0 : 1;
  tunerPending = want;
  // Stays pending until /cat shows the new state (renderAntennaTuner clears it), so a second click
  // cannot act on the old state
  tunerPendingTimer = setTimeout(() => {
    clearTunerPending();
    antennaTunerInfo.textContent = 'The radio did not switch the tuner';
    renderAntennaTuner(lastCatState || {});
  }, ANT_TUNER_PENDING_MS);
  renderAntennaTuner(lastCatState || {});
  try {
    const res = await fetch('/tuner?on=' + want, {method:'POST', headers:CAT_POST_HEADERS, cache:'no-store'});
    const data = await res.json();
    if (!res.ok || data.ok !== true) throw new Error(data.error || ('HTTP ' + res.status));
  } catch (e) {
    clearTunerPending();
    antennaTunerInfo.textContent = e.message || 'Tuner change failed';
    renderAntennaTuner(lastCatState || {});
  }
});
function applyRigProfile(d) {
  lastCatState = d;
  voiceSource = d.connected ? d.tx_voice_source : 0;
  txTuneEnabled = d.tx_enabled === true && d.connected === true && d.can_control === true;
  tuneButton.hidden = !d.tx_enabled;
  const selectedTuner = d.rig === 'FTX-1' ? (d.head === 2 && d.antenna_select >= 0
    ? d.tuner_type?.[d.antenna_select] : d.head === 1 ? d.tuner_select : -1) : null;
  const atas = selectedTuner === 3;
  const tuneHz = d.tx_vfo === 'main' || d.tx_vfo === 'sub' ? tuneTxHz(d) : 0;
  const tuneBandOk = d.rig !== 'FTX-1' || (tuneHz >= 30000 && tuneHz < FTX1_TUNER_MAX_HZ);
  tuneUnsupported = d.rig === 'FTX-1' && ((selectedTuner !== 0 && selectedTuner !== 1 && selectedTuner !== 2) || !tuneBandOk);
  tuneButton.title = atas ? 'ATAS is not supported' : !tuneBandOk ? 'tuner: HF/50 MHz only' : tuneUnsupported
    ? 'Waiting for the radio tuner selection' :
    'Starts the tuner selected in the radio (internal or external). The radio transmits a carrier for tuning; the radio and the tuner decide its duration and the SWR protection.';
  updateTuneState(d);
  renderAntennaTuner(d);
  micSource.textContent = voiceSource === 2 ? '' : voiceSource !== 1 ? 'Waiting for SSB modulation source'
    : d.rig === 'FTDX10' ? 'Set SSB MOD SOURCE to REAR and REAR SELECT to USB'
    : 'Set SSB MOD SOURCE to USB or AUTO';
  updateTxControls();
  txPanel.hidden = !d.tx_enabled;
  cwkApplyCfg();   // the CW keyer panel shows only with TX enabled
  if (txPanel.hidden && txRememberedPass) txForget();   // TX disabled on the board: no reconnection
  if (txPanel.hidden && txSocket) {
    releasePtt();
    txSocket.close();
  }
  // The radio's own scope on its ACC socket: with an FTDX10 on CAT, or its frames arriving without CAT (an FTDX10 on
  // the ACC socket only, nothing on the USB port)
  const hasAcc = d.rig === 'FTDX10' || d.acc_live === true;
  if (hasAcc !== document.body.classList.contains('has-acc')) {
    document.body.classList.toggle('has-acc', hasAcc);
    accManage();
  }
  if (!d.rig) return;                         // no radio identified yet: keep the current layout
  const key = [d.rig, d.dual_rx, d.c4fm, d.sq_max, d.freq_max].join('|');
  if (key === rigProfileKey) return;
  rigProfileKey = key;

  const single = d.dual_rx === false;
  document.body.classList.toggle('single-rx', single);
  speakerGains.forEach((_, i) => applySpeakerMute(i));   // MAIN's mute and volume drive both speakers when single
  layoutRightColumn(single);
  document.getElementById('vfoLabelSub').textContent = single ? 'VFO-B' : 'SUB (VFO-B)';
  document.getElementById('cardTitleSub').textContent = single ? 'VFO-B' : 'SUB VFO-B';
  const subMeter = smHost.children[1];
  if (subMeter) subMeter.style.display = single ? 'none' : '';
  setFt8Decoder(ft8Chans[1], !single && uiPrefValues.decoderSub === true);
  if (single && cwSettings.on[1]) { cwSettings.on[1] = false; cwApply(); }   // no SUB receiver: stop CW there too
  decRefresh();

  // Modes and bands the radio does not have
  document.querySelectorAll('[data-mode^="C4FM"], option[value^="C4FM"]').forEach((el) => {
    el.style.display = d.c4fm === false ? 'none' : '';
    if (el.tagName === 'OPTION') el.disabled = d.c4fm === false;
  });
  document.querySelectorAll('.band-grid button').forEach((btn) => {
    const m = /setBand\([^,]+,\s*(\d+)/.exec(btn.getAttribute('onclick') || '');   // MAIN uses panelB()
    btn.style.display = (m && d.freq_max && Number(m[1]) > d.freq_max) ? 'none' : '';
  });

  if (d.sq_max) {
    knobSqMain.setMax(d.sq_max);
    knobSqSub.setMax(d.sq_max);
  }
}

const SM_POLL_MS = 400;
const SM_POLL_MOBILE_MS = 1000;   // Mobile mode: /cat (about 2 KB with its headers) once a second
const smPollMs = () => (mobileMode ? SM_POLL_MOBILE_MS : SM_POLL_MS);
let lastCatWriteError = 0;

async function smPoll() {
  if (rebooting || txNetworkQuiet) {
    setTimeout(smPoll, smPollMs());
    return;
  }
  try {
    const d = await pollDeviceJson('/cat');
    if (!d) {
      setTimeout(smPoll, smPollMs());
      return;
    }
    const now = Date.now();
    applyRigProfile(d);
    document.getElementById('catConsoleForm').hidden = d.cat_console !== true;   // serial menu, k
    accLevelApply(d);
    txPowerApply(d);
    hnApplyCat(d);
    catTxVfo = d.connected ? (d.tx_vfo || null) : null;
    const prevRxVfo = catRxVfo;
    catRxVfo = d.connected ? (d.rx_vfo || null) : null;
    if (cwReady) cwSetRadioPitch(d.connected ? d.key_pitch_hz : null);
    if (rttyReady) rttySetRadio(d);
    updateSplitButtons();
    if (prevRxVfo !== catRxVfo && singleRx() && prevRxVfo && catRxVfo) panelVfoChanged();
    const recovery = document.getElementById('catRecoveryStatus');
    const resetCount = Number.isInteger(d.cat_usb_resets) ? d.cat_usb_resets : 0;
    const recoveryText = !d.connected && d.waiting_for_cat
      ? 'Waiting for radio CAT' + (resetCount ? ` (USB reset ${resetCount})` : '') : '';
    if (recovery.textContent !== recoveryText) recovery.textContent = recoveryText;
    recovery.hidden = !recoveryText;
    if (Number.isInteger(d.write_error_seq) && d.write_error_seq !== lastCatWriteError) {
      lastCatWriteError = d.write_error_seq;
      if (d.write_error) {
        const feedback = document.getElementById('catCommandError');
        feedback.textContent = 'CAT write failed: ' + d.write_error;
        feedback.hidden = false;
      }
    }
    rigPowerUpdate(d);
    if (d.connected) {
      ledCat.classList.add('on-green');
      radioBusy = !!d.busy;
      ledBusy.classList.toggle('on-amber', d.busy);
      smSetRig(d.rig);   // the S-meter calibration of this radio
      smMeters[0].set(d.s_main);
      smMeters[1].set(d.s_sub);

      if (d.freq_main && d.freq_main > 0) {
        if (now - lastUserChangeMain > USER_CHANGE_HOLD_MS || d.freq_main === curFreqMain) {
          curFreqMain = d.freq_main;
          updateFreqDisplay(false, d.freq_main);
          if (!isUserEditingMain && !freqMainInput.value) {
            freqMainInput.placeholder = (d.freq_main / 1e6).toFixed(3);
          }
        }
      }

      if (d.freq_sub && d.freq_sub > 0) {
        if (now - lastUserChangeSub > USER_CHANGE_HOLD_MS || d.freq_sub === curFreqSub) {
          curFreqSub = d.freq_sub;
          updateFreqDisplay(true, d.freq_sub);
          if (!isUserEditingSub && !freqSubInput.value) {
            freqSubInput.placeholder = (d.freq_sub / 1e6).toFixed(3);
          }
        }
      }

      if (d.mode_main && document.activeElement !== modeSelectMain) {
        if (now - lastUserChangeMain > USER_CHANGE_HOLD_MS) {
          modeSelectMain.value = d.mode_main;
          modeBadgeMain.textContent = d.mode_main;
          updateModeButtons(false, d.mode_main);
        }
      }
      if (d.mode_sub && document.activeElement !== modeSelectSub) {
        if (now - lastUserChangeSub > USER_CHANGE_HOLD_MS) {
          modeSelectSub.value = d.mode_sub;
          modeBadgeSub.textContent = d.mode_sub;
          updateModeButtons(true, d.mode_sub);
        }
      }
      if (d.vol_main !== undefined) {
        if (now - lastUserChangeVolSub > USER_CHANGE_HOLD_MS || d.vol_main !== d.vol_sub) {
          knobVolMain.setValue(d.vol_main, true);
        }
      }
      if (d.sq_main !== undefined) {
        if (now - lastUserChangeSqSub > USER_CHANGE_HOLD_MS || d.sq_main !== d.sq_sub) {
          knobSqMain.setValue(d.sq_main, true);
        }
      }
      if (d.vol_sub !== undefined) {
        if (now - lastUserChangeVolMain > USER_CHANGE_HOLD_MS || d.vol_sub !== d.vol_main) {
          knobVolSub.setValue(d.vol_sub, true);
        }
      }
      if (d.sq_sub !== undefined) {
        if (now - lastUserChangeSqMain > USER_CHANGE_HOLD_MS || d.sq_sub !== d.sq_main) {
          knobSqSub.setValue(d.sq_sub, true);
        }
      }
      notchMain.setMode(d.mode_main);
      notchSub.setMode(d.mode_sub);
      notchMain.apply(d.notch_main, d.notch_hz_main);
      notchSub.apply(d.notch_sub, d.notch_hz_sub);
      feApply(d);
      nrApply(d);
      renderPanel();
      cwTrackRx();
      rttyTrackRx();
    } else {
      radioBusy = false;
      ledCat.classList.remove('on-green');
      ledBusy.classList.remove('on-amber');
      smMeters.forEach((m) => m.set(null));
      document.body.classList.remove('has-fe', 'has-nr');
      updateFreqDisplay(false, 0);
      updateFreqDisplay(true, 0);
    }
  } catch (e) {
    radioBusy = false;
    ledCat.classList.remove('on-green');
    ledBusy.classList.remove('on-amber');
    smMeters.forEach((m) => m.set(null));
  }
  setTimeout(smPoll, smPollMs());
}
smPoll();

// Mobile mode: /cat comes once a second and the S meter stood still between. GET /sm (about 60 bytes, the S meters
// and TX) 4 times a second keeps it moving for about 1 KB/s. A firmware without /sm answers 404: not asked again.
const SM_LITE_MS = 250;
let smLiteMissing = false;
async function smLitePoll() {
  if (mobileMode && !smLiteMissing && !rebooting && !txNetworkQuiet && document.visibilityState === 'visible') {
    try {
      const d = await pollDeviceJson('/sm');
      if (d && d.connected) {
        smMeters[0].set(d.s_main);
        smMeters[1].set(d.s_sub);
      }
    } catch (e) {
      if (/HTTP 404/.test(e.message)) smLiteMissing = true;
    }
  }
  setTimeout(smLitePoll, SM_LITE_MS);
}
smLitePoll();

