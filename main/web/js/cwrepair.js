// SPDX-License-Identifier: GPL-3.0-only
// ---- CwTextRepair JavaScript port ----
// Port of CwDecoder's CwTextRepair.cs (Eugen68/CwDecoder, the owner's own code; itself ported from the Android app).
// Display-only repair of the decoded CW text: the model gets the word space wrong both ways, so callsigns come
// glued (CQDEF6 -> CQ DE F6) or broken (F6 BI I -> F6BII), and one repeat gets spoiled (PF6BII). Steps:
// 1. Viterbi segmentation over the whole text: a block may cross the model's spaces only if it is a valid callsign
//    and none of its pieces is a known CW word or a callsign on its own;
// 2. a transmission's dominant callsign (the centre of its one-edit variants) settles equal-score readings;
// 3. vote between repeats: a callsign one edit away from one repeated at least twice nearby is replaced by it.
// A callsign in MASTER.SCP is never replaced. The stored text stays exactly what was decoded.

// The shared callsign rule (HamCallsign, hamCallParse): words with '/' are never glued or voted here
function cwrValidCall(text) {
  if (text == null) return false;
  text = String(text).trim().toUpperCase();
  return text.length >= 3 && text.length <= 10 && text.indexOf('/') < 0 &&
    !!hamCallParse(text, hamCallData && hamCallData.cty);
}
// Fixed CW prosigns / abbreviations: the segmentation vocabulary
const CWR_ANCHORS = new Set(['CQ', 'DE', 'BK', 'AR', 'KN', 'K', 'QTH', 'QRZ', 'POTA', 'QRT', 'QRX', 'CUAGN', 'CALL',
  'DX', '73', '88']);
// Common CW words never glued into a callsign ("R 5NN" must not become R5NN)
const CWR_NON_GLUABLE = new Set(['R', 'RR', 'TU', 'UR', '5NN', '599', '559', '579', '589', 'RST', 'ES', 'GL', 'GM',
  'GA', 'GE', 'GN', 'TNX', 'TKS', 'FB', 'OM', 'YL', 'OP', 'NAME', 'RIG', 'ANT', 'WX', 'HR', 'PSE', 'AGN', 'QSL', 'QSO',
  'QSB', 'QRM', 'QRN', 'QSY', 'QRL', 'QRP', 'QRO', 'FER', 'HW', 'CPY', 'BT', 'SK', 'TEST', 'PWR', 'NR', 'CFM', 'SRI',
  'UP', 'DN', 'CUL', 'BCNU', 'DR', 'VY', 'MNI', 'SOTA', 'WWFF', 'IOTA']);
// Scores per character: confirmed > valid shape > anchor; a fixed penalty per unknown block
const CWR_ANCHOR = 10, CWR_CONFIRMED = 15, CWR_SHAPE = 12, CWR_UNKNOWN = -1000;
// A MASTER.SCP callsign of 5+ characters inside a longer model word is worth one unknown leftover block
const CWR_CONFIRMED_INSIDE = 1100, CWR_CONFIRMED_INSIDE_MIN = 5;
const CWR_SPACE_COST = 15, CWR_MAX_CALL = 10, CWR_REPEAT_TIE = 5, CWR_VOTE_WORDS = 8;
const CWR_TX_ENDS = new Set(['K', 'KN', 'BK', 'SK', 'AR']), CWR_MAX_TX_WORDS = 100;

function cwrRecognized(word) {
  return CWR_ANCHORS.has(word) || CWR_NON_GLUABLE.has(word) || cwrValidCall(word);
}
function cwrScore(fragment, known, partOfWord) {
  if (CWR_ANCHORS.has(fragment) || CWR_NON_GLUABLE.has(fragment)) return fragment.length * CWR_ANCHOR;
  if (cwrValidCall(fragment)) {
    if (!known(fragment)) return fragment.length * CWR_SHAPE;
    const score = fragment.length * CWR_CONFIRMED;
    return partOfWord && fragment.length >= CWR_CONFIRMED_INSIDE_MIN ? score + CWR_CONFIRMED_INSIDE : score;
  }
  return CWR_UNKNOWN;
}
function cwrSegment(text, known) {
  const words = text.split(' ').filter(Boolean);
  let s = '';
  const wordId = [], wordStart = [];
  words.forEach((w, wi) => {
    for (let k = 0; k < w.length; k++) { wordId.push(wi); wordStart.push(s.length - k); s += w[k]; }
  });
  const n = s.length;
  // A short or already recognized model word is never cut inside
  const keepWhole = words.map((w) => w.length <= 2 || cwrRecognized(w));
  // A glued callsign may take the end / start of a model word only where that word, segmented alone, is cut anyway
  const ownCuts = new Array(words.length).fill(null);
  const isOwnCut = (w, offset) => {
    if (offset === 0 || offset === words[w].length) return true;
    if (!ownCuts[w]) {
      const cuts = new Set();
      let pos = 0;
      cwrSegment(words[w], known).forEach((piece) => { pos += piece.length; cuts.add(pos); });
      ownCuts[w] = cuts;
    }
    return ownCuts[w].has(offset);
  };
  const cutsAllowed = (from, to) => isOwnCut(wordId[from], from - wordStart[from]) &&
    isOwnCut(wordId[to - 1], to - wordStart[to - 1]);
  const NONE = -Infinity;
  const dp = new Array(n + 1).fill(NONE), cut = new Array(n + 1).fill(0);
  dp[0] = 0;
  // A callsign block equal to the block right before it (a repeat) wins a tie: F6BIIF6BII is F6BII F6BII
  const repeatBonus = (from, to) => {
    const len = to - from;
    if (from < len || cut[from] !== from - len) return 0;
    if (s.slice(from - len, from) !== s.slice(from, to)) return 0;
    return cwrValidCall(s.slice(from, to)) ? CWR_REPEAT_TIE : 0;
  };
  for (let i = 1; i <= n; i++) {
    const curStart = wordStart[i - 1], curWord = wordId[i - 1];
    const atWordEnd = i === curStart + words[curWord].length;
    // Blocks inside the current word
    for (let start = curStart; start < i; start++) {
      if (dp[start] === NONE) continue;
      if (keepWhole[curWord] && (start !== curStart || !atWordEnd)) continue;
      const partOfWord = start !== curStart || !atWordEnd;
      const score = dp[start] + cwrScore(s.slice(start, i), known, partOfWord) + repeatBonus(start, i);
      if (score > dp[i]) { dp[i] = score; cut[i] = start; }
    }
    // Blocks crossing spaces: gluing a broken callsign back together
    for (let start = Math.max(0, i - CWR_MAX_CALL); start < curStart; start++) {
      if (dp[start] === NONE) continue;
      const block = s.slice(start, i);
      if (!cwrValidCall(block)) continue;
      const pieces = [];
      let pieceStart = start;
      for (let k = start + 1; k <= i; k++) {
        if (k === i || wordId[k] !== wordId[k - 1]) { pieces.push(s.slice(pieceStart, k)); pieceStart = k; }
      }
      if (pieces.some(cwrRecognized)) continue;
      let touched = false;
      for (let w = wordId[start]; w <= wordId[i - 1]; w++) if (cwrRecognized(words[w])) { touched = true; break; }
      if (touched || !cutsAllowed(start, i)) continue;
      const score = dp[start] + cwrScore(block, known, false) - CWR_SPACE_COST * (pieces.length - 1) +
        repeatBonus(start, i);
      if (score > dp[i]) { dp[i] = score; cut[i] = start; }
    }
  }
  const result = [];
  for (let pos = n; pos > 0; pos = cut[pos]) result.push(s.slice(cut[pos], pos));
  return result.reverse();
}
function cwrEditDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j), cur = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j] + 1, cur[j - 1] + 1);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}
function cwrWindowCalls(words, i) {
  const out = [];
  for (let j = Math.max(0, i - CWR_VOTE_WORDS); j <= Math.min(words.length - 1, i + CWR_VOTE_WORDS); j++) {
    if (cwrValidCall(words[j])) out.push(words[j]);
  }
  return out;
}
function cwrSupport(x, window) { return window.filter((y) => cwrEditDistance(x, y) <= 1).length; }
// Callsigns with strictly more one-edit variants in their window than any of their one-edit neighbours
function cwrDominant(words) {
  const dominant = new Set();
  words.forEach((x, i) => {
    if (!cwrValidCall(x)) return;
    const window = cwrWindowCalls(words, i), sx = cwrSupport(x, window);
    if (sx < 2) return;
    if (window.every((y) => y === x || cwrEditDistance(x, y) !== 1 || cwrSupport(y, window) < sx)) dominant.add(x);
  });
  return dominant;
}
function cwrVote(words, known) {
  const original = words.slice();
  original.forEach((y, i) => {
    if (!cwrValidCall(y) || known(y)) return;
    const counts = new Map();
    cwrWindowCalls(original, i).forEach((c) => counts.set(c, (counts.get(c) || 0) + 1));
    let chosen = null, max = Math.max(1, counts.get(y) || 0), tie = false;
    counts.forEach((count, x) => {
      if (x === y || count < 2 || cwrEditDistance(x, y) !== 1) return;
      if (count > max) { chosen = x; max = count; tie = false; }
      else if (count === max && chosen !== null) tie = true;
    });
    if (chosen !== null && !tie) words[i] = chosen;
  });
}
function cwrRepair(text, known) {
  if (!text || !text.trim()) return text;
  const clean = text.trim().toUpperCase();
  let words = cwrSegment(clean, known);
  const dominant = cwrDominant(words);
  if (dominant.size) words = cwrSegment(clean, (c) => known(c) || dominant.has(c));
  cwrVote(words, known);
  return words.join(' ');
}
// Cut into transmissions (before a CQ that does not follow a CQ, after K / KN / BK / SK / AR, at most every 100
// words), each repaired once and memoized: only the last, still growing transmission is repaired again
function cwrRepairByTransmission(text, known, cache) {
  if (!text || !text.trim()) return text;
  const words = text.split(' ').filter(Boolean), out = [];
  let start = 0;
  for (let i = 1; i <= words.length; i++) {
    const cutHere = i === words.length || CWR_TX_ENDS.has(words[i - 1]) ||
      (words[i] === 'CQ' && words[i - 1] !== 'CQ') || i - start >= CWR_MAX_TX_WORDS;
    if (!cutHere) continue;
    const chunk = words.slice(start, i).join(' ');
    let fixed = cache.get(chunk);
    if (fixed === undefined) {
      fixed = cwrRepair(chunk, known);
      if (cache.size > 5000) cache.clear();
      cache.set(chunk, fixed);
    }
    out.push(fixed);
    start = i;
  }
  return out.join(' ');
}
// ---- end of CwTextRepair JavaScript port ----

// In MASTER.SCP (this page has no LoTW list)
function cwrKnown(word) {
  if (!hamCallData || !hamCallData.master) return false;
  const c = hamCallParse(word, hamCallData.cty);
  return !!c && hamCallData.master.contains(c);
}
const cwrCache = new Map();
// The panel's text, line by line (a new line at QSY / a pause), spaces at the ends kept
function cwrRepairText(text) {
  return String(text || '').split('\n').map((line) => {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(line);
    return m[2] ? m[1] + cwrRepairByTransmission(m[2].replace(/\s+/g, ' '), cwrKnown, cwrCache) + m[3] : line;
  }).join('\n');
}
