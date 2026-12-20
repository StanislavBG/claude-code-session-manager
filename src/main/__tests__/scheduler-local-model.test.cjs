'use strict';
import { test, expect, vi } from 'vitest';
const { localJobSpawnOverrides, resolveJobTrialModel, resolveJobTrialForSpawn, buildClaudeSpawnArgs } = require('../scheduler.cjs');
const { cleanChildEnv, assertNoCredentials } = require('../lib/process/cleanEnv.cjs');

const cfg = { enabled: true, model: 'sonnet', effort: 'high', goalTypes: ['wire'], share: 1 };

test('helper: null for Claude aliases, overrides for local ids', () => {
  expect(localJobSpawnOverrides('opus', { model: 'opus' }, {})).toBeNull();
  expect(localJobSpawnOverrides('sonnet', null, {})).toBeNull();
  expect(localJobSpawnOverrides('ollama:gemma3:27b', { model: 'ollama:gemma3:27b' }, {})).toEqual({
    model: 'gemma3:27b', effort: null,
    envExtra: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'sm-local-model', ANTHROPIC_API_KEY: '' },
  });
});

test('argv for a local model carries the tag and no effort', () => {
  const o = localJobSpawnOverrides('ollama:gemma3', null, {});
  const args = buildClaudeSpawnArgs({ model: o.model, effort: o.effort, sessionId: 's', resume: false });
  expect(args.slice(0, 3)).toEqual(['-p', '--model', 'gemma3']);
  expect(args).not.toContain('--effort');
  expect(args.join(' ')).not.toContain('ollama:');
});

test('Claude alias argv unchanged', () => {
  const args = buildClaudeSpawnArgs({ model: 'opus', effort: 'high', sessionId: 's', resume: false });
  expect(args.slice(0, 5)).toEqual(['-p', '--model', 'opus', '--effort', 'high']);
});

test('local env passes the credential assertion', () => {
  const { envExtra } = localJobSpawnOverrides('ollama:gemma3', null, {});
  expect(() => assertNoCredentials(Object.assign(cleanChildEnv({}), envExtra), { site: 'scheduler-job' })).not.toThrow();
});

test('trial arm never swaps a local model', async () => {
  const r = resolveJobTrialModel({ job: { slug: '1-a', agentType: 'dev-lead' }, goalText: 'wire: x', personaModel: 'ollama:gemma3', personaEffort: 'low', effortSource: 'persona', config: cfg, ledgerEntry: { arm: 'trial', model: 'sonnet' } });
  expect(r).toEqual({ model: 'ollama:gemma3', effort: 'low', arm: null, logLine: null });
  const appendLedger = vi.fn();
  const res = await resolveJobTrialForSpawn({
    job: { slug: '1-a' }, prdPath: '/x.md', spawnModel: 'ollama:gemma3', personaEffort: 'low',
    deps: { readTrialConfig: () => cfg, findPrdDirForJob: async () => null, readFile: async () => '# Goal\n\nwire: x\n', readLedgerEntry: () => null, appendLedger, log: () => {} },
  });
  expect(res.arm).toBeNull();
  expect(appendLedger).not.toHaveBeenCalled();
});

test('malformed ollama id throws naming the id', () => {
  expect(() => localJobSpawnOverrides('ollama:', null, {})).toThrow(/ollama:/);
  expect(() => localJobSpawnOverrides('ollama:bad tag!', null, {})).toThrow(/bad tag!/);
});
