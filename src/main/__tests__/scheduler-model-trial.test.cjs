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
test('resolveJobTrialForSpawn trial model yields the trial model in buildClaudeSpawnArgs (executeJob wiring: see the executeJob test)', async () => {
  const deps = mkDeps({ ledger: { slug: '1-a', arm: 'trial', model: 'haiku', goal: 'wire' } });
  const r = await resolveJobTrialForSpawn({ ...spawnIn, prdPath: null, deps });
  const argBase = { sessionId: 's', resume: false, systemPrompt: 'You are dev-lead.', toolScope: null };
  const args = buildClaudeSpawnArgs({ ...argBase, model: r.model, effort: r.effort });
  expect(args).toEqual(buildClaudeSpawnArgs({ ...argBase, model: 'haiku', effort: r.effort }));
  expect(args).not.toEqual(buildClaudeSpawnArgs({ ...argBase, model: 'opus', effort: r.effort }));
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

test('executeJob passes the trial arm model and effort into the spawned child argv', async () => {
  const os = require('node:os');
  const claudeStub = require('../../../tests/helpers/claudeStub.cjs');
  const modelTrialArm = require('../lib/scheduler/modelTrialArm.cjs');
  const { executeJob } = require('../scheduler.cjs');
  // HOME stays the per-run sandbox HOME (config.cjs pins its write roots at load). The trial
  // config is stubbed, not written to <HOME>/.claude/session-manager/model-trial.json, because
  // that HOME is shared by every test file in the run: a real file would put any concurrent
  // dev-lead 'wire:' job on the trial arm.
  // share 1 → every eligible dev-lead PRD lands in the trial arm.
  const cfgSpy = vi.spyOn(modelTrialArm, 'readTrialConfig').mockReturnValue({ enabled: true, model: 'haiku', effort: 'high', goalTypes: ['wire'], share: 1 });
  const saved = { SM_CLAUDE_BIN: process.env.SM_CLAUDE_BIN };
  const tmpHome = os.homedir();
  const mainCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-model-trial-main-'));
  let runDir;
  try {
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-model-trial-run-'));
    const slug = `6052-trial-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
    const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
    fs.mkdirSync(prdsDir, { recursive: true });
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), `---\nslug: ${slug}\n---\n# Goal\n\nwire: do x\n`, 'utf8');
    process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
      require('fs').writeFileSync(require('path').join(process.cwd(), 'argv.marker'), JSON.stringify(process.argv.slice(2)), 'utf8');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
      process.exit(0);
    ` });
    const result = await executeJob({ slug, cwd: mainCwd }, runDir, mainCwd, () => Promise.resolve());
    expect(result.exitCode).toBe(0);
    expect(cfgSpy).toHaveBeenCalled();
    const argv = JSON.parse(fs.readFileSync(path.join(mainCwd, 'argv.marker'), 'utf8'));
    // Seeded dev-lead persona is model: sonnet, no effort — so these come only from the trial arm.
    expect(argv[argv.indexOf('--model') + 1]).toBe('haiku');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('high');
  } finally {
    cfgSpy.mockRestore();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(mainCwd, { recursive: true, force: true });
    if (runDir) fs.rmSync(runDir, { recursive: true, force: true });
  }
});
