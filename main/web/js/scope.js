// SPDX-License-Identifier: GPL-3.0-only
// ---- ACC scope (FTDX10): the radio's own spectrum from its ACC socket, through GET /scope.bin ----
const ACC_POINTS = 850, ACC_CANVAS_H = 220;
const ACC_MOBILE_FPS = 5;
const ACC_STREAM_IDLE_MS = 5000, ACC_STREAM_RETRY_MS = 1000;
// Display scale: from about the noise floor (median of the refined row) to a little over the
// strongest signals (99th percentile), both followed slowly. Measured on an FTDX10 at LEVEL +20 the noise
// sits around 47-74 and FT8 signals reach about 92 (one step is about 0.42 dB), so a fixed scale would
// squash everything; at least ACC_MIN_RANGE steps are always shown.
const ACC_MIN_RANGE = 24;
const ACC_REFINE = 0.25;               // share of each new frame in the average (smaller = smoother, slower)
// Transmit / receive VFO reported by CAT ("main", "sub" or null), for the split marker on the ACC scope
let catTxVfo = null, catRxVfo = null;
const accState = { row: null, lastMs: 0, refined: new Float32Array(ACC_POINTS), floor: 0, range: 60, pending: [],
                    note: '', hoverX: null, ctrl: null, frames: 0 };
const wfSourceSel = document.getElementById('wfSource');
wfSourceSel.addEventListener('change', () => {
  queueUiPref('wfSource', wfSourceSel.value);
  accManage();
});

function accAvailable() { return document.body.classList.contains('has-acc'); }
// On a computer the stream stays open while the page is hidden: Chrome on Windows reports the page hidden as soon
// as another window covers it, and reopening the stream waits while we transmit (txNetworkQuiet), so the
// waterfall stood still for up to a whole frame after returning. Phones (BG_AUDIO) still close it in the background.
// While another browser has taken the audio (TAKE AUDIO here), this page's ACC scope pauses too: a page left open on
// another computer would otherwise keep the board sending it the spectrum (about 22 KB/s) for nobody.
function accWanted() {
  return !rebooting && accAvailable() && wfSourceSel.value !== 'audio' && !streamBusy &&
    (!BG_AUDIO || document.visibilityState === 'visible');
}
function accFresh() { return accState.row && performance.now() - accState.lastMs < 2000; }
function accShouldDraw() {
  if (!accAvailable()) return false;
  if (wfSourceSel.value === 'acc') return true;
  return wfSourceSel.value === 'auto' && accFresh();
}
function accTickStep(span) {
  return ({1000: 200, 2000: 500, 5000: 1000, 10000: 2000, 20000: 5000, 50000: 10000, 100000: 20000,
           200000: 50000, 500000: 100000, 1000000: 200000})[span] || span / 5;
}
function wfColour(val) {
  let r = 0, g = 0, b = 0;
  if (val < 60) b = val * 4;
  else if (val < 120) { b = 255; g = (val - 60) * 4; }
  else if (val < 180) { g = 255; r = (val - 120) * 4; b = 255 - r; }
  else { r = 255; g = 255 - (val - 180) * 2; b = (val - 180) * 4; }
  return [r, g, b];
}

function accOnRecord(dv, off, points) {
  const rec = {
    placement: dv.getUint8(off + 2), mode: dv.getUint8(off + 3),
    seq: dv.getUint32(off + 4, true), vfo: dv.getUint32(off + 8, true),
    center: dv.getUint32(off + 12, true), span: dv.getUint32(off + 16, true), marker: dv.getUint32(off + 20, true),
  };
  const lv = new Uint8Array(dv.buffer, dv.byteOffset + off + 28, points).slice();
  // Refine: a short average per point over the last few frames (25 a second), so the noise, which jumps
  // by about +-13 steps from frame to frame, settles and weak signals stand out. Trace and waterfall use it.
  const a = accState.row ? ACC_REFINE : 1;
  for (let i = 0; i < ACC_POINTS; i++) accState.refined[i] += (lv[i] - accState.refined[i]) * a;
  // Scale: floor under the 10th percentile, top over the 99th, both followed slowly (see ACC_MIN_RANGE)
  const sorted = Float32Array.from(accState.refined).sort();
  const p50 = sorted[Math.floor(ACC_POINTS * 0.5)], p99 = sorted[Math.floor(ACC_POINTS * 0.99)];
  const floor = p50 - 3, range = Math.max(ACC_MIN_RANGE, (p99 + 6) - floor);
  if (!accState.row) { accState.floor = floor; accState.range = range; }
  accState.floor += (floor - accState.floor) * 0.05;
  accState.range += (range - accState.range) * 0.05;
  if (!accState.row || accState.row.center !== rec.center || accState.row.span !== rec.span) {
    accState.pending.length = 0;                  // a new place: start the waterfall over
    scopes[0] && scopes[0].clearWaterfall();
  }
  if (accState.pending.length < 50) accState.pending.push(Uint8Array.from(accState.refined, (v) => v + 0.5));
  accState.row = rec;
  accState.lastMs = performance.now();
  accState.frames++;
  const place = ['CENTER', 'CURSOR', 'FIX'][rec.placement] || '';
  const spanTxt = rec.span >= 1000000 ? '1M' : (rec.span / 1000) + 'k';
  document.getElementById('accInfo').textContent = 'ACC ' + spanTxt + ' ' + place;
  const code = ACC_SPANS_HZ.indexOf(rec.span);
  if (code >= 0 && document.activeElement !== accSpanSel && Date.now() - accSpanChanged > 3000 &&
      accSpanSel.value !== String(code)) {
    accSpanSel.value = String(code);
  }
}

// The radio's scope span (CAT SS05x). The select follows the span in the scope data; a choice made here
// is held for 3 s while the radio switches.
const ACC_SPANS_HZ = [1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000];
const accSpanSel = document.getElementById('accSpanSel');
let accSpanChanged = 0;
// The radio's scope LEVEL (CAT SS04): shown from /cat, sent after a short pause while dragging
const accLevel = document.getElementById('accLevel');
const accLevelVal = document.getElementById('accLevelVal');
let accLevelChanged = 0, accLevelTimer = null, accLevelHeld = false;
const fmtLevel = (db) => (db > 0 ? '+' : '') + db.toFixed(1) + ' dB';
accLevel.addEventListener('input', () => {
  accLevelChanged = Date.now();
  accLevelVal.textContent = fmtLevel(Number(accLevel.value));
  clearTimeout(accLevelTimer);
  accLevelTimer = setTimeout(() => sendCatCommand({ target: 'main', scope_level: Math.round(Number(accLevel.value) * 10) }), 200);
});
// Not "while focused": the slider keeps focus after a drag, which hid the radio's own LEVEL changes.
accLevel.addEventListener('pointerdown', () => { accLevelHeld = true; });
window.addEventListener('pointerup', () => { accLevelHeld = false; });
window.addEventListener('pointercancel', () => { accLevelHeld = false; });
// A double click on the slider puts LEVEL at 0 dB, as IF SHIFT does
accLevel.addEventListener('dblclick', () => {
  accLevel.value = 0;
  accLevel.dispatchEvent(new Event('input'));
});
function accLevelApply(d) {
  if (!Number.isInteger(d.scope_level_x10) || accLevelHeld || Date.now() - accLevelChanged < 3000) return;
  accLevel.value = d.scope_level_x10 / 10;
  accLevelVal.textContent = fmtLevel(d.scope_level_x10 / 10);
}

accSpanSel.addEventListener('change', () => {
  accSpanChanged = Date.now();
  accSpanSel.blur();   // a focused select is not updated, so it would stop following the radio's SPAN key
  sendCatCommand({ target: 'main', scope_span: Number(accSpanSel.value) });
});

async function accStreamLoop() {
  const ctrl = accState.ctrl;
  while (accState.ctrl === ctrl && !ctrl.signal.aborted) {
    if (txNetworkQuiet) {
      await new Promise(resolve => setTimeout(resolve, 250));
      continue;
    }
    const stream = new AbortController();
    const stopStream = () => stream.abort();
    ctrl.signal.addEventListener('abort', stopStream, { once: true });
    let watchdog;
    const waitForData = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => stream.abort(new Error('no ACC stream data')), ACC_STREAM_IDLE_MS);
    };
    try {
      // 878 bytes a frame: 22 KB/s at 25 fps, nearly three times the compressed audio; Mobile mode sends 5
      const fps = mobileMode ? ACC_MOBILE_FPS : BG_AUDIO ? 12 : 25;
      waitForData();
      const res = await fetch('/scope.bin?fps=' + fps, { signal: stream.signal, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      accState.note = 'waiting for ACC data from the radio...';
      const reader = res.body.getReader();
      let buf = new Uint8Array(0);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        dataUseAdd('scope', value.length);
        waitForData();
        const nb = new Uint8Array(buf.length + value.length);
        nb.set(buf); nb.set(value, buf.length);
        buf = nb;
        let off = 0;
        const dv = new DataView(buf.buffer);
        while (buf.length - off >= 28) {
          if (buf[off] !== 0xAC) { off++; continue; }          // resync
          const points = dv.getUint16(off + 24, true);
          if (buf.length - off < 28 + points) break;
          if (points === ACC_POINTS) accOnRecord(dv, off, points);
          off += 28 + points;
        }
        buf = buf.slice(off);
      }
    } catch (e) {
      if (ctrl.signal.aborted) return;
      accState.note = 'ACC stream: ' + (e.message || e) + ', retrying';
    } finally {
      clearTimeout(watchdog);
      ctrl.signal.removeEventListener('abort', stopStream);
      stopStream();
    }
    await new Promise((r) => setTimeout(r, ACC_STREAM_RETRY_MS));
  }
}

function accManage() {
  if (accWanted() && !accState.ctrl && !txNetworkQuiet) {
    accState.ctrl = new AbortController();
    accStreamLoop();
  } else if (!accWanted() && accState.ctrl) {
    accState.ctrl.abort();
    accState.ctrl = null;
  }
  if (!accAvailable()) document.getElementById('accInfo').textContent = '';
  else if (streamBusy) document.getElementById('accInfo').textContent = 'paused: the audio is in another browser';
}
setInterval(accManage, 1000);
document.addEventListener('visibilitychange', accManage);

function makeScope(name, idx) {
  const canvas = document.getElementById('scopeCanvas' + name);
  const sctx = canvas.getContext('2d');
  const wfCanvas = document.createElement('canvas');
  wfCanvas.width = canvas.width;
  wfCanvas.height = canvas.height / 2;
  const wfCtx = wfCanvas.getContext('2d');
  const sc = { idx, spanHz: 3500, lastMode: null }; // Default: 3.5kHz (SSB / DATA); follows the mode, see followModeSpan()

  // Waterfall baseline: analyser levels (0-255) at or below this are drawn black; the rest is
  // stretched over the full colour range. Only the waterfall uses it, the spectrum trace does not.
  const baseSlider = document.getElementById('wfBase' + name);
  const baseVal = document.getElementById('wfBaseVal' + name);
  let wfBase = 0;
  sc.setBase = function (value) {
    wfBase = value;
    baseSlider.value = value;
    baseVal.textContent = value;
  };
  // Starts at 0 on every page load (the owner's choice), so it is no longer saved
  baseSlider.addEventListener('input', () => sc.setBase(baseSlider.valueAsNumber));

  const btns = document.querySelectorAll('.scope-spans[data-scope="' + name + '"] .scope-span-btn[data-span]');
  sc.setSpan = function (hz) {
    sc.spanHz = hz;
    btns.forEach(b => b.classList.toggle('active', parseInt(b.dataset.span, 10) === hz));
  };
  btns.forEach(btn => {
    btn.addEventListener('click', () => {
      const span = Number(btn.dataset.span);
      sc.setSpan(span);
      queueUiPref('span' + name, span);
    });
  });

  sc.clearWaterfall = function () {
    wfCtx.clearRect(0, 0, wfCanvas.width, wfCanvas.height);
  };

  let peakLevels = null, peakKey = null, peakAt = 0;
  sc.clearPeak = function () {
    peakLevels = null;
  };

  function drawPeak(levels, lastBin, width, height, floor, range, key, now) {
    if (!scopePeakEnabled) return;
    if (!peakLevels || peakKey !== key || peakLevels.length !== lastBin + 1) {
      peakLevels = Float32Array.from(levels.subarray(0, lastBin + 1));
      peakKey = key;
    }
    const fall = Math.max(0, now - peakAt) * PEAK_FALL_PER_MS;
    peakAt = now;
    sctx.beginPath();
    for (let i = 0; i <= lastBin; ++i) {
      peakLevels[i] = Math.max(levels[i], peakLevels[i] - fall);
      const level = Math.max(0, Math.min(1, (peakLevels[i] - floor) / range));
      const x = i * width / lastBin;
      const y = height - level * (height - 4);
      if (i === 0) sctx.moveTo(x, y);
      else sctx.lineTo(x, y);
    }
    sctx.strokeStyle = 'rgba(226, 232, 240, 0.65)';
    sctx.lineWidth = 1;
    sctx.stroke();
  }

  // ---- ACC (the radio's own scope) on the MAIN canvas ----
  // While the ACC source is shown the canvas gets the scope's resolution (850 points) and more height;
  // it goes back to the audio scope's size when the source changes back.
  sc.source = 'audio';
  const AUDIO_W = canvas.width, AUDIO_H = canvas.height;
  sc.setSource = function (src) {
    if (src === sc.source) return;
    sc.source = src;
    sc.clearPeak();
    const acc = src === 'acc';
    canvas.width = acc ? ACC_POINTS : AUDIO_W;
    canvas.height = acc ? ACC_CANVAS_H : AUDIO_H;
    wfCanvas.width = canvas.width;
    wfCanvas.height = acc ? ACC_CANVAS_H : canvas.height / 2;
    wfCtx.clearRect(0, 0, wfCanvas.width, wfCanvas.height);
    canvas.closest('.scope-container').classList.toggle('acc-on', acc);
  };
  sc.renderAcc = function (now) {
    const w = canvas.width, h = canvas.height;
    const BAR_H = 16, specH = Math.round(h * 0.42), wfH = h - specH - BAR_H;
    const r = accState.row;
    sctx.fillStyle = '#020617';
    sctx.fillRect(0, 0, w, h);
    if (!r) {
      sctx.fillStyle = '#94a3b8';
      sctx.font = '12px monospace';
      sctx.textAlign = 'center';
      sctx.fillText(accState.note || 'waiting for ACC data from the radio...', w / 2, h / 2);
      return;
    }
    const lo = accState.floor, range = accState.range;
    const f0 = r.center - 425 * r.span / 791, f1 = r.center + 424 * r.span / 791;
    const xOf = (hz) => (hz - f0) / (f1 - f0) * w;
    const step = accTickStep(r.span);

    // grid
    sctx.strokeStyle = 'rgba(71, 85, 105, 0.8)';
    sctx.lineWidth = 1;
    for (let f = Math.ceil(f0 / step) * step; f <= f1; f += step) {
      const x = Math.round(xOf(f)) + 0.5;
      sctx.beginPath(); sctx.moveTo(x, 0); sctx.lineTo(x, specH); sctx.stroke();
    }
    // trace (refined levels)
    const lv = accState.refined;
    drawPeak(lv, ACC_POINTS - 1, w, specH, lo, range,
             `acc:${r.placement}:${r.mode}:${r.center}:${r.span}`, now);
    sctx.beginPath();
    sctx.moveTo(0, specH);
    for (let i = 0; i < ACC_POINTS; i++) {
      const v = Math.max(0, Math.min(1, (lv[i] - lo) / range));
      sctx.lineTo(i * w / (ACC_POINTS - 1), specH - v * (specH - 4));
    }
    sctx.lineTo(w, specH);
    sctx.closePath();
    const grad = sctx.createLinearGradient(0, 0, 0, specH);
    grad.addColorStop(0, 'rgba(251, 191, 36, 0.85)');
    grad.addColorStop(0.5, 'rgba(251, 191, 36, 0.3)');
    grad.addColorStop(1, 'rgba(2, 6, 23, 0.05)');
    sctx.fillStyle = grad;
    sctx.fill();
    sctx.strokeStyle = '#fbbf24';
    sctx.lineWidth = 1.2;
    sctx.stroke();

    // waterfall: one line per new row from the radio
    while (accState.pending.length) {
      const row = accState.pending.shift();
      wfCtx.drawImage(wfCanvas, 0, 1);
      const img = wfCtx.createImageData(w, 1);
      for (let i = 0; i < w; i++) {
        let val = Math.max(0, Math.min(255, (row[i] - lo) * 255 / range));
        if (wfBase > 0) val = Math.max(0, (val - wfBase) * 255 / (255 - wfBase));
        const c = wfColour(val), o = i * 4;
        img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255;
      }
      wfCtx.putImageData(img, 0, 0);
    }
    sctx.drawImage(wfCanvas, 0, 0, w, wfH, 0, specH, w, wfH);

    // VFO line and the passband marker
    const xv = xOf(r.vfo);
    sctx.strokeStyle = '#f43f5e';
    sctx.lineWidth = 1.5;
    sctx.beginPath(); sctx.moveTo(xv, 0); sctx.lineTo(xv, specH + wfH); sctx.stroke();
    if (r.marker && r.marker !== r.vfo) {
      const xm = xOf(r.marker);
      sctx.setLineDash([3, 3]);
      sctx.strokeStyle = 'rgba(244, 63, 94, 0.6)';
      sctx.lineWidth = 1;
      sctx.beginPath(); sctx.moveTo(xm, 0); sctx.lineTo(xm, specH); sctx.stroke();
      sctx.setLineDash([]);
    }
    // RTTY decoder: its Mark and Space tones, moved to RF (see rttyAudioToRf)
    const rt = rttySettings.on[0] ? rttyTonesFor(0) : null;
    if (rt) {
      const markRef = (rttySettings.rig && rttyRadio.mark) || rttySettings.mark;
      sctx.save();
      sctx.lineWidth = 1.2;
      sctx.setLineDash(rttyChans[0].fixedLow ? [] : [3, 3]);
      [[rt.mark, '#f87171', 'M'], [rt.space, '#fb923c', 'S']].forEach(([hz, color, label]) => {
        const rf = rttyAudioToRf(rxMode(0), hz, r.vfo, markRef);
        if (rf === null) return;
        const x = xOf(rf);
        if (x < 0 || x > w) return;
        sctx.strokeStyle = color;
        sctx.beginPath(); sctx.moveTo(x, 0); sctx.lineTo(x, specH + wfH); sctx.stroke();
        sctx.font = 'bold 10px monospace';
        sctx.fillStyle = color;
        sctx.textAlign = 'center';
        sctx.fillText(label, x, specH - 4);
      });
      sctx.restore();
    }

    // Split: receive on VFO-A, transmit on VFO-B. Show the transmit frequency (or the side it is on).
    if (catTxVfo === 'sub' && catRxVfo !== 'sub' && curFreqSub > 0 && curFreqSub !== r.vfo) {
      const xt = xOf(curFreqSub);
      sctx.font = 'bold 10px monospace';
      sctx.fillStyle = '#22d3ee';
      if (xt >= 0 && xt <= w) {
        sctx.strokeStyle = '#22d3ee';
        sctx.lineWidth = 1.5;
        sctx.setLineDash([6, 3]);
        sctx.beginPath(); sctx.moveTo(xt, 0); sctx.lineTo(xt, specH + wfH); sctx.stroke();
        sctx.setLineDash([]);
        sctx.textAlign = xt > w - 24 ? 'right' : 'left';
        sctx.fillText('TX', xt + (xt > w - 24 ? -3 : 3), specH - 4);
      } else {
        sctx.textAlign = xt < 0 ? 'left' : 'right';
        sctx.fillText(xt < 0 ? '\u25C0 TX' : 'TX \u25B6', xt < 0 ? 3 : w - 3, specH - 4);
      }
    }
    if (accState.hoverX !== null) {
      const hz = f0 + accState.hoverX / w * (f1 - f0);
      sctx.strokeStyle = 'rgba(226, 232, 240, 0.6)';
      sctx.beginPath(); sctx.moveTo(accState.hoverX, 0); sctx.lineTo(accState.hoverX, specH + wfH); sctx.stroke();
      sctx.font = 'bold 11px monospace';
      sctx.fillStyle = '#e2e8f0';
      sctx.textAlign = accState.hoverX > w - 90 ? 'right' : 'left';
      sctx.fillText((hz / 1e6).toFixed(r.span <= 20000 ? 4 : 3), accState.hoverX + (accState.hoverX > w - 90 ? -4 : 4), 12);
    }

    // ruler in MHz
    const barY = specH + wfH;
    sctx.fillStyle = '#0a0f1d';
    sctx.fillRect(0, barY, w, BAR_H);
    sctx.font = '10px monospace';
    sctx.fillStyle = '#94a3b8';
    sctx.textAlign = 'center';
    const dec = step < 1000 ? 4 : (step < 10000 ? 3 : (step < 100000 ? 2 : 1));
    for (let f = Math.ceil(f0 / step) * step; f <= f1; f += step) {
      const x = xOf(f);
      if (x < 20 || x > w - 20) continue;
      sctx.fillText((f / 1e6).toFixed(dec), x, h - 3);
    }
  };

  sc.render = function (now) {
    if (idx === 0) {
      sc.setSource(accShouldDraw() ? 'acc' : 'audio');
      if (sc.source === 'acc') { sc.renderAcc(now); return; }
    }
    const w = canvas.width;
    const h = canvas.height;
    const BAR_H = 16; // frequency ruler under the waterfall
    const specH = h * 0.52;
    const wfH = h - specH - BAR_H;
    const an = scopeAnalysers[idx];

    if (!an) {
      sc.clearPeak();
      sctx.fillStyle = '#020617';
      sctx.fillRect(0, 0, w, h);
      return;
    }

    const fData = new Uint8Array(an.frequencyBinCount);
    an.getByteFrequencyData(fData);

    sctx.fillStyle = '#020617';
    sctx.fillRect(0, 0, w, h);

    const nyquist = currentAudioRate / 2;
    const maxBin = Math.max(10, Math.min(fData.length - 1, Math.round((sc.spanHz / nyquist) * fData.length)));

    // Scale: major frequency lines every majorHz (labelled on the ruler), minor ticks every minorHz,
    // and level lines every 20 dB using the analyser's own dB range.
    const majorHz = sc.spanHz <= 1000 ? 200 : (sc.spanHz <= 3500 ? 500 : 1000);
    const minorHz = sc.spanHz <= 1000 ? 50 : (sc.spanHz <= 3500 ? 100 : 200);
    const freqLines = (y0, y1, color) => {
      sctx.strokeStyle = color;
      sctx.lineWidth = 1;
      for (let f = majorHz; f < sc.spanHz; f += majorHz) {
        const x = Math.round((f / sc.spanHz) * w) + 0.5;
        sctx.beginPath();
        sctx.moveTo(x, y0);
        sctx.lineTo(x, y1);
        sctx.stroke();
      }
    };
    const dbMin = an.minDecibels, dbMax = an.maxDecibels;
    const dbLines = [];
    for (let db = Math.ceil(dbMin / 20) * 20; db < dbMax; db += 20) {
      dbLines.push({ db, y: specH - ((db - dbMin) / (dbMax - dbMin)) * (specH - 4) });
    }
    sctx.strokeStyle = 'rgba(51, 65, 85, 0.8)';
    sctx.lineWidth = 1;
    for (const l of dbLines) {
      sctx.beginPath();
      sctx.moveTo(0, l.y);
      sctx.lineTo(w, l.y);
      sctx.stroke();
    }
    freqLines(0, specH, 'rgba(71, 85, 105, 0.8)');
    drawPeak(fData, maxBin, w, specH, 0, 255,
             `audio:${currentAudioRate}:${sc.spanHz}:${sc.lastMode}:${rxFreq(idx)}`, now);

    sctx.beginPath();
    sctx.moveTo(0, specH);
    for (let i = 0; i <= maxBin; i++) {
      const x = (i / maxBin) * w;
      const v = fData[i] / 255.0;
      sctx.lineTo(x, specH - v * (specH - 4));
    }
    sctx.lineTo(w, specH);
    sctx.closePath();

    const grad = sctx.createLinearGradient(0, 0, 0, specH);
    const rgb = idx === 0 ? '56, 189, 248' : '16, 185, 129';
    grad.addColorStop(0, 'rgba(' + rgb + ', 0.85)');
    grad.addColorStop(0.5, 'rgba(' + rgb + ', 0.35)');
    grad.addColorStop(1, 'rgba(2, 6, 23, 0.05)');
    sctx.fillStyle = grad;
    sctx.fill();

    sctx.strokeStyle = idx === 0 ? '#38bdf8' : '#10b981';
    sctx.lineWidth = 1.5;
    sctx.stroke();

    sctx.font = '9px monospace';
    sctx.fillStyle = '#64748b';
    sctx.textAlign = 'left';
    for (const l of dbLines) sctx.fillText(l.db + 'dB', 2, l.y - 2);

    wfCtx.drawImage(wfCanvas, 0, 1);
    const imgData = wfCtx.createImageData(w, 1);
    for (let i = 0; i < w; i++) {
      const bin = Math.min(maxBin, Math.floor((i / w) * maxBin));
      const val = wfBase > 0 ? Math.max(0, (fData[bin] - wfBase) * 255 / (255 - wfBase)) : fData[bin];
      let r = 0, g = 0, b = 0;
      if (val < 60) {
        b = val * 4;
      } else if (val < 120) {
        b = 255;
        g = (val - 60) * 4;
      } else if (val < 180) {
        g = 255;
        r = (val - 120) * 4;
        b = 255 - r;
      } else {
        r = 255;
        g = 255 - (val - 180) * 2;
        b = (val - 180) * 4;
      }
      const o = i * 4;
      imgData.data[o] = r;
      imgData.data[o + 1] = g;
      imgData.data[o + 2] = b;
      imgData.data[o + 3] = 255;
    }
    wfCtx.putImageData(imgData, 0, 0);
    sctx.drawImage(wfCanvas, 0, specH, w, wfH);
    freqLines(specH, specH + wfH, 'rgba(226, 232, 240, 0.28)');

    // Manual notch marker: solid + shaded when ON, dashed when OFF (so its position can still be set up).
    // The notch frequency is an audio frequency, the same axis as this scope.
    const nm = notchMarks[idx];
    if (nm.hz > 0 && nm.hz < sc.spanHz) {
      const nx = (nm.hz / sc.spanHz) * w;
      const bandPx = Math.max(3, (60 / sc.spanHz) * w);   // about the width of a narrow notch
      sctx.save();
      if (nm.on) {
        sctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
        sctx.fillRect(nx - bandPx / 2, 0, bandPx, specH + wfH);
        sctx.strokeStyle = '#f59e0b';
        sctx.lineWidth = 2;
        sctx.setLineDash([]);
      } else {
        sctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
        sctx.lineWidth = 1;
        sctx.setLineDash([4, 4]);
      }
      sctx.beginPath();
      sctx.moveTo(nx, 0);
      sctx.lineTo(nx, specH + wfH);
      sctx.stroke();
      sctx.setLineDash([]);
      sctx.font = 'bold 9px monospace';
      sctx.fillStyle = nm.on ? '#fbbf24' : 'rgba(251, 191, 36, 0.7)';
      sctx.textAlign = nx > w - 70 ? 'right' : 'left';
      sctx.fillText('NOTCH ' + nm.hz + 'Hz' + (nm.on ? '' : ' (off)'), nx + (nx > w - 70 ? -4 : 4), 11);
      sctx.restore();
    }

    // CW decoder tone: chosen by a click here, or followed by AUTO. The band is the narrow model's 3 bins.
    const cwHz = cwToneFor(idx);
    if (cwHz && cwHz < sc.spanHz) {
      const cx = (cwHz / sc.spanHz) * w;
      const bandPx = Math.max(3, (37.5 / sc.spanHz) * w);
      sctx.save();
      sctx.fillStyle = 'rgba(34, 211, 238, 0.18)';
      sctx.fillRect(cx - bandPx / 2, 0, bandPx, specH + wfH);
      sctx.strokeStyle = '#22d3ee';
      sctx.lineWidth = 1;
      sctx.setLineDash(cwChans[idx].fixedHz ? [] : [3, 3]);
      sctx.strokeRect(cx - bandPx / 2 + 0.5, 0.5, bandPx - 1, specH + wfH - 1);
      sctx.setLineDash([]);
      sctx.font = 'bold 9px monospace';
      sctx.fillStyle = '#67e8f9';
      sctx.textAlign = cx > w - 70 ? 'right' : 'left';
      sctx.fillText('CW ' + Math.round(cwHz) + 'Hz', cx + (cx > w - 70 ? -bandPx / 2 - 3 : bandPx / 2 + 3), specH - 4);
      sctx.restore();
    }

    // RTTY decoder: the Mark and Space tones (solid when tuned by A-TUNE or a click, dashed from RIG / Mark)
    const rt = rttyTonesFor(idx);
    if (rt) {
      sctx.save();
      sctx.lineWidth = 1;
      sctx.setLineDash(rttyChans[idx].fixedLow ? [] : [3, 3]);
      [[rt.mark, '#f87171', 'M'], [rt.space, '#fb923c', 'S']].forEach(([hz, color, label]) => {
        if (hz >= sc.spanHz) return;
        const x = (hz / sc.spanHz) * w;
        sctx.strokeStyle = color;
        sctx.beginPath(); sctx.moveTo(x + 0.5, 0); sctx.lineTo(x + 0.5, specH + wfH); sctx.stroke();
        sctx.font = 'bold 9px monospace';
        sctx.fillStyle = color;
        sctx.textAlign = 'center';
        sctx.fillText(label, x, specH - 4);
      });
      sctx.restore();
    }

    // Frequency ruler: minor tick every minorHz, longer tick + label every majorHz
    const barY = specH + wfH;
    sctx.fillStyle = '#0a0f1d';
    sctx.fillRect(0, barY, w, BAR_H);
    sctx.strokeStyle = '#475569';
    sctx.lineWidth = 1;
    sctx.beginPath();
    sctx.moveTo(0, barY + 0.5);
    sctx.lineTo(w, barY + 0.5);
    for (let f = minorHz; f < sc.spanHz; f += minorHz) {
      const x = Math.round((f / sc.spanHz) * w) + 0.5;
      sctx.moveTo(x, barY + 1);
      sctx.lineTo(x, barY + (f % majorHz === 0 ? 6 : 3));
    }
    sctx.stroke();
    sctx.font = '9px monospace';
    sctx.fillStyle = '#94a3b8';
    sctx.textAlign = 'center';
    for (let f = majorHz; f < sc.spanHz; f += majorHz) {
      sctx.fillText((f >= 1000 ? (f / 1000).toFixed(1) + 'k' : f) + 'Hz', (f / sc.spanHz) * w, h - 2);
    }
    sctx.textAlign = 'left';
    sctx.fillText('0', 2, h - 2);
    sctx.textAlign = 'right';
    sctx.fillText((sc.spanHz / 1000).toFixed(1) + 'kHz', w - 2, h - 2);
  };
  return sc;
}

const scopes = [makeScope('Main', 0), makeScope('Sub', 1)];
const scopePeakButton = document.getElementById('btnScopePeak');

function updateScopePeakButton() {
  scopePeakButton.setAttribute('aria-pressed', String(scopePeakEnabled));
  scopePeakButton.classList.toggle('active', scopePeakEnabled);
}
scopePeakButton.addEventListener('click', () => {
  scopePeakEnabled = !scopePeakEnabled;
  scopes.forEach(scope => scope.clearPeak());
  updateScopePeakButton();
  try { localStorage.setItem(SCOPE_PEAK_KEY, scopePeakEnabled ? '1' : '0'); } catch (e) {}
});
updateScopePeakButton();
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey ||
      !['p', 'P'].includes(e.key) ||
      e.target.closest?.('input, textarea, select, button, [contenteditable="true"]')) return;
  scopePeakButton.click();
});

// ACC: click (or tap) on the MAIN scope tunes MAIN to that frequency; the mouse shows where
(function accPointer() {
  const cv = document.getElementById('scopeCanvasMain');
  const xOn = (e) => {
    const b = cv.getBoundingClientRect();
    return (e.clientX - b.left) / b.width * cv.width;
  };
  cv.addEventListener('pointermove', (e) => { accState.hoverX = scopes[0].source === 'acc' ? xOn(e) : null; });
  cv.addEventListener('pointerleave', () => { accState.hoverX = null; });
  cv.addEventListener('click', (e) => {
    const r = accState.row;
    if (scopes[0].source !== 'acc' || !r) return;
    const f0 = r.center - 425 * r.span / 791, f1 = r.center + 424 * r.span / 791;
    const hz = Math.round((f0 + xOn(e) / cv.width * (f1 - f0)) / 10) * 10;
    if (hz > 30000 && hz < 75000000) setFreq(false, hz);
  });
})();

// CW: click (or tap) on a receiver's audio scope decodes the CW signal there (cwPickTone). The ACC scope
// keeps its own click (tune the radio).
['Main', 'Sub'].forEach((name, idx) => {
  const cv = document.getElementById('scopeCanvas' + name);
  const pickable = () => scopes[idx].source === 'audio' && (cwSettings.on[idx] || rttySettings.on[idx]);
  cv.addEventListener('click', (e) => {
    if (!pickable()) return;
    const b = cv.getBoundingClientRect();
    const hz = (e.clientX - b.left) / b.width * scopes[idx].spanHz;
    if (rttySettings.on[idx]) rttyPick(idx, hz);
    else cwPickTone(idx, hz);
  });
  cv.addEventListener('pointermove', () => { cv.style.cursor = pickable() ? 'crosshair' : ''; });
});

function renderScope(now) {
  followModeSpan();
  scopes.forEach(s => s.render(now));
  requestAnimationFrame(renderScope);
}
requestAnimationFrame(renderScope);

let isUserStopped = true;
let reconnectTimer = null;

