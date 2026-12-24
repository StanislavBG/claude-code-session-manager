/**
 * mutants.test.cjs — findMutationSites on inline source, plus the real CLI on
 * atomicFs.cjs (byte-identical afterwards, also after SIGTERM mid-run).
 *
 * The CLI runs in a private copy of the tracked tree, never the live checkout.
 * It rewrites its target in place for seconds at a time, and atomicFs.cjs is
 * required by hundreds of test files: run against the live file inside a full
 * `npm run test:unit`, every sibling process that loaded atomicFs during that
 * window got a mutant (e.g. readJsonOrSync's `=== ''` -> `!== ''` returns the
 * fallback for every non-empty file) and failed for no reason of its own —
 * restorableSessions.test.cjs's four claimed-id tests, 2026-11-20.
 *
 * Run: timeout 400 npx vitest run scripts/test-quality/__tests__/mutants.test.cjs
 */

'use strict';

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { findMutationSites, testsMentioning } = require('../mutants.cjs');
const { buildMap } = require('../coverage-map.cjs');
const { writeHangingScript, pathWithFakeNpx, recordedPids, waitFor, survivorsOf, killAll } = require('./procFixtures.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SRC = 'src/main/lib/util/atomicFs.cjs';
const LIVE_SRC = path.join(REPO_ROOT, SRC);

let dir;
let mapPath;
let copyRoot; // private copy the CLI mutates; the live checkout is never written
let CLI_COPY;
let SRC_ABS;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of ['VITEST', 'VITEST_POOL_ID', 'VITEST_WORKER_ID', 'VITEST_MODE']) delete env[k];
  return env;
};

/**
 * Copy every tracked file (working-tree contents) to `dest`, link node_modules,
 * and stage SRC in a fresh repo so the CLI's clean-file check passes there.
 */
function makeTreeCopy(dest) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
  for (const f of files) {
    const from = path.join(REPO_ROOT, f);
    let st;
    try { st = fs.lstatSync(from); } catch { continue; } // tracked but deleted in the working tree
    if (!st.isFile()) continue;
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')), path.join(dest, 'node_modules'), 'dir');
  execFileSync('git', ['init', '-q'], { cwd: dest });
  execFileSync('git', ['add', '--', SRC], { cwd: dest });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutants-test-'));
  mapPath = path.join(dir, 'map.json');
  copyRoot = path.join(dir, 'tree');
  makeTreeCopy(copyRoot);
  CLI_COPY = path.join(copyRoot, 'scripts/test-quality/mutants.cjs');
  SRC_ABS = path.join(copyRoot, SRC);
  // Scoped fixture: only atomicFs's own test file, not every test that mentions
  // it — the coverage pass over all of them blew the 240 s budget under suite load.
  const ownTests = testsMentioning(SRC).filter((f) => f === 'src/main/lib/util/__tests__/atomicFs.test.cjs');
  expect(ownTests).toHaveLength(1);
  const map = await buildMap(ownTests, { jobs: 1 });
  // A timed-out or failed coverage run has no coverage, so the CLI would sample
  // 0 mutants and never touch the file. Fail here, where the reason is visible.
  const entry = map.files[ownTests[0]];
  expect(entry).toMatchObject({ passed: true, timedOut: false });
  expect(Object.keys(entry.coverage)).toContain(SRC);
  fs.writeFileSync(mapPath, JSON.stringify(map));
}, 240000);

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('findMutationSites returns the exact operators', () => {
  const text = [
    'function f(a, b) {',
    '  if (a === b && a < 2) return true;',
    '  return a >= 1 || b != 3;',
    '}',
  ].join('\n');
  const sites = findMutationSites('x.cjs', text);
  expect(sites.map((s) => [s.line, s.op])).toEqual([
    [2, 'if->if-not'],
    [2, '===->!=='],
    [2, '&&->||'],
    [2, '<->>='],
    [2, 'true->false'],
    [3, '>=-><'],
    [3, '||->&&'],
    [3, '!=->=='],
  ]);
  const ifSite = sites[0];
  expect(ifSite.original).toBe('a === b && a < 2');
  expect(ifSite.replacement).toBe('!(a === b && a < 2)');
  expect(text.slice(sites[1].start, sites[1].end)).toBe('===');
});

test('CLI on atomicFs.cjs returns 4 mutants and restores the file', () => {
  const before = fs.readFileSync(SRC_ABS);
  const live = fs.readFileSync(LIVE_SRC);
  const out = path.join(dir, 'out.json');
  const r = spawnSync(
    'node',
    [CLI_COPY, SRC, '--map', mapPath, '--max', '4', '--seed', '1', '--jobs', '2', '--out', out],
    { cwd: copyRoot, env: cleanEnv(), encoding: 'utf8' },
  );
  expect(r.status, r.stderr).toBe(0);
  const res = JSON.parse(fs.readFileSync(out, 'utf8'));
  expect(res.src).toBe(SRC);
  expect(res.mutants).toHaveLength(4);
  for (const m of res.mutants) expect(Array.isArray(m.killedBy)).toBe(true);
  expect(fs.readFileSync(SRC_ABS).equals(before)).toBe(true);
  expect(fs.readFileSync(LIVE_SRC).equals(live)).toBe(true);
}, 240000);

test('SIGTERM mid-run leaves atomicFs.cjs byte-identical, and the live checkout is never mutated', async () => {
  const before = fs.readFileSync(SRC_ABS);
  const live = fs.readFileSync(LIVE_SRC);
  const child = spawn(
    'node',
    [CLI_COPY, SRC, '--map', mapPath, '--max', '4', '--seed', '1', '--jobs', '2', '--out', path.join(dir, 'o2.json')],
    { cwd: copyRoot, env: cleanEnv(), stdio: 'ignore' },
  );
  const exited = new Promise((resolve) => child.on('close', resolve));
  let mutated = false;
  let liveMutated = false;
  // Poll for the real event (the copy mutated) at a fine grain, bounded by a
  // deadline rather than a fixed count of coarse ticks.
  const deadline = Date.now() + 120000;
  while (!mutated && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    mutated = !fs.readFileSync(SRC_ABS).equals(before);
    liveMutated = liveMutated || !fs.readFileSync(LIVE_SRC).equals(live);
  }
  child.kill('SIGTERM');
  await exited;
  expect(mutated).toBe(true);
  expect(liveMutated).toBe(false);
  expect(fs.readFileSync(SRC_ABS).equals(before)).toBe(true);
  expect(fs.readFileSync(LIVE_SRC).equals(live)).toBe(true);
}, 240000);

test('SIGTERM mid-run restores the source and leaves no test process', async () => {
  const before = fs.readFileSync(SRC_ABS);
  const work = fs.mkdtempSync(path.join(dir, 'sigterm-'));
  const { script, pidDir } = writeHangingScript(work);
  try {
    const child = spawn('node', [CLI_COPY, SRC, '--map', mapPath, '--max', '1', '--out', path.join(work, 'out.json')], {
      cwd: copyRoot,
      env: { ...cleanEnv(), PATH: pathWithFakeNpx(work, script) },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => child.on('close', resolve));
    await waitFor(() => recordedPids(pidDir).length === 2, 30000);
    const pids = recordedPids(pidDir);
    const mutated = !fs.readFileSync(SRC_ABS).equals(before);
    child.kill('SIGTERM');
    expect(await exited).toBe(143);
    expect(mutated).toBe(true);
    expect(pids).toHaveLength(2);
    expect(await survivorsOf(pids)).toEqual([]);
    expect(fs.readFileSync(SRC_ABS).equals(before)).toBe(true);
  } finally {
    killAll(pidDir);
  }
}, 60000);

describe('coverage entries the CLI needs', () => {
  const OWN = 'src/main/lib/util/__tests__/atomicFs.test.cjs';
  const MENTIONS = 'src/main/lib/__tests__/mdDocRefs.test.cjs';
  const OTHER = 'src/main/lib/__tests__/noSuchOther.test.cjs';
  const healthy = () => JSON.parse(fs.readFileSync(mapPath, 'utf8')).files[OWN];
  const failed = (extra) => ({ ...healthy(), passed: false, ...extra });

  /** Runs the CLI with an `npx` that logs the test file it was given and exits `npxExit`. */
  function runCli({ files, src = SRC, npxExit = 0 }) {
    const work = fs.mkdtempSync(path.join(dir, 'needed-'));
    const log = path.join(work, 'ran.log');
    const script = path.join(work, 'npx.cjs');
    fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv[4] + '\\n');process.exit(${npxExit});`);
    const out = path.join(work, 'out.json');
    const args = [CLI_COPY, src, '--max', '1', '--out', out];
    if (files) {
      fs.writeFileSync(path.join(work, 'map.json'), JSON.stringify({ files }));
      args.push('--map', path.join(work, 'map.json'));
    }
    const r = spawnSync('node', args, {
      cwd: copyRoot,
      env: { ...cleanEnv(), PATH: pathWithFakeNpx(work, script) },
      encoding: 'utf8',
    });
    const ran = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { ...r, ran, out };
  }

  const expectRefused = (r) => {
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(fs.existsSync(r.out)).toBe(false);
  };

  test('names each timed-out or failed test file and mutates nothing', () => {
    expect(testsMentioning(SRC)).toEqual(expect.arrayContaining([OWN, MENTIONS]));
    const r = runCli({ files: { [OWN]: failed({ timedOut: true, coverage: {} }), [MENTIONS]: failed(), [OTHER]: failed() } });
    expectRefused(r);
    expect(r.stderr).toMatch(new RegExp(`${OWN}.*timed out`));
    expect(r.stderr).toMatch(new RegExp(`${MENTIONS}.*failed`));
    expect(r.stderr).not.toContain(OTHER);
    expect(r.ran).toEqual([]);
  });

  test('one failed entry among healthy ones still stops the run', () => {
    const r = runCli({ files: { [OWN]: healthy(), [MENTIONS]: failed() } });
    expectRefused(r);
    expect(r.stderr).toContain(MENTIONS);
    expect(r.stderr).not.toContain(OWN);
    expect(r.ran).toEqual([]);
  });

  test('a coverage run of its own that fails is reported the same way', () => {
    const r = runCli({ src: 'src/renderer/lib/compactPath.ts', npxExit: 1 });
    expectRefused(r);
    expect(r.stderr).toContain('src/renderer/lib/__tests__/compactPath.test.ts');
  });

  test('says no test covers the file when only other entries exist', () => {
    const r = runCli({ files: { [OTHER]: healthy() } });
    expectRefused(r);
    expect(r.stderr).toContain(`no test covers ${SRC}`);
    expect(r.ran).toEqual([]);
  });

  test('ignores failed entries for other test files', () => {
    const r = runCli({ files: { [OWN]: healthy(), [OTHER]: failed() } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('1 mutants, 1 survived');
    expect(JSON.parse(fs.readFileSync(r.out, 'utf8')).mutants).toHaveLength(1);
    expect(r.ran).toEqual([OWN]);
  });
});
