'use strict';
import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const pm = require('../parakeetModel.cjs');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const A = 'hello parakeet';
const B = 'vocab\nlines\n';
const FAKE = {
  id: 'fake-model', repo: 'x/y', revision: 'abc',
  files: [
    { name: 'a.json', size: Buffer.byteLength(A), sha256: sha(A) },
    { name: 'b.txt', size: Buffer.byteLength(B), sha256: sha(B) },
  ],
};
const bodies = { 'a.json': A, 'b.txt': B };

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-')); });

function fakeFetch(over = {}) {
  const calls = [];
  const fn = async (url) => {
    const name = url.split('/').pop();
    calls.push(url);
    if (over[name] instanceof Error) throw over[name];
    if (typeof over[name] === 'number') return { status: over[name], body: null };
    const text = over[name] ?? bodies[name];
    return { status: 200, body: (async function* () { yield Buffer.from(text); })() };
  };
  fn.calls = calls;
  return fn;
}

test('shipped MODEL pins', () => {
  expect(pm.MODEL.repo).toBe('istupakov/parakeet-tdt-0.6b-v3-onnx');
  expect(pm.MODEL.revision).toMatch(/^[0-9a-f]{40}$/);
  expect(pm.MODEL.revision).toBe('12905fe4f1766394867ef901b8ef4673a1f4fe2b');
  expect(pm.MODEL.files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 }))).toEqual([
    { name: 'config.json', size: 221, sha256: 'eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c' },
    { name: 'vocab.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    { name: 'decoder_joint-model.int8.onnx', size: 30045854, sha256: 'f47653b884df8e3ff8fb8153140398c2e3cbc76ef90d1265e2051041e6822c2c' },
    { name: 'encoder-model.int8.onnx', size: 636386400, sha256: 'e8d4ad9e39f32d3fa75d7b688bd125fb9e4e471f84ef633254d8407982c80642' },
  ]);
  for (const f of pm.MODEL.files) {
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isInteger(f.size) && f.size > 0).toBe(true);
  }
  expect(pm.modelDir('/h')).toBe('/h/.claude/session-manager/models/parakeet-tdt-0.6b-v3-int8');
});

test('fresh install downloads, verifies, reports progress', async () => {
  const f = fakeFetch(); const prog = [];
  const r = await pm.install({ home, fetchImpl: f, model: FAKE, onProgress: (p) => prog.push(p) });
  expect(r.ok).toBe(true);
  expect(f.calls[0]).toBe('https://huggingface.co/x/y/resolve/abc/a.json');
  const dir = pm.modelDir(home, FAKE);
  expect(fs.readFileSync(path.join(dir, 'a.json'), 'utf8')).toBe(A);
  expect(fs.existsSync(path.join(dir, 'a.json.part'))).toBe(false);
  expect(prog.at(-1)).toEqual({ file: 'b.txt', bytes: FAKE.files[1].size, total: FAKE.files[1].size });
  expect(pm.isInstalled(home, FAKE)).toBe(true);
});

test('skips already-verified files; truncates stale .part', async () => {
  await pm.install({ home, fetchImpl: fakeFetch(), model: FAKE });
  const dir = pm.modelDir(home, FAKE);
  fs.rmSync(path.join(dir, 'b.txt'));
  fs.writeFileSync(path.join(dir, 'b.txt.part'), 'garbage garbage garbage garbage');
  const f = fakeFetch();
  const r = await pm.install({ home, fetchImpl: f, model: FAKE });
  expect(r.ok).toBe(true);
  expect(f.calls).toEqual(['https://huggingface.co/x/y/resolve/abc/b.txt']);
  expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe(B);
});

test('checksum mismatch removes .part', async () => {
  const r = await pm.install({ home, fetchImpl: fakeFetch({ 'a.json': 'hello parakeeX' }), model: FAKE });
  expect(r).toMatchObject({ ok: false, reason: 'checksum-mismatch', file: 'a.json' });
  expect(fs.existsSync(path.join(pm.modelDir(home, FAKE), 'a.json.part'))).toBe(false);
});

test('size mismatch', async () => {
  const r = await pm.install({ home, fetchImpl: fakeFetch({ 'a.json': 'short' }), model: FAKE });
  expect(r).toMatchObject({ ok: false, reason: 'size-mismatch', file: 'a.json' });
});

test('HTTP 404 → download-failed', async () => {
  const r = await pm.install({ home, fetchImpl: fakeFetch({ 'b.txt': 404 }), model: FAKE });
  expect(r).toMatchObject({ ok: false, reason: 'download-failed', file: 'b.txt' });
  expect(fs.existsSync(path.join(pm.modelDir(home, FAKE), 'b.txt.part'))).toBe(false);
});

test('fetch rejection → download-failed', async () => {
  const r = await pm.install({ home, fetchImpl: fakeFetch({ 'a.json': new Error('boom') }), model: FAKE });
  expect(r).toMatchObject({ ok: false, reason: 'download-failed', file: 'a.json', detail: 'boom' });
});

test('concurrent install → already-running', async () => {
  const p1 = pm.install({ home, fetchImpl: fakeFetch(), model: FAKE });
  const r2 = await pm.install({ home, fetchImpl: fakeFetch(), model: FAKE });
  expect(r2).toEqual({ ok: false, reason: 'already-running' });
  expect((await p1).ok).toBe(true);
});

test('isInstalled: missing dir, size mismatch, .part only', () => {
  expect(pm.isInstalled(path.join(home, 'nope'), FAKE)).toBe(false);
  const dir = pm.modelDir(home, FAKE);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.json'), A);
  fs.writeFileSync(path.join(dir, 'b.txt.part'), B);
  expect(pm.isInstalled(home, FAKE)).toBe(false);
  fs.writeFileSync(path.join(dir, 'b.txt'), B + 'x');
  expect(pm.isInstalled(home, FAKE)).toBe(false);
});
