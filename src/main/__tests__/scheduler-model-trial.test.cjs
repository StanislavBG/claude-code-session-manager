'use strict';
import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { resolveJobTrialModel, formatModelTrialLog } = require('../scheduler.cjs');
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
  const b = src.indexOf('const trialResolution = resolveJobTrialModel(');
  const c = src.indexOf('const jobArgs = buildClaudeSpawnArgs(');
  expect(a).toBeGreaterThan(0); expect(b).toBeGreaterThan(a); expect(c).toBeGreaterThan(b);
  const call = src.slice(c, c + 300);
  expect(call).toContain('model: trialResolution.model'); expect(call).toContain('effort: trialResolution.effort');
});
