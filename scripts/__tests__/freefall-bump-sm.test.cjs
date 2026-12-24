/**
 * freefall-bump-sm.test.cjs — freefall:bump when SM builds the kernel from
 * source (kernelSource 'sm'). Fake fetch, git, gh and apply-patches; no network.
 *
 * Run: timeout 300 npx vitest run scripts/__tests__/freefall-bump-sm.test.cjs
 */
'use strict';
import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { bump } = require('../freefall-bump.cjs');
const { readPin } = require('../../src/main/lib/desktop/freefallPin.cjs');

const SHIPPED = path.resolve(__dirname, '../../src/main/lib/desktop/freefall.lock.json');
const base = JSON.parse(fs.readFileSync(SHIPPED, 'utf8'));
const h = (c) => c.repeat(64);

let dir;
let lockPath;
let before;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffbump-sm-'));
  lockPath = path.join(dir, 'freefall.lock.json');
  const lock = {
    ...base,
    kernelSource: 'sm',
    smRepo: 'owner/sm',
    smReleaseTag: `desktop-kernel-${base.tag}`,
    smAssets: {
      'linux-x64': { name: 'sm-desktop-linux-x64.tar.gz', sha256: h('1') },
      'win32-x64': { name: 'sm-desktop-windows-x64.zip', sha256: h('2') },
      'darwin-arm64': { name: 'sm-desktop-darwin-arm64.tar.gz', sha256: h('3') },
    },
  };
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  readPin(lockPath);
  before = fs.readFileSync(lockPath);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const unchanged = () => expect(fs.readFileSync(lockPath).equals(before)).toBe(true);
const TAG = 'v0.4.0';
const assetNames = Object.values(base.assets).map((a) => a.name);

function fakeFetch() {
  return async (url) => {
    const body = url.includes('releases/latest') ? JSON.stringify({ tag_name: TAG, published_at: '2026-12-20T00:00:00Z' })
      : url.includes('SHA256SUMS') ? assetNames.map((n) => `${h('a')}  ${n}`).join('\n')
      : url.includes('freefall-protocol') ? '{}'
      : base.mcpTools.map((t) => `def ${t}():\n  pass\n`).join('\n');
    return { status: 200, text: async () => body };
  };
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const SM_SUMS = `${h('c')}  sm-desktop-linux-x64.tar.gz\n${h('d')}  sm-desktop-windows-x64.zip\n${h('e')}  sm-desktop-linux-arm64.tar.gz\n${h('f')}  sm-desktop-darwin-arm64.tar.gz\n`;

function fakeGh(over = {}) {
  const calls = [];
  const fn = async (args, opts) => {
    calls.push({ args, opts });
    const k = args.slice(0, 2).join(' ');
    if (over.all) return over.all(args);
    if (over[k]) return over[k](args, opts);
    if (k === 'auth status') return ok();
    if (k === 'workflow run') return ok();
    if (k === 'run list') {
      return ok(JSON.stringify([
        { databaseId: 1, createdAt: '2020-01-01T00:00:00Z' },
        { databaseId: 42, createdAt: new Date(Date.now() + 1000).toISOString() },
      ]));
    }
    if (k === 'run watch') return ok();
    if (k === 'release download') return ok(SM_SUMS);
    return { code: 1, stdout: '', stderr: `unexpected ${k}` };
  };
  fn.calls = calls;
  return fn;
}

const run = (o = {}) => bump({
  fetchImpl: fakeFetch(), lockPath, gitRunner: async () => ok(), ghRunner: fakeGh(), sleep: async () => {},
  applyPatches: async () => ({ code: 0, output: 'CHECK ok' }), ...o,
});

test('all green -> PINNED, writes smAssets + smReleaseTag', async () => {
  const gh = fakeGh();
  let gitArgs;
  const r = await run({ ghRunner: gh, gitRunner: async (a) => { gitArgs = a; return ok(); } });
  expect(r.line).toBe(`freefall-bump: PINNED ${base.tag} -> ${TAG}`);
  expect(gitArgs.slice(0, 5)).toEqual(['clone', '--depth', '1', '--branch', TAG]);
  const p = readPin(lockPath);
  expect(p.tag).toBe(TAG);
  expect(p.smReleaseTag).toBe(`desktop-kernel-${TAG}`);
  expect(p.smAssets['linux-x64'].sha256).toBe(h('c'));
  expect(p.smAssets['win32-x64'].sha256).toBe(h('d'));
  expect(p.smAssets['darwin-arm64'].sha256).toBe(h('f'));
  const dispatch = gh.calls.find((c) => c.args[0] === 'workflow');
  expect(dispatch.args).toContain(`tag=${TAG}`);
  expect(dispatch.args).toContain(`release_tag=desktop-kernel-${TAG}`);
  const watch = gh.calls.find((c) => c.args[1] === 'watch');
  expect(watch.args).toContain('42');
  expect(watch.opts.timeoutMs).toBeLessThanOrEqual(60 * 60 * 1000);
});

test('SHA256SUMS without the Mac archive -> not pinned, no write', async () => {
  const sums = SM_SUMS.split('\n').filter((l) => !l.includes('darwin')).join('\n');
  const r = await run({ ghRunner: fakeGh({ 'release download': async () => ok(sums) }) });
  expect(r.status).not.toBe('PINNED');
  expect(r.line).toContain('sm-desktop-darwin-arm64.tar.gz');
  unchanged();
});

test('patches-stale -> HOLD, no write', async () => {
  const r = await run({ applyPatches: async () => ({ code: 1, output: 'STALE 0001-rename.patch src/x.rs hunk #2: @@' }) });
  expect(r.line).toBe(`freefall-bump: HOLD ${TAG} patches-stale 0001-rename.patch`);
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('patches-missing -> HOLD', async () => {
  const r = await run({ applyPatches: async () => ({ code: 2, output: `no-patches ${TAG}` }) });
  expect(r.line).toBe(`freefall-bump: HOLD ${TAG} patches-missing`);
  unchanged();
});

test('build-failed -> HOLD with arch and first error line', async () => {
  const gh = fakeGh({
    'run watch': async () => ({ code: 1, stdout: '', stderr: 'failed' }),
    'run view': async (args) => (args.includes('--log-failed')
      ? ok('build-win32-x64 step compiling...\nbuild-win32-x64 step error[E0425]: cannot find value\nlater error')
      : ok(JSON.stringify({ jobs: [{ name: 'build-linux-x64', conclusion: 'success' }, { name: 'build-win32-x64', conclusion: 'failure' }] }))),
  });
  const r = await run({ ghRunner: gh });
  expect(r.line).toBe(`freefall-bump: HOLD ${TAG} build-failed win32-x64: build-win32-x64 step error[E0425]: cannot find value`);
  unchanged();
});

test('wait timeout -> SKIP, exit 0', async () => {
  const r = await run({ ghRunner: fakeGh({ 'run watch': async () => ({ code: null, stdout: '', stderr: '', timedOut: true }) }) });
  expect(r.status).toBe('SKIP');
  expect(r.line).toBe('freefall-bump: SKIP wait timed out after 60 min');
  expect(r.exitCode).toBe(0);
  unchanged();
});

test('clone failure -> SKIP', async () => {
  const r = await run({ gitRunner: async () => ({ code: 128, stdout: '', stderr: 'fatal: unable to access' }) });
  expect(r.line).toBe('freefall-bump: SKIP clone failed: fatal: unable to access');
  unchanged();
});

test('gh missing -> SKIP', async () => {
  const r = await run({ ghRunner: fakeGh({ all: async () => ({ code: null, stdout: '', stderr: 'ENOENT', missing: true }) }) });
  expect(r.line).toBe('freefall-bump: SKIP gh missing');
  unchanged();
});

test('gh unauthenticated -> SKIP', async () => {
  const r = await run({ ghRunner: fakeGh({ 'auth status': async () => ({ code: 1, stdout: '', stderr: 'not logged in' }) }) });
  expect(r.line).toBe('freefall-bump: SKIP gh unauthenticated: not logged in');
  unchanged();
});

test('--check -> WOULD DISPATCH, gh never called', async () => {
  const gh = fakeGh();
  const r = await run({ ghRunner: gh, write: false });
  expect(r.line).toBe(`freefall-bump: WOULD DISPATCH ${TAG}`);
  expect(r.exitCode).toBe(0);
  expect(gh.calls).toHaveLength(0);
  unchanged();
});

test('5947 ac-5: SHA256SUMS built from smArchiveLayout asset names -> PINNED', async () => {
  const { LAYOUT_KEYS, assetName } = require('../../src/main/lib/desktop/smArchiveLayout.cjs');
  const { SM_SUPPORTED } = require('../../src/main/lib/desktop/freefallPin.cjs');
  for (const k of SM_SUPPORTED) expect(LAYOUT_KEYS).toContain(k);
  const sums = LAYOUT_KEYS.map((k, i) => `${String(i + 1).repeat(64)}  ${assetName(k)}`).join('\n') + '\n';
  const r = await run({ ghRunner: fakeGh({ 'release download': async () => ok(sums) }) });
  expect(r.line).toBe(`freefall-bump: PINNED ${base.tag} -> ${TAG}`);
  const p = readPin(lockPath);
  for (const k of SM_SUPPORTED) expect(p.smAssets[k].name).toBe(assetName(k));
});

