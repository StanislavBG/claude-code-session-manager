'use strict';
import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const ort = require('../ortRuntime.cjs');

const sri = (s) => `sha512-${crypto.createHash('sha512').update(s).digest('base64')}`;
const A = 'node tarball bytes';
const B = 'common tarball bytes';
const FIX = [
  { name: 'onnxruntime-node', version: '1.24.3', url: 'https://x/a.tgz', integrity: sri(A) },
  { name: 'onnxruntime-common', version: '1.24.3', url: 'https://x/b.tgz', integrity: sri(B) },
];
const bodies = { 'https://x/a.tgz': A, 'https://x/b.tgz': B };

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ort-')); });

function fakeFetch(over = {}) {
  return async (url) => {
    if (typeof over[url] === 'number') return { status: over[url], body: null };
    const body = over[url] ?? bodies[url];
    return { status: 200, body: [Buffer.from(body)] };
  };
}
function fakeSpawn(code = 0) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const ch = new EventEmitter();
    setImmediate(() => ch.emit('close', code));
    return ch;
  };
  fn.calls = calls;
  return fn;
}

test('runtimeDir', () => {
  expect(ort.runtimeDir('/h')).toBe(path.join('/h', '.claude', 'session-manager', 'models', 'onnxruntime-1.24.3'));
});

test('happy path argv and marker', async () => {
  const sp = fakeSpawn();
  const r = await ort.install({ home, fetchImpl: fakeFetch(), spawnImpl: sp, pins: FIX });
  expect(r.ok).toBe(true);
  const dir = ort.runtimeDir(home);
  expect(sp.calls.map((c) => [c.cmd, ...c.args])).toEqual([
    ['tar', '-xzf', path.join(dir, 'onnxruntime-node-1.24.3.tgz.part'), '-C', path.join(dir, 'node_modules', 'onnxruntime-node'), '--strip-components=1'],
    ['tar', '-xzf', path.join(dir, 'onnxruntime-common-1.24.3.tgz.part'), '-C', path.join(dir, 'node_modules', 'onnxruntime-common'), '--strip-components=1'],
  ]);
  expect(sp.calls.every((c) => !c.opts || !c.opts.shell)).toBe(true);
  expect(ort.isInstalled(home)).toBe(true);
  expect(fs.readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
});

test('integrity mismatch removes .part and never extracts', async () => {
  const sp = fakeSpawn();
  const r = await ort.install({ home, fetchImpl: fakeFetch({ 'https://x/a.tgz': 'tampered' }), spawnImpl: sp, pins: FIX });
  expect(r).toMatchObject({ ok: false, reason: 'integrity-mismatch' });
  expect(sp.calls).toEqual([]);
  expect(fs.existsSync(path.join(ort.runtimeDir(home), 'onnxruntime-node-1.24.3.tgz.part'))).toBe(false);
  expect(ort.isInstalled(home)).toBe(false);
});

test('404 is download-failed', async () => {
  const r = await ort.install({ home, fetchImpl: fakeFetch({ 'https://x/b.tgz': 404 }), spawnImpl: fakeSpawn(), pins: FIX });
  expect(r).toMatchObject({ ok: false, reason: 'download-failed' });
  expect(ort.isInstalled(home)).toBe(false);
});

test('tar failure is extract-failed', async () => {
  const r = await ort.install({ home, fetchImpl: fakeFetch(), spawnImpl: fakeSpawn(2), pins: FIX });
  expect(r).toMatchObject({ ok: false, reason: 'extract-failed' });
});

test('concurrent install returns already-running', async () => {
  const opts = { home, fetchImpl: fakeFetch(), spawnImpl: fakeSpawn(), pins: FIX };
  const [a, b] = await Promise.all([ort.install(opts), ort.install(opts)]);
  expect(a.ok).toBe(true);
  expect(b).toEqual({ ok: false, reason: 'already-running' });
});

test('load throws PARAKEET_LOAD when not installed', () => {
  expect(() => ort.load(home)).toThrow(expect.objectContaining({ code: 'PARAKEET_LOAD' }));
});

test('shipped PINS have valid sha512 SRI strings', () => {
  expect(ort.PINS.map((p) => [p.name, p.version])).toEqual([['onnxruntime-node', '1.24.3'], ['onnxruntime-common', '1.24.3']]);
  for (const p of ort.PINS) {
    expect(p.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    expect(Buffer.from(p.integrity.slice(7), 'base64').length).toBe(64);
    expect(p.url).toBe(`https://registry.npmjs.org/${p.name}/-/${p.name}-1.24.3.tgz`);
  }
});

test('onProgress reports { file, bytes, total } per tarball, total from content-length else null, final bytes==total', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const buf = Buffer.from(bodies[url]);
    const chunks = [];
    for (let i = 0; i < buf.length; i += 2) chunks.push(buf.subarray(i, i + 2));
    const headers = { get: (k) => (k === 'content-length' && url === 'https://x/a.tgz' ? String(buf.length) : null) };
    return { status: 200, body: chunks, headers };
  };
  const r = await ort.install({ home, fetchImpl, spawnImpl: fakeSpawn(), pins: FIX, onProgress: (p) => calls.push(p) });
  expect(r.ok).toBe(true);
  const a = calls.filter((c) => c.file === 'onnxruntime-node');
  const b = calls.filter((c) => c.file === 'onnxruntime-common');
  expect(a.length).toBeGreaterThan(1);
  expect(a.every((c) => c.total === A.length)).toBe(true);
  expect(a.at(-1)).toEqual({ file: 'onnxruntime-node', bytes: A.length, total: A.length });
  for (let i = 1; i < a.length; i++) expect(a[i].bytes).toBeGreaterThan(a[i - 1].bytes);
  expect(b.every((c) => c.total === null)).toBe(true);
  expect(b.at(-1)).toEqual({ file: 'onnxruntime-common', bytes: B.length, total: null });
});

test('onProgress throttles to one call per integer percent', async () => {
  const big = Buffer.alloc(100000, 7);
  const pins = [{ name: 'onnxruntime-node', version: '1.24.3', url: 'https://x/big.tgz', integrity: sri(big) }];
  const calls = [];
  const fetchImpl = async () => {
    const chunks = [];
    for (let i = 0; i < big.length; i += 100) chunks.push(big.subarray(i, i + 100));
    return { status: 200, body: chunks, headers: { get: () => String(big.length) } };
  };
  const r = await ort.install({ home, fetchImpl, spawnImpl: fakeSpawn(), pins, onProgress: (p) => calls.push(p) });
  expect(r.ok).toBe(true);
  expect(calls.length).toBeLessThanOrEqual(102);
  expect(calls.at(-1)).toEqual({ file: 'onnxruntime-node', bytes: big.length, total: big.length });
});
