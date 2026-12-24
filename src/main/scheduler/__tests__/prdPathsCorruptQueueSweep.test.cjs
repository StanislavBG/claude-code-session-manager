/**
 * prdPathsCorruptQueueSweep.test.cjs
 *
 * GitHub issue 82: flagUnreadable copies an unreadable queue.json next to
 * itself once per app start and nothing deleted those copies, so a crash loop
 * could fill the disk. The boot sweep keeps the two newest per project.
 *
 * HOME and SM_SCHEDULER_HOME point at a temp dir BEFORE prdPaths.cjs loads.
 *
 * Run: timeout 300 npx vitest run src/main/scheduler/__tests__/prdPathsCorruptQueueSweep.test.cjs
 */

'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const prevEnv = { HOME: process.env.HOME, SM_SCHEDULER_HOME: process.env.SM_SCHEDULER_HOME };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'corrupt-queue-sweep-'));
process.env.HOME = path.join(tmpRoot, 'home');
process.env.SM_SCHEDULER_HOME = path.join(tmpRoot, 'home', '.claude', 'session-manager');

const schedulerPaths = require('../../lib/scheduler/schedulerPaths.cjs');
const queueStore = require('../../lib/scheduler/queueStore.cjs');
const prdPaths = require('../prdPaths.cjs');

const MB = 1024 * 1024;
let caseDir;
let logSpy;
let warnSpy;

/** A repo root; `files` (name → size in bytes) go into its scheduler/state folder. */
function makeProject(name, files) {
  const cwd = path.join(caseDir, name);
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const stateDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  if (files) {
    fs.mkdirSync(stateDir, { recursive: true });
    for (const [file, size] of Object.entries(files)) fs.writeFileSync(path.join(stateDir, file), Buffer.alloc(size));
  }
  return { cwd, stateDir };
}

const corrupt = (stamps, size = 1) => Object.fromEntries(stamps.map((n) => [`queue.json.corrupt-${n}`, size]));
const ls = (dir) => fs.readdirSync(dir).sort();
const corruptLogs = () => logSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('.corrupt-'));

function makeBaks(count) {
  const root = schedulerPaths.scheduledPlansRoot();
  fs.mkdirSync(root, { recursive: true });
  for (let i = 1; i <= count; i++) fs.writeFileSync(path.join(root, `queue.json.bak-${i}`), 'x');
  return root;
}

beforeEach(() => {
  caseDir = fs.mkdtempSync(path.join(tmpRoot, 'case-'));
  fs.rmSync(schedulerPaths.scheduledPlansRoot(), { recursive: true, force: true });
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => { vi.restoreAllMocks(); });

afterAll(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('ac-1: sweepQueueBackups keeps the 2 newest corrupt copies and touches nothing else', async () => {
  const others = { 'queue.json': 1, 'queue.json.bak': 1, 'history.jsonl': 1, 'queue.json.corrupt-notes': 1 };
  // 999 sorts after 1000+ as text: only a numeric sort picks the right two.
  const p = makeProject('a', { ...others, ...corrupt([999, 1000, 3000, 2000, 1500]) });
  vi.spyOn(queueStore, 'stateCwds').mockReturnValue([p.cwd]);

  await prdPaths.sweepQueueBackups();

  expect(ls(p.stateDir)).toEqual(
    [...Object.keys(others), 'queue.json.corrupt-2000', 'queue.json.corrupt-3000'].sort(),
  );
});

test('ac-2: a repo root and its subfolder are swept once', async () => {
  const p = makeProject('a', corrupt([1, 2, 3]));
  const sub = path.join(p.cwd, 'src');
  fs.mkdirSync(sub);
  const readdir = vi.spyOn(fsp, 'readdir');

  await prdPaths.sweepCorruptQueueCopies([p.cwd, sub]);

  expect(readdir.mock.calls.filter(([dir]) => dir === p.stateDir)).toHaveLength(1);
  expect(ls(p.stateDir)).toEqual(['queue.json.corrupt-2', 'queue.json.corrupt-3']);
  expect(corruptLogs()).toHaveLength(1);
});

test('ac-2: missing state folders and unusable cwds do not stop the next project', async () => {
  const missing = makeProject('missing');
  const good = makeProject('good', corrupt([1, 2, 3]));

  await prdPaths.sweepCorruptQueueCopies([missing.cwd, 'relative/path', '', null, path.join(caseDir, 'gone'), good.cwd]);

  expect(ls(good.stateDir)).toEqual(['queue.json.corrupt-2', 'queue.json.corrupt-3']);
});

test('ac-2: one copy that cannot be deleted does not stop the others', async () => {
  const p = makeProject('a', corrupt([1, 3, 4]));
  fs.mkdirSync(path.join(p.stateDir, 'queue.json.corrupt-2')); // unlink on a folder fails

  await prdPaths.sweepCorruptQueueCopies([p.cwd]);

  expect(ls(p.stateDir)).toEqual(['queue.json.corrupt-2', 'queue.json.corrupt-3', 'queue.json.corrupt-4']);
  expect(warnSpy).toHaveBeenCalledTimes(1);
});

test('ac-3: the 5 newest numbered backups are kept', async () => {
  vi.spyOn(queueStore, 'stateCwds').mockReturnValue([]);
  const root = makeBaks(12);

  await prdPaths.sweepQueueBackups();

  expect(ls(root)).toEqual([8, 9, 10, 11, 12].map((n) => `queue.json.bak-${n}`).sort());
});

test.each([['missing', 0], ['holding 5 backups', 5]])(
  'ac-3: with the scheduled-plans folder %s, corrupt copies are still swept',
  async (_label, baks) => {
    const p = makeProject('a', corrupt([1, 2, 3]));
    vi.spyOn(queueStore, 'stateCwds').mockReturnValue([p.cwd]);
    const root = baks ? makeBaks(baks) : null;

    await prdPaths.sweepQueueBackups();

    if (root) expect(ls(root)).toHaveLength(baks);
    else expect(fs.existsSync(schedulerPaths.scheduledPlansRoot())).toBe(false);
    expect(ls(p.stateDir)).toEqual(['queue.json.corrupt-2', 'queue.json.corrupt-3']);
  },
);

test('ac-4: one log line per swept folder names the folder, the count and the MB freed', async () => {
  const a = makeProject('a', corrupt([1, 2, 3, 4], MB));
  const b = makeProject('b', corrupt([1, 2, 3], MB));
  const clean = makeProject('clean', corrupt([1, 2], MB));
  vi.spyOn(queueStore, 'stateCwds').mockReturnValue([a.cwd, b.cwd, clean.cwd]);

  await prdPaths.sweepQueueBackups();

  const lines = corruptLogs();
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain(a.stateDir);
  expect(lines[0]).toMatch(/removed 2 .*2\.0 MB/);
  expect(lines[1]).toContain(b.stateDir);
  expect(lines[1]).toMatch(/removed 1 .*1\.0 MB/);
});
