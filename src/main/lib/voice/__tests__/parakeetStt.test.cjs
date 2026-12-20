'use strict';
import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { logMel, tdtGreedyDecode, parseVocab, createParakeet } = require('../parakeetStt.cjs');

test('logMel shape, normalization, silence', () => {
  const s = new Float32Array(16000);
  for (let i = 0; i < s.length; i++) s[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.3 + Math.random() * 0.01;
  const { data, frames } = logMel(s);
  expect(frames).toBe(101);
  expect(data.length).toBe(101 * 128);
  for (let m = 0; m < 128; m++) {
    let sum = 0;
    for (let t = 0; t < frames; t++) sum += data[m * frames + t];
    expect(Math.abs(sum / frames)).toBeLessThan(1e-3);
  }
  const sil = logMel(new Float32Array(8000));
  expect(sil.data.every((v) => Number.isFinite(v))).toBe(true);
});

// Wall-clock bound: flaky under CPU contention, so opt-in only (SM_PERF_TESTS=1).
test.skipIf(process.env.SM_PERF_TESTS !== '1')('logMel speed (SM_PERF_TESTS=1)', () => {
  const long = new Float32Array(30 * 16000).map(() => Math.random() - 0.5);
  const t0 = performance.now();
  logMel(long);
  expect(performance.now() - t0).toBeLessThan(500);
});

// vocab: a b c <blank>; logits = 4 token + 5 durations
const VOCAB = ['▁hi', 'a', 'b', '<blk>'];
function scripted(steps) {
  const calls = [];
  let i = 0;
  return { calls, runJoint: async (a) => {
    calls.push({ t: a.t, token: a.token, state: a.state });
    const [tok, dur] = steps[Math.min(i++, steps.length - 1)];
    const l = new Float32Array(9);
    l[tok] = 1; l[4 + dur] = 1;
    return { logits: l, state: `s${i}` };
  } };
}

test('tdtGreedyDecode emits, skips blanks, jumps durations', async () => {
  const { runJoint, calls } = scripted([[0, 0], [1, 2], [3, 0], [2, 3]]);
  const ids = await tdtGreedyDecode({ encoderOut: new Float32Array(6 * 2), frames: 6, runJoint, vocab: VOCAB, blankId: 3 });
  expect(ids).toEqual([0, 1, 2]);
  expect(calls.map((c) => c.t)).toEqual([0, 0, 2, 3]);
  expect(calls[0].token).toBe(3);
  expect(calls[1].token).toBe(0);
  expect(calls[1].state).toBe('s1');
  expect(calls[3].state).toBe('s2'); // blank did not update state
});

test('tdtGreedyDecode caps 10 symbols per frame', async () => {
  const { runJoint, calls } = scripted([[1, 0]]);
  const ids = await tdtGreedyDecode({ encoderOut: new Float32Array(2), frames: 2, runJoint, vocab: VOCAB, blankId: 3 });
  expect(ids.length).toBe(20);
  expect(calls.filter((c) => c.t === 0).length).toBe(10);
});

test('parseVocab splits on last space, ignores blank lines', () => {
  const v = parseVocab('▁a b 0\nx 1\n<blk> 2\n\n');
  expect(v).toEqual(['▁a b', 'x', '<blk>']);
});

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-'));
  fs.writeFileSync(path.join(dir, 'vocab.txt'), '▁hi 0\n▁there 1\n<blk> 2\n');
});

function fakeOrt({ failCreate = 0, failRun = false } = {}) {
  const st = { creates: 0, released: 0, encRuns: 0 };
  class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
  const D = 3;
  let step = 0;
  const mk = (file) => {
    const isEnc = file.includes('encoder');
    return isEnc ? {
      inputNames: ['audio_signal', 'length'], outputNames: ['outputs', 'encoded_lengths'],
      async run(f) {
        st.encRuns++;
        if (failRun) throw new Error('boom');
        const frames = f.audio_signal.dims[2]; const T = Math.ceil(frames / 8);
        return { outputs: new Tensor('float32', new Float32Array(D * T), [1, D, T]), encoded_lengths: new Tensor('int64', BigInt64Array.from([2n]), [1]) };
      },
      async release() { st.released++; },
    } : {
      inputNames: ['encoder_outputs', 'targets', 'target_length', 'input_states_1', 'input_states_2'],
      outputNames: ['outputs', 'prednet_lengths', 'output_states_1', 'output_states_2'],
      async run(f) {
        expect(f.input_states_1.dims).toEqual([2, 1, 640]);
        const l = new Float32Array(8);
        const seq = [[0, 0], [1, 1], [2, 1]];
        const [tok, dur] = seq[Math.min(step++, 2)];
        l[tok] = 1; l[3 + dur] = 1;
        return { outputs: new Tensor('float32', l, [1, 1, 1, 8]), output_states_1: f.input_states_1, output_states_2: f.input_states_2 };
      },
      async release() { st.released++; },
    };
  };
  return { st, ort: { Tensor, InferenceSession: { async create(file) {
    st.creates++;
    if (st.creates <= failCreate) throw new Error('create fail');
    return mk(file);
  } } } };
}

test('transcribe detokenizes; lazy sessions; encoded_lengths bounds frames', async () => {
  const { ort, st } = fakeOrt();
  const p = createParakeet({ dir, ort });
  expect(st.creates).toBe(0);
  const r = await p.transcribe(new Float32Array(16000));
  expect(r.text).toBe('hi there');
  expect(typeof r.ms).toBe('number');
  await p.dispose();
  expect(st.released).toBe(2);
});

test('short audio skips encoder', async () => {
  const { ort, st } = fakeOrt();
  const r = await createParakeet({ dir, ort }).transcribe(new Float32Array(1000));
  expect(r.text).toBe('');
  expect(st.encRuns).toBe(0);
});

test('missing dir and create failure -> PARAKEET_LOAD, not cached', async () => {
  const { ort } = fakeOrt();
  await expect(createParakeet({ dir: path.join(dir, 'nope'), ort }).transcribe(new Float32Array(16000))).rejects.toMatchObject({ code: 'PARAKEET_LOAD' });
  const f = fakeOrt({ failCreate: 1 });
  const p = createParakeet({ dir, ort: f.ort });
  await expect(p.transcribe(new Float32Array(16000))).rejects.toMatchObject({ code: 'PARAKEET_LOAD' });
  await expect(p.transcribe(new Float32Array(16000))).resolves.toMatchObject({ text: 'hi there' });
});

test('ort load failure -> PARAKEET_LOAD', async () => {
  const p = createParakeet({ dir, home: path.join(dir, 'nohome') });
  await expect(p.transcribe(new Float32Array(16000))).rejects.toMatchObject({ code: 'PARAKEET_LOAD' });
});

test('run failure -> PARAKEET_RUN', async () => {
  const { ort } = fakeOrt({ failRun: true });
  await expect(createParakeet({ dir, ort }).transcribe(new Float32Array(16000))).rejects.toMatchObject({ code: 'PARAKEET_RUN' });
});

const live = process.env.SM_PARAKEET_DIR && process.env.SM_ORT_DIR;
test.skipIf(!live)('smoke: real model transcribes', async () => {
  const ort = require(path.join(process.env.SM_ORT_DIR, 'node_modules', 'onnxruntime-node'));
  const p = createParakeet({ dir: process.env.SM_PARAKEET_DIR, ort });
  const tone = new Float32Array(16000).map((_, i) => 0.2 * Math.sin((2 * Math.PI * 440 * i) / 16000));
  expect(typeof (await p.transcribe(tone)).text).toBe('string');
  const chirp = new Float32Array(8000).map((_, i) => 0.2 * Math.sin((2 * Math.PI * (200 + i / 20) * i) / 16000));
  expect(typeof (await p.transcribe(chirp)).text).toBe('string');
  await p.dispose();
}, 120000);
