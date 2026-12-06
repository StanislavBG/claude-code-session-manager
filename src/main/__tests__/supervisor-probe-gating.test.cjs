/**
 * supervisor-probe-gating.test.cjs — the stale-job probe runs with no tools,
 * holds a session slot (skips when none is free), and writes Tasks-ledger rows.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/supervisor-probe-gating.test.cjs
 */
'use strict';

import { test, expect, afterAll, vi } from 'vitest';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeClaudeStub, reapClaudeStubs } = require('../../../tests/helpers/claudeStub.cjs');
const { runProbe, probeJob, buildProbePrompt } = require('../supervisor.cjs');

afterAll(() => { delete process.env.SM_CLAUDE_BIN; reapClaudeStubs(); });

const OWN = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-own-')));
process.env.SM_OWN_LEDGER_CWD = OWN; // ac-7

const job = (cwd, slug = 'j1') => ({ slug, cwd, startedAt: new Date().toISOString(), runtime: { pid: process.pid } });

function fakeSlots(tokenOrNull) {
  return { acquire: vi.fn(() => tokenOrNull), release: vi.fn() };
}
function fakeLedger() {
  return { appendTaskStart: vi.fn(async () => ({ ok: 1 })), appendTaskEnd: vi.fn(async () => ({ ok: 1 })) };
}
function projectDir() {
  const d = fs.mkdtempSync(path.join(process.env.SM_SANDBOX_DIR || os.tmpdir(), 'probe-gate-'));
  fs.mkdirSync(path.join(d, 'session-manager-operations'));
  return fs.realpathSync(d);
}

async function argvFor(stdoutObj, exitCode = 0) {
  const dir = fs.mkdtempSync(path.join(process.env.SM_SANDBOX_DIR || os.tmpdir(), 'probe-argv-'));
  const outFile = path.join(dir, 'argv.json');
  const stub = writeClaudeStub({
    body: `
readPrompt();
require('node:fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(JSON.stringify(stdoutObj))} + '\\n');
process.exit(${exitCode});
`,
  });
  process.env.SM_CLAUDE_BIN = stub; // skip the shared role-alias symlink (races across parallel test files)
  const res = await runProbe(stub, 'p');
  if (!fs.existsSync(outFile)) throw new Error('stub did not run: ' + JSON.stringify(res));
  return { res, argv: JSON.parse(fs.readFileSync(outFile, 'utf8')) };
}

test('argv: --tools= with no --allowedTools, model pinned haiku', async () => {
  const { argv, res } = await argvFor({ type: 'result', subtype: 'success', total_cost_usd: 0.01, result: '{"verdict":"ok","action":"none"}' });
  expect(argv).toContain('--tools=');
  expect(argv).not.toContain('--allowedTools');
  expect(argv[argv.indexOf('--model') + 1]).toBe('claude-haiku-5-5');
  expect(res.outcome).toBe('ok');
  expect(res.costUsd).toBe(0.01);
}, 30000);

test('outcome: probe_error → error', async () => {
  const { res } = await argvFor({ type: 'result', subtype: 'error_max_budget_usd', is_error: true });
  expect(res.reason).toMatch(/^probe_error:/);
  expect(res.outcome).toBe('error');
}, 30000);

test('outcome: spawn failure → spawn_failed', async () => {
  const res = await runProbe(path.join(os.tmpdir(), 'no-such-claude-bin-xyz'), 'p');
  expect(res.outcome).toBe('spawn_failed');
}, 30000);

test('no slot: skipped once per slug per hour, no spawn, no action', async () => {
  const slots = fakeSlots(null);
  const probe = vi.fn();
  const ledger = fakeLedger();
  const logSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
  try {
    await probeJob(job('/tmp', 'noslot-1'), 12, { sessionSlots: slots, runProbe: probe, taskLedger: ledger });
    await probeJob(job('/tmp', 'noslot-1'), 13, { sessionSlots: slots, runProbe: probe, taskLedger: ledger });
    expect(slots.acquire).toHaveBeenCalledWith('supervisor-probe:noslot-1', { lane: 'task-interactive' });
    expect(probe).not.toHaveBeenCalled();
    expect(ledger.appendTaskStart).not.toHaveBeenCalled();
    const lines = logSpy.mock.calls.map((c) => JSON.parse(String(c[1])));
    expect(lines.filter((l) => l.verdict === 'skipped' && l.reason === 'no-slot')).toHaveLength(1);
    expect(slots.release).not.toHaveBeenCalled();
  } finally { logSpy.mockRestore(); }
});

test('ledger rows: start + end with step supervisor-probe, cost and outcome; slot released', async () => {
  const cwd = projectDir();
  const slots = fakeSlots('tok');
  const ledger = fakeLedger();
  const probe = vi.fn(async () => ({ verdict: 'ok', action: 'none', targetPid: null, reason: 'probe timeout', costUsd: 0.02, outcome: 'timeout' }));
  const logSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
  try {
    await probeJob(job(cwd, 'led-1'), 15, { sessionSlots: slots, runProbe: probe, taskLedger: ledger });
  } finally { logSpy.mockRestore(); }
  expect(probe).toHaveBeenCalledTimes(1);
  expect(slots.release).toHaveBeenCalledWith('tok');
  const [sCwd, start] = ledger.appendTaskStart.mock.calls[0];
  expect(sCwd).toBe(OWN);
  expect(sCwd).not.toBe(cwd);
  expect(start.caller).toEqual({ pipeline: 'session-manager', step: 'supervisor-probe', runId: cwd });
  expect(start.model).toBe('claude-haiku-5-5');
  const [eCwd, end] = ledger.appendTaskEnd.mock.calls[0];
  expect(eCwd).toBe(OWN);
  expect(end.caller).toEqual(start.caller);
  expect(end.taskId).toBe(start.taskId);
  expect(end.status).toBe('timeout');
  expect(end.costUsd).toBe(0.02);
});

test('ledger skipped when own ledger unresolved; no job.cwd → runId global; errors never block', async () => {
  const logSpy = vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
  try {
    {
      const ledger = fakeLedger();
      const probe = vi.fn(async () => ({ verdict: 'ok', action: 'none', targetPid: null, reason: '', costUsd: null, outcome: 'ok' }));
      await probeJob(job(projectDir(), 'skip-own'), 15, { sessionSlots: fakeSlots('t'), runProbe: probe, taskLedger: ledger, smOwnLedgerCwd: () => null });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(ledger.appendTaskStart).not.toHaveBeenCalled();
      expect(ledger.appendTaskEnd).not.toHaveBeenCalled();
    }
    {
      const ledger = fakeLedger();
      const probe = vi.fn(async () => ({ verdict: 'ok', action: 'none', targetPid: null, reason: '', costUsd: null, outcome: 'ok' }));
      await probeJob(job(undefined, 'nocwd'), 15, { sessionSlots: fakeSlots('t'), runProbe: probe, taskLedger: ledger });
      expect(ledger.appendTaskStart.mock.calls[0][0]).toBe(OWN);
      expect(ledger.appendTaskStart.mock.calls[0][1].caller.runId).toBe('global');
    }
    const bad = { appendTaskStart: vi.fn(async () => { throw new Error('boom'); }), appendTaskEnd: vi.fn() };
    const probe = vi.fn(async () => ({ verdict: 'ok', action: 'none', targetPid: null, reason: '', costUsd: null, outcome: 'ok' }));
    await probeJob(job(projectDir(), 'bad-1'), 15, { sessionSlots: fakeSlots('t'), runProbe: probe, taskLedger: bad });
    expect(probe).toHaveBeenCalledTimes(1);
    const logged = logSpy.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((l) => l.jobSlug === 'bad-1');
    expect(logged[0].verdict).toBe('ok');
  } finally { logSpy.mockRestore(); }
});

test('prompt words: no Bash / run the / execute', () => {
  const p = buildProbePrompt({ slug: 's', cwd: '/x', startedAt: 'now', ageMinutes: 1, lastActivityAge: 1, jobPid: 1, pstreeOutput: 't', childBashCmdlines: 'c', logTail: 'l' });
  for (const w of ['Bash', 'run the', 'execute']) expect(p).not.toContain(w);
});
