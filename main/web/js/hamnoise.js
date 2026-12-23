// SPDX-License-Identifier: GPL-3.0-only
// ============================================================================
// AI noise reduction: HamNoise by e04 (https://github.com/e04/HamNoise, MIT License, see NOTICE) on the
// audio this page plays. Each receiver channel can pass an AudioWorklet (see <script id="hn-worklet-src">)
// between the channel split and its speaker gain; the scope analysers and the decoders tap the audio
// before it, so they always get the original. The WebAssembly (CW 1.6 MB, voice 4.3 MB, v3 4.8 MB) is too large for
// the firmware: it is downloaded from jsDelivr at a fixed commit, checked against its SHA-256 and kept in
// the browser's cache. Receive only: nothing here talks to the radio.
// ============================================================================
const HN_COMMIT = '67ba309e4fef7e1438bce1a6de246d5907bed4c8';
const HN_ASSETS = {
  cw:    { path: '/gh/e04/HamNoise@' + HN_COMMIT + '/web/public/denoise-cw.wasm', mirror: '67ba309/denoise-cw.wasm',
           sha: '7e39fbba322dc9aa88135cf4eb1b27dc2f278997e1ef7a734d2159ae9435535b', mb: 1.7 },
  voice: { path: '/gh/e04/HamNoise@' + HN_COMMIT + '/web/public/denoise-voice.wasm', mirror: '67ba309/denoise-voice.wasm',
           sha: 'd032f7cf2c36df685a253772eb4ea50c6a19d0e9b54e27c409a72aa0d9dacd97', mb: 4.3 },
  // HamNoise v3 (one INT8 model file for CW and voice, published compiled only): the stronger cleaning but
  // about half of one CPU core, so the page uses it only in CW and SSB on HF (see hnTargetFor)
  v3:    { path: '/gh/e04/HamNoise@dba16b86ce9b573f52a4d328d47d02db6d6c038a/web/public/denoise.wasm',
           mirror: 'dba16b8/denoise.wasm', sha: 'e21a6c46918caa725961107a27dd872ac043348b216fc60b136ad580243589c8', mb: 4.8 },
};
// HamNoise's models: CW and Voice (v2) are its own choices; Voice lite (its v1 voice model, in the same file
// as v2) costs about 1/45 of v2. All the page's AudioWorklets share one audio thread, so two v2 voice models
// can need more than the whole thread on a slower PC: the audio then stops (heard as a mute).
const HN_MODEL_ID = { cw: 0, voice: 2, lite: 1, v3cw: 0, v3ssb: 1 };
const HN_WASM = { cw: 'cw', voice: 'voice', lite: 'voice', v3cw: 'v3', v3ssb: 'v3' };
const HN_LABEL = { cw: 'CW', voice: 'VOICE', lite: 'VOICE LITE', v3cw: 'V3 CW', v3ssb: 'V3 SSB' };
const HN_HF_MIN = 1800000, HN_HF_MAX = 30000000;   // V3: the HF amateur bands, 160 m to 10 m
const HN_CACHE = 'hamnoise-v1';
const HN_PREFS_KEY = 'ftx1.hn';
const HN_OUTPUT_LATENCY_MS = 45;   // the worklet's output cushion (HamNoise default 90 ms)
let HN_CDN = 'https://cdn.jsdelivr.net';
// A copy of the same files in this project's repository (models/hamnoise/, MIT, see NOTICE), served by jsDelivr too:
// used only when HamNoise's own repository no longer serves them. Same SHA-256 check, same cache entry.
const HN_MIRROR = '/gh/Eugen68/FTDX10_FTX-1_Network_Remote@main/models/hamnoise/';
// Per receiver: [MAIN, SUB]
// The strength starts at HN_STRENGTH_START until one is chosen; the chosen one is kept in this browser
const HN_STRENGTH_START = 70;
const hnStrengthOk = (v) => Number.isFinite(v) && v >= 0 && v <= 100;
const hnSettings = { on: [false, false], model: ['auto', 'auto'], strength: [HN_STRENGTH_START, HN_STRENGTH_START] };
const hnModelOk = (m) => ['auto', 'cw', 'voice', 'lite', 'v3'].includes(m);
try {
  const saved = JSON.parse(localStorage.getItem(HN_PREFS_KEY) || '{}');
  if (Array.isArray(saved.on)) hnSettings.on = [saved.on[0] === true, saved.on[1] === true];
  [0, 1].forEach((i) => {
    const m = Array.isArray(saved.model) ? saved.model[i] : saved.model;   // older pages kept one for both
    const v = Array.isArray(saved.strength) ? saved.strength[i] : saved.strength;
    if (hnModelOk(m)) hnSettings.model[i] = m;
    if (hnStrengthOk(v)) hnSettings.strength[i] = Math.round(v / 5) * 5;
  });
} catch (e) {}
let hnBus = null;                      // { ctx, splitter, ch } while audio plays
const hnChan = [0, 1].map((idx) => ({ idx, node: null, target: null, gen: 0, state: 'off', error: '' }));
const hnBytes = {};                    // target -> Promise<ArrayBuffer> (checked)
const hnModuleCtx = new WeakMap();     // AudioContext -> Promise (worklet module added)
let hnMode = ['', ''];                 // the receivers' modes from /cat (FTDX10: the active VFO's)
let hnFreq = [0, 0];                   // and their frequencies (Hz)
let hnSingle = false;                  // a one-receiver radio (FTDX10): MAIN plays on both speakers

function hnSave() {
  try { localStorage.setItem(HN_PREFS_KEY, JSON.stringify(hnSettings)); } catch (e) {}
}

async function hnSha256(buf) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hnFetch(target) {
  if (hnBytes[target]) return hnBytes[target];
  const a = HN_ASSETS[target], url = HN_CDN + a.path;
  hnBytes[target] = (async () => {
    let cache = null;
    try { cache = await caches.open(HN_CACHE); } catch (e) { /* no Cache Storage: download every time */ }
    if (cache) {
      try {
        const hit = await cache.match(url);
        if (hit) {
          const buf = await hit.arrayBuffer();
          if (await hnSha256(buf) === a.sha) return buf;
          await cache.delete(url);
        }
      } catch (e) { /* fall back to the network */ }
    }
    let buf = null, err = null;
    for (const src of [url, HN_CDN + HN_MIRROR + a.mirror]) {
      try {
        const r = await fetch(src, { mode: 'cors', credentials: 'omit' });
        if (!r.ok) throw new Error('download failed (' + r.status + ')');
        const got = await r.arrayBuffer();
        if (await hnSha256(got) !== a.sha) throw new Error(target + ' model: checksum mismatch, file refused');
        buf = got;
        break;
      } catch (e) { if (!err) err = e; }   // HamNoise's own copy first; report its error if the mirror fails too
    }
    if (!buf) throw err;
    if (cache) {
      try { await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/wasm' } })); }
      catch (e) { /* cache full: still usable now */ }
    }
    return buf;
  })();
  hnBytes[target].catch(() => { delete hnBytes[target]; });
  return hnBytes[target];
}

function hnModule(c) {
  if (!hnModuleCtx.has(c)) {
    const src = document.getElementById('hn-worklet-src').textContent;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const p = c.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    hnModuleCtx.set(c, p);
  }
  return hnModuleCtx.get(c);
}

// V3 (the owner's choice, 2026-12-09): only in CW and SSB on HF, its CW or voice model; elsewhere it falls back
// to AUTO
function hnV3Target(i) {
  const f = hnFreq[i], m = hnMode[i] || '';
  if (!(f >= HN_HF_MIN && f < HN_HF_MAX)) return null;
  if (/^CW/.test(m)) return 'v3cw';
  return m === 'USB' || m === 'LSB' ? 'v3ssb' : null;
}

// CW model in CW, the voice model in every other mode (unless chosen by hand); the light voice model when
// AI NR is on for both receivers, so two of them fit on the one audio thread
function hnTargetFor(i) {
  if (hnSettings.model[i] === 'v3') {
    const v3 = hnV3Target(i);
    if (v3) return v3;
  } else if (hnSettings.model[i] !== 'auto') return hnSettings.model[i];
  if (/^CW/.test(hnMode[i] || '')) return 'cw';
  return hnSettings.on[0] && hnSettings.on[1] && !hnSingle ? 'lite' : 'voice';
}

function hnParams(chan) {
  chan.node?.port.postMessage({ type: 'params', enabled: true, wet: hnSettings.strength[chan.idx] / 100, gain: 1,
                                modelId: HN_MODEL_ID[chan.target], outputLatencyMs: HN_OUTPUT_LATENCY_MS });
}

// The speakers that channel i's audio feeds. One receiver (the FTDX10), or a one-channel stream (Compressed on
// the FTDX10): MAIN plays on both, so its denoiser must feed both. Otherwise the right speaker kept the original
// noisy audio, 0.1 s ahead of the cleaned left one.
function hnFollow(bus) {
  return !!bus && (bus.ch < 2 || hnSingle);
}
function hnSinks(i, bus) {
  if (!hnFollow(bus)) return [i];
  return i === 0 ? [0, 1] : [];
}
const hnSrc = (bus, k) => (bus.ch >= 2 ? k : 0);   // the splitter output a speaker plays when not denoised

function hnDetach(node, from) {
  if (!node) return;
  node.port.onmessage = null;
  try { node.disconnect(); } catch (e) {}
  try { from.splitter.disconnect(node); } catch (e) {}
}

// Put channel i's audio through the denoiser or straight to its speaker gains, as the settings say.
// The original keeps playing until the denoiser has loaded its model, then the paths are swapped.
async function hnRoute(i) {
  const chan = hnChan[i], gen = ++chan.gen, bus = hnBus;
  const sinks = hnSinks(i, bus).filter((k) => speakerGains[k]);
  const want = !!(bus && sinks.length && hnSettings.on[i]);
  const target = want ? hnTargetFor(i) : null;
  const out = bus && bus.ch >= 2 ? i : 0;
  const detach = hnDetach;
  const straight = () => {
    if (!bus) return;
    sinks.forEach((k) => {
      try { bus.splitter.disconnect(speakerGains[k], hnSrc(bus, k)); } catch (e) {}
      bus.splitter.connect(speakerGains[k], hnSrc(bus, k));
    });
  };
  if (!want) {
    detach(chan.node, chan.bus); chan.node = null; straight();
    chan.target = null; chan.state = 'off'; chan.failed = null;
    hnShow();
    return;
  }
  if (chan.node && chan.bus === bus && HN_WASM[chan.target] === HN_WASM[target]) {
    chan.target = target;   // the same WebAssembly: the worklet switches the model itself (short fade)
    hnParams(chan); hnShow(); return;
  }
  if (chan.failed === HN_WASM[target] + '|' + (bus && bus.ctx.sampleRate)) { hnShow(); return; }   // no retry loop
  if (!chan.node) straight();
  chan.state = 'loading'; chan.error = ''; hnShow();
  try {
    const [bytes] = await Promise.all([hnFetch(HN_WASM[target]), hnModule(bus.ctx)]);
    if (gen !== chan.gen || bus !== hnBus) return;   // turned off, model or stream changed meanwhile
    const node = new AudioWorkletNode(bus.ctx, 'hamnoise-denoise', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: { wasmBytes: bytes, modelId: HN_MODEL_ID[target], outputLatencyMs: HN_OUTPUT_LATENCY_MS },
    });
    bus.splitter.connect(node, out);
    node.port.onmessage = (e) => {
      if (e.data.type === 'ready') {
        if (gen !== chan.gen || bus !== hnBus) { detach(node, bus); return; }
        const old = chan.node;
        chan.node = node; chan.target = target; chan.bus = bus; chan.state = 'on'; chan.failed = null; chan.load = NaN; chan.idle = false;
        sinks.forEach((k) => {
          node.connect(speakerGains[k]);
          try { bus.splitter.disconnect(speakerGains[k], hnSrc(bus, k)); } catch (err) {}
        });
        if (old && old !== node) detach(old, bus);
        hnParams(chan);
      } else if (e.data.type === 'load') {
        if (chan.node === node) { chan.load = e.data.pct; chan.idle = e.data.idle === true; }
      } else if (e.data.type === 'error') {
        const wasLive = chan.node === node;
        detach(node, bus);
        if (wasLive) { chan.node = null; straight(); }
        chan.state = 'error'; chan.error = e.data.message; chan.failed = HN_WASM[target] + '|' + bus.ctx.sampleRate;
        console.warn('AI NR:', chan.error);
      }
      hnShow();
    };
  } catch (e) {
    if (gen !== chan.gen) return;
    chan.state = 'error'; chan.error = String(e && e.message || e);
    console.warn('AI NR:', chan.error);
    hnShow();
  }
}

function hnRebuild() {
  // A reconnect keeps the context: a denoiser left connected would go on running (its worklet never ends), one
  // more after every reconnect. Disconnect it, and drop a model still loading for the old bus.
  hnChan.forEach((chan) => {
    ++chan.gen;
    if (chan.node) hnDetach(chan.node, chan.bus);
    chan.node = null; chan.target = null; chan.bus = null; chan.failed = null;
  });
  [0, 1].forEach(hnRoute);
}

// The speakers a denoiser feeds changed (the radio's receiver count became known): take the denoisers out,
// give every speaker its own channel back, then route again (the model bytes are cached)
function hnResink() {
  const bus = hnBus;
  hnChan.forEach((chan) => {
    ++chan.gen;
    if (chan.node) hnDetach(chan.node, chan.bus);
    chan.node = null; chan.target = null; chan.bus = null;
  });
  if (bus) {
    [0, 1].forEach((k) => {
      if (!speakerGains[k]) return;
      try { bus.splitter.disconnect(speakerGains[k], hnSrc(bus, k)); } catch (e) {}
      bus.splitter.connect(speakerGains[k], hnSrc(bus, k));
    });
  }
  [0, 1].forEach(hnRoute);
}

function hnApplyCat(d) {
  const single = d.dual_rx === false;
  if (single !== hnSingle) {
    const before = hnFollow(hnBus);
    hnSingle = single;
    if (hnFollow(hnBus) !== before) hnResink();
  }
  const onSub = single && d.rx_vfo === 'sub';
  const modes = [onSub ? d.mode_sub : d.mode_main, single ? '' : d.mode_sub];
  const freqs = [onSub ? d.freq_sub : d.freq_main, single ? 0 : d.freq_sub];
  const before = [hnTargetFor(0), hnTargetFor(1)];
  hnMode = modes.map((m) => m || '');
  hnFreq = freqs.map((f) => (d.connected !== false && Number.isFinite(f) ? f : 0));
  [0, 1].forEach((i) => { if (hnSettings.on[i] && hnTargetFor(i) !== before[i]) hnRoute(i); });
}

const hnBtns = ['Main', 'Sub'].map((S) => document.getElementById('btnHn' + S));
const hnEls = ['Main', 'Sub'].map((S) => ({
  status: document.getElementById('hnStatus' + S), model: document.getElementById('hnModel' + S),
  strength: document.getElementById('hnStrength' + S), strengthVal: document.getElementById('hnStrengthVal' + S),
}));

function hnShow() {
  hnBtns.forEach((btn, i) => {
    const c = hnChan[i], on = hnSettings.on[i], el = hnEls[i], t = hnTargetFor(i);
    btn.classList.toggle('active', on && c.state === 'on');
    btn.classList.toggle('loading', on && c.state === 'loading');
    btn.classList.toggle('error', on && c.state === 'error');
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    let text = 'Off. Turn it on with AI NR next to MUTE.';
    if (on && !hnBus) text = 'On: starts with the audio.';
    else if (on && c.state === 'loading') text = 'Loading the ' + HN_LABEL[t] + ' model (' + HN_ASSETS[HN_WASM[t]].mb + ' MB, first time only)…';
    else if (on && c.state === 'error') text = 'ERROR ' + c.error + ' (downloaded from cdn.jsdelivr.net): original audio.';
    else if (on && c.idle) text = HN_LABEL[c.target || t] + ' model, paused: no audio on this receiver';
    else if (on) text = HN_LABEL[c.target || t] + ' model' +
      (Number.isFinite(c.load) ? ', CPU ' + c.load + ' %' + (c.load > 70 ? ' (too heavy for this PC: use ' + (HN_WASM[c.target || t] === 'v3' ? 'AUTO' : 'VOICE LITE') + ')' : '') : '');
    if (on && hnSettings.model[i] === 'v3' && HN_WASM[t] !== 'v3' && c.state !== 'error') text += ' (V3 only in CW / SSB on HF: AUTO here)';
    // Both receivers share one audio thread: warn when together they need nearly all of it
    const total = hnChan.reduce((sum, ch, k) => sum + (hnSettings.on[k] && ch.state === 'on' && !ch.idle && Number.isFinite(ch.load) ? ch.load : 0), 0);
    if (on && c.state === 'on' && hnChan.every((ch, k) => hnSettings.on[k]) && total > 85) {
      text += '. MAIN + SUB need ' + total + ' % of the audio thread: the audio stops. Use VOICE LITE';
    }
    el.status.textContent = text;
    el.model.value = hnSettings.model[i];
    el.strength.value = hnSettings.strength[i];
    el.strengthVal.textContent = hnSettings.strength[i] + ' %';
  });
}

hnBtns.forEach((btn, i) => btn.addEventListener('click', () => {
  hnSettings.on[i] = !hnSettings.on[i];
  hnSave();
  [0, 1].forEach(hnRoute);   // AUTO on the other receiver may move between VOICE and VOICE LITE
}));
hnEls.forEach((el, i) => {
  el.model.addEventListener('change', () => {
    hnSettings.model[i] = hnModelOk(el.model.value) ? el.model.value : 'auto';
    hnSave();
    hnRoute(i);
  });
  el.strength.addEventListener('input', () => {
    hnSettings.strength[i] = Number(el.strength.value);
    hnSave();
    hnParams(hnChan[i]);
    hnShow();
  });
});
hnShow();
