'use strict';

/**
 * parakeetStt.cjs — main-process Parakeet TDT 0.6B v3 transcription on native
 * onnxruntime-node (multi-threaded CPU). Pure preprocessing (logMel) + TDT
 * greedy decoding (tdtGreedyDecode) + a lazy session wrapper (createParakeet).
 * ort is injected or loaded from the downloaded runtime (ortRuntime.load);
 * never a bare require('onnxruntime-node') (devDependency only).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SR = 16000;
const N_FFT = 512;
const WIN = 400;
const HOP = 160;
const N_MELS = 128;
const PREEMPH = 0.97;
const LOG_GUARD = 2 ** -24;
const N_BINS = N_FFT / 2 + 1;
const MAX_SYMBOLS_PER_FRAME = 10;
const MIN_SAMPLES = Math.round(0.2 * SR);
const DURATIONS = [0, 1, 2, 3, 4];

// ---- precomputed once per module -------------------------------------------
// Hann (symmetric=false like torch.hann_window periodic=False -> NeMo uses
// torch.hann_window(win, periodic=False)), centered inside n_fft.
const WINDOW = (() => {
  const w = new Float32Array(N_FFT);
  const off = (N_FFT - WIN) >> 1;
  for (let i = 0; i < WIN; i++) w[off + i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  return w;
})();

const BITREV = (() => {
  const bits = Math.log2(N_FFT);
  const r = new Uint16Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) {
    let x = i, y = 0;
    for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; }
    r[i] = y;
  }
  return r;
})();
const COS = new Float64Array(N_FFT / 2);
const SIN = new Float64Array(N_FFT / 2);
for (let i = 0; i < N_FFT / 2; i++) { COS[i] = Math.cos((2 * Math.PI * i) / N_FFT); SIN[i] = -Math.sin((2 * Math.PI * i) / N_FFT); }

function hzToMel(f) { // slaney
  return f < 1000 ? (3 * f) / 200 : 15 + (27 * Math.log(f / 1000)) / Math.log(6.4);
}
function melToHz(m) {
  return m < 15 ? (200 * m) / 3 : 1000 * Math.exp((Math.log(6.4) * (m - 15)) / 27);
}

/** Dense [N_MELS][N_BINS] slaney-normalized filterbank, stored sparse by row. */
const MEL_FB = (() => {
  const mMin = hzToMel(0), mMax = hzToMel(SR / 2);
  const hz = [];
  for (let i = 0; i < N_MELS + 2; i++) hz.push(melToHz(mMin + ((mMax - mMin) * i) / (N_MELS + 1)));
  const rows = [];
  for (let m = 0; m < N_MELS; m++) {
    const lo = hz[m], c = hz[m + 1], hi = hz[m + 2];
    const norm = 2 / (hi - lo);
    let start = -1; const w = [];
    for (let k = 0; k < N_BINS; k++) {
      const f = (k * SR) / N_FFT;
      const v = Math.max(0, Math.min((f - lo) / (c - lo), (hi - f) / (hi - c))) * norm;
      if (v > 0) { if (start < 0) start = k; w.push(v); } else if (start >= 0) break;
    }
    rows.push({ start: Math.max(start, 0), w: Float64Array.from(w) });
  }
  return rows;
})();

/** In-place iterative radix-2 FFT, O(n log n). */
function fft(re, im) {
  for (let i = 0; i < N_FFT; i++) {
    const j = BITREV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= N_FFT; size <<= 1) {
    const half = size >> 1, step = N_FFT / size;
    for (let s = 0; s < N_FFT; s += size) {
      for (let k = 0; k < half; k++) {
        const c = COS[k * step], sn = SIN[k * step];
        const a = s + k, b = a + half;
        const tr = re[b] * c - im[b] * sn, ti = re[b] * sn + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

/**
 * NeMo log-mel features. Returns { data: Float32Array [128 * frames] laid out
 * [mel][frame] (matches encoder input [1,128,frames]), frames }.
 * O(frames * n_fft log n_fft).
 * @param {Float32Array|number[]} samples 16 kHz mono
 */
function logMel(samples) {
  const n = samples.length;
  const pad = N_FFT / 2;
  const x = new Float64Array(n + 2 * pad);
  for (let i = 0; i < n; i++) x[pad + i] = i === 0 ? samples[0] : samples[i] - PREEMPH * samples[i - 1];
  const frames = 1 + Math.floor(n / HOP);
  const data = new Float32Array(N_MELS * frames);
  const re = new Float64Array(N_FFT), im = new Float64Array(N_FFT), pw = new Float64Array(N_BINS);
  for (let t = 0; t < frames; t++) {
    const s = t * HOP;
    for (let i = 0; i < N_FFT; i++) { const idx = s + i; re[i] = idx < x.length ? x[idx] * WINDOW[i] : 0; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < N_BINS; k++) pw[k] = re[k] * re[k] + im[k] * im[k];
    for (let m = 0; m < N_MELS; m++) {
      const { start, w } = MEL_FB[m];
      let acc = 0;
      for (let j = 0; j < w.length; j++) acc += w[j] * pw[start + j];
      data[m * frames + t] = Math.log(acc + LOG_GUARD);
    }
  }
  for (let m = 0; m < N_MELS; m++) {
    const o = m * frames;
    let mean = 0;
    for (let t = 0; t < frames; t++) mean += data[o + t];
    mean /= frames;
    let v = 0;
    for (let t = 0; t < frames; t++) { const d = data[o + t] - mean; v += d * d; }
    const std = frames > 1 ? Math.sqrt(v / (frames - 1)) : 0;
    const div = std + 1e-5;
    for (let t = 0; t < frames; t++) data[o + t] = (data[o + t] - mean) / div;
  }
  return { data, frames };
}

function argmax(a, from, to) {
  let best = from;
  for (let i = from + 1; i < to; i++) if (a[i] > a[best]) best = i;
  return best - from;
}

/**
 * TDT greedy decoding (as onnx-asr). O(T) joint calls: each call either
 * advances t by >= 1 or emits a token, and emissions per frame are capped at 10.
 * @param {{ encoderOut: Float32Array, frames: number,
 *   runJoint: (a: { frame: Float32Array, t: number, token: number, state: any }) => Promise<{ logits: ArrayLike<number>, state: any }>,
 *   vocab: string[], blankId: number, durations?: number[] }} o
 *   encoderOut is laid out [frames][D].
 * @returns {Promise<number[]>} emitted token ids
 */
async function tdtGreedyDecode({ encoderOut, frames, runJoint, vocab, blankId, durations = DURATIONS }) {
  const V = vocab.length;
  const D = frames > 0 ? encoderOut.length / frames : 0;
  const out = [];
  let state = null, token = blankId, t = 0, onFrame = 0;
  while (t < frames) {
    const frame = encoderOut.subarray(t * D, (t + 1) * D);
    const r = await runJoint({ frame, t, token, state });
    const tok = argmax(r.logits, 0, V);
    let step = durations[argmax(r.logits, V, V + durations.length)];
    if (tok !== blankId) {
      out.push(tok);
      token = tok;
      state = r.state;
      onFrame++;
      if (onFrame >= MAX_SYMBOLS_PER_FRAME && step < 1) step = 1;
    } else if (step === 0) {
      step = 1;
    }
    if (step > 0) { t += step; onFrame = 0; }
  }
  return out;
}

/** vocab.txt '<token> <id>' lines -> array indexed by id. Splits on the LAST space. */
function parseVocab(text) {
  const vocab = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const i = line.lastIndexOf(' ');
    if (i < 0) continue;
    vocab[Number(line.slice(i + 1))] = line.slice(0, i);
  }
  return vocab;
}

function detok(ids, vocab) {
  return ids.map((i) => vocab[i] ?? '').join('').replace(/▁/g, ' ').replace(/\s+/g, ' ').trim();
}

function err(code, msg, cause) {
  const e = new Error(msg);
  /** @type {any} */ (e).code = code;
  if (cause) /** @type {any} */ (e).cause = cause;
  return e;
}

/**
 * @param {{ dir: string, threads?: number, ort?: any, home?: string }} o
 */
function createParakeet({ dir, threads = 4, ort, home = os.homedir() }) {
  let loaded = null; // Promise of { ort, enc, dec, vocab, blankId }

  async function doLoad() {
    if (!dir || !fs.existsSync(dir)) throw err('PARAKEET_LOAD', `Parakeet model dir missing: ${dir}`);
    let o = ort;
    try {
      if (!o) o = require('./ortRuntime.cjs').load(home);
      const vocab = parseVocab(fs.readFileSync(path.join(dir, 'vocab.txt'), 'utf8'));
      const opts = { intraOpNumThreads: threads, executionProviders: ['cpu'] };
      const enc = await o.InferenceSession.create(path.join(dir, 'encoder-model.int8.onnx'), opts);
      let dec;
      try { dec = await o.InferenceSession.create(path.join(dir, 'decoder_joint-model.int8.onnx'), opts); }
      catch (e) { try { await enc.release?.(); } catch { /* ignore */ } throw e; }
      return { ort: o, enc, dec, vocab, blankId: vocab.length - 1 };
    } catch (e) {
      if (e && /** @type {any} */ (e).code === 'PARAKEET_LOAD') throw e;
      throw err('PARAKEET_LOAD', `Parakeet load failed: ${e && e.message}`, e);
    }
  }

  function ensure() {
    if (!loaded) loaded = doLoad().catch((e) => { loaded = null; throw e; });
    return loaded;
  }

  function stateShape(dec, name) {
    const meta = dec.inputMetadata;
    let dims;
    if (Array.isArray(meta)) dims = meta.find((m) => m && m.name === name)?.shape;
    else if (meta && meta[name]) dims = meta[name].dimensions || meta[name].shape;
    if (!Array.isArray(dims)) return [2, 1, 640];
    return dims.map((d) => (typeof d === 'number' && d > 0 ? d : 1));
  }

  async function transcribe(samples) {
    const t0 = Date.now();
    const m = await ensure();
    if (!samples || samples.length < MIN_SAMPLES) return { text: '', ms: Date.now() - t0 };
    const { ort: o, enc, dec, vocab, blankId } = m;
    try {
      const { data, frames } = logMel(samples);
      const [inSig, inLen] = enc.inputNames;
      const eo = await enc.run({
        [inSig]: new o.Tensor('float32', data, [1, N_MELS, frames]),
        [inLen]: new o.Tensor('int64', BigInt64Array.from([BigInt(frames)]), [1]),
      });
      const outName = enc.outputNames.find((n) => !/length/i.test(n)) || enc.outputNames[0];
      const lenName = enc.outputNames.find((n) => /length/i.test(n));
      const ten = eo[outName];
      const [, a, b] = ten.dims;
      const expT = Math.ceil(frames / 8);
      const transposed = Math.abs(a - expT) < Math.abs(b - expT); // [1,T,D]
      const T = transposed ? a : b, D = transposed ? b : a;
      const src = ten.data;
      let flat;
      if (transposed) flat = Float32Array.from(src);
      else { flat = new Float32Array(T * D); for (let d = 0; d < D; d++) for (let t = 0; t < T; t++) flat[t * D + d] = src[d * T + t]; }
      let valid = T;
      if (lenName && eo[lenName]) valid = Math.min(T, Number(eo[lenName].data[0]));

      const names = dec.inputNames;
      const encIn = names.find((n) => /encoder/i.test(n)) || names[0];
      const tgtIn = names.find((n) => /^targets?$/i.test(n)) || names.find((n) => /target/i.test(n) && !/length/i.test(n));
      const tgtLen = names.find((n) => /target.*length/i.test(n));
      const stIn = names.filter((n) => /state/i.test(n));
      const logitOut = dec.outputNames.find((n) => !/state|length/i.test(n)) || dec.outputNames[0];
      const stOut = dec.outputNames.filter((n) => /state/i.test(n));
      const zero = stIn.map((n) => { const s = stateShape(dec, n); return new o.Tensor('float32', new Float32Array(s.reduce((x, y) => x * y, 1)), s); });

      const runJoint = async ({ frame, token, state }) => {
        const feeds = { [encIn]: new o.Tensor('float32', Float32Array.from(frame), [1, D, 1]) };
        if (tgtIn) feeds[tgtIn] = new o.Tensor('int32', Int32Array.from([token]), [1, 1]);
        if (tgtLen) feeds[tgtLen] = new o.Tensor('int32', Int32Array.from([1]), [1]);
        const st = state || zero;
        stIn.forEach((n, i) => { feeds[n] = st[i]; });
        const r = await dec.run(feeds);
        return { logits: r[logitOut].data, state: stOut.map((n) => r[n]) };
      };
      const ids = await tdtGreedyDecode({ encoderOut: flat.subarray(0, valid * D), frames: valid, runJoint, vocab, blankId });
      return { text: detok(ids, vocab), ms: Date.now() - t0 };
    } catch (e) {
      throw err('PARAKEET_RUN', `Parakeet run failed: ${e && e.message}`, e);
    }
  }

  async function dispose() {
    const p = loaded; loaded = null;
    if (!p) return;
    try { const m = await p; await m.enc.release?.(); await m.dec.release?.(); } catch { /* load failed */ }
  }

  return { transcribe, dispose };
}

module.exports = { logMel, tdtGreedyDecode, parseVocab, createParakeet, N_MELS };
