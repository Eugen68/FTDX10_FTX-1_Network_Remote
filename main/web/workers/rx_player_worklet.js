// SPDX-License-Identifier: GPL-3.0-only
// Receive playout engine: an AudioWorklet that plays the stream from its own ring buffer on the audio thread.
// The page posts each decoded block; this keeps the playout delay at the target the page asks for.
// - Start (and restart after an underrun): silence until the ring holds the target, then a 5 ms fade in.
// - Underrun: the last samples fade out, the page is told (it grows the target), and the start rule applies again.
// - Too much audio after a burst (the level when a block arrives is above target + drop): the excess is cut
//   at once, with a 5 ms crossfade.
// - Somewhat too much (above target + enter, until back at target + exit): short skips of one or more
//   pitch periods, the cut point chosen where the waveform matches (WSOLA), crossfaded. The pitch does not
//   change, unlike playing the blocks faster; it also absorbs a sound card clock that runs slow.
// - Too little for a while (a sound card clock that runs fast): the same kind of splice, repeating instead.
const RXP_RING_S = 4;
const RXP_FADE_S = 0.005;          // fade in / out and the hard-cut crossfade
const RXP_XF_S = 0.008;            // WSOLA crossfade (also the length compared)
const RXP_LAG_MIN_S = 0.005, RXP_LAG_MAX_S = 0.015;
const RXP_SPLICE_EVERY_S = 0.1;    // one splice per this much output while catching up or slowing down
const RXP_LEVEL_TAU_S = 2;         // smoothing of the level for the slow-down rule
const RXP_STAT_S = 0.25;

class RxPlayer extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.ch = Math.max(1, o.ch | 0 || 1);
    this.rate = sampleRate;
    this.cap = Math.ceil(RXP_RING_S * this.rate);
    this.ring = [];
    for (let c = 0; c < this.ch; c++) this.ring.push(new Float32Array(this.cap));
    this.r = 0;            // read index
    this.fill = 0;         // frames ahead of r
    this.hist = 0;         // frames behind r still in the ring (played, not overwritten)
    this.playing = false;
    this.fadeIn = 0;       // frames of fade in left
    this.p = { target: 0.5, drop: 0.35, enter: 0.2, exit: 0.02, step: 0.15, max: 2 };
    this.catchUp = false;
    this.slowDown = false;
    this.levelAvg = -1;    // smoothed level (seconds), -1 = none yet
    this.sinceSplice = 0;
    this.xf = null;        // crossfade in progress: { k, len, done }
    this.sinceStat = 0;
    this.alive = true;
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(m) {
    if (m.type === 'stop') { this.alive = false; return; }
    if (m.params) Object.assign(this.p, m.params);
    if (m.type === 'push') this.push(m.ch);
  }

  push(chans) {
    const n = chans[0].length;
    const level = this.fill / this.rate;   // what was left when this block came (as the old scheduler saw it)
    const p = this.p;
    if (this.playing && !this.xf) {
      if (level > p.target + p.drop) {
        // A burst after a stall: far too late to play it all. Keep the target, crossfade over the cut.
        const k = Math.round((level - p.target) * this.rate);
        this.startSplice(k, Math.round(RXP_FADE_S * this.rate));
        this.port.postMessage({ type: 'drop', s: k / this.rate });
      }
    }
    if (this.playing) {
      if (!this.catchUp && level > p.target + p.enter) {
        this.catchUp = true;
        this.port.postMessage({ type: 'catchup' });
      } else if (this.catchUp && level <= p.target + p.exit) this.catchUp = false;
      const a = 1 - Math.exp(-n / this.rate / RXP_LEVEL_TAU_S);
      this.levelAvg = this.levelAvg < 0 ? level : this.levelAvg + (level - this.levelAvg) * a;
      if (!this.slowDown && this.levelAvg < p.target - p.enter && this.levelAvg > 0) {
        this.slowDown = true;
        this.port.postMessage({ type: 'stretch' });
      } else if (this.slowDown && this.levelAvg >= p.target - p.exit) this.slowDown = false;
    }
    // Room: the ring never overflows (a full ring only happens with a stalled audio thread); the oldest goes
    let room = this.cap - this.fill - 1;
    if (n > room) {
      const lose = Math.min(this.fill, n - room);
      this.r = (this.r + lose) % this.cap;
      this.fill -= lose;
      this.xf = null;
      room += lose;
    }
    const m = Math.min(n, room);
    let w = (this.r + this.fill) % this.cap;
    for (let c = 0; c < this.ch; c++) {
      const src = chans[Math.min(c, chans.length - 1)];
      const dst = this.ring[c];
      const first = Math.min(m, this.cap - w);
      dst.set(src.subarray(0, first), w);
      if (m > first) dst.set(src.subarray(first, m), 0);
    }
    this.fill += m;
    this.hist = Math.min(this.hist, this.cap - 1 - this.fill);
  }

  // Mono reference for the match search: the sum of the channels
  at(i) {
    i %= this.cap;
    if (i < 0) i += this.cap;
    let s = 0;
    for (let c = 0; c < this.ch; c++) s += this.ring[c][i];
    return s;
  }

  // The lag in [lo, hi] (frames, sign = direction) where the audio best matches what is now being played
  bestLag(sign, len) {
    const lo = Math.round(RXP_LAG_MIN_S * this.rate), hi = Math.round(RXP_LAG_MAX_S * this.rate);
    const step = this.rate > 24000 ? 2 : 1;
    let best = lo, bestScore = -Infinity;
    for (let k = lo; k <= hi; k += step) {
      let xy = 0, yy = 1e-9;
      for (let i = 0; i < len; i += step) {
        const x = this.at(this.r + i), y = this.at(this.r + sign * k + i);
        xy += x * y;
        yy += y * y;
      }
      const score = xy / Math.sqrt(yy);
      if (score > bestScore) { bestScore = score; best = k; }
    }
    return sign * best;
  }

  // Splice: crossfade over len frames from the current position to the one k frames on (k > 0, skip)
  // or back (k < 0, repeat); afterwards play continues from there
  startSplice(k, len) {
    this.xf = { k, len, done: 0 };
    this.sinceSplice = 0;
  }

  // One output frame from the ring, crossfaded if a splice is under way
  frame(out, i) {
    const xf = this.xf;
    if (xf) {
      const w = (xf.done + 0.5) / xf.len;
      const a = this.r, b = (this.r + xf.k + this.cap) % this.cap;
      for (let c = 0; c < out.length; c++) {
        const ring = this.ring[Math.min(c, this.ch - 1)];
        out[c][i] = ring[a] * (1 - w) + ring[b] * w;
      }
    } else {
      for (let c = 0; c < out.length; c++) out[c][i] = this.ring[Math.min(c, this.ch - 1)][this.r];
    }
    this.r = (this.r + 1) % this.cap;
    this.fill--;
    this.hist = Math.min(this.hist + 1, this.cap - 1 - this.fill);
    if (xf && ++xf.done >= xf.len) {
      this.r = (this.r + xf.k + this.cap) % this.cap;
      this.fill -= xf.k;
      this.hist = Math.max(0, Math.min(this.hist + xf.k, this.cap - 1 - this.fill));
      this.xf = null;
    }
  }

  maybeSplice() {
    if (this.xf || this.sinceSplice < RXP_SPLICE_EVERY_S * this.rate) return;
    const len = Math.round(RXP_XF_S * this.rate);
    const lagMax = Math.round(RXP_LAG_MAX_S * this.rate);
    const keep = Math.round(this.p.target * this.rate * 0.5);
    if (this.catchUp && this.fill > lagMax + len + 128 + keep) {
      this.startSplice(this.bestLag(1, len), len);
    } else if (this.slowDown && !this.catchUp && this.hist > lagMax + len && this.fill > len + 128) {
      this.startSplice(this.bestLag(-1, len), len);
    }
  }

  process(inputs, outputs) {
    if (!this.alive) return false;
    const out = outputs[0];
    const n = out[0].length;
    if (!this.playing && this.fill >= Math.max(n, this.p.target * this.rate)) {
      // A burst that came while waiting: start from its newest part, at the target (it fades in anyway)
      const want = Math.round(this.p.target * this.rate);
      if (this.fill > want + this.p.drop * this.rate) {
        const lose = this.fill - want;
        this.r = (this.r + lose) % this.cap;
        this.fill -= lose;
        this.hist = Math.min(this.hist + lose, this.cap - 1 - this.fill);
        this.port.postMessage({ type: 'drop', s: lose / this.rate });
      }
      this.playing = true;
      this.fadeIn = Math.round(RXP_FADE_S * this.rate);
      this.levelAvg = -1;
    }
    if (this.playing) {
      this.maybeSplice();
      const have = this.xf ? n : Math.min(n, this.fill);   // a splice always has its frames
      for (let i = 0; i < have; i++) this.frame(out, i);
      if (this.fadeIn > 0) {
        const total = Math.round(RXP_FADE_S * this.rate);
        for (let i = 0; i < have && this.fadeIn > 0; i++, this.fadeIn--) {
          const g = 1 - this.fadeIn / total;
          for (let c = 0; c < out.length; c++) out[c][i] *= g;
        }
      }
      this.sinceSplice += have;
      if (have < n) {
        // Underrun: what was left fades out, then silence until the ring holds the (grown) target again
        const f = Math.min(have, Math.round(RXP_FADE_S * this.rate));
        for (let i = 0; i < f; i++) {
          const g = (f - i) / (f + 1);
          for (let c = 0; c < out.length; c++) out[c][have - f + i] *= g;
        }
        for (let c = 0; c < out.length; c++) out[c].fill(0, have);
        this.playing = false;
        this.catchUp = this.slowDown = false;
        this.p.target = Math.min(this.p.max, this.p.target + this.p.step);
        this.port.postMessage({ type: 'underrun' });
      }
    } else {
      for (let c = 0; c < out.length; c++) out[c].fill(0);
    }
    this.sinceStat += n;
    if (this.sinceStat >= RXP_STAT_S * this.rate) {
      this.sinceStat = 0;
      this.port.postMessage({ type: 'stat', fill: this.fill / this.rate, playing: this.playing });
    }
    return true;
  }
}

registerProcessor('rx-player', RxPlayer);
