'use strict';
import { test, expect, vi } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { resolveJobTrialModel, resolveJobTrialForSpawn, buildClaudeSpawnArgs, formatModelTrialLog } = require('../scheduler.cjs');
const { pickTrialArm } = require('../lib/scheduler/modelTrialArm.cjs');

const cfg = (share) => ({ enabled: true, model: 'sonnet', effort: 'high', goalTypes: ['wire'], share });
const base = { goalText: 'wire: do x', personaModel: 'opus', personaEffort: 'low', effortSource: 'persona', ledgerEntry: null };

test('trial override', () => {
  const r = resolveJobTrialModel({ ...base, job: { slug: '1-a', agentType: 'dev-lead' }, config: cfg(1) });
  expect(r).toEqual({ model: 'sonnet', effort: 'high', arm: 'trial', logLine: '[scheduler] model-trial: arm=trial model=sonnet goal=wire' });
});
test('control unchanged', () => {
  const r = resolveJobTrialModel({ ...base, job: { slug: '1-a', agentType: 'dev-lead' }, config: cfg(0) });
  expect(r).toEqual({ model: 'opus', effort: 'low', arm: 'control', logLine: '[scheduler] model-trial: arm=control model=opus goal=wire' });
});
test('ineligible: non-dev-lead and missing goal', () => {
  for (const r of [
    resolveJobTrialModel({ ...base, job: { slug: '1-a', agentType: 'validator' }, config: cfg(1) }),
    resolveJobTrialModel({ ...base, goalText: '', job: { slug: '1-a' }, config: cfg(1) }),
  ]) expect(r).toEqual({ model: 'opus', effort: 'low', arm: null, logLine: null });
});
test('default agentType is dev-lead', () => {
  expect(resolveJobTrialModel({ ...base, job: { slug: '1-a' }, config: cfg(1) }).arm).toBe('trial');
});
test('PRD effort kept', () => {
  expect(resolveJobTrialModel({ ...base, effortSource: 'prd', job: { slug: '1-a' }, config: cfg(1) }).effort).toBe('low');
});
test('ledger entry reused after config change / disable', () => {
  const r = resolveJobTrialModel({ ...base, job: { slug: '1-a' }, config: null, ledgerEntry: { slug: '1-a', arm: 'trial', model: 'haiku', goal: 'wire' } });
  expect(r.model).toBe('haiku'); expect(r.arm).toBe('trial');
});
test('no config: unchanged', () => {
  expect(resolveJobTrialModel({ ...base, job: { slug: '1-a' }, config: null })).toEqual({ model: 'opus', effort: 'low', arm: null, logLine: null });
  expect(pickTrialArm({ slug: '1-a', goalType: 'wire', agentType: 'dev-lead', config: null })).toBe(null);
});
test('exact log line', () => {
  expect(formatModelTrialLog({ arm: 'control', model: 'opus', goalType: 'doc' })).toBe('[scheduler] model-trial: arm=control model=opus goal=doc');
});
test('source order: resolve between personaResolution and buildClaudeSpawnArgs', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scheduler.cjs'), 'utf8');
  const a = src.indexOf('const personaResolution = await resolveJobAgentSnapshot(');
  const b = src.indexOf('const trialResolution = await resolveJobTrialForSpawn(');
  const c = src.indexOf('const jobArgs = buildClaudeSpawnArgs(');
  expect(a).toBeGreaterThan(0); expect(b).toBeGreaterThan(a); expect(c).toBeGreaterThan(b);
  const call = src.slice(c, c + 300);
  expect(call).toContain('model: trialResolution.model'); expect(call).toContain('effort: trialResolution.effort');
});

const mkDeps = ({ config = null, ledger = null } = {}) => ({
  readTrialConfig: vi.fn(() => config),
  findPrdDirForJob: vi.fn(async () => '/prds'),
  readFile: vi.fn(async () => '---\nslug: 1-a\n---\n# Goal\n\nwire: do x\n'),
  readLedgerEntry: vi.fn(() => ledger),
  appendLedger: vi.fn(),
  log: vi.fn(),
});
const spawnIn = { job: { slug: '1-a', agentType: 'dev-lead', goal: 'wire: do x' }, spawnModel: 'opus', personaEffort: 'low', effortSource: 'persona' };

test('no config, no ledger: no PRD read, ledger read, unchanged, nothing appended', async () => {
  const deps = mkDeps();
  const r = await resolveJobTrialForSpawn({ ...spawnIn, prdPath: null, deps });
  expect(r).toEqual({ model: 'opus', effort: 'low', arm: null, logLine: null });
  expect(deps.readFile).not.toHaveBeenCalled(); expect(deps.findPrdDirForJob).not.toHaveBeenCalled();
  expect(deps.readLedgerEntry).toHaveBeenCalledWith('1-a'); expect(deps.appendLedger).not.toHaveBeenCalled();
});
test('no config, ledger entry: pinned trial wins via ledgerEntry.goal', async () => {
  const ledger = { slug: '1-a', arm: 'trial', model: 'haiku', goal: 'wire' };
  const deps = mkDeps({ ledger });
  const r = await resolveJobTrialForSpawn({ ...spawnIn, prdPath: null, deps });
  expect(r).toEqual(resolveJobTrialModel({ job: spawnIn.job, goalText: '', personaModel: 'opus', personaEffort: 'low', effortSource: 'persona', config: null, ledgerEntry: ledger }));
  expect(r.model).toBe('haiku'); expect(r.logLine).toContain('goal=wire');
  expect(deps.readFile).not.toHaveBeenCalled(); expect(deps.findPrdDirForJob).not.toHaveBeenCalled(); expect(deps.appendLedger).not.toHaveBeenCalled();
});
test('prdPath set: findPrdDirForJob not called; new arm appended', async () => {
  const deps = mkDeps({ config: cfg(1) });
  const r = await resolveJobTrialForSpawn({ ...spawnIn, prdPath: '/x/1-a.md', deps });
  expect(deps.findPrdDirForJob).not.toHaveBeenCalled(); expect(deps.readFile).toHaveBeenCalledWith('/x/1-a.md');
  expect(r.arm).toBe('trial'); expect(deps.appendLedger).toHaveBeenCalledTimes(1);
});
test('no config, no ledger: spawn argv unchanged', async () => {
  const argBase = { sessionId: 's', resume: false, systemPrompt: 'You are dev-lead.', toolScope: null };
  for (const prdPath of [null, '/x/1-a.md']) {
    for (const effortSource of ['persona', 'prd']) {
      const r = await resolveJobTrialForSpawn({ ...spawnIn, effortSource, prdPath, deps: mkDeps() });
      expect(buildClaudeSpawnArgs({ ...argBase, model: r.model, effort: r.effort })).toEqual(buildClaudeSpawnArgs({ ...argBase, model: 'opus', effort: 'low' }));
    }
  }
});
