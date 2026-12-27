'use strict';

/**
 * preflightLastDate.test.cjs — a job whose precondition never comes true stops
 * at its last date without running, together with the jobs behind it; a green
 * check still runs it; its session hears about it in the settle digest; an
 * explicit reset starts a fresh wait.
 *
 * Run: timeout 200 npx vitest run src/main/__tests__/preflightLastDate.test.cjs
 */

import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');
const { clearMainModuleCache, registerActiveProject } = require('./_helpers/schedulerHarness.cjs');

const DAY = 86_400_000;
const RED = 'node -e "process.exit(3)"';
const GREEN = 'node -e "process.exit(0)"';
const EPIC = 'epic-a';

let tmpHome;
let saved;
let sched;
let hook;
let evaluateEpicSettle;
const projects = [];

beforeAll(() => {
  clearMainModuleCache();
  saved = { HOME: process.env.HOME, SM_SCHEDULER_HOME: process.env.SM_SCHEDULER_HOME };
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-last-date-'));
  process.env.HOME = tmpHome;
  process.env.SM_SCHEDULER_HOME = tmpHome;
  sched = require('../scheduler.cjs');
  hook = require('../lib/epic/epicValidationHook.cjs');
  ({ evaluateEpicSettle } = require('../lib/epic/epicSettle.cjs'));
  sched._setPreflightHoldNoticeSenderForTests(async () => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SM_CLAUDE_BIN;
  hook.__resetSettleForTests();
  for (const p of projects.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

afterAll(() => {
  sched._setPreflightHoldNoticeSenderForTests(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dayFromNow = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return localDay(d.getTime()); };
const queuePath = (cwd) => path.join(cwd, 'session-manager-operations', 'scheduler', 'state', 'queue.json');
const prdFile = (cwd, r) => path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', r.epicId, 'prds', `${r.slug}.md`);
const readRow = (cwd, slug) => JSON.parse(fs.readFileSync(queuePath(cwd), 'utf8')).jobs.find((j) => j.slug === slug);

/** Real PRD files too: a reconcile pass copies their fields onto the rows. */
function writePrd(cwd, r) {
  const fm = [`title: ${r.slug}`, `cwd: ${cwd}`, 'createdVia: scheduler-api'];
  if (r.dependsOn) fm.push(`dependsOn: [${r.dependsOn.join(', ')}]`);
  if (r.preflight) fm.push(`preflight: ${JSON.stringify(r.preflight)}`);
  if (r.waitsFor) fm.push(`waitsFor: ${JSON.stringify(r.waitsFor)}`);
  if (r.waitUntil) fm.push(`waitUntil: ${r.waitUntil}`);
  fs.mkdirSync(path.dirname(prdFile(cwd, r)), { recursive: true });
  fs.writeFileSync(prdFile(cwd, r), `---\n${fm.join('\n')}\n---\n# Goal\n\nx\n`);
}

function mkProject(rows) {
  const cwd = fs.mkdtempSync(path.join(tmpHome, 'project-'));
  projects.push(cwd);
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'initial');
  registerActiveProject(cwd);
  const full = rows.map((r) => ({ status: 'pending', cwd, agentType: 'dev-lead', epicId: EPIC, ...r }));
  for (const r of full) writePrd(cwd, r);
  fs.mkdirSync(path.dirname(queuePath(cwd)), { recursive: true });
  fs.writeFileSync(queuePath(cwd), JSON.stringify({ jobs: full }, null, 2));
  require('../lib/scheduler/queueStore.cjs').bustCwdCache();
  return cwd;
}

const holdFrom = (ms, extra = {}) => ({
  since: new Date(ms).toISOString(), attempts: 5, nextAt: new Date(ms + 1000).toISOString(),
  lastExit: 3, lastOutputTail: '', failText: 'x', ...extra,
});

async function gate(cwd, slug, now = Date.now()) {
  const settles = [];
  const result = await sched.runPreflightGate(readRow(cwd, slug), cwd, {
    now: () => now, scheduleSettle: (a) => settles.push(a),
  });
  return { result, settles, row: readRow(cwd, slug) };
}

test('a red check after waitUntil stops the row and everything behind it in one write; every session settles', async () => {
  const waitUntil = dayFromNow(-1);
  const cwd = mkProject([
    { slug: '9401-wait', preflight: RED, waitsFor: 'the store to sign', waitUntil, preflightHold: holdFrom(Date.now() - 5 * DAY), heldReason: 'waiting on precondition: x' },
    { slug: '9402-direct', dependsOn: ['9401-wait'] },
    { slug: '9403-indirect', dependsOn: ['9402-direct'], epicId: 'epic-b' },
    { slug: '9404-other' },
  ]);
  const { result, settles, row } = await gate(cwd, '9401-wait');
  const error = `waited until ${waitUntil}, but the precondition never came true: the store to sign`;
  expect(result).toBe('held');
  expect(row).toMatchObject({ status: 'failed', error, cancelledAt: expect.any(String), waitExpiredAt: expect.any(String) });
  expect(row.startedAt ?? null).toBeNull();
  expect(row.preflightHold).toBeUndefined();
  expect(row.heldReason ?? null).toBeNull();
  expect(row.statusHistory.at(-1)).toMatchObject({ from: 'pending', to: 'failed', source: 'scheduler:wait-expired' });
  for (const slug of ['9402-direct', '9403-indirect']) {
    const dep = readRow(cwd, slug);
    expect(dep).toMatchObject({ status: 'failed', cancelledAt: row.cancelledAt, waitExpiredAt: row.waitExpiredAt });
    expect(dep.error).toContain('9401-wait');
    expect(dep.error).not.toBe(error);
  }
  expect(readRow(cwd, '9404-other').status).toBe('pending');
  expect(settles).toHaveLength(2);
  expect(settles).toEqual(expect.arrayContaining([{ cwd, epicId: EPIC }, { cwd, epicId: 'epic-b' }]));
}, 60_000);

test('on the last date itself a red check still only holds; without waitsFor the error names the command', async () => {
  const today = dayFromNow(0);
  const cwd = mkProject([{ slug: '9411-today', preflight: RED, waitUntil: today }]);
  const [y, m, d] = today.split('-').map(Number);
  const first = await gate(cwd, '9411-today', new Date(y, m - 1, d, 23, 59, 59).getTime());
  expect(first.row.status).toBe('pending');
  const next = await gate(cwd, '9411-today', new Date(y, m - 1, d + 1, 1).getTime());
  expect(next.row.status).toBe('failed');
  expect(next.row.error).toBe(`waited until ${today}, but the precondition never came true: ${RED}`);
}, 60_000);

test('no waitUntil: 29 days after waitFrom the row waits, 31 days after it stops', async () => {
  const now = Date.now();
  // `since` is far older: only waitFrom counts.
  const hold = (days) => holdFrom(now - 90 * DAY, { waitFrom: new Date(now - days * DAY).toISOString() });
  const cwd = mkProject([
    { slug: '9421-day29', preflight: RED, preflightHold: hold(29) },
    { slug: '9422-day31', preflight: RED, preflightHold: hold(31) },
  ]);
  const early = await gate(cwd, '9421-day29', now);
  expect(early.row.status).toBe('pending');
  expect(early.row.preflightHold.waitFrom).toBe(hold(29).waitFrom);
  const late = await gate(cwd, '9422-day31', now);
  expect(late.row.status).toBe('failed');
  expect(late.row.error).toBe(`waited until ${localDay(now - DAY)}, but the precondition never came true: ${RED}`);
}, 60_000);

test('a row held since 90 days ago with no waitFrom stays pending and starts its wait now', async () => {
  const now = Date.now();
  const cwd = mkProject([{ slug: '9431-old', preflight: RED, preflightHold: holdFrom(now - 90 * DAY) }]);
  const first = await gate(cwd, '9431-old', now);
  expect(first.row.status).toBe('pending');
  expect(first.row.preflightHold).toMatchObject({ waitFrom: new Date(now).toISOString(), attempts: 6 });
  expect(first.settles).toEqual([]);
  const second = await gate(cwd, '9431-old', now + 2 * DAY);
  expect(second.row.preflightHold.waitFrom).toBe(new Date(now).toISOString());
  expect((await gate(cwd, '9431-old', now + 31 * DAY)).row.status).toBe('failed');
}, 60_000);

test('a green check after the last date lets the job run', async () => {
  const cwd = mkProject([{ slug: '9441-green', preflight: GREEN, waitUntil: dayFromNow(-3), preflightHold: holdFrom(Date.now() - 40 * DAY) }]);
  const { result, row } = await gate(cwd, '9441-green');
  expect(result).toBe('pass');
  expect(row.status).toBe('pending');
  expect(row.preflightHold).toBeUndefined();
  expect(row.waitExpiredAt).toBeUndefined();
}, 60_000);

test('the reroute after SCHEDULER_VERDICT: FAIL stops the row when its last date has passed', async () => {
  const settle = vi.spyOn(hook, 'scheduleEpicSettle').mockImplementation(() => {});
  const waitUntil = dayFromNow(-1);
  const preflight = `node -e "process.exit(require('fs').existsSync('broken.flag')?3:0)"`;
  const cwd = mkProject([
    { slug: '9451-reroute', preflight, waitUntil },
    { slug: '9452-behind', dependsOn: ['9451-reroute'] },
  ]);
  process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({
    allowCommitUnder: os.tmpdir(),
    body: `require('fs').writeFileSync(${JSON.stringify(path.join(cwd, 'broken.flag'))}, 'x');
require('fs').writeFileSync('partial.txt', 'partial work\\n');
runGit(['add', 'partial.txt']);
runGit(['commit', '-q', '-m', 'feat: partial work']);
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'SCHEDULER_VERDICT: FAIL not signed' }) + '\\n');
process.exit(0);`,
  });
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', 'reroute');
  fs.mkdirSync(runDir, { recursive: true });
  await sched.spawnJob(readRow(cwd, '9451-reroute'), 'run-reroute', runDir, cwd);
  const row = readRow(cwd, '9451-reroute');
  expect(fs.existsSync(path.join(cwd, 'broken.flag'))).toBe(true); // the run did happen
  expect(row).toMatchObject({
    status: 'failed', waitExpiredAt: expect.any(String), cancelledAt: expect.any(String),
    error: `waited until ${waitUntil}, but the precondition never came true: ${preflight}`,
  });
  expect(row.preflightHold).toBeUndefined();
  expect(readRow(cwd, '9452-behind')).toMatchObject({ status: 'failed', waitExpiredAt: row.waitExpiredAt });
  expect(settle.mock.calls.map(([a]) => a)).toEqual([{ cwd, epicId: EPIC }]);
}, 120_000);

test('an explicit reset clears waitExpiredAt and starts a fresh wait', async () => {
  const now = Date.now();
  const cwd = mkProject([{ slug: '9461-reset', preflight: RED, preflightHold: holdFrom(now - 40 * DAY, { waitFrom: new Date(now - 40 * DAY).toISOString() }) }]);
  expect((await gate(cwd, '9461-reset', now)).row.waitExpiredAt).toBeTruthy();
  expect(await sched.remote.resetJob('9461-reset', { cwd })).toMatchObject({ ok: true, status: 'pending' });
  const row = readRow(cwd, '9461-reset');
  expect(row.status).toBe('pending');
  expect(row.waitExpiredAt).toBeUndefined();
  expect(row.cancelledAt).toBeUndefined();
  const again = await gate(cwd, '9461-reset', now + 1000);
  expect(again.row.status).toBe('pending');
  expect(again.row.preflightHold.waitFrom).toBe(new Date(now + 1000).toISOString());
}, 60_000);

test('a reset with a past waitUntil is refused until the PRD gets a new date', async () => {
  const def = { slug: '9471-past', epicId: EPIC, preflight: RED, waitUntil: dayFromNow(-1) };
  const cwd = mkProject([def]);
  await gate(cwd, def.slug);
  const refused = await sched.remote.resetJob(def.slug, { cwd });
  expect(refused.ok).toBe(false);
  expect(refused.error).toContain('waitUntil');
  expect(refused.error).toContain('scheduler_update_prd');
  expect(readRow(cwd, def.slug)).toMatchObject({ status: 'failed', waitExpiredAt: expect.any(String) });
  // No reconcile in between: the reset itself must see the new date.
  writePrd(cwd, { ...def, waitUntil: dayFromNow(5) });
  expect(await sched.remote.resetJob(def.slug, { cwd })).toMatchObject({ ok: true });
  expect(readRow(cwd, def.slug)).toMatchObject({ status: 'pending', waitUntil: dayFromNow(5) });
}, 60_000);

test('the digest lists stopped rows in their own section, not under Cancelled', () => {
  const at = new Date().toISOString();
  const stopped = (slug, extra) => ({ slug, epicId: EPIC, status: 'failed', cancelledAt: at, finishedAt: at, ...extra });
  const jobs = [
    stopped('9481-wait', { waitExpiredAt: at, error: 'waited until 2026-12-01, but the precondition never came true: the store' }),
    stopped('9482-behind', { waitExpiredAt: at, error: 'stopped because it depends on 9481-wait' }),
    stopped('9483-cancel', { error: 'cancelled via admin API' }),
  ];
  const settle = evaluateEpicSettle({ epicId: EPIC, jobs });
  expect(settle).toMatchObject({ settled: true, hasContent: true, cancelled: ['9483-cancel'] });
  expect(settle.waitExpired).toEqual(jobs.slice(0, 2).map((j) => ({ slug: j.slug, reason: j.error })));
  expect(settle.digestKey).not.toBe(evaluateEpicSettle({ epicId: EPIC, jobs: jobs.slice(2) }).digestKey);

  const text = hook.buildSettledDigest(settle, { epicId: EPIC });
  const section = (name) => text.split('\n\n').find((s) => s.startsWith(name));
  expect(section('Waited until the last date (2)')).toContain(`- 9481-wait — ${jobs[0].error}`);
  expect(section('Waited until the last date (2)')).toContain(`- 9482-behind — ${jobs[1].error}`);
  expect(section('Cancelled (1)')).toContain('9483-cancel');
  expect(section('Cancelled (1)')).not.toMatch(/9481|9482/);
  expect(hook.buildSettledDigest(evaluateEpicSettle({ epicId: EPIC, jobs: jobs.slice(2) }), { epicId: EPIC })).not.toContain('Waited until the last date');
});

test('a closed session whose job reached its last date is reopened for the digest', async () => {
  const at = new Date().toISOString();
  const jobs = [{ slug: '9491-wait', epicId: EPIC, status: 'failed', cancelledAt: at, waitExpiredAt: at, finishedAt: at, error: 'waited until x' }];
  const closedAt = new Date(Date.now() - DAY).toISOString();
  let open = false;
  const sendPrompt = vi.fn(async () => ({ disposition: 'sent' }));
  const res = await hook.runEpicSettle({ cwd: tmpHome, epicId: EPIC }, {
    readActiveIndex: () => (open ? { sessions: { [EPIC]: { status: 'active' } }, events: { [EPIC]: [] } } : { sessions: {}, events: {} }),
    readClosedSession: async () => ({ session: { id: EPIC, status: 'completed', completedAt: closedAt }, events: [], archivedAt: closedAt }),
    reopenSession: async () => { open = true; return { ok: true }; },
    loadJobs: async () => jobs,
    readVerdictFiles: () => [],
    appendResponseEvent: async () => true,
    sendPrompt,
  });
  expect(res).toEqual({ action: 'digest-sent' });
  expect(sendPrompt.mock.calls[0][1]).toContain('- 9491-wait — waited until x');
  expect(sendPrompt.mock.calls[0][3].needsChat).toBe(true);
});
