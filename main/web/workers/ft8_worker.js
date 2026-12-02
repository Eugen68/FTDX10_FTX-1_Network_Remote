// SPDX-License-Identifier: GPL-3.0-only
// ---- FT8 decoder: runs in a Web Worker so that the 1-2 s of heavy computation per slot does not
// stall audio playback and the UI. This block is plain text for the page (type=text/plain) and is
// loaded into a Worker through a Blob URL (CSP: worker-src blob:).
const FT8_SAMPLE_RATE = 6400;
const FT8_SLOT_SAMPLES = FT8_SAMPLE_RATE * 15;

// FT8 Protocol Constants
const FT8_COSTAS = [3, 1, 4, 0, 6, 5, 2];
const FT8_GRAY_MAP = [0, 1, 3, 2, 6, 4, 5, 7];
const FT8_GRAY_INV = (() => { const g = new Array(8); for (let t = 0; t < 8; t++) g[FT8_GRAY_MAP[t]] = t; return g; })(); // Inverse FT8 Gray map: Tone (0..7) -> 3-bit binary (0..7)
const FT8_TONE_SPACING = 6.25; // Hz
const FT8_SYM_SAMPLES = 1024;  // 0.160s @ 6400Hz
const FT8_CRC_POLY = 0x2757;

// Precomputed Hann Window & FFT Tables for 1024-point FFT
const FT8_HANN = new Float32Array(1024);
for (let i = 0; i < 1024; i++) {
  FT8_HANN[i] = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * i / 1023.0));
}

const FFT_COS = new Float32Array(512);
const FFT_SIN = new Float32Array(512);
for (let i = 0; i < 512; i++) {
  FFT_COS[i] = Math.cos(-2.0 * Math.PI * i / 1024.0);
  FFT_SIN[i] = Math.sin(-2.0 * Math.PI * i / 1024.0);
}

function fft1024(re, im) {
  // Bit-reversal permutation
  let j = 0;
  for (let i = 0; i < 1024; i++) {
    if (i < j) {
      let tr = re[i]; re[i] = re[j]; re[j] = tr;
      let ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
    let m = 512;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  // Cooley-Tukey Radix-2 stages
  for (let step = 2; step <= 1024; step <<= 1) {
    const half = step >> 1;
    const kStep = 1024 / step;
    for (let i = 0; i < 1024; i += step) {
      for (let k = 0; k < half; k++) {
        const idx = k * kStep;
        const wRe = FFT_COS[idx];
        const wIm = FFT_SIN[idx];
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + half] * wRe - im[i + k + half] * wIm;
        const vIm = re[i + k + half] * wIm + im[i + k + half] * wRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
      }
    }
  }
}

// LDPC(174, 91) Parity Check Matrices from WSJT-X / ft8_lib
const LDPC_NM = new Uint8Array([4, 31, 59, 91, 92, 96, 153, 5, 32, 60, 93, 115, 146, 0, 6, 24, 61, 94, 122, 151, 0, 7, 33, 62, 95, 96, 143, 0, 8, 25, 63, 83, 93, 96, 148, 6, 32, 64, 97, 126, 138, 0, 5, 34, 65, 78, 98, 107, 154, 9, 35, 66, 99, 139, 146, 0, 10, 36, 67, 100, 107, 126, 0, 11, 37, 67, 87, 101, 139, 158, 12, 38, 68, 102, 105, 155, 0, 13, 39, 69, 103, 149, 162, 0, 8, 40, 70, 82, 104, 114, 145, 14, 41, 71, 88, 102, 123, 156, 15, 42, 59, 106, 123, 159, 0, 1, 33, 72, 106, 107, 157, 0, 16, 43, 73, 108, 141, 160, 0, 17, 37, 74, 81, 109, 131, 154, 11, 44, 75, 110, 121, 166, 0, 45, 55, 64, 111, 130, 161, 173, 8, 46, 71, 112, 119, 166, 0, 18, 36, 76, 89, 113, 114, 143, 19, 38, 77, 104, 116, 163, 0, 20, 47, 70, 92, 138, 165, 0, 2, 48, 74, 113, 128, 160, 0, 21, 45, 78, 83, 117, 121, 151, 22, 47, 58, 118, 127, 164, 0, 16, 39, 62, 112, 134, 158, 0, 23, 43, 79, 120, 131, 145, 0, 19, 35, 59, 73, 110, 125, 161, 20, 36, 63, 94, 136, 161, 0, 14, 31, 79, 98, 132, 164, 0, 3, 44, 80, 124, 127, 169, 0, 19, 46, 81, 117, 135, 167, 0, 7, 49, 58, 90, 100, 105, 168, 12, 50, 61, 118, 119, 144, 0, 13, 51, 64, 114, 118, 157, 0, 24, 52, 76, 129, 148, 149, 0, 25, 53, 69, 90, 101, 130, 156, 20, 46, 65, 80, 120, 140, 170, 21, 54, 77, 100, 140, 171, 0, 35, 82, 133, 142, 171, 174, 0, 14, 30, 83, 113, 125, 170, 0, 4, 29, 68, 120, 134, 173, 0, 1, 4, 52, 57, 86, 136, 152, 26, 51, 56, 91, 122, 137, 168, 52, 84, 110, 115, 145, 168, 0, 7, 50, 81, 99, 132, 173, 0, 23, 55, 67, 95, 172, 174, 0, 26, 41, 77, 109, 141, 148, 0, 2, 27, 41, 61, 62, 115, 133, 27, 40, 56, 124, 125, 126, 0, 18, 49, 55, 124, 141, 167, 0, 6, 33, 85, 108, 116, 156, 0, 28, 48, 70, 85, 105, 129, 158, 9, 54, 63, 131, 147, 155, 0, 22, 53, 68, 109, 121, 174, 0, 3, 13, 48, 78, 95, 123, 0, 31, 69, 133, 150, 155, 169, 0, 12, 43, 66, 89, 97, 135, 159, 5, 39, 75, 102, 136, 167, 0, 2, 54, 86, 101, 135, 164, 0, 15, 56, 87, 108, 119, 171, 0, 10, 44, 82, 91, 111, 144, 149, 23, 34, 71, 94, 127, 153, 0, 11, 49, 88, 92, 142, 157, 0, 29, 34, 87, 97, 147, 162, 0, 30, 50, 60, 86, 137, 142, 162, 10, 53, 66, 84, 112, 128, 165, 22, 57, 85, 93, 140, 159, 0, 28, 32, 72, 103, 132, 166, 0, 28, 29, 84, 88, 117, 143, 150, 1, 26, 45, 80, 128, 147, 0, 17, 27, 89, 103, 116, 153, 0, 51, 57, 98, 163, 165, 172, 0, 21, 37, 73, 138, 152, 169, 0, 16, 47, 76, 130, 137, 154, 0, 3, 24, 30, 72, 104, 139, 0, 9, 40, 90, 106, 134, 151, 0, 15, 58, 60, 74, 111, 150, 163, 18, 42, 79, 144, 146, 152, 0, 25, 38, 65, 99, 122, 160, 0, 17, 42, 75, 129, 170, 172, 0]);
const LDPC_MN = new Uint8Array([16, 45, 73, 25, 51, 62, 33, 58, 78, 1, 44, 45, 2, 7, 61, 3, 6, 54, 4, 35, 48, 5, 13, 21, 8, 56, 79, 9, 64, 69, 10, 19, 66, 11, 36, 60, 12, 37, 58, 14, 32, 43, 15, 63, 80, 17, 28, 77, 18, 74, 83, 22, 53, 81, 23, 30, 34, 24, 31, 40, 26, 41, 76, 27, 57, 70, 29, 49, 65, 3, 38, 78, 5, 39, 82, 46, 50, 73, 51, 52, 74, 55, 71, 72, 44, 67, 72, 43, 68, 78, 1, 32, 59, 2, 6, 71, 4, 16, 54, 7, 65, 67, 8, 30, 42, 9, 22, 31, 10, 18, 76, 11, 23, 82, 12, 28, 61, 13, 52, 79, 14, 50, 51, 15, 81, 83, 17, 29, 60, 19, 33, 64, 20, 26, 73, 21, 34, 40, 24, 27, 77, 25, 55, 58, 35, 53, 66, 36, 48, 68, 37, 46, 75, 38, 45, 47, 39, 57, 69, 41, 56, 62, 20, 49, 53, 46, 52, 63, 45, 70, 75, 27, 35, 80, 1, 15, 30, 2, 68, 80, 3, 36, 51, 4, 28, 51, 5, 31, 56, 6, 20, 37, 7, 40, 82, 8, 60, 69, 9, 10, 49, 11, 44, 57, 12, 39, 59, 13, 24, 55, 14, 21, 65, 16, 71, 78, 17, 30, 76, 18, 25, 80, 19, 61, 83, 22, 38, 77, 23, 41, 50, 7, 26, 58, 29, 32, 81, 33, 40, 73, 18, 34, 48, 13, 42, 64, 5, 26, 43, 47, 69, 72, 54, 55, 70, 45, 62, 68, 10, 63, 67, 14, 66, 72, 22, 60, 74, 35, 39, 79, 1, 46, 64, 1, 24, 66, 2, 5, 70, 3, 31, 65, 4, 49, 58, 1, 4, 5, 6, 60, 67, 7, 32, 75, 8, 48, 82, 9, 35, 41, 10, 39, 62, 11, 14, 61, 12, 71, 74, 13, 23, 78, 11, 35, 55, 15, 16, 79, 7, 9, 16, 17, 54, 63, 18, 50, 57, 19, 30, 47, 20, 64, 80, 21, 28, 69, 22, 25, 43, 13, 22, 37, 2, 47, 51, 23, 54, 74, 26, 34, 72, 27, 36, 37, 21, 36, 63, 29, 40, 44, 19, 26, 57, 3, 46, 82, 14, 15, 58, 33, 52, 53, 30, 43, 52, 6, 9, 52, 27, 33, 65, 25, 69, 73, 38, 55, 83, 20, 39, 77, 18, 29, 56, 32, 48, 71, 42, 51, 59, 28, 44, 79, 34, 60, 62, 31, 45, 61, 46, 68, 77, 6, 24, 76, 8, 10, 78, 40, 41, 70, 17, 50, 53, 42, 66, 68, 4, 22, 72, 36, 64, 81, 13, 29, 47, 2, 8, 81, 56, 67, 73, 5, 38, 50, 12, 38, 64, 59, 72, 80, 3, 26, 79, 45, 76, 81, 1, 65, 74, 7, 18, 77, 11, 56, 59, 14, 39, 54, 16, 37, 66, 10, 28, 55, 15, 60, 70, 17, 25, 82, 20, 30, 31, 12, 67, 68, 23, 75, 80, 27, 32, 62, 24, 69, 75, 19, 21, 71, 34, 53, 61, 35, 46, 47, 33, 59, 76, 40, 43, 83, 41, 42, 63, 49, 75, 83, 20, 44, 48, 42, 49, 57]);
const LDPC_NUM_ROWS = new Uint8Array([7, 6, 6, 6, 7, 6, 7, 6, 6, 7, 6, 6, 7, 7, 6, 6, 6, 7, 6, 7, 6, 7, 6, 6, 6, 7, 6, 6, 6, 7, 6, 6, 6, 6, 7, 6, 6, 6, 7, 7, 6, 6, 6, 6, 7, 7, 6, 6, 6, 6, 7, 6, 6, 6, 7, 6, 6, 6, 6, 7, 6, 6, 6, 7, 6, 6, 6, 7, 7, 6, 6, 7, 6, 6, 6, 6, 6, 6, 6, 7, 6, 6, 6]);

// Parity Check equations verifier
function ldpcCheck(plain) {
  let errors = 0;
  for (let m = 0; m < 83; m++) {
    let p = 0;
    const count = LDPC_NUM_ROWS[m];
    const base = m * 7;
    for (let i = 0; i < count; i++) {
      p ^= plain[LDPC_NM[base + i] - 1];
    }
    if (p !== 0) errors++;
  }
  return errors;
}

// Belief Propagation (Sum-Product) LDPC Decoder
function bpDecode(llr, maxIters = 35) {
  const N = 174, M = 83;
  const tov = new Float32Array(N * 3);
  const toc = new Float32Array(M * 7);
  const plain = new Uint8Array(N);
  let minErrors = M;

  for (let iter = 0; iter < maxIters; iter++) {
    // Hard decision guess: LLR = ln(P0/P1) -> < 0 means bit 1
    for (let n = 0; n < N; n++) {
      const idx = n * 3;
      plain[n] = (llr[n] + tov[idx] + tov[idx + 1] + tov[idx + 2] < 0) ? 1 : 0;
    }

    const err = ldpcCheck(plain);
    if (err < minErrors) {
      minErrors = err;
      if (err === 0) break; // Perfect match found!
    }

    // Variable nodes to Check nodes
    for (let m = 0; m < M; m++) {
      const count = LDPC_NUM_ROWS[m];
      const mBase = m * 7;
      for (let nIdx = 0; nIdx < count; nIdx++) {
        const n = LDPC_NM[mBase + nIdx] - 1;
        let tnm = llr[n];
        const nBase = n * 3;
        for (let mIdx = 0; mIdx < 3; mIdx++) {
          if (LDPC_MN[nBase + mIdx] - 1 !== m) {
            tnm += tov[nBase + mIdx];
          }
        }
        toc[mBase + nIdx] = Math.tanh(Math.max(-20, Math.min(20, tnm / 2.0)));
      }
    }

    // Check nodes to Variable nodes
    for (let n = 0; n < N; n++) {
      const nBase = n * 3;
      for (let mIdx = 0; mIdx < 3; mIdx++) {
        const m = LDPC_MN[nBase + mIdx] - 1;
        let tmn = 1.0;
        const count = LDPC_NUM_ROWS[m];
        const mBase = m * 7;
        for (let nIdx = 0; nIdx < count; nIdx++) {
          if (LDPC_NM[mBase + nIdx] - 1 !== n) {
            tmn *= toc[mBase + nIdx];
          }
        }
        tmn = Math.max(-0.999999, Math.min(0.999999, tmn));
        tov[nBase + mIdx] = 2.0 * Math.atanh(tmn);
      }
    }
  }

  return { plain, errors: minErrors };
}

// 14-bit CRC calculation
function computeCrc14(dataBytes, numBits) {
  let remainder = 0;
  let byteIdx = 0;
  const topBit = 1 << 13;
  for (let bit = 0; bit < numBits; bit++) {
    if (bit % 8 === 0) {
      remainder ^= (dataBytes[byteIdx] << 6);
      byteIdx++;
    }
    if (remainder & topBit) {
      remainder = ((remainder << 1) ^ FT8_CRC_POLY) & 0x3FFF;
    } else {
      remainder = (remainder << 1) & 0x3FFF;
    }
  }
  return remainder;
}

// Character tables for WSJT-X 77-bit standard unpacker
const FT8_ALPHANUM_SPACE = ' 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const FT8_ALPHANUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const FT8_NUMERIC = '0123456789';
const FT8_LETTERS_SPACE = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const FT8_FREE_CHARS = ' 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ+-./?';
const FT8_NTOKENS = 2063592;
const FT8_MAX22 = 4194304;
const FT8_MAXGRID4 = 32400;

// Callsign hash tables (WSJT-X compatible). A non-standard callsign such as "JA1SHC/QRP" does not fit
// into 28 bits, so other messages carry only its 22-bit (or 12-bit) hash. Every callsign seen in full
// is remembered here so that later hashed references can be shown as "<JA1SHC/QRP>".
const FT8_HASH_CHARS = ' 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ/';
const ft8HashCalls = { 22: new Map(), 12: new Map() };

function ft8CallHash(call, bits) {
  let n58 = 0n;
  for (let i = 0; i < 11; i++) {
    const j = i < call.length ? FT8_HASH_CHARS.indexOf(call[i]) : 0;
    if (j < 0) return -1;
    n58 = n58 * 38n + BigInt(j);
  }
  const prod = (47055833459n * n58) & 0xFFFFFFFFFFFFFFFFn;
  return Number(prod >> BigInt(64 - bits));
}

function ft8SaveCall(call) {
  if (call.length < 3 || call.length > 11) return;
  for (const bits of [22, 12]) {
    const h = ft8CallHash(call, bits);
    if (h >= 0) {
      const m = ft8HashCalls[bits];
      m.delete(h);          // re-insert so the oldest entry is always first
      m.set(h, call);
      if (m.size > 2000) m.delete(m.keys().next().value);
    }
  }
}

function ft8HashedCall(hash, bits) {
  const call = ft8HashCalls[bits].get(hash);
  return call ? `<${call}>` : '<...>';
}

function unpack28(n28) {
  if (n28 < FT8_NTOKENS) {
    if (n28 === 0) return 'DE';
    if (n28 === 1) return 'QRZ';
    if (n28 === 2) return 'CQ';
    if (n28 <= 1002) return 'CQ ' + String(n28 - 3).padStart(3, '0');
    if (n28 <= 532443) {
      let n = n28 - 1003;
      const c4 = FT8_LETTERS_SPACE[n % 27]; n = Math.floor(n / 27);
      const c3 = FT8_LETTERS_SPACE[n % 27]; n = Math.floor(n / 27);
      const c2 = FT8_LETTERS_SPACE[n % 27]; n = Math.floor(n / 27);
      const c1 = FT8_LETTERS_SPACE[n % 27];
      return ('CQ ' + c1 + c2 + c3 + c4).trim();
    }
    return 'CQ';
  }
  n28 -= FT8_NTOKENS;
  if (n28 < FT8_MAX22) {
    return ft8HashedCall(n28, 22);
  }
  let n = n28 - FT8_MAX22;
  const c6 = FT8_LETTERS_SPACE[n % 27]; n = Math.floor(n / 27);
  const c5 = FT8_LETTERS_SPACE[n % 27]; n = Math.floor(n / 27);
  const c4 = FT8_LETTERS_SPACE[n % 27]; n = Math.floor(n / 27);
  const c3 = FT8_NUMERIC[n % 10]; n = Math.floor(n / 10);
  const c2 = FT8_ALPHANUM[n % 36]; n = Math.floor(n / 36);
  const c1 = FT8_ALPHANUM_SPACE[n % 37];
  let call = (c1 + c2 + c3 + c4 + c5 + c6).trim();
  if (call.startsWith('3D0') && call.length > 3) call = '3DA0' + call.slice(3);
  else if (call.length > 1 && call[0] === 'Q' && call[1] >= 'A' && call[1] <= 'Z') call = '3X' + call.slice(1);
  ft8SaveCall(call);
  return call;
}

function unpackGrid(igrid4, ir) {
  if (igrid4 <= FT8_MAXGRID4) {
    let n = igrid4;
    const d4 = String(n % 10); n = Math.floor(n / 10);
    const d3 = String(n % 10); n = Math.floor(n / 10);
    const d2 = String.fromCharCode(65 + (n % 18)); n = Math.floor(n / 18);
    const d1 = String.fromCharCode(65 + (n % 18));
    const grid = d1 + d2 + d3 + d4;
    return ir > 0 ? 'R ' + grid : grid;
  }
  const irpt = igrid4 - FT8_MAXGRID4;
  if (irpt === 1) return '';
  if (irpt === 2) return 'RRR';
  if (irpt === 3) return 'RR73';
  if (irpt === 4) return '73';
  const rpt = irpt - 35;
  const rptStr = (rpt >= 0 ? '+' : '') + String(rpt).padStart(2, '0');
  return ir > 0 ? 'R' + rptStr : rptStr;
}

function unpackFt8Payload(plain) {
  function getBits(start, len) {
    let val = 0;
    for (let i = start; i < start + len; i++) {
      val = (val << 1) | plain[i];
    }
    return val;
  }

  const i3 = getBits(74, 3);
  if (i3 === 1 || i3 === 2) {
    // Standard Type 1 / Type 2 Message (77 bits: n28a[28] + ipa[1] + n28b[28] + ipb[1] + ir[1] + igrid4[15] + i3[3])
    const n28a = getBits(0, 28);
    const ipa = plain[28];
    const n28b = getBits(29, 28);
    const ipb = plain[57];
    const ir = plain[58];
    const igrid4 = getBits(59, 15);

    // ipa / ipb: "/R" suffix for Type 1, "/P" suffix for Type 2
    const suffix = i3 === 1 ? '/R' : '/P';
    const call1 = unpack28(n28a) + (ipa ? suffix : '');
    const call2 = unpack28(n28b) + (ipb ? suffix : '');
    const extra = unpackGrid(igrid4, ir);
    return `${call1} ${call2} ${extra}`.trim();
  } else if (i3 === 4) {
    // Type 4, non-standard callsign: h12[12] + n58[58] + iflip[1] + nrpt[2] + icq[1] + i3[3].
    // The full callsign (up to 11 chars) is sent; the other station is only a 12-bit hash.
    const h12 = getBits(0, 12);
    let n58 = 0n;
    for (let b = 12; b < 70; b++) {
      n58 = (n58 << 1n) | BigInt(plain[b]);
    }
    const iflip = plain[70];
    const nrpt = getBits(71, 2);
    const icq = plain[73];
    let c11 = '';
    for (let i = 0; i < 11; i++) {
      c11 = FT8_HASH_CHARS[Number(n58 % 38n)] + c11;
      n58 /= 38n;
    }
    c11 = c11.trim();
    ft8SaveCall(c11);
    if (icq) return `CQ ${c11}`;
    const hashed = ft8HashedCall(h12, 12);
    const first = iflip ? c11 : hashed;
    const second = iflip ? hashed : c11;
    return `${first} ${second} ${['', 'RRR', 'RR73', '73'][nrpt]}`.trim();
  } else if (i3 === 0) {
    const n3 = getBits(71, 3);
    if (n3 === 0) {
      // Free Text (up to 13 chars)
      let val = 0n;
      for (let b = 0; b < 71; b++) {
        val = (val << 1n) | BigInt(plain[b]);
      }
      let res = '';
      for (let i = 0; i < 13; i++) {
        const c = Number(val % 42n);
        val /= 42n;
        res = FT8_FREE_CHARS[c] + res;
      }
      return res.trim();
    } else if (n3 === 5) {
      // Telemetry (18 hex digits)
      let hex = '';
      for (let i = 0; i < 71; i += 4) {
        const h = getBits(i, Math.min(4, 71 - i));
        hex += h.toString(16).toUpperCase();
      }
      return `TLM ${hex}`;
    }
  }
  return null;
}


// ---- Fine synchronisation + coherent demodulation -------------------------------------------
// The coarse search above works on a 6.25 Hz / 40 ms grid with a Hann window, which costs several
// dB for signals that fall between grid points. For each candidate the audio is mixed down to a
// complex 400 Hz baseband (64 samples per symbol), then frequency and time are refined and every
// symbol is demodulated with a rectangular window (orthogonal tones, no window loss).
const FT8_MAX_START_SLICE = 56;                // latest frame start searched: 56 * 0.04 s = 2.24 s
const FT8_MIN_COSTAS_RATIO = 3.5;              // candidates below this contrast are not worth an LDPC run
const FT8_BB_DECIM = 16;                       // 6400 Hz -> 400 Hz
const FT8_BB_SYM = 64;                         // baseband samples per symbol
const FT8_BB_RATE = FT8_SAMPLE_RATE / FT8_BB_DECIM;
const FT8_TONE_COS = new Float32Array(FT8_BB_SYM);
const FT8_TONE_SIN = new Float32Array(FT8_BB_SYM);
for (let i = 0; i < FT8_BB_SYM; i++) {
  FT8_TONE_COS[i] = Math.cos(2.0 * Math.PI * i / FT8_BB_SYM);
  FT8_TONE_SIN[i] = -Math.sin(2.0 * Math.PI * i / FT8_BB_SYM);
}

// Anti-alias FIR for the 16:1 decimation: Hann-windowed sinc, 180 Hz cutoff, 96 taps. Pass band covers
// the 8 tones (0..44 Hz) and everything that would alias onto them (>= ~310 Hz away) is rejected.
// A plain average over 16 samples has nulls only at exact multiples of 400 Hz, so a strong signal
// 800 Hz away leaked in and was decoded under the wrong frequency.
const FT8_BB_TAPS = 96;
const FT8_BB_FIR = new Float32Array(FT8_BB_TAPS);
(() => {
  const fc = 180.0 / FT8_SAMPLE_RATE;
  let sum = 0;
  for (let k = 0; k < FT8_BB_TAPS; k++) {
    const x = k - (FT8_BB_TAPS - 1) / 2.0;
    const sinc = Math.abs(x) < 1e-9 ? 2.0 * fc : Math.sin(2.0 * Math.PI * fc * x) / (Math.PI * x);
    const win = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * (k + 0.5) / FT8_BB_TAPS);
    FT8_BB_FIR[k] = sinc * win;
    sum += FT8_BB_FIR[k];
  }
  for (let k = 0; k < FT8_BB_TAPS; k++) FT8_BB_FIR[k] /= sum;
})();

function ft8Downconvert(audio, f0Hz) {
  const total = audio.length;
  const n = Math.floor(total / FT8_BB_DECIM);
  // 1. mix to baseband at the full 6400 Hz rate
  const mr = new Float32Array(total);
  const mi = new Float32Array(total);
  const w = 2.0 * Math.PI * f0Hz / FT8_SAMPLE_RATE;
  const stepR = Math.cos(w), stepI = -Math.sin(w);   // phasor e^{-jw}
  let pr = 1.0, pi = 0.0;
  for (let i = 0; i < total; i++) {
    mr[i] = audio[i] * pr;
    mi[i] = audio[i] * pi;
    const nr = pr * stepR - pi * stepI;
    pi = pr * stepI + pi * stepR;
    pr = nr;
    if ((i & 1023) === 1023) { const mag = Math.sqrt(pr * pr + pi * pi); pr /= mag; pi /= mag; }
  }
  // 2. low-pass + decimate; output m is centred on input sample 16m + 8 (same alignment as a 16-sample average)
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  const half = FT8_BB_TAPS >> 1;
  for (let m = 0; m < n; m++) {
    const c0 = m * FT8_BB_DECIM + (FT8_BB_DECIM >> 1) - half;
    let sr = 0, si = 0;
    for (let k = 0; k < FT8_BB_TAPS; k++) {
      const idx = c0 + k;
      if (idx < 0 || idx >= total) continue;
      sr += mr[idx] * FT8_BB_FIR[k];
      si += mi[idx] * FT8_BB_FIR[k];
    }
    re[m] = sr;
    im[m] = si;
  }
  return { re, im, n };
}

// Rotate the baseband by -dfHz
function ft8Shift(bb, dfHz) {
  const re = new Float32Array(bb.n);
  const im = new Float32Array(bb.n);
  const w = 2.0 * Math.PI * dfHz / FT8_BB_RATE;
  const stepR = Math.cos(w), stepI = -Math.sin(w);
  let pr = 1.0, pi = 0.0;
  for (let m = 0; m < bb.n; m++) {
    re[m] = bb.re[m] * pr - bb.im[m] * pi;
    im[m] = bb.re[m] * pi + bb.im[m] * pr;
    const nr = pr * stepR - pi * stepI;
    pi = pr * stepI + pi * stepR;
    pr = nr;
    if ((m & 255) === 255) { const mag = Math.sqrt(pr * pr + pi * pi); pr /= mag; pi /= mag; }
  }
  return { re, im, n: bb.n };
}

// Power of one tone in one symbol starting at baseband sample `start`
function ft8TonePower(z, start, tone) {
  let sr = 0, si = 0;
  let ph = 0;
  for (let i = 0; i < FT8_BB_SYM; i++) {
    const zr = z.re[start + i], zi = z.im[start + i];
    sr += zr * FT8_TONE_COS[ph] - zi * FT8_TONE_SIN[ph];
    si += zr * FT8_TONE_SIN[ph] + zi * FT8_TONE_COS[ph];
    ph = (ph + tone) & (FT8_BB_SYM - 1);
  }
  return sr * sr + si * si;
}

// Complex amplitude of one tone in one symbol -> out[0]=re, out[1]=im
function ft8ToneAmp(z, start, tone, out) {
  let sr = 0, si = 0;
  let ph = 0;
  for (let i = 0; i < FT8_BB_SYM; i++) {
    const zr = z.re[start + i], zi = z.im[start + i];
    sr += zr * FT8_TONE_COS[ph] - zi * FT8_TONE_SIN[ph];
    si += zr * FT8_TONE_SIN[ph] + zi * FT8_TONE_COS[ph];
    ph = (ph + tone) & (FT8_BB_SYM - 1);
  }
  out[0] = sr; out[1] = si;
}

// Soft bits from nsym (1..3) consecutive symbols combined coherently: 8^nsym hypotheses per group.
// Returns Float32Array(174) or null. Groups never straddle the middle Costas block.
function ft8SoftBits(z, fineStart, nsym, gray) {
  const out = new Float32Array(174);
  const nh = 1 << (3 * nsym);
  const amp = new Float32Array(3 * 8 * 2);
  const tmp = new Float32Array(2);
  const pw = new Float32Array(nh);
  let bitIdx = 0;
  for (const [first, count] of [[7, 29], [43, 29]]) {
    for (let g = 0; g < count; g += nsym) {
      const n = Math.min(nsym, count - g);
      for (let j = 0; j < n; j++) {
        const st = fineStart + (first + g + j) * FT8_BB_SYM;
        if (st + FT8_BB_SYM > z.n) return null;
        for (let t = 0; t < 8; t++) {
          ft8ToneAmp(z, st, t, tmp);
          amp[(j * 8 + t) * 2] = tmp[0];
          amp[(j * 8 + t) * 2 + 1] = tmp[1];
        }
      }
      const nhg = 1 << (3 * n);
      for (let h = 0; h < nhg; h++) {
        let re = 0, im = 0;
        for (let j = 0; j < n; j++) {
          const val = (h >> (3 * (n - 1 - j))) & 7;      // Gray-decoded 3-bit value of symbol j
          const tone = gray[val];
          re += amp[(j * 8 + tone) * 2];
          im += amp[(j * 8 + tone) * 2 + 1];
        }
        pw[h] = re * re + im * im;
      }
      for (let b = 0; b < 3 * n; b++) {
        let m0 = 0, m1 = 0;
        const mask = 1 << (3 * n - 1 - b);
        for (let h = 0; h < nhg; h++) {
          if (h & mask) { if (pw[h] > m1) m1 = pw[h]; } else { if (pw[h] > m0) m0 = pw[h]; }
        }
        out[bitIdx++] = Math.sqrt(m0) - Math.sqrt(m1);
      }
    }
  }
  return bitIdx === 174 ? out : null;
}

// Returns { dfHz, start, z } maximising the Costas power, or null
function ft8FineSync(bb, coarseStart) {
  let best = null;
  const lastStart = bb.n - 79 * FT8_BB_SYM;
  const shifted = [];
  for (let df = -4; df <= 4; df++) shifted.push(ft8Shift(bb, df));
  for (let di = 0; di < shifted.length; di++) {
    const z = shifted[di];
    for (let d = coarseStart - 20; d <= coarseStart + 20; d++) {
      if (d < 0 || d > lastStart) continue;
      let score = 0;
      for (let blk = 0; blk < 3; blk++) {
        for (let k = 0; k < 7; k++) {
          score += ft8TonePower(z, d + (blk * 36 + k) * FT8_BB_SYM, FT8_COSTAS[k]);
        }
      }
      if (!best || score > best.score) best = { score, dfHz: di - 4, start: d, z, ratio: 0 };
    }
  }
  if (best) {
    // Costas contrast: power on the Costas tones / mean power of the other 7 tones in the same symbols.
    // Noise gives about 1 to 4, a real signal well above 6; used to skip hopeless candidates before LDPC.
    let other = 0;
    for (let blk = 0; blk < 3; blk++) {
      for (let k = 0; k < 7; k++) {
        const st = best.start + (blk * 36 + k) * FT8_BB_SYM;
        for (let t = 0; t < 8; t++) if (t !== FT8_COSTAS[k]) other += ft8TonePower(best.z, st, t);
      }
    }
    best.ratio = best.score / Math.max(1e-12, other / 7.0);
  }
  return best;
}

// Decode one slot: audio = FT8_SLOT_SAMPLES samples at 6400 Hz, aligned to the slot boundary.
// Returns [{ snr, dt, freq, msg }].
// opts (the quick pass of an automatic QSO): { fMin, fMax } limits the candidate search to that audio band
// (Hz), maxCand the candidates tried. A frame can already be decoded once its last data symbol (72) has
// arrived: the missing third Costas block only weakens the sync a little.
function ft8DecodeSlot(audio, opts = {}) {
  const bMin = Math.max(20, Math.floor((opts.fMin ?? 125) / FT8_TONE_SPACING));
  const bMax = Math.min(480, Math.ceil((opts.fMax ?? 3000) / FT8_TONE_SPACING));
  const maxCand = opts.maxCand ?? 200;
  // 1. High-Resolution STFT Spectrogram Generation (371 slices of 1024-pt FFT, step = 256 samples / 0.040s)
  const step = 256;
  const numSlices = Math.floor((FT8_SLOT_SAMPLES - 1024) / step);
  const numBins = 512; // 0..3200 Hz with 6.25 Hz resolution
  const spec = new Float32Array(numSlices * numBins);

  const reBuf = new Float32Array(1024);
  const imBuf = new Float32Array(1024);

  for (let s = 0; s < numSlices; s++) {
    const sOff = s * step;
    for (let i = 0; i < 1024; i++) {
      reBuf[i] = audio[sOff + i] * FT8_HANN[i];
      imBuf[i] = 0;
    }
    fft1024(reBuf, imBuf);
    const specRow = s * numBins;
    for (let b = 0; b < numBins; b++) {
      spec[specRow + b] = reBuf[b] * reBuf[b] + imBuf[b] * imBuf[b];
    }
  }

  // 2. 2D Costas Sync Candidate Search (frame start 0..2.24s after the slot boundary [tS: 0..56], Freq: 125Hz..3000Hz [b0: 20..480]).
  //    A frame starts 0.5s + DT after the boundary and the audio arrives late (radio -> USB -> ESP32 -> network -> browser),
  //    so the window has to reach well past the nominal 0.5s. 2.24s is the latest start whose 12.64s still fits in 15s.
  const candidates = [];
  for (let b0 = bMin; b0 <= bMax; b0++) {
    let bestScore = 0;
    let bestSlice = 0;
    // local noise floor for this frequency: mean power over all slices in the 8 tone bins
    let localPow = 0;
    for (let sl = 0; sl < numSlices; sl += 4) {
      for (let o = 0; o < 8; o++) localPow += spec[sl * numBins + b0 + o];
    }
    localPow = Math.max(1e-12, localPow / (Math.ceil(numSlices / 4) * 8));

    for (let tS = 0; tS <= FT8_MAX_START_SLICE; tS++) {
      let score = 0;
      for (let m = 0; m < 3; m++) {
        const sBase = m * 36;
        for (let k = 0; k < 7; k++) {
          const symK = sBase + k;
          const sliceIdx = tS + symK * 4;
          if (sliceIdx >= numSlices) continue;
          const tone = FT8_COSTAS[k];
          const pSig = spec[sliceIdx * numBins + b0 + tone];
          let pNoise = 0;
          for (let o = 0; o < 8; o++) {
            if (o !== tone) pNoise += spec[sliceIdx * numBins + b0 + o];
          }
          score += (pSig - pNoise / 7.0);
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestSlice = tS;
      }
    }

    if (bestScore > 0) {
      candidates.push({ b0: b0, slice: bestSlice, score: bestScore / localPow, freq: b0 * FT8_TONE_SPACING });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  // 3. Cluster and deduplicate candidates
  const filtered = [];
  for (const c of candidates) {
    const isNearby = filtered.some(f => Math.abs(f.b0 - c.b0) < 3 && Math.abs(f.slice - c.slice) < 6);
    if (!isNearby) {
      filtered.push(c);
      if (filtered.length >= maxCand) break; // Evaluate top 200 candidate signals (a busy 40 m slot needs more than 120)
    }
  }

  const results = [];
  const decodedMessages = new Set();
  const dataSyms = [];
  for (let i = 7; i <= 35; i++) dataSyms.push(i);
  for (let i = 43; i <= 71; i++) dataSyms.push(i);

  // 4. Soft demodulation, BP LDPC decoding, CRC-14 verification
  for (const cand of filtered) {
    const b0 = cand.b0;
    const tS = cand.slice;
    const log174 = new Float32Array(174);
    let logIdx = 0;
    let totalSigP = 0;
    let totalNoiseP = 0;

    const bb = ft8Downconvert(audio, cand.freq);
    const fine = ft8FineSync(bb, tS * 4 * 4);
    if (!fine) continue;
    cand.fineStart = fine.start;
    cand.fineDf = fine.dfHz;

    // SNR estimate from the single-symbol powers
    for (const symK of dataSyms) {
      const start = fine.start + symK * FT8_BB_SYM;
      if (start + FT8_BB_SYM > bb.n) break;
      let symSum = 0, maxP = 0;
      for (let tone = 0; tone < 8; tone++) {
        const p = ft8TonePower(fine.z, start, tone);
        symSum += p;
        if (p > maxP) maxP = p;
      }
      totalSigP += maxP;
      totalNoiseP += (symSum - maxP) / 7.0;
    }

    if (fine.ratio < FT8_MIN_COSTAS_RATIO) continue;

    // Try single-symbol soft bits first, then 2- and 3-symbol coherent combining
    let plain = null;
    for (const nsym of [1, 2, 3]) {
      const llr = ft8SoftBits(fine.z, fine.start, nsym, FT8_GRAY_INV);
      if (!llr) break;
      let mean = 0, sumSq = 0;
      for (let i = 0; i < 174; i++) mean += llr[i];
      mean /= 174;
      for (let i = 0; i < 174; i++) sumSq += (llr[i] - mean) ** 2;
      const std = Math.sqrt(sumSq / 174);
      const normFactor = 5.0 / Math.max(1e-6, std);
      for (let i = 0; i < 174; i++) llr[i] = (llr[i] - mean) * normFactor;
      const r = bpDecode(llr, 35);
      if (r.errors === 0) { plain = r.plain; break; }
    }
    if (!plain) continue;

    // Pack 91 bits
    const a91 = new Uint8Array(12);
    for (let i = 0; i < 91; i++) {
      if (plain[i]) {
        a91[Math.floor(i / 8)] |= (1 << (7 - (i % 8)));
      }
    }

    // CRC-14 check over 82 bits (77 payload bits + 5 zero bits)
    const extractedCrc = ((a91[9] & 0x07) << 11) | (a91[10] << 3) | (a91[11] >> 5);
    const a91Zero = new Uint8Array(a91);
    a91Zero[9] &= 0xF8;
    a91Zero[10] = 0;
    a91Zero[11] = 0;
    const computedCrc = computeCrc14(a91Zero, 82);

    if (extractedCrc !== computedCrc) continue;

    // Unpack payload message
    const msg = unpackFt8Payload(plain);
    if (!msg || msg.length < 3 || decodedMessages.has(msg)) continue;
    decodedMessages.add(msg);

    // Calculate DT and SNR
    // DT as WSJT-X shows it: frame start relative to 0.5 s after the slot boundary. It includes the
    // delay of the audio path, so with perfect clocks the median DT of the stations equals that delay.
    const dt = cand.fineStart / FT8_BB_RATE - 0.5;
    const avgSig = totalSigP / 58.0;
    const avgNoise = Math.max(1e-6, totalNoiseP / 58.0);
    const snrLinear = Math.max(0.001, (avgSig - avgNoise) / (avgNoise * (2500.0 / FT8_TONE_SPACING)));
    const snrDb = Math.max(-28, Math.min(22, Math.round(10 * Math.log10(snrLinear))));

    results.push({ snr: snrDb, dt, freq: Math.round(cand.freq), msg });
  }
  return results;

}

// ---- ft8-rs: the WSJT-X 3.0.1 decoder (via ft8ts, GPL-3.0, github.com/Eugen68/ft8-rs) built for WebAssembly
// (tools/ft8_wasm), served by the board as /ft8.wasm. Layouts from ft8-rs ffi/include/ft8.h. Depth 3: BP + OSD,
// signal subtraction, "CQ" and QSO a priori decoding (the QSO's calls), a7. Without it the decoder above runs.
const FT8W_OPTS = 48, FT8W_DEC = 272;
function ft8wMake(bytes) {
  const x = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
  const mem = () => x.memory.buffer;
  const cstr = (p, max) => {
    const b = new Uint8Array(mem(), p, max);
    let n = 0;
    while (n < max && b[n]) n++;
    return String.fromCharCode(...b.subarray(0, n));
  };
  const withStr = (str, fn) => {
    const bytes = new TextEncoder().encode((str || '') + '\0');
    const p = x.ft8w_alloc(bytes.length);
    new Uint8Array(mem(), p, bytes.length).set(bytes);
    try { return fn(p); } finally { x.ft8w_free(p, bytes.length); }
  };
  const optsP = x.ft8w_alloc(FT8W_OPTS), outP = x.ft8w_alloc(FT8W_DEC);
  let samplesP = 0, samplesCap = 0;
  const decoders = new Map();   // one per receiver and pass: its own call book and a7 history
  return {
    version: cstr(x.ft8_version(), 64),
    decode(key, audio, rate, { fLow = 200, fHigh = 3000, slotMs = -1, ap = null, depth = 3 } = {}) {
      if (!decoders.has(key)) decoders.set(key, x.ft8_decoder_new(0));
      const dec = decoders.get(key);
      if (audio.length * 4 > samplesCap) {
        if (samplesP) x.ft8w_free(samplesP, samplesCap);
        samplesCap = audio.length * 4;
        samplesP = x.ft8w_alloc(samplesCap);
      }
      new Float32Array(mem(), samplesP, audio.length).set(audio);
      x.ft8_options_default(0, optsP);
      const o = new DataView(mem());
      o.setUint32(optsP, rate, true);
      o.setUint32(optsP + 4, depth, true);  // 3, as WSJT-X "Deep" (2 for a quick pass over the whole band)
      o.setUint32(optsP + 8, 1, true);      // one thread (a Web Worker)
      o.setFloat64(optsP + 16, fLow, true);
      o.setFloat64(optsP + 24, fHigh, true);
      withStr(ap && ap.my, (my) => withStr(ap && ap.dx, (dx) =>
        x.ft8_decoder_set_ap(dec, my, dx, ap ? ap.progress : 0, ap ? ap.rxHz : 0, ap ? ap.txHz : 0)));
      if (x.ft8_decoder_decode(dec, samplesP, audio.length, optsP, BigInt(slotMs)) < 0) {
        throw new Error(cstr(x.ft8_last_error(), 256));
      }
      const results = [];
      while (x.ft8_decoder_next(dec, outP) === 1) {
        const v = new DataView(mem());
        results.push({ msg: cstr(outP + 72, 64), freq: Math.round(v.getFloat64(outP + 8, true)),
                       dt: v.getFloat64(outP + 16, true), snr: Math.round(v.getFloat64(outP + 24, true)),
                       ap: v.getInt32(outP + 48, true) });
      }
      return results;
    },
  };
}
let ft8w = null;

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (e) => {
    const job = e.data;
    if (job.wasm) {
      try {
        ft8w = ft8wMake(job.wasm);
        self.postMessage({ engine: 'ft8-rs ' + ft8w.version });
      } catch (err) {
        ft8w = null;
        self.postMessage({ engine: 'built-in', error: String(err && err.message || err) });
      }
      return;
    }
    const t0 = Date.now();
    let results = [];
    try {
      if (ft8w) {
        const opts = job.opts || {};
        results = ft8w.decode((job.quick ? 'q' : 'f') + job.idx, job.audio, FT8_SAMPLE_RATE,
          { fLow: opts.fMin ?? 200, fHigh: opts.fMax ?? 3000, slotMs: job.quick ? -1 : job.slotMs ?? -1, ap: job.ap,
            depth: opts.depth ?? 3 });
      } else {
        results = ft8DecodeSlot(job.audio, job.opts || {});
      }
    } catch (err) { /* a bad slot must not kill the worker */ }
    self.postMessage({ idx: job.idx, utc: job.utc, dialHz: job.dialHz, ms: Date.now() - t0, results, quick: !!job.quick });
  };
}
