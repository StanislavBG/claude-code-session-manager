'use strict';

import { test, expect, vi } from 'vitest';

const { createVoiceEngineHandlers } = require('../lib/voice/voiceEngineIpc.cjs');

function deps(over = {}) {
  let saved = 'moonshine';
  const eng = { transcribe: vi.fn(async () => ({ text: 'hi', ms: 5 })), dispose: vi.fn(async () => {}) };
  const d = {
    settings: { loadEngine: vi.fn(async () => saved), saveEngine: vi.fn(async (e) => { saved = e; return { ok: true }; }) },
    model: { isInstalled: vi.fn(() => true), modelDir: () => '/m', install: vi.fn(async () => ({ ok: true })) },
    ortRuntime: { isInstalled: vi.fn(() => true), install: vi.fn(async () => ({ ok: true })) },
    createEngine: vi.fn(() => eng),
    home: '/h',
    ...over,
  };
  return { d, eng, h: createVoiceEngineHandlers(d) };
}

test('transcribe: too-long, empty, not-installed, engine-error, ok', async () => {
  const { d, eng, h } = deps();
  expect(await h.transcribe({}, new Float32Array(480001))).toEqual({ ok: false, reason: 'too-long' });
  expect(await h.transcribe({}, new Float32Array(0))).toEqual({ ok: true, text: '', ms: 0 });
  expect(await h.transcribe({}, new Float32Array(16000))).toEqual({ ok: true, text: 'hi', ms: 5 });
  eng.transcribe.mockRejectedValueOnce(new Error('boom'));
  expect(await h.transcribe({}, new Float32Array(16000))).toMatchObject({ ok: false, reason: 'engine-error' });
  expect((await h.transcribe({}, [1, 2])).ok).toBe(false);
  d.model.isInstalled.mockReturnValue(false);
  expect(await h.transcribe({}, new Float32Array(16000))).toEqual({ ok: false, reason: 'not-installed' });
  expect(d.createEngine).toHaveBeenCalledTimes(1);
});

test('createEngine throwing becomes engine-error', async () => {
  const { h } = deps({ createEngine: () => { throw new Error('x'); } });
  expect(await h.transcribe({}, new Float32Array(10))).toMatchObject({ ok: false, reason: 'engine-error' });
});

test('engine-status reports engine, installed, downloading', async () => {
  const { d, h } = deps();
  expect(await h.engineStatus()).toEqual({ engine: 'moonshine', installed: true, downloading: false });
  d.ortRuntime.isInstalled.mockReturnValue(false);
  expect((await h.engineStatus()).installed).toBe(false);
});

test('set-engine persists and disposes parakeet on switch to moonshine; bad engine rejects', async () => {
  const { d, eng, h } = deps();
  expect(await h.setEngine({}, { engine: 'parakeet' })).toEqual({ ok: true, engine: 'parakeet' });
  await h.transcribe({}, new Float32Array(10));
  expect(await h.setEngine({}, { engine: 'moonshine' })).toEqual({ ok: true, engine: 'moonshine' });
  expect(eng.dispose).toHaveBeenCalledTimes(1);
  expect(d.settings.saveEngine.mock.calls.map((c) => c[0])).toEqual(['parakeet', 'moonshine']);
  await expect(h.setEngine({}, { engine: 'whisper' })).rejects.toThrow();
  await h.transcribe({}, new Float32Array(10));
  expect(d.createEngine).toHaveBeenCalledTimes(2); // re-created lazily after dispose
});

test('install-engine: runtime then model, reasons pass through, progress + done event', async () => {
  const sent = [];
  const ev = { sender: { send: (c, p) => sent.push([c, p]), isDestroyed: () => false } };
  let { d, h } = deps();
  d.model.install.mockImplementation(async ({ onProgress }) => { onProgress({ file: 'a', received: 1 }); return { ok: true }; });
  expect(await h.installEngine(ev)).toEqual({ ok: true });
  expect(d.ortRuntime.install).toHaveBeenCalledBefore(d.model.install);
  expect(sent.every(([c]) => c === 'voice:engine-progress')).toBe(true);
  expect(sent.at(-1)[1]).toEqual({ done: true, ok: true });

  sent.length = 0;
  ({ d, h } = deps());
  d.ortRuntime.install.mockResolvedValue({ ok: false, reason: 'download-failed', package: 'p' });
  expect(await h.installEngine(ev)).toMatchObject({ ok: false, reason: 'download-failed', stage: 'runtime' });
  expect(d.model.install).not.toHaveBeenCalled();
  expect(sent.at(-1)[1]).toEqual({ done: true, ok: false, reason: 'download-failed' });

  ({ d, h } = deps());
  d.model.install.mockResolvedValue({ ok: false, reason: 'checksum-mismatch', file: 'f' });
  expect(await h.installEngine(ev)).toMatchObject({ ok: false, reason: 'checksum-mismatch', stage: 'model' });

  ({ d, h } = deps());
  let release;
  d.ortRuntime.install.mockImplementation(() => new Promise((r) => { release = r; }));
  const first = h.installEngine(ev);
  expect(await h.installEngine(ev)).toEqual({ ok: false, reason: 'already-downloading' });
  expect((await h.engineStatus()).downloading).toBe(true);
  release({ ok: true });
  expect(await first).toEqual({ ok: true });
  expect((await h.engineStatus()).downloading).toBe(false);
});

test('voiceSettings engine: default moonshine, unknown falls back, invalid save rejects', async () => {
  const vs = require('../voiceSettings.cjs');
  expect(vs.normalizeEngine(undefined)).toBe('moonshine');
  expect(vs.normalizeEngine('whisper')).toBe('moonshine');
  expect(vs.normalizeEngine('parakeet')).toBe('parakeet');
  await expect(vs.saveEngine('nope')).rejects.toThrow('Invalid voice engine');
});

test('install-engine forwards runtime + model progress as { stage, bytes, total } through windowOf', async () => {
  const sent = [];
  const wc = { send: (c, p) => sent.push([c, p]), isDestroyed: () => false };
  const windowOf = vi.fn((s) => ({ isDestroyed: () => false, webContents: s }));
  const { d, h } = deps({ windowOf });
  d.ortRuntime.install.mockImplementation(async ({ onProgress }) => {
    onProgress({ file: 'onnxruntime-node', bytes: 5, total: 10 });
    onProgress({ file: 'onnxruntime-common', bytes: 3, total: null });
    return { ok: true };
  });
  d.model.install.mockImplementation(async ({ onProgress }) => { onProgress({ file: 'enc', bytes: 42, total: 100 }); return { ok: true }; });
  expect(await h.installEngine({ sender: wc })).toEqual({ ok: true });
  expect(windowOf).toHaveBeenCalledWith(wc);
  const payloads = sent.map(([, p]) => p);
  expect(payloads).toContainEqual({ stage: 'runtime', bytes: 5, total: 10 });
  expect(payloads).toContainEqual({ stage: 'runtime', bytes: 3, total: null });
  expect(payloads).toContainEqual({ stage: 'model', bytes: 42, total: 100 });
  expect(payloads.at(-1)).toEqual({ done: true, ok: true });
});

test('install-engine default windowOf skips a destroyed sender', async () => {
  const sent = [];
  const { h } = deps();
  await h.installEngine({ sender: { send: (c, p) => sent.push([c, p]), isDestroyed: () => true } });
  expect(sent).toEqual([]);
});
