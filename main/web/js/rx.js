// SPDX-License-Identifier: GPL-3.0-only
// ---- Background playback on phones (screen off, other app in front) ----
// Phones stop page audio (and the media elements fed from it) when the page goes to the background. What
// they keep playing is an ordinary audio stream from a server, like internet radio. So on a phone, when the
// page is hidden, the page's own stream is closed and the device's /stream.wav is played by an <audio>
// element instead; when the page is visible again it switches back. The scope and FT8 pause meanwhile.
const BG_AUDIO = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
                 (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));   // iPadOS
const bgAudio = document.getElementById('bgAudio');
let bgMode = false;          // the <audio> element is playing /stream.wav instead of the page
let bgRetryTimer = null;

function mediaSessionUpdate(playing) {
  if (!('mediaSession' in navigator)) return;
  try {
    const rig = rigProfileKey ? rigProfileKey.split('|')[0] : 'Radio';
    const mode = (typeof modeBadgeMain !== 'undefined' && modeBadgeMain) ? modeBadgeMain.textContent : '';
    const mhz = curFreqMain ? (curFreqMain / 1e6).toFixed(3) + ' MHz' : '';
    navigator.mediaSession.metadata = new MediaMetadata({ title: [mhz, mode].filter(Boolean).join(' ') || rig,
                                                           artist: rig + ' Companion' });
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  } catch (e) {}
}

function bgPlay() {
  if (!bgMode) return;
  // A new URL each time: the device serves one stream at a time and must see the old one closed first
  bgAudio.src = '/stream.wav?rate=' + encodeURIComponent(streamRateSel.value) + '&t=' + Date.now();
  bgAudio.play().catch((e) => console.warn('Background stream did not start:', e));
  mediaSessionUpdate(true);
}
bgAudio.addEventListener('error', () => {
  // Usually "another client is streaming" for a moment after the switch: try again shortly
  if (!bgMode || bgRetryTimer) return;
  bgRetryTimer = setTimeout(() => { bgRetryTimer = null; bgPlay(); }, 800);
});
bgAudio.addEventListener('ended', () => { if (bgMode) bgPlay(); });

function enterBackground() {
  if (!BG_AUDIO || bgMode || !abort) return;   // only while the page is playing
  stop();                                       // closes the page's stream and its AudioContext
  bgMode = true;
  btnPlay.textContent = 'PLAY OFF';       // still on air, from the <audio> element
  btnPlay.classList.add('running');
  setTimeout(bgPlay, 300);                      // let the device notice the closed stream
}

function leaveBackground() {
  if (!bgMode) return;
  bgMode = false;
  if (bgRetryTimer) { clearTimeout(bgRetryTimer); bgRetryTimer = null; }
  bgAudio.pause();
  bgAudio.removeAttribute('src');
  bgAudio.load();                               // closes the HTTP stream
  setTimeout(start, 300);                       // start() retries by itself if the device is still busy
}

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => {
      if (document.visibilityState === 'hidden' && BG_AUDIO) { bgMode = true; bgPlay(); }
      else if (!abort) start();
    });
    const pause = () => {
      if (bgMode) {
        bgMode = false;
        bgAudio.pause(); bgAudio.removeAttribute('src'); bgAudio.load();
        btnPlay.textContent = 'PLAY ON'; btnPlay.classList.remove('running');
        mediaSessionUpdate(false);
      } else if (abort) stop();
    };
    navigator.mediaSession.setActionHandler('pause', pause);
    navigator.mediaSession.setActionHandler('stop', pause);
  } catch (e) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') enterBackground();
  else {
    leaveBackground();
    if (abort && ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  }
});
// Keep the lock-screen title on the current frequency
setInterval(() => { if ((abort || bgMode) && BG_AUDIO) mediaSessionUpdate(true); }, 5000);

// Latency profile (see LATENCY_PROFILES), remembered in this browser
const latencySel = document.getElementById('latencySel');
try { const v = localStorage.getItem('ftx1.latency'); if (v && LATENCY_PROFILES[v]) latencySel.value = v; } catch (e) {}
LAT = latencyProfile();
latencySel.addEventListener('change', () => {
  LAT = latencyProfile();
  try { localStorage.setItem('ftx1.latency', latencySel.value); } catch (e) {}
  if (abort) { stop(); start(); }   // start over with the new delay right away (a short gap)
});
setInterval(() => {
  const el = document.getElementById('latencyText');
  if (!ctx || !abort || playLead === null) { el.textContent = ''; return; }
  const out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
  el.textContent = 'delay ' + Math.max(0, playLead + out).toFixed(2) + ' s';
}, 500);

// Stream rate asked from the device (it low-pass filters and decimates the radio's 48 kHz)
const STREAM_RATE_KEY = 'ftx1.streamRate';
const streamRateSel = document.getElementById('streamRateSel');
const audioOutSel = document.getElementById('audioOutSel');
const micInSel = document.getElementById('micInSel');
const audioOutInfo = document.getElementById('audioOutInfo');
const audioOutPermission = document.getElementById('audioPermission');
const micPermission = document.getElementById('audioPermissionMic');
const AUDIO_OUT_KEY = 'ftx1.audioOut';
const MIC_IN_KEY = 'ftx1.micIn';
let audioOutputDevices = [], audioInputDevices = [], savedAudioOut = null, savedMicIn = null;
let pendingMicDeviceChange = false;
let micDeviceFallback = false;
function readAudioChoice(key) {
  try { const value = JSON.parse(localStorage.getItem(key) || 'null'); return value && typeof value === 'object' ? value : null; }
  catch (e) { return null; }
}
function writeAudioChoice(key, device) {
  try { localStorage.setItem(key, JSON.stringify(device ? {id: device.deviceId || '', label: device.label || ''} : {id: '', label: ''})); }
  catch (e) {}
}
// Pure by design: a saved id wins; if a USB port changed the id, the saved label finds it again.
function pickDevice(list, saved) {
  if (!Array.isArray(list) || !saved) return '';
  if (saved.id && list.some(device => device.deviceId === saved.id)) return saved.id;
  if (saved.label) {
    const match = list.find(device => device.label === saved.label);
    if (match) return match.deviceId || '';
  }
  return '';
}
savedAudioOut = readAudioChoice(AUDIO_OUT_KEY);
savedMicIn = readAudioChoice(MIC_IN_KEY);
function audioDeviceOption(select, value, label, disabled = false) {
  const option = document.createElement('option');
  option.value = value; option.textContent = label; option.disabled = disabled;
  select.appendChild(option);
}
function fillAudioSelect(select, devices, saved, needsPermission) {
  select.replaceChildren();
  audioDeviceOption(select, '', 'Default (system)');
  if (needsPermission) audioDeviceOption(select, '__permission__', 'Allow the microphone to see the names', true);
  // Before permission Chrome lists one nameless entry with an empty id: it is the default, already listed.
  for (const device of devices) if (device.deviceId) audioDeviceOption(select, device.deviceId, device.label || 'Audio device');
  const chosen = pickDevice(devices, saved);
  select.value = chosen;
  return chosen;
}
function audioTxActive() { return txHeld || txKeyed || txOwnsKey || txStopping; }
// A chosen output: where AudioContext takes a sinkId (Chrome, Edge) the context is created on that device.
// Elsewhere (Firefox) it plays through an <audio> element (HTMLMediaElement.setSinkId) fed by the context,
// whose own output is not connected. In Chrome the element path stayed silent on one PC, so it is only
// the fallback. The context is created for its device, never moved while it runs.
let playbackEl = null;
function chosenOutputId() {
  return audioOutSel.disabled ? '' : (audioOutSel.value || '');
}
function newPlaybackContext(rate) {
  const out = chosenOutputId();
  let created = null, direct = false;
  if (out && typeof AudioContext.prototype.setSinkId === 'function') {
    try { created = new AudioContext({ sampleRate: rate, sinkId: out }); direct = true; }
    catch (error) { created = null; }   // the element path below
  }
  if (!created) created = new AudioContext({ sampleRate: rate });
  created.playbackOut = out;
  created.playbackDirect = direct;
  if (direct) created.addEventListener('error', () => {   // the device went away or cannot be opened
    if (ctx !== created) return;
    audioOutSel.value = '';
    audioOutInfo.textContent = 'Output unavailable; using the system default';
    restartForOutput();
  });
  return created;
}
function closePlaybackElement() {
  if (!playbackEl) return;
  try { playbackEl.pause(); playbackEl.srcObject = null; } catch (e) {}
  playbackEl = null;
}
// The end of the playback graph: the context's own output (default device) or the element on the chosen one
function connectPlaybackOutput(node) {
  closePlaybackElement();
  const out = ctx.playbackOut || '';
  if (!out || ctx.playbackDirect) { node.connect(ctx.destination); audioOutInfo.textContent = ''; return; }
  const dest = ctx.createMediaStreamDestination();
  node.connect(dest);
  const el = document.createElement('audio');
  el.autoplay = true;
  el.srcObject = dest.stream;
  playbackEl = el;
  el.setSinkId(out).then(() => el.play()).then(() => {
    if (playbackEl === el) audioOutInfo.textContent = '';
  }).catch(() => {
    if (playbackEl !== el) return;
    audioOutSel.value = '';
    audioOutInfo.textContent = 'Output unavailable; using the system default';
    restartForOutput();
  });
}
// A new output while playing: restart the stream, so a new context opens on the new device
function restartForOutput() {
  if (abort && ctx) { stop(); start(); }
}
function maybeReopenMic() {
  if (!pendingMicDeviceChange || audioTxActive()) return;
  pendingMicDeviceChange = false;
  if (mic) stopMic();
  enableMic();
}
async function refreshAudioDevices(fromDeviceChange = false) {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    audioOutputDevices = devices.filter(device => device.kind === 'audiooutput');
    audioInputDevices = devices.filter(device => device.kind === 'audioinput');
    const needsPermission = !audioInputDevices.some(device => device.label);
    const previousOut = savedAudioOut?.id || '';
    const chosenOut = fillAudioSelect(audioOutSel, audioOutputDevices, savedAudioOut, needsPermission);
    fillAudioSelect(micInSel, audioInputDevices, savedMicIn, needsPermission);
    audioOutPermission.hidden = micPermission.hidden = !needsPermission;
    audioOutSel.disabled = !(typeof AudioContext.prototype.setSinkId === 'function' ||
                             (window.HTMLMediaElement && typeof HTMLMediaElement.prototype.setSinkId === 'function'));
    audioOutSel.title = audioOutSel.disabled
      ? 'This browser cannot choose the output: the system chooses it (on Android a USB card is used automatically when plugged in)'
      : 'Where receive audio (MAIN, SUB and AI NR) is played';
    if (chosenOut && savedAudioOut && chosenOut !== savedAudioOut.id) {
      const match = audioOutputDevices.find(device => device.deviceId === chosenOut);
      if (match) { savedAudioOut = {id: match.deviceId, label: match.label}; writeAudioChoice(AUDIO_OUT_KEY, match); }
    }
    if (fromDeviceChange && previousOut && !audioOutputDevices.some(device => device.deviceId === previousOut) && !chosenOut) {
      restartForOutput();
      audioOutInfo.textContent = 'Output disconnected; using the system default';
    } else if (fromDeviceChange && chosenOut && ctx && (ctx.playbackOut || '') !== chosenOut) {
      restartForOutput();
    }
    const chosenMic = micInSel.value || '';
    if (chosenMic && savedMicIn && chosenMic !== savedMicIn.id) {
      const match = audioInputDevices.find(device => device.deviceId === chosenMic);
      if (match) { savedMicIn = {id: match.deviceId, label: match.label}; writeAudioChoice(MIC_IN_KEY, match); }
    }
    const micChanged = mic && chosenMic !== mic.deviceId;
    if (micChanged) {
      if (audioTxActive()) pendingMicDeviceChange = true;
      else {
        micDeviceFallback = !!(fromDeviceChange && savedMicIn?.id && !audioInputDevices.some(device => device.deviceId === savedMicIn.id));
        stopMic();
        enableMic();
      }
    } else if (pendingMicDeviceChange && !audioTxActive()) maybeReopenMic();
  } catch (error) {
    audioOutInfo.textContent = 'Could not list audio devices';
  }
}
async function requestAudioPermission() {
  if (!navigator.mediaDevices?.getUserMedia) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: true});
  } catch (error) {
    audioOutInfo.textContent = error.name === 'NotAllowedError' ? 'Microphone permission denied' : 'Microphone permission unavailable';
    return;
  } finally {
    stream?.getTracks().forEach(track => track.stop());
  }
  await refreshAudioDevices();
}
audioOutSel.addEventListener('change', () => {
  const device = audioOutputDevices.find(item => item.deviceId === audioOutSel.value);
  savedAudioOut = device ? {id: device.deviceId, label: device.label} : {id: '', label: ''};
  writeAudioChoice(AUDIO_OUT_KEY, device || null);
  restartForOutput();
});
micInSel.addEventListener('change', () => {
  if (audioTxActive()) {
    micInSel.value = pickDevice(audioInputDevices, savedMicIn);
    micInfo.textContent = 'Wait until TX has ended before changing the microphone';
    return;
  }
  const device = audioInputDevices.find(item => item.deviceId === micInSel.value);
  savedMicIn = device ? {id: device.deviceId, label: device.label} : {id: '', label: ''};
  writeAudioChoice(MIC_IN_KEY, device || null);
  if (mic) { micDeviceFallback = false; stopMic(); enableMic(); }
});
document.getElementById('audioOutRefresh').addEventListener('click', () => refreshAudioDevices());
document.getElementById('micInRefresh').addEventListener('click', () => refreshAudioDevices());
audioOutPermission.addEventListener('click', requestAudioPermission);
micPermission.addEventListener('click', requestAudioPermission);
navigator.mediaDevices?.addEventListener?.('devicechange', () => refreshAudioDevices(true));
refreshAudioDevices();
try { const r = localStorage.getItem(STREAM_RATE_KEY); if (r) streamRateSel.value = r; } catch (e) {}
if (!streamRateSel.value) streamRateSel.value = '16000';
const STREAM_CODEC_KEY = 'ftx1.streamCodec';
const streamCodecSel = document.getElementById('streamCodecSel');
try { const c = localStorage.getItem(STREAM_CODEC_KEY); if (c === 'pcm' || c === 'adpcm') streamCodecSel.value = c; } catch (e) {}
// The stream format beside LATENCY: while no stream plays it shows the rate and codec selected (the page used to
// say 48.0 kHz there until the first Play, whatever was selected); a playing stream shows what the board sends
function scopeRateIdle() {
  document.getElementById('scopeRateText').textContent = (Number(streamRateSel.value) / 1000).toFixed(1) + ' kHz ' +
    (streamCodecSel.value === 'adpcm' ? 'ADPCM' : 'PCM');
}
streamCodecSel.addEventListener('change', () => {
  try { localStorage.setItem(STREAM_CODEC_KEY, streamCodecSel.value); } catch (e) {}
  if (abort) { stop(); start(); }   // the format is chosen when the stream starts
  else scopeRateIdle();
});
streamRateSel.addEventListener('change', () => {
  try { localStorage.setItem(STREAM_RATE_KEY, streamRateSel.value); } catch (e) {}
  if (abort) { stop(); start(); }   // a new rate needs a new stream and a new AudioContext
  else scopeRateIdle();
});
scopeRateIdle();

// Receive playout engine (workers/rx_player_worklet.js): one per stream, the previous one is stopped.
// Null when this browser cannot run it (no AudioWorklet, or the module fails): start() then schedules buffers.
let rxPlayer = null;
const rxPlayerModules = new WeakMap();
// The playback graph of the current stream (mixer, splitter, speaker gains, limiter, scope analysers)
let rxGraph = null;
function rxGraphTeardown() {
  if (!rxGraph) return;
  rxGraph.forEach((node) => { try { node.disconnect(); } catch (e) {} });
  rxGraph = null;
}
function rxPlayerStop() {
  if (!rxPlayer) return;
  try { rxPlayer.port.postMessage({ type: 'stop' }); rxPlayer.disconnect(); } catch (e) {}
  rxPlayer = null;
}
async function rxPlayerStart(c, ch) {
  rxPlayerStop();
  if (!c.audioWorklet || typeof AudioWorkletNode !== 'function') return null;
  try {
    if (!rxPlayerModules.has(c)) {
      const url = URL.createObjectURL(new Blob([document.getElementById('rx-player-src').textContent],
                                               { type: 'text/javascript' }));
      rxPlayerModules.set(c, c.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url)));
    }
    await rxPlayerModules.get(c);
    rxPlayer = new AudioWorkletNode(c, 'rx-player', { numberOfInputs: 0, numberOfOutputs: 1,
      outputChannelCount: [ch], processorOptions: { ch } });
    return rxPlayer;
  } catch (e) {
    console.warn('Playout engine unavailable, using buffer scheduling:', e);
    rxPlayerModules.delete(c);
    return null;
  }
}

// No audio for this long (the request or the stream hangs, e.g. after the phone changed its mobile or VPN address,
// when TCP would wait minutes for the old path): abort and reconnect. The board sends audio or a keep-alive every
// second, and ends a stream whose link stays stuck for 4 s (STREAM_STUCK_END_US).
const STREAM_STALL_MS = 4000;
const rxReconnects = { count: 0, stalls: 0 };   // since the page was opened (Settings → Audio statistics)
// The device's audio output can stand still while the stream goes on (seen on a Windows PC, 2026-12-27: the context's
// clock stopped for minutes, -36000 ppm, nothing heard, the board and the network fine). Its clock not moving for
// OUT_STALL_MS while audio arrives: resume it, and if it stays still, a new context (the stream reconnects into it).
const OUT_STALL_MS = 2000, OUT_RENEW_GAP_MS = 10000;
const rxOutStalls = { count: 0, renewed: 0, longestMs: 0 };
let rxOutRenewedAt = -Infinity;
// Chrome can freeze a page that it takes for inactive (a minimized window, Memory Saver / Energy Saver; seen on the
// owner's PC, 2026-12-27: 9 reconnects "after 4 s without audio" with the board and the network fine). Its timers
// and stream reads stop, the queued audio plays out, then silence. The page's ticks come from a worker, so a gap of
// PAGE_FROZEN_MS between them means the page itself stood still, not the network: counted apart, and the stream is
// not taken for stalled (the reads go on with what waited in TCP; a stream the board ended reconnects as usual).
const PAGE_FROZEN_MS = 2000;
const rxFreezes = { count: 0, longestMs: 0 };
let rxFrozenAt = 0, rxFreezeCountedAt = -Infinity;
function rxFreezeCount(ms) {
  rxFreezes.count++;
  rxFreezes.longestMs = Math.max(rxFreezes.longestMs, ms);
  rxFreezeCountedAt = performance.now();
  console.warn('Audio: the browser froze this page for ' + (ms / 1000).toFixed(1) + ' s');
}
document.addEventListener('freeze', () => { rxFrozenAt = performance.now(); });
document.addEventListener('resume', () => {
  if (!rxFrozenAt) return;
  const ms = performance.now() - rxFrozenAt;
  rxFrozenAt = 0;
  if (abort && performance.now() - rxFreezeCountedAt > 1000) rxFreezeCount(ms);   // not once more after the ticks
});
// Kept across the stream's reconnects: a context that stands still is the same one the next stream plays on
const rxOutClock = { ctx: null, t: 0, wall: 0, still: 0, counted: false };
// The statistics of the stream an automatic reconnect replaces: carried into the new one, so an hour on mobile data
// with one reconnect still shows the whole hour. Play / stop and a settings change start them again.
let rxDiagCarry = null;
const RX_DIAG_SUMS = ['underruns', 'slowReads', 'dropped', 'catchups', 'stretches'];
// A phone's Chrome reloads a page it closed while the screen was off: the statistics of the stream that was playing
// are kept in this tab (sessionStorage) and the first Play after the reload goes on with them, as after a reconnect.
const RX_DIAG_SAVE_KEY = 'ftx1.audioDiagSession', RX_DIAG_SAVE_MAX_MS = 3600000;
const rxDiagSession = { reloads: 0 };
function rxDiagSave() {
  const d = window.audioDiag;
  if (!abort || !d) return;
  const now = performance.now(), sums = {};
  for (const k of RX_DIAG_SUMS) sums[k] = d[k] + (d.prev ? d.prev[k] : 0);
  const rec = { saved: Date.now(), firstWall: Date.now() - (now - (d.first || d.since)), sums,
    maxReadMs: Math.max(d.maxReadMs, d.prev ? d.prev.maxReadMs : 0), reconnects: { ...rxReconnects },
    reloads: rxDiagSession.reloads };
  try { sessionStorage.setItem(RX_DIAG_SAVE_KEY, JSON.stringify(rec)); } catch (e) {}
}
function rxDiagRestore() {
  let rec = null;
  try { rec = JSON.parse(sessionStorage.getItem(RX_DIAG_SAVE_KEY) || 'null'); } catch (e) {}
  if (!rec || !rec.sums || !(Date.now() - rec.saved < RX_DIAG_SAVE_MAX_MS)) return;
  const first = performance.now() - (Date.now() - rec.firstWall);
  rxDiagCarry = { first, since: first, prev: null, maxReadMs: Number(rec.maxReadMs) || 0 };
  for (const k of RX_DIAG_SUMS) rxDiagCarry[k] = Number(rec.sums[k]) || 0;
  rxReconnects.count = Number(rec.reconnects?.count) || 0;
  rxReconnects.stalls = Number(rec.reconnects?.stalls) || 0;
  rxDiagSession.reloads = (Number(rec.reloads) || 0) + 1;
}
rxDiagRestore();
setInterval(rxDiagSave, 5000);
window.addEventListener('pagehide', rxDiagSave);
document.addEventListener('freeze', rxDiagSave);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') rxDiagSave(); });

// One browser gets the board's audio at a time. PLAY asks for it with take=1 and gets it even from another address
// (a laptop left asleep with the page open); the automatic reconnects never take it. While another address has it,
// the button offers TAKE AUDIO (streamTake, streamBusy: audio.js).
function streamBusyShow(text) {
  streamBusy = !!text;
  const from = /\(([^()]+)\)\s*$/.exec(text || '');
  streamBusyFrom = from ? from[1] : '';
  // TX follows the audio (owner, 2026-12-23): the audio this page had went to another device, so this page no
  // longer hears the radio. Not for a page that never had it (it only shows the warning under PTT).
  if (streamBusy && streamHad) {
    streamHad = false;
    txAudioTaken(streamBusyFrom);
  }
  txAudioHint();
  btnPlay.textContent = streamBusy ? 'TAKE AUDIO' : 'PLAY OFF';
  btnPlay.title = streamBusy ? text + ': click to move the audio to this browser' : '';
}

async function start() {
  isUserStopped = false;
  if (txNetworkQuiet) {
    scheduleReconnect();
    return;
  }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const myAbort = abort = new AbortController();
  let lastData = performance.now(), playing = false, lastTick = performance.now();
  const watchdog = pageInterval(() => {
    if (abort !== myAbort) { clearPageInterval(watchdog); return; }
    const now = performance.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap > PAGE_FROZEN_MS) {   // the page stood still (see PAGE_FROZEN_MS), not the stream
      if (now - rxFreezeCountedAt > gap) rxFreezeCount(gap);
      lastData = now;
      rxOutClock.ctx = null;      // measured again from here
      return;
    }
    if (now - lastData > STREAM_STALL_MS) {
      clearPageInterval(watchdog);
      rxReconnects.stalls++;
      console.warn('Audio stream: no data for ' + STREAM_STALL_MS / 1000 + ' s, reconnecting');
      myAbort.abort();
      return;
    }
    if (!ctx || ctx.state === 'closed' || !playing) return;   // not playing yet
    if (rxOutClock.ctx !== ctx) { Object.assign(rxOutClock, { ctx, t: ctx.currentTime, wall: now, still: 0, counted: false }); return; }
    const moved = (ctx.currentTime - rxOutClock.t) * 1000 / Math.max(1, now - rxOutClock.wall);
    if (moved > 0.25) {
      if (rxOutClock.still) rxOutStalls.longestMs = Math.max(rxOutStalls.longestMs, now - rxOutClock.still);
      rxOutClock.still = 0;
      rxOutClock.counted = false;
    } else if (!rxOutClock.still) {
      rxOutClock.still = rxOutClock.wall;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } else {
      rxOutStalls.longestMs = Math.max(rxOutStalls.longestMs, now - rxOutClock.still);
      if (now - rxOutClock.still > OUT_STALL_MS && !rxOutClock.counted) {
        rxOutClock.counted = true;
        rxOutStalls.count++;
        ctx.resume().catch(() => {});
        if (now - rxOutRenewedAt > OUT_RENEW_GAP_MS) {   // not over and over while the device stays gone
          rxOutRenewedAt = now;
          rxOutStalls.renewed++;
          console.warn('Audio output: its clock stood still for ' + OUT_STALL_MS / 1000 + ' s, opening it again');
          ctx.playbackStalled = true;                   // start() makes a new context for the next stream
          clearPageInterval(watchdog);
          myAbort.abort();
          return;
        }
      }
    }
    rxOutClock.t = ctx.currentTime;
    rxOutClock.wall = now;
  }, 500);
  btnPlay.textContent = streamBusy ? 'TAKE AUDIO' : 'PLAY OFF';
  btnPlay.classList.add('running');
  txAudioHint();
  try {
    // Compressed: ADPCM, and one channel on a one-receiver radio (the FTDX10). An older firmware ignores both.
    const compressed = streamCodecSel.value === 'adpcm';
    const mono = compressed && lastCatState?.dual_rx === false;
    const res = await fetch('/stream.pcm?rate=' + encodeURIComponent(streamRateSel.value) +
      (compressed ? '&codec=adpcm' : '') + (mono ? '&ch=1' : '') + (streamTake ? '&take=1' : ''),
      { signal: abort.signal, cache: 'no-store' });
    if (!res.ok) {
      const why = await res.text().catch(() => '');
      if (abort !== myAbort) return;
      if (res.status === 503 && why.startsWith('Another client')) streamBusyShow(why);
      else if (!why.startsWith('Replacing')) streamBusyShow('');
      if (!isUserStopped) scheduleReconnect();
      else stop();
      return;
    }
    streamTake = false;
    streamHad = true;
    if (streamBusy) streamBusyShow('');
    const rate = +res.headers.get('X-Sample-Rate');
    const ch = +res.headers.get('X-Channels');
    const width = +res.headers.get('X-Bytes-Per-Sample');
    const adpcm = res.headers.get('X-Codec') === 'adpcm' ? makeAdpcmDecoder() : null;
    document.getElementById('scopeRateText').textContent = (rate / 1000).toFixed(1) + ' kHz ' + ch + 'ch ' +
      (adpcm ? 'ADPCM' : (width * 8) + 'bit');

    if (ctx && ctx.state !== 'closed' && (ctx.sampleRate !== rate || (ctx.playbackOut || '') !== chosenOutputId() ||
                ctx.playbackStalled)) {
      ctx.close();          // the scope and the decoders assume the context runs at the stream's rate;
      ctx = null;           // a new output needs a context made for it (see newPlaybackContext)
    }
    if (!ctx || ctx.state === 'closed') {
      ctx = newPlaybackContext(rate);
    }
    await ctx.resume();

    // Playback bus: the source is split per channel (left = MAIN, right = SUB;
    // mono feeds both). Each channel is tapped by its own analyser (pre-mute, so
    // scope keeps running) and then passes a per-channel mute gain to the speakers.
    rxGraphTeardown();   // a reconnect keeps the context: the last stream's nodes would stay connected and running
    const mix = ctx.createGain();
    const splitter = ctx.createChannelSplitter(2);
    mix.connect(splitter);
    const merger = ctx.createChannelMerger(2);
    // Limiter before the speakers: the volume sliders go up to 400 %, and loud peaks are held just below
    // full scale instead of clipping. Below -3 dBFS it does nothing.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.15;
    merger.connect(limiter);
    connectPlaybackOutput(limiter);
    mediaSessionUpdate(true);
    speakerGains = [0, 1].map((i) => {
      const g = ctx.createGain();
      splitter.connect(g, ch >= 2 ? i : 0);
      g.connect(merger, 0, i);
      return g;
    });
    speakerGains.forEach((_, i) => applySpeakerMute(i));
    hnBus = { ctx, splitter, ch };
    hnRebuild();
    scopeAnalysers = [0, 1].map((i) => {
      const an = ctx.createAnalyser();
      an.fftSize = 4096;   // ~11.7 Hz per bin at 48 kHz: enough detail for the 1k (CW) span
      an.smoothingTimeConstant = 0.6;
      splitter.connect(an, ch >= 2 ? i : 0);
      return an;
    });
    rxGraph = [mix, splitter, merger, limiter, ...speakerGains, ...scopeAnalysers];
    currentAudioRate = rate;
    // The playout engine (an AudioWorklet, see rx_player_worklet.js); without it, one buffer source per block
    const player = await rxPlayerStart(ctx, ch);
    if (player) player.connect(mix);

    const minBytes = Math.ceil(rate * BUFFER_SEC) * ch * width;
    const prebufferBytes = Math.ceil(rate * PREBUFFER_SEC) * ch * width;
    let pending = new Uint8Array(0);
    let nextTime = 0;
    let isPrebuffering = true;
    const squelch = makeSquelch(rate);
    const reader = res.body.getReader();

    // Diagnostics (console: audioDiag): tells a server/network stall (maxReadMs) from a browser stall (maxProcMs)
    const diag = window.audioDiag = { since: performance.now(), stream: document.getElementById('scopeRateText').textContent,
      underruns: 0, maxReadMs: 0, maxProcMs: 0, slowReads: 0, chunks: 0, dropped: 0, target: LAT.min, catchups: 0, hz: 0, playPpm: 0,
      engine: player ? 'worklet' : 'buffers', stretches: 0, first: 0, prev: null };
    diag.first = diag.since;
    if (rxDiagCarry) {
      const c = rxDiagCarry, prev = { maxReadMs: Math.max(c.maxReadMs, c.prev ? c.prev.maxReadMs : 0) };
      for (const k of RX_DIAG_SUMS) prev[k] = c[k] + (c.prev ? c.prev[k] : 0);
      diag.first = c.first || c.since;
      diag.prev = prev;
      rxDiagCarry = null;
    }
    // Measured stream rate (frames received per second of wall time, from the first frame): if it is
    // below the nominal rate, samples are lost before the browser and the playout delay drains slowly.
    let rxFrames = 0, rxT0 = 0, rxCtx0 = 0;
    let target = LAT.min;
    let lastUnderrun = performance.now();
    let catchingUp = false;
    let diagLog = performance.now();
    const jitter = makeJitter();   // arrival jitter for Auto (audio.js)
    let lastAutoMs = 0, fadeNext = true;
    if (player) {
      player.port.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'stat') playLead = m.fill;
        else if (m.type === 'underrun') {
          diag.underruns++;
          target = Math.min(LAT.max, target + LAT.step);   // the worklet has grown its own copy the same way
          lastUnderrun = performance.now();
        } else if (m.type === 'drop') diag.dropped++;
        else if (m.type === 'catchup') diag.catchups++;
        else if (m.type === 'stretch') diag.stretches++;
      };
    }

    for (;;) {
      const tRead = performance.now();
      const { done, value } = await reader.read();
      if (done) break;
      dataUseAdd('audio', value.length);
      const tGot = performance.now();
      lastData = tGot;
      const readMs = tGot - tRead;
      diag.chunks++;
      if (readMs > diag.maxReadMs) diag.maxReadMs = readMs;
      if (readMs > 150) diag.slowReads++;
      pending = concat(pending, adpcm ? adpcm.push(value) : value);

      // Pre-buffer initial audio before playing (the playout engine waits for the target itself)
      if (isPrebuffering && !player) {
        if (pending.length < prebufferBytes) continue;
        isPrebuffering = false;
        // The pre-buffered block itself (PREBUFFER_SEC) plus this = about the target ahead
        nextTime = ctx.currentTime + Math.max(0.05, target - PREBUFFER_SEC);
      }

      if (pending.length < minBytes) continue;

      const d = decode(pending, ch, width);
      pending = pending.slice(d.used);
      if (!rxT0) { rxT0 = tGot; rxCtx0 = ctx.currentTime; playing = true; } else rxFrames += d.frames;
      if (tGot - rxT0 > 5000) {
        const wall = (tGot - rxT0) / 1000;
        diag.hz = Math.round(rxFrames / wall);                                     // stream rate as received
        diag.playPpm = Math.round(((ctx.currentTime - rxCtx0) / wall - 1) * 1e6);  // this PC's audio clock
      }
      // The radio's USB audio is [left = MAIN, right = SUB] and follows a VFO swap (SV;),
      // so no channel reordering is done here.
      recFeed(d.channels, rate);
      sqShowLevel(squelch.process(d.channels, sqCfgs, sqBusyBypass.checked && radioBusy));
      ft8Chans.forEach((f, i) => {
        if (f.enabled && d.channels.length > 0) {
          ft8FeedAudio(f, d.channels[Math.min(i, d.channels.length - 1)], rate);
        }
      });
      cwFeedAudio(d.channels, rate);
      rttyFeedAudio(d.channels, rate);

      const now = ctx.currentTime;
      if (LAT.auto) {
        // The spread of how late chunks come is the jitter the cushion must cover. Up at once, down slowly.
        const want = Math.min(LAT.max, Math.max(LAT.min, jitter.add(tGot, d.frames / rate) + AUTO_MARGIN));
        const dt = lastAutoMs ? (tGot - lastAutoMs) / 1000 : 0;
        lastAutoMs = tGot;
        target = want >= target ? want : Math.max(want, target - AUTO_FALL_PER_S * dt);
      }
      target = Math.min(LAT.max, Math.max(LAT.min, target));   // the LATENCY selector may have changed
      if (player) {
        // Underruns, cuts and catching up happen in the worklet (it reports them, see onmessage above)
        if (!LAT.auto && tGot - lastUnderrun > TARGET_DECAY_MS && target > LAT.min) {
          target = Math.max(LAT.min, target - TARGET_DECAY);
          lastUnderrun = tGot;
        }
        diag.target = target;
        const copy = d.channels.map((a) => a.slice());   // the decoders keep the originals
        player.port.postMessage({ type: 'push', ch: copy, params: { target, drop: LAT.drop, enter: LAT.enter,
          exit: CATCHUP_EXIT, step: LAT.step, max: LAT.max } }, copy.map((a) => a.buffer));
      } else {
        // Fallback without AudioWorklet: one buffer source per block, scheduled ahead
        if (nextTime < now) {
          // Underrun: the network stalled longer than the cushion. Grow the cushion and restart from it.
          diag.underruns++;
          target = Math.min(LAT.max, target + LAT.step);
          lastUnderrun = tGot;
          nextTime = now + target;
          fadeNext = true;
        } else if (!LAT.auto && tGot - lastUnderrun > TARGET_DECAY_MS && target > LAT.min) {
          target = Math.max(LAT.min, target - TARGET_DECAY);   // steady network: shorten the delay again
          lastUnderrun = tGot;
        }
        diag.target = target;

        const ahead = nextTime - now;
        if (ahead > target + LAT.drop) {
          // A burst after a long stall: far too late to play. Skip this block (the decoders above have it).
          diag.dropped++;
          continue;
        }
        // Well behind the target after a burst: play a little faster until back at it (with hysteresis)
        if (!catchingUp && ahead > target + LAT.enter) { catchingUp = true; diag.catchups++; }
        else if (catchingUp && ahead <= target + CATCHUP_EXIT) catchingUp = false;
        const playRate = catchingUp ? CATCHUP_RATE : 1;

        const buf = ctx.createBuffer(ch, d.frames, rate);
        for (let c = 0; c < ch; c++) buf.copyToChannel(d.channels[c], c);
        if (fadeNext) { fadeIn(buf, rate); fadeNext = false; }   // the playback copy only; decoders have the original
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = playRate;
        src.connect(mix);
        src.start(nextTime);
        nextTime += d.frames / rate / playRate;
        playLead = nextTime - ctx.currentTime;
      }

      const procMs = performance.now() - tGot;
      if (procMs > diag.maxProcMs) diag.maxProcMs = procMs;
      if (tGot - diagLog > 10000) {
        diagLog = tGot;
        if (diag.underruns || diag.slowReads) {
          console.warn('audioDiag', JSON.stringify({ ...diag, maxReadMs: Math.round(diag.maxReadMs), maxProcMs: Math.round(diag.maxProcMs), target: diag.target.toFixed(2) }));
        }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') console.error('Stream error:', e);
  } finally {
    clearPageInterval(watchdog);
  }

  if (abort !== myAbort) return;   // replaced by a newer stream (e.g. the rate was changed)
  if (!isUserStopped) {
    scheduleReconnect();
  } else {
    stop();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!isUserStopped) {
      if (txNetworkQuiet) {
        scheduleReconnect();
        return;
      }
      console.log('Reconnecting audio stream...');
      rxReconnects.count++;
      if (window.audioDiag && !rxDiagCarry) rxDiagCarry = window.audioDiag;
      start();
    }
  }, streamBusy ? 2000 : 500);   // another browser has the audio: only check now and then whether it is free
}

function stop() {
  isUserStopped = true;
  streamTake = streamBusy = streamHad = false;
  btnPlay.title = '';
  rxDiagCarry = null;
  try { sessionStorage.removeItem(RX_DIAG_SAVE_KEY); } catch (e) {}
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (abort) { abort.abort(); abort = null; }
  closePlaybackElement();
  rxPlayerStop();
  rxGraphTeardown();
  if (ctx) { ctx.close(); ctx = null; scopeAnalysers = [null, null]; speakerGains = [null, null]; }
  hnBus = null;
  hnRebuild();
  playLead = null;
  mediaSessionUpdate(false);
  btnPlay.textContent = 'PLAY ON';
  btnPlay.classList.remove('running');
  txAudioHint();
  ledRx.classList.remove('on-green');
  scopeRateIdle();
}

btnPlay.addEventListener('click', () => {
  if (streamBusy) {                       // another address has the audio: move it here
    if (abort) abort.abort();             // the pending try, replaced by one that takes it
    streamTake = true;
    streamBusyShow('');
    start();
  } else if (abort) stop();
  else { streamTake = true; start(); }
});

async function rebootStatus() {
  const res = await fetch('/status', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error('Status HTTP ' + res.status);
  const status = await res.json();
  if (!Number.isInteger(status.boot_id)) throw new Error('Boot ID unavailable');
  return status.boot_id;
}

async function waitForReboot(previousBoot) {
  const deadline = performance.now() + 45000;
  while (performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    try {
      const currentBoot = await rebootStatus();
      if (previousBoot === null || currentBoot !== previousBoot) return;
    } catch (e) {
      // The interface can be unreachable until Wi-Fi and HTTPS are ready.
    }
  }
  throw new Error(previousBoot === null
    ? 'Device status did not return within 45 seconds'
    : 'Device did not report a new boot within 45 seconds');
}

const btnReboot = document.getElementById('btnReboot');
if (btnReboot) {
  btnReboot.addEventListener('click', async () => {
    if (rebooting || !confirm('Reboot the ESP32-S3 device?')) return;
    rebooting = true;
    btnReboot.disabled = true;
    btnReboot.textContent = 'REBOOTING...';
    btnReboot.title = 'Waiting for the device to restart';
    try {
      if (abort) stop();
      accManage();
      const previousBoot = await rebootStatus().catch(() => null);
      const response = await fetch('/reboot', {
        method: 'POST',
        headers: CAT_POST_HEADERS,
        signal: AbortSignal.timeout(7500)
      }).catch(() => null);     // The restart can interrupt the response.
      if (response && !response.ok) {
        throw new Error(await response.text() || 'Reboot HTTP ' + response.status);
      }
      await waitForReboot(previousBoot);
      location.reload();
    } catch (e) {
      rebooting = false;
      btnReboot.disabled = false;
      btnReboot.textContent = 'RETRY REBOOT';
      btnReboot.title = e.message;
      alert(e.message);
      accManage();
    }
  });
}

const btnRigOff = document.getElementById('btnRigOff');
// RIG ON: the FTDX10 turns on by CAT (PS1, sent by the board while it searches for the radio); the FTX-1
// cannot (it ignores PS1). The board offers it (power_on_ok) whenever CAT is down; the radio identifies itself once on.
let rigPowerOn = false;
let rigLastName = '';
function rigPowerUpdate(d) {
  if (!btnRigOff || !d) return;
  if (d.connected && d.rig) rigLastName = d.rig;
  const on = !d.connected && d.power_on_ok === true;
  const busy = on && d.powering_on === true;
  rigPowerOn = on;
  const text = busy ? 'RIG ON\u2026' : on ? 'RIG ON' : 'RIG OFF';
  if (btnRigOff.textContent !== text) btnRigOff.textContent = text;
  btnRigOff.classList.toggle('rig-on', on);
  btnRigOff.disabled = busy;
  btnRigOff.title = busy ? 'Turning the radio on: waiting for it to answer CAT'
    : on ? 'Turn the radio power ON (CAT: PS1;, FTDX10 only)' : 'Turn the radio power OFF (CAT: PS0;)';
}
if (btnRigOff) {
  btnRigOff.addEventListener('click', async () => {
    const turnOn = rigPowerOn;
    const rigName = rigProfileKey ? rigProfileKey.split('|')[0] : rigLastName || 'radio';
    const ask = turnOn ? 'Turn the radio power ON?\n(The FTDX10 turns on; the FTX-1 cannot be turned on via CAT.)'
      : 'Turn the ' + rigName + ' power OFF?\n' + (rigName === 'FTDX10'
        ? '(RIG ON on this page can turn it back on.)'
        : '(It cannot be turned back on via CAT. Use the power button on the rig.)');
    if (confirm(ask)) {
      try {
        const r = await fetch('/cat', {
          method: 'POST',
          headers: CAT_POST_HEADERS,
          body: JSON.stringify({ power: turnOn ? 1 : 0 })
        });
        if (turnOn) {
          if (r.ok) rigPowerUpdate({ connected: false, power_on_ok: true, powering_on: true });
          else alert('RIG ON refused by the board');
        } else if (abort) stop();
      } catch (e) {
        console.error('Failed to send the power command:', e);
      }
    }
  });
}

// High-End S-Meter SVG Component
const SM_S9_FRAC = 0.6;
const SM_ARC_DEG = 28.7;
const SM_TAU_UP = 0.1, SM_TAU_DOWN = 0.45;   // needle time constants, seconds
const SM_CX = 150, SM_CY = 286, SM_R = 250;   // pivot sits far below the face, like a real moving-coil meter
const SM_NEEDLE = SM_R + 6;
const SVG_NS = 'http://www.w3.org/2000/svg';

// The radio's S-meter (CAT RM, 0-255) in dB relative to S9, by linear interpolation between calibration
// points, as Hamlib does. The tables are Hamlib's (github.com/Hamlib/Hamlib, commit 49d0aeb): FTX1_STR_CAL in
// rigs/yaesu/ftx1/ftx1.h for the FTX-1; the FTDX10 has none there and uses yaesu_default_str_cal in
// rigs/yaesu/newcat.c. Both put S9 at 130 (it was 120 here before).
const SM_CAL = {
  'FTX-1': [[0, -54], [12, -48], [27, -42], [40, -36], [55, -30], [65, -24], [80, -18], [95, -12], [112, -6],
            [130, 0], [150, 10], [172, 20], [190, 30], [220, 40], [240, 50], [255, 60]],
  default: [[0, -54], [26, -42], [51, -30], [81, -18], [105, -9], [130, 0], [157, 12], [186, 25], [203, 35],
            [237, 50], [255, 60]],
};
let smCal = SM_CAL.default;
function smSetRig(rig) { smCal = SM_CAL[rig] || SM_CAL.default; }

function smDb(raw) {
  const v = Math.max(0, Math.min(255, raw));
  for (let i = 1; i < smCal.length; i++) {
    const [r0, d0] = smCal[i - 1], [r1, d1] = smCal[i];
    if (v <= r1) return d0 + (d1 - d0) * (v - r0) / (r1 - r0);
  }
  return smCal[smCal.length - 1][1];
}

// Where a level sits on the face: S0-S9 (-54 to 0 dB, 6 dB per S unit) on 60 % of the arc, S9 to S9+60 dB on
// the rest. The face itself is unchanged; only the needle and the reading follow the calibration.
function smFracDb(db) {
  const d = Math.max(-54, Math.min(60, db));
  return d <= 0 ? SM_S9_FRAC * (d + 54) / 54 : SM_S9_FRAC + (1 - SM_S9_FRAC) * d / 60;
}
function smDbFrac(frac) {
  const f = Math.max(0, Math.min(1, frac));
  return f <= SM_S9_FRAC ? f / SM_S9_FRAC * 54 - 54 : (f - SM_S9_FRAC) / (1 - SM_S9_FRAC) * 60;
}
const smFrac = (raw) => smFracDb(smDb(raw));

// Peak needle ("ghost"): a faint red needle that jumps to each new peak, holds it, then falls back to the
// needle. Double-click a meter to show / hide it (both meters, remembered in this browser).
const SM_PEAK_HOLD_MS = 1500;
const SM_PEAK_FALL = 0.15;          // of the scale per second (about one S unit in 0.45 s, 15-20 dB/s)
const SM_PEAK_KEY = 'ftx1.smPeak';
let smPeakOn = true;
try { smPeakOn = localStorage.getItem(SM_PEAK_KEY) !== '0'; } catch (e) {}

function smTextDb(db) {
  if (db <= 0) return 'S' + Math.max(0, Math.min(9, Math.round((db + 54) / 6)));
  return 'S9+' + Math.round(db) + 'dB';
}
const smText = (raw) => smTextDb(smDb(raw));

function svgEl(name, attrs, parent, text) {
  const e = document.createElementNS(SVG_NS, name);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

// Analog meter face in the style of a vintage Icom moving-coil meter: the S scale is the live one,
// the blue SWR/Po and the COMP/ALC scales are decoration only.
function makeSMeter(host, title) {
  const pt = (f, r) => {
    const a = (f * 2 - 1) * SM_ARC_DEG * Math.PI / 180;
    return [SM_CX + r * Math.sin(a), SM_CY - r * Math.cos(a)];
  };
  const n2 = (v) => v.toFixed(2);
  const INK = '#1c1c1c', BLUE = '#2f55c4';
  const W = 300, H = 140;
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'smeter-svg off', role: 'img' }, host);

  // Lamp-lit vintage face: aged amber paper, two bulbs glowing from the lower corners,
  // dark vignette and recessed top edge, plus a glass reflection drawn over the needle.
  const gid = 'smFace' + title;
  const defs = svgEl('defs', {}, svg);
  const stopOf = (g, off, color, op) => svgEl('stop', { offset: off, 'stop-color': color, 'stop-opacity': op }, g);
  const radial = (id, cx, cy, r, extra) => svgEl('radialGradient', Object.assign({ id: gid + id, gradientUnits: 'userSpaceOnUse', cx, cy, r }, extra || {}), defs);
  const clip = svgEl('clipPath', { id: gid + 'Clip' }, defs);
  svgEl('rect', { x: 0, y: 0, width: W, height: H, rx: 6 }, clip);

  const gBase = radial('Base', 150, 100, 200);
  stopOf(gBase, '0', '#f6eaa6', 1); stopOf(gBase, '1', '#d3c377', 1);
  const gLampL = radial('LampL', 0, H, 190);
  stopOf(gLampL, '0', '#fffbd6', 0.95); stopOf(gLampL, '0.35', '#fff2a8', 0.5); stopOf(gLampL, '1', '#fff2a8', 0);
  const gLampR = radial('LampR', W, H, 190);
  stopOf(gLampR, '0', '#fffbd6', 0.95); stopOf(gLampR, '0.35', '#fff2a8', 0.5); stopOf(gLampR, '1', '#fff2a8', 0);
  const gVig = radial('Vig', 150, 80, 190, { gradientTransform: 'translate(150 80) scale(1 0.6) translate(-150 -80)' });
  stopOf(gVig, '0.5', '#3c2504', 0); stopOf(gVig, '1', '#3c2504', 0.55);
  const gTop = svgEl('linearGradient', { id: gid + 'Top', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  stopOf(gTop, '0', '#2d1b02', 0.5); stopOf(gTop, '1', '#2d1b02', 0);
  const gGlass = svgEl('linearGradient', { id: gid + 'Glass', x1: 0, y1: 0, x2: 1, y2: 0 }, defs);
  stopOf(gGlass, '0', '#ffffff', 0.28); stopOf(gGlass, '1', '#ffffff', 0.02);

  const face = svgEl('g', { 'clip-path': 'url(#' + gid + 'Clip)' }, svg);
  svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#' + gid + 'Base)' }, face);
  svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#' + gid + 'LampL)' }, face);
  svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#' + gid + 'LampR)' }, face);
  svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: 'url(#' + gid + 'Vig)' }, face);
  svgEl('rect', { x: 0, y: 0, width: W, height: 26, fill: 'url(#' + gid + 'Top)' }, face);
  svgEl('rect', { x: 0.75, y: 0.75, width: W - 1.5, height: H - 1.5, rx: 5.5, fill: 'none', stroke: 'rgba(60,38,5,.45)', 'stroke-width': 1.5 }, face);

  const arc = (f0, f1, r, color, width) => {
    const [x0, y0] = pt(f0, r), [x1, y1] = pt(f1, r);
    svgEl('path', { d: 'M' + n2(x0) + ' ' + n2(y0) + ' A' + r + ' ' + r + ' 0 0 1 ' + n2(x1) + ' ' + n2(y1),
                    fill: 'none', stroke: color, 'stroke-width': width }, svg);
  };
  const tick = (f, r, len, color, width) => {
    const [x0, y0] = pt(f, r), [x1, y1] = pt(f, r + len);
    svgEl('line', { x1: n2(x0), y1: n2(y0), x2: n2(x1), y2: n2(y1), stroke: color, 'stroke-width': width }, svg);
  };
  const label = (f, r, s, color, size) => {
    const [x, y] = pt(f, r);
    svgEl('text', { x: n2(x), y: n2(y + size / 3), 'text-anchor': 'middle', 'font-size': size, 'font-family': 'Arial, Helvetica, sans-serif',
                    fill: color }, svg, s);
  };
  const text = (x, y, s, color, size, anchor, weight) => {
    svgEl('text', { x, y, 'text-anchor': anchor || 'start', 'font-size': size, 'font-family': 'Arial, Helvetica, sans-serif',
                    'font-weight': weight || 'normal', fill: color }, svg, s);
  };

  // S scale (black): S1-S9, then +dB. Heavier line above S9 and block ends, as on the real scale.
  arc(0, SM_S9_FRAC, SM_R, INK, 1.6);
  arc(SM_S9_FRAC, 1, SM_R, INK, 2.8);
  arc(0, 0.025, SM_R, INK, 5);
  arc(0.975, 1, SM_R, INK, 5);
  for (let n = 1; n <= 9; n++) {
    const f = SM_S9_FRAC * n / 9;
    tick(f, SM_R, n % 2 ? 7 : 4, INK, 1.1);
    if (n % 2) label(f, SM_R + 15, String(n), INK, 11);
  }
  for (let db = 10; db <= 60; db += 10) {
    const f = SM_S9_FRAC + (1 - SM_S9_FRAC) * db / 60;
    tick(f, SM_R, db % 20 ? 4 : 7, INK, 1.1);
    if (db % 20 === 0) label(f, SM_R + 15, '+' + db + 'dB', INK, 10);
  }
  text(22, 64, 'S', INK, 13, 'middle', 'bold');

  // SWR / Po scale (blue)
  const RB = SM_R - 34;
  arc(0, 1, RB, BLUE, 1.4);
  arc(0, 0.025, RB, BLUE, 4);
  for (let i = 0; i <= 20; i++) tick(i / 20, RB, i % 5 ? 3 : 5, BLUE, 1);
  [['1', 0.04], ['1.5', 0.28], ['2', 0.46], ['3', 0.62]].forEach(([s, f]) => label(f, RB + 12, s, BLUE, 9));
  [['0', 0.05], ['5', 0.3], ['10', 0.4], ['50', 0.62], ['100', 0.8], ['150', 0.96]].forEach(([s, f]) => label(f, RB - 9, s, BLUE, 8));
  text(44, 92, 'SWR', BLUE, 9, 'end');
  text(44, 102, 'Po', BLUE, 9, 'end');
  text(258, 101, '%', BLUE, 9, 'middle');

  // COMP / ALC scale (black)
  const RA = RB - 30;
  arc(0, 1, RA, INK, 1.4);
  arc(0, 0.02, RA, INK, 4);
  for (let i = 0; i <= 20; i++) tick(i / 20, RA, i % 5 ? 3 : 5, INK, 1);
  [['0', 0.02], ['5', 0.26], ['10', 0.5], ['15', 0.74], ['20', 0.95]].forEach(([s, f]) => label(f, RA - 9, s, INK, 8));
  text(56, 117, 'COMP', INK, 8, 'end');
  text(56, 126, 'ALC', INK, 8, 'end');
  text(246, 127, 'dB', INK, 8, 'start');

  text(10, 16, title, INK, 11, 'start', 'bold');
  const reading = svgEl('text', { x: W - 10, y: 16, 'text-anchor': 'end', 'font-size': 11, 'font-family': 'Arial, Helvetica, sans-serif',
                                  'font-weight': 'bold', fill: INK }, svg, '--');

  // The peak needle, under the main one
  const peakNeedle = svgEl('line', { x1: SM_CX, y1: SM_CY - 120, x2: SM_CX, y2: SM_CY - SM_NEEDLE, stroke: '#b91c1c',
                                     'stroke-width': 1.6, 'stroke-linecap': 'round', opacity: 0.45, class: 'sm-peak' }, svg);
  peakNeedle.style.display = 'none';
  // Needle with a soft shadow; both rotate about the (off-face) pivot.
  const needle = svgEl('g', {}, svg);
  svgEl('line', { x1: SM_CX + 2.6, y1: SM_CY - 120 + 2.6, x2: SM_CX + 2.6, y2: SM_CY - SM_NEEDLE + 2.6, stroke: 'rgba(60,35,0,.14)',
                  'stroke-width': 4, 'stroke-linecap': 'round' }, needle);
  svgEl('line', { x1: SM_CX + 2, y1: SM_CY - 120 + 2, x2: SM_CX + 2, y2: SM_CY - SM_NEEDLE + 2, stroke: 'rgba(60,35,0,.28)',
                  'stroke-width': 2, 'stroke-linecap': 'round' }, needle);
  svgEl('line', { x1: SM_CX, y1: SM_CY - 120, x2: SM_CX, y2: SM_CY - SM_NEEDLE, stroke: '#0a0a0a',
                  'stroke-width': 1.1, 'stroke-linecap': 'round' }, needle);

  // Glass reflection over the face and needle.
  svgEl('path', { d: 'M0 0 H175 L88 ' + H + ' H0 Z', fill: 'url(#' + gid + 'Glass)', 'clip-path': 'url(#' + gid + 'Clip)' }, svg);
  svgEl('line', { x1: 6, y1: 1.5, x2: W - 6, y2: 1.5, stroke: 'rgba(255,255,255,.35)', 'stroke-width': 1 }, svg);

  // Meter hub at the bottom edge hides where the needle comes from.
  svgEl('circle', { cx: SM_CX + 1, cy: H + 6, r: 22, fill: 'rgba(40,25,0,.3)' }, svg);
  svgEl('circle', { cx: SM_CX, cy: H + 4, r: 20, fill: '#6b6a58' }, svg);
  svgEl('circle', { cx: SM_CX, cy: H + 4, r: 14, fill: '#9c9a82' }, svg);
  svgEl('circle', { cx: SM_CX, cy: H - 4, r: 3.2, fill: '#2f6f46' }, svg);

  const m = { cur: 0, target: 0, shown: null, raw: null, peak: 0, peakAt: 0, peakShown: null, text: '' };
  const showReading = () => {
    let text = m.raw === null ? '--' : smText(m.raw);
    if (smPeakOn && m.raw !== null && m.peak - m.cur > 0.01) text += ' · pk ' + smTextDb(smDbFrac(m.peak));
    if (text !== m.text) { reading.textContent = text; m.text = text; }
  };
  m.set = (raw) => {
    svg.setAttribute('class', raw === null ? 'smeter-svg off' : 'smeter-svg');
    m.raw = raw;
    m.target = raw === null ? 0 : smFrac(raw);
    if (raw === null) m.peak = 0;
    reading.setAttribute('fill', INK);
    showReading();
  };
  svg.addEventListener('dblclick', () => {
    smPeakOn = !smPeakOn;
    try { localStorage.setItem(SM_PEAK_KEY, smPeakOn ? '1' : '0'); } catch (e) {}
  });
  svg.appendChild(svgEl('title', {}, null, 'Double-click: peak needle on / off'));
  let lastT = 0;
  m.draw = (t) => {
    // Time-based ballistics (independent of the screen's frame rate): rises in about 0.1 s, falls in about
    // 0.45 s. The device already holds the recent peak between the page's reads.
    const dt = lastT ? Math.min(0.1, (t - lastT) / 1000) : 0.016;
    lastT = t;
    const tau = m.target > m.cur ? SM_TAU_UP : SM_TAU_DOWN;
    m.cur += (m.target - m.cur) * (1 - Math.exp(-dt / tau));
    if (Math.abs(m.target - m.cur) < 0.0005) m.cur = m.target;
    if (m.cur !== m.shown) {
      needle.setAttribute('transform', 'rotate(' + n2((m.cur * 2 - 1) * SM_ARC_DEG) + ' ' + SM_CX + ' ' + SM_CY + ')');
      m.shown = m.cur;
    }
    // Peak: follows the needle up (so it never runs ahead of it), held SM_PEAK_HOLD_MS at the highest point,
    // then falls back to the needle; hidden when it sits on it or is switched off
    if (m.cur >= m.peak) { m.peak = m.cur; m.peakAt = t; }
    else if (t - m.peakAt > SM_PEAK_HOLD_MS) m.peak = Math.max(m.cur, m.peak - SM_PEAK_FALL * dt);
    const visible = smPeakOn && m.raw !== null && m.peak - m.cur > 0.004;
    peakNeedle.style.display = visible ? '' : 'none';
    if (visible && m.peak !== m.peakShown) {
      peakNeedle.setAttribute('transform', 'rotate(' + n2((m.peak * 2 - 1) * SM_ARC_DEG) + ' ' + SM_CX + ' ' + SM_CY + ')');
      m.peakShown = m.peak;
    }
    showReading();
  };
  m.draw(performance.now());
  return m;
}

const smHost = document.getElementById('smeters');
const smMeters = [makeSMeter(smHost, 'MAIN'), makeSMeter(smHost, 'SUB')];

(function smAnimate(t) {
  smMeters.forEach((m) => m.draw(t || performance.now()));
  requestAnimationFrame(smAnimate);
})();

