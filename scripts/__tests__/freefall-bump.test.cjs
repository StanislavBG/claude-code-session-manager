/**
 * freefall-bump.test.cjs — the FreeFall pin bump against a fake fetch and a
 * temp copy of the lock (never the shipped lock).
 *
 * Run: timeout 300 npx vitest run scripts/__tests__/freefall-bump.test.cjs
 */
'use strict';
import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { bump, main } = require('../freefall-bump.cjs');
const { readPin } = require('../../src/main/lib/desktop/freefallPin.cjs');

const SHIPPED = path.resolve(__dirname, '../../src/main/lib/desktop/freefall.lock.json');
// The shipped lock is the SM kernel; these cases cover the upstream bump path on an upstream fixture
// built from the shipped upstream fields (sm fields stripped).
const UPSTREAM_FIXTURE = (() => {
  const { kernelSource, smRepo, smReleaseTag, smAssets, smSupervisedDrive, ...up } = JSON.parse(fs.readFileSync(SHIPPED, 'utf8'));
  return JSON.stringify(up, null, 2) + '\n';
})();

let dir;
let lockPath;
let before;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffbump-'));
  lockPath = path.join(dir, 'freefall.lock.json');
  fs.writeFileSync(lockPath, UPSTREAM_FIXTURE);
  before = fs.readFileSync(lockPath);
});
const pin = JSON.parse(UPSTREAM_FIXTURE);
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const h = (c) => c.repeat(64);
const assetNames = Object.values(pin.assets).map((a) => a.name);
const toolsPy = (tools) => tools.map((t, i) => (i % 2 ? `async def ${t}(x):\n  pass\n` : `def ${t}():\n  pass\n`)).join('\n');

function fake({ tag = 'v0.4.0', publishedAt = '2026-12-20T00:00:00Z', status = {}, sums, tools, hang = false, netErr = false } = {}) {
  const sumsBody = sums ?? assetNames.map((n, i) => `${h('abc'[i])}  ${i === 1 ? '*' : ''}${n}`).join('\n') + '\n';
  const toolsBody = tools ?? toolsPy(pin.mcpTools);
  return async (url, opts) => {
    if (netErr) throw new TypeError('fetch failed');
    if (hang) {
      return new Promise((_, rej) => {
        opts?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      });
    }
    const key = url.includes('releases/latest') ? 'latest'
      : url.includes('SHA256SUMS') ? 'sums'
      : url.includes('freefall-protocol') ? 'protocol' : 'tools';
    const st = status[key] ?? 200;
    const body = { latest: JSON.stringify({ tag_name: tag, published_at: publishedAt }), sums: sumsBody, protocol: '{}', tools: toolsBody }[key];
    return { status: st, ok: st === 200, text: async () => body, json: async () => JSON.parse(body) };
  };
}

const unchanged = () => expect(fs.readFileSync(lockPath).equals(before)).toBe(true);

test('newer -> PINNED, readPin succeeds, only tag/publishedAt/sha change', async () => {
  const r = await bump({ fetchImpl: fake(), lockPath });
  expect(r.status).toBe('PINNED');
  expect(r.exitCode).toBe(0);
  expect(r.line).toBe(`freefall-bump: PINNED ${pin.tag} -> v0.4.0`);
  const p = readPin(lockPath);
  expect(p.tag).toBe('v0.4.0');
  expect(p.publishedAt).toBe('2026-12-20T00:00:00Z');
  expect(Object.keys(JSON.parse(fs.readFileSync(lockPath, 'utf8')))).toEqual(Object.keys(JSON.parse(before)));
  expect(Object.values(p.assets).map((a) => a.sha256)).toEqual([h('a'), h('b'), h('c')]);
  expect(p.mcpTools).toEqual(pin.mcpTools);
  expect(fs.readFileSync(lockPath, 'utf8').endsWith('}\n')).toBe(true);
});

test('same -> SAME', async () => {
  const r = await bump({ fetchImpl: fake({ tag: pin.tag }), lockPath });
  expect(r.status).toBe('SAME');
  expect(r.exitCode).toBe(0);
  expect(r.line).toBe(`freefall-bump: SAME ${pin.tag}`);
  unchanged();
});

test('older -> KEEP', async () => {
  const r = await bump({ fetchImpl: fake({ tag: 'v0.2.9' }), lockPath });
  expect(r.line).toBe(`freefall-bump: KEEP ${pin.tag} (latest v0.2.9 is not newer)`);
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('rc tag -> HOLD bad-tag', async () => {
  const r = await bump({ fetchImpl: fake({ tag: 'v0.4.0-rc1' }), lockPath });
  expect(r.status).toBe('HOLD');
  expect(r.line).toBe('freefall-bump: HOLD v0.4.0-rc1 bad-tag');
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('tool only in a comment -> HOLD', async () => {
  const tools = toolsPy(pin.mcpTools.filter((t) => t !== 'freefall_stop')) + '\n# def freefall_stop(): removed\n';
  const r = await bump({ fetchImpl: fake({ tools }), lockPath });
  expect(r.line).toBe('freefall-bump: HOLD v0.4.0 missing tool freefall_stop');
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('missing asset -> HOLD', async () => {
  const sums = `${h('a')}  ${assetNames[0]}\n${h('b')}  ${assetNames[1]}\n`;
  const r = await bump({ fetchImpl: fake({ sums }), lockPath });
  expect(r.line).toBe(`freefall-bump: HOLD v0.4.0 missing asset ${assetNames[2]}`);
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('403 -> SKIP', async () => {
  const r = await bump({ fetchImpl: fake({ status: { latest: 403 } }), lockPath });
  expect(r.status).toBe('SKIP');
  expect(r.line).toMatch(/^freefall-bump: SKIP .*403/);
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('never-resolving fetch with short timeout -> SKIP', async () => {
  const r = await bump({ fetchImpl: fake({ hang: true }), lockPath, timeoutMs: 50 });
  expect(r.status).toBe('SKIP');
  expect(r.line).toMatch(/^freefall-bump: SKIP /);
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('network error -> SKIP', async () => {
  const r = await bump({ fetchImpl: fake({ netErr: true }), lockPath });
  expect(r.status).toBe('SKIP');
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('404 on protocol -> HOLD', async () => {
  const r = await bump({ fetchImpl: fake({ status: { protocol: 404 } }), lockPath });
  expect(r.status).toBe('HOLD');
  unchanged();
});

test('invalid local lock -> ERROR exit 1', async () => {
  fs.writeFileSync(lockPath, '{nope');
  const r = await bump({ fetchImpl: fake(), lockPath });
  expect(r.exitCode).toBe(1);
  expect(r.line).toMatch(/^freefall-bump: ERROR /);
});

test('main --check never writes', async () => {
  const logs = [];
  const code = await main(['--check'], { fetchImpl: fake(), lockPath, log: (s) => logs.push(s) });
  expect(code).toBe(0);
  expect(logs[0]).toBe(`freefall-bump: WOULD PIN ${pin.tag} -> v0.4.0`);
  unchanged();
});

test('write:false -> PINNED status with WOULD PIN line, no write', async () => {
  const r = await bump({ fetchImpl: fake(), lockPath, write: false });
  expect(r.status).toBe('PINNED');
  expect(r.line).toBe(`freefall-bump: WOULD PIN ${pin.tag} -> v0.4.0`);
  unchanged();
});

test('invalid candidate lock -> HOLD invalid-lock, lock untouched', async () => {
  const r = await bump({ fetchImpl: fake({ publishedAt: '' }), lockPath });
  expect(r.status).toBe('HOLD');
  expect(r.exitCode).toBe(0);
  expect(r.line).toBe('freefall-bump: HOLD v0.4.0 invalid-lock');
  unchanged();
});
