// SPDX-License-Identifier: GPL-3.0-only
// Mobile mode (the MOBILE button): less data for mobile networks, remembered in this browser.
// - Receive audio at 16 kHz, Opus MAIN only where the browser decodes it, else Compressed (ADPCM), LATENCY Auto with a cushion of at least 0.3 s: 8 KB/s on one receiver, the settings that ran 35
//   minutes without a gap on 4G. The audio settings in use before are kept and come back when it is turned off.
// - The ACC scope at ACC_MOBILE_FPS frames a second instead of 25 (22 KB/s down to 4.4 KB/s).
// - /cat read every SM_POLL_MOBILE_MS instead of every SM_POLL_MS (about 3.5 KB/s down to 1.4 KB/s), and the S meter
//   alone from GET /sm every SM_LITE_MS between (tx.js), about 1 KB/s more.
const MOBILE_KEY = 'ftx1.mobile', MOBILE_PREV_KEY = 'ftx1.mobilePrev';
const MOBILE_AUDIO = { rate: '16000', codec: 'adpcm', latency: 'auto' };
const btnMobile = document.getElementById('btnMobile');

function mobileAudioNow() {
  return { rate: streamRateSel.value, codec: streamCodecSel.value, latency: latencySel.value };
}

// Sets the three audio selectors as their own change handlers would (saved in this browser), with one restart
function mobileSetAudio(a) {
  const changed = a.rate !== streamRateSel.value || a.codec !== streamCodecSel.value || a.latency !== latencySel.value;
  streamRateSel.value = a.rate;
  streamCodecSel.value = a.codec;
  latencySel.value = a.latency;
  try {
    localStorage.setItem(STREAM_RATE_KEY, streamRateSel.value);
    localStorage.setItem(STREAM_CODEC_KEY, streamCodecSel.value);
    localStorage.setItem('ftx1.latency', latencySel.value);
  } catch (e) {}
  if (changed && abort) { stop(); start(); }
  else if (!abort) scopeRateIdle();
}

function mobileShow() {
  btnMobile.classList.toggle('running', mobileMode);
  btnMobile.setAttribute('aria-pressed', mobileMode ? 'true' : 'false');
}

function mobileSet(on) {
  if (on === mobileMode) return;
  if (on) {
    try { localStorage.setItem(MOBILE_PREV_KEY, JSON.stringify(mobileAudioNow())); } catch (e) {}
    mobileMode = true;
    // This board also encodes Opus (MAIN only): about 3 KB/s instead of 8 KB/s, when the browser can decode it
    const opus = typeof streamOpusOpt !== 'undefined' && !streamOpusOpt.disabled && !opusFailed;
    mobileSetAudio(opus ? { ...MOBILE_AUDIO, codec: 'opus' } : MOBILE_AUDIO);
  } else {
    mobileMode = false;
    let prev = null;
    try { prev = JSON.parse(localStorage.getItem(MOBILE_PREV_KEY) || 'null'); } catch (e) {}
    if (prev && prev.rate && prev.codec && prev.latency) mobileSetAudio(prev);
  }
  LAT = latencyProfile();   // Auto keeps at least 0.3 s in Mobile mode (audio.js AUTO_MOBILE)
  try { localStorage.setItem(MOBILE_KEY, mobileMode ? '1' : '0'); } catch (e) {}
  // The ACC scope's frame rate is chosen when its stream opens: open it again
  if (accState.ctrl) { accState.ctrl.abort(); accState.ctrl = null; accManage(); }
  mobileShow();
}

btnMobile.addEventListener('click', () => mobileSet(!mobileMode));
// Saved on: the audio settings were saved with it; the scope and the polling follow mobileMode from here on
try { mobileMode = localStorage.getItem(MOBILE_KEY) === '1'; } catch (e) {}
LAT = latencyProfile();
mobileShow();

// Full screen (Settings -> Page, remembered in this browser): the page takes the whole screen and the phone hides its
// status bar and its navigation bar; a swipe from the edge shows them for a moment. A browser enters full screen only
// on a tap or click, so after a reload or a return from another app the page goes back to it on the next tap.
// iPhone Safari has no full screen for a page: the option is hidden there.
const FULLSCREEN_KEY = 'ftx1.fullscreen';
const fullScreenBox = document.getElementById('fullScreen');
const fullScreenRow = document.getElementById('fullScreenRow');
const fullScreenOk = typeof document.documentElement.requestFullscreen === 'function' && document.fullscreenEnabled !== false;
let fullScreenWanted = false;

function fullScreenEnter() {
  if (!fullScreenWanted || document.fullscreenElement) return;
  document.documentElement.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
}

function fullScreenSet(on) {
  fullScreenWanted = on;
  fullScreenBox.checked = on;
  try { localStorage.setItem(FULLSCREEN_KEY, on ? '1' : '0'); } catch (e) {}
  if (on) fullScreenEnter();
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

fullScreenRow.hidden = !fullScreenOk;
if (fullScreenOk) {
  try { fullScreenWanted = localStorage.getItem(FULLSCREEN_KEY) === '1'; } catch (e) {}
  fullScreenBox.checked = fullScreenWanted;
  fullScreenBox.addEventListener('change', () => fullScreenSet(fullScreenBox.checked));
  // The next tap anywhere (but on the option itself) brings full screen back
  document.addEventListener('click', (e) => { if (!fullScreenRow.contains(e.target)) fullScreenEnter(); }, true);
}
