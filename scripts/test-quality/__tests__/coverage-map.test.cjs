/**
 * coverage-map.test.cjs — end-to-end run of the real CLI on two small test
 * files, plus a pure check of attribute().
 *
 * Run: timeout 300 npx vitest run scripts/test-quality/__tests__/coverage-map.test.cjs
 */

'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { attribute, runTestFile } = require('../coverage-map.cjs');
const { writeHangingScript, pathWithFakeNpx, recordedPids, waitFor, survivorsOf, killAll } = require('./procFixtures.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CLI = path.join(REPO_ROOT, 'scripts/test-quality/coverage-map.cjs');
const A = 'src/main/lib/util/__tests__/atomicFs.test.cjs';
const B = 'src/main/lib/__tests__/queueStoreAtomicWrite.test.cjs';

test('CLI maps two real test files and attributes unique coverage', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-map-test-'));
  try {
    const out = path.join(dir, 'map.json');
    const env = { ...process.env };
    for (const k of ['VITEST', 'VITEST_POOL_ID', 'VITEST_WORKER_ID', 'VITEST_MODE']) delete env[k];
    execFileSync('node', [CLI, A, B, '--jobs', '2', '--out', out], {
      cwd: REPO_ROOT,
      env,
      stdio: 'pipe',
    });
    const map = JSON.parse(fs.readFileSync(out, 'utf8'));
    // queueStore.cjs does not import atomicFs.cjs (it has its own tmp+rename), so B's
    // covered source is queueStore.cjs, not atomicFs.cjs.
    const expectedSrc = { [A]: 'src/main/lib/util/atomicFs.cjs', [B]: 'src/main/lib/scheduler/queueStore.cjs' };
    for (const f of [A, B]) {
      expect(map.files[f].passed).toBe(true);
      expect(Object.keys(map.files[f].coverage)).toContain(expectedSrc[f]);
    }
    const attr = attribute(map);
    for (const f of [A, B]) {
      const covered = new Set();
      for (const [src, c] of Object.entries(map.files[f].coverage)) {
        for (const k of c.s) covered.add(`${src}|${k}`);
      }
      expect(attr[f].coveredS).toBe(covered.size);
      expect(attr[f].uniqueS).toBeLessThanOrEqual(attr[f].coveredS);
      expect(attr[f].uniqueB).toBeLessThanOrEqual(attr[f].coveredB);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 180000);

test('attribute() counts keys covered by no other test file', () => {
  const entry = (cov) => ({ passed: true, timedOut: false, durationMs: 5, coverage: cov });
  const map = {
    files: {
      't1.test.cjs': entry({ 'src/x.cjs': { s: ['1:0', '2:0', '3:0'], b: ['1:0:0', '1:0:1'] } }),
      't2.test.cjs': entry({
        'src/x.cjs': { s: ['2:0', '4:0'], b: ['1:0:0'] },
        'src/y.cjs': { s: ['1:0'], b: [] },
      }),
      't3.test.cjs': entry({ 'src/x.cjs': { s: ['1:0', '2:0'], b: ['1:0:1'] } }),
    },
  };
  const r = attribute(map);
  expect(r['t1.test.cjs']).toMatchObject({ coveredS: 3, coveredB: 2, uniqueS: 1, uniqueB: 0 });
  expect(r['t2.test.cjs']).toMatchObject({ coveredS: 3, coveredB: 1, uniqueS: 2, uniqueB: 0 });
  expect(r['t3.test.cjs']).toMatchObject({ coveredS: 2, coveredB: 1, uniqueS: 0, uniqueB: 0 });
});

test('a timed-out run leaves neither the child nor its grandchild', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-map-timeout-'));
  const { script, pidDir } = writeHangingScript(dir);
  try {
    const r = await runTestFile('any.test.cjs', { command: process.execPath, args: [script], timeoutMs: 5000 });
    expect(r).toMatchObject({ passed: false, timedOut: true, coverage: {} });
    const pids = recordedPids(pidDir);
    expect(pids).toHaveLength(2);
    expect(await survivorsOf(pids)).toEqual([]);
  } finally {
    killAll(pidDir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

test('runTestFile leaves no signal or exit listener behind', async () => {
  const count = () => ['SIGINT', 'SIGTERM', 'exit'].map((e) => process.listenerCount(e));
  const before = count();
  const r = await runTestFile('any.test.cjs', { command: process.execPath, args: ['-e', ''] });
  expect(r.passed).toBe(true);
  expect(count()).toEqual(before);
}, 60000);

test.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
])('%s to the CLI kills every running test process tree', async (signal, code) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cov-map-signal-'));
  const { script, pidDir } = writeHangingScript(dir);
  try {
    const out = path.join(dir, 'map.json');
    const cli = spawn('node', [CLI, 'a.test.cjs', 'b.test.cjs', '--jobs', '2', '--out', out], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: pathWithFakeNpx(dir, script) },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => cli.on('close', resolve));
    await waitFor(() => recordedPids(pidDir).length === 4, 30000);
    const pids = recordedPids(pidDir);
    cli.kill(signal);
    expect(await exited).toBe(code);
    expect(pids).toHaveLength(4);
    expect(await survivorsOf(pids)).toEqual([]);
    expect(fs.existsSync(out)).toBe(false);
  } finally {
    killAll(pidDir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
