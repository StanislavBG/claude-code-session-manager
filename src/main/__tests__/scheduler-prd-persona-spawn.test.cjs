/**
 * scheduler-prd-persona-spawn.test.cjs — PRD 1115: a PRD's `agentType`
 * frontmatter must actually drive the headless spawn (--append-system-prompt
 * with the persona's frontmatter-stripped, capped body, and --model with the
 * persona's own model), not just sit in the prompt as prose the executor may
 * or may not obey. Covers buildClaudeSpawnArgs' pure argv shape plus a real
 * executeJob spawn (stub `claude` binary) proving the resolved persona
 * actually reaches the child process, and that a dangling agentType or an
 * invalid persona is refused before spawn (persona_missing / persona_invalid).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-prd-persona-spawn.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

let tmpHome;
let originalHome;
let executeJob;
let buildClaudeSpawnArgs;

// Copied from HEADLESS_DISALLOWED_TOOLS in scheduler.cjs (about line 5622) —
// a literal, not an import of the list under test. Comparing against the
// same binding the production code exports would still pass if that list
// were ever emptied by mistake; a literal catches it.
const EXPECTED_HEADLESS_DISALLOWED_TOOLS = [
  'ScheduleWakeup',
  'CronCreate',
  'CronDelete',
  'CronList',
  'Monitor',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
];

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prd-persona-spawn-'));
  process.env.HOME = tmpHome;
  ({ executeJob, buildClaudeSpawnArgs } = require('../scheduler.cjs'));
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.SM_CLAUDE_BIN;
});

// ---------- buildClaudeSpawnArgs: systemPrompt -> --append-system-prompt ----------

test('buildClaudeSpawnArgs: a given systemPrompt is passed via --append-system-prompt', () => {
  const args = buildClaudeSpawnArgs({ model: 'opus', sessionId: 'sid', resume: false, systemPrompt: 'You are dev-lead.' });
  const idx = args.indexOf('--append-system-prompt');
  expect(idx).toBeGreaterThanOrEqual(0);
  expect(args[idx + 1]).toBe('You are dev-lead.');
});

test('buildClaudeSpawnArgs: omits --append-system-prompt entirely when systemPrompt is absent', () => {
  const args = buildClaudeSpawnArgs({ model: 'sonnet', sessionId: 'sid', resume: false });
  expect(args).not.toContain('--append-system-prompt');
});

test('buildClaudeSpawnArgs: model is never omitted even without a systemPrompt', () => {
  const args = buildClaudeSpawnArgs({ model: 'sonnet', sessionId: 'sid', resume: false });
  const idx = args.indexOf('--model');
  expect(idx).toBeGreaterThanOrEqual(0);
  expect(args[idx + 1]).toBe('sonnet');
});

test('buildClaudeSpawnArgs: --disallowedTools carries the frozen headless list and is immediately followed by another flag', () => {
  const args = buildClaudeSpawnArgs({ model: 'sonnet', sessionId: 'sid', resume: false });
  const idx = args.indexOf('--disallowedTools');
  expect(idx).toBeGreaterThanOrEqual(0);
  expect(args[idx + 1]).toBe(EXPECTED_HEADLESS_DISALLOWED_TOOLS.join(','));
  // Never last, never right before the prompt: the variadic list must be
  // ended by another flag.
  expect(args[idx + 2]).toMatch(/^--/);
});

// ---------- real spawn: persona actually reaches the child process ----------

// Stub `claude` binary: dumps its own argv into a marker file, then emits a
// stream-json success result and exits 0 — same technique as
// scheduler-bash-timeout-env.test.cjs's env-var proof, applied to argv.
function writeClaudeStub() {
  return claudeStub.writeClaudeStub({ body: `
    const fs = require('fs');
    const path = require('path');
    fs.writeFileSync(path.join(process.cwd(), 'argv.marker'), JSON.stringify(process.argv.slice(2)), 'utf8');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
    process.exit(0);
  ` });
}

function writePersona(dir, name, frontmatterLines, bodyText) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---', `name: ${name}`, ...frontmatterLines, '---', bodyText];
  fs.writeFileSync(path.join(dir, `${name}.md`), lines.join('\n'));
}

async function runJobWithAgentType({ agentType, overlay, effort }) {
  // Under tmpHome so config.validatePath's home-dir boundary admits the same-name project file (ignored).
  const mainCwd = fs.mkdtempSync(path.join(tmpHome, 'sm-prd-persona-main-'));
  if (overlay) writePersona(path.join(mainCwd, '.claude', 'agents'), overlay.name, overlay.frontmatter, overlay.body || '');
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-prd-persona-run-'));
  const slug = `1115-test-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'Do the thing.', 'utf8');
  process.env.SM_CLAUDE_BIN = writeClaudeStub();

  const job = { slug, cwd: mainCwd, agentType };
  if (effort !== undefined) job.effort = effort;
  const result = await executeJob(job, runDir, mainCwd, () => Promise.resolve());
  const argv = JSON.parse(fs.readFileSync(path.join(mainCwd, 'argv.marker'), 'utf8'));
  fs.rmSync(mainCwd, { recursive: true, force: true });
  fs.rmSync(runDir, { recursive: true, force: true });
  return { result, argv };
}

test('executeJob: a resolvable agentType reaches the spawned child as --append-system-prompt + --model', async () => {
  const globalAgentsDir = path.join(tmpHome, '.claude', 'agents');
  writePersona(globalAgentsDir, 'fixture-exec', ['model: opus'], 'You are fixture-exec. Ship it.');

  const { result, argv } = await runJobWithAgentType({ agentType: 'fixture-exec' });

  expect(result.exitCode).toBe(0);
  const spIdx = argv.indexOf('--append-system-prompt');
  expect(spIdx).toBeGreaterThanOrEqual(0);
  expect(argv[spIdx + 1]).toBe('You are fixture-exec. Ship it.');
  const modelIdx = argv.indexOf('--model');
  expect(argv[modelIdx + 1]).toBe('opus');
});

/** The shipped dev-lead mission: what a job with no agentType runs. */
function shippedDevLead() {
  const { resolveShippedMission } = require('../lib/persona-macro/missionLibrary.cjs');
  const mission = resolveShippedMission('dev-lead');
  expect(mission.fm.model).toBeTruthy();
  return { mission, body: mission.body.trim() };
}

async function runRefusedJob(agentType) {
  const mainCwd = fs.mkdtempSync(path.join(tmpHome, 'sm-prd-persona-refuse-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-prd-persona-refuserun-'));
  const slug = `3773-test-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'Do the thing.', 'utf8');
  process.env.SM_CLAUDE_BIN = writeClaudeStub();
  try {
    const result = await executeJob({ slug, cwd: mainCwd, agentType }, runDir, mainCwd, () => Promise.resolve());
    const spawned = fs.existsSync(path.join(mainCwd, 'argv.marker'));
    const metaFile = fs.readdirSync(runDir).find((f) => f.endsWith('.meta.json'));
    const meta = metaFile ? JSON.parse(fs.readFileSync(path.join(runDir, metaFile), 'utf8')) : null;
    return { result, spawned, meta };
  } finally {
    fs.rmSync(mainCwd, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

test('executeJob: a dangling agentType (no resolvable persona file) is refused persona_missing and never spawned', async () => {
  const { result, spawned, meta } = await runRefusedJob('renamed-or-deleted-persona');
  expect(spawned).toBe(false);
  expect(result.exitCode).toBe(-1);
  expect(result.personaRefusal.code).toBe('persona_missing');
  expect(result.error).toMatch(/^persona_missing: /);
  expect(meta.personaRefusal.code).toBe('persona_missing');
});

test('executeJob: a persona whose frontmatter fails the schema (no model) is refused persona_invalid and never spawned', async () => {
  writePersona(path.join(tmpHome, '.claude', 'agents'), 'no-model-persona', ['tools: Read'], 'body');
  const { result, spawned } = await runRefusedJob('no-model-persona');
  expect(spawned).toBe(false);
  expect(result.personaRefusal.code).toBe('persona_invalid');
  expect(result.error).toMatch(/^persona_invalid: .*model/);
});

test("executeJob: a job with no agentType runs the shipped dev-lead mission on sm's model with the headless lockdown", async () => {
  writePersona(path.join(tmpHome, '.claude', 'agents'), 'dev-lead', ['model: haiku'], 'Old installed copy.');
  const { result, argv } = await runJobWithAgentType({ agentType: null });

  expect(result.exitCode).toBe(0);
  const { mission, body } = shippedDevLead();
  expect(argv[argv.indexOf('--append-system-prompt') + 1]).toBe(body);
  expect(argv[argv.indexOf('--model') + 1]).toBe(mission.fm.model);
  // The headless lockdown applies to every job, not just persona-driven ones.
  const dtIdx = argv.indexOf('--disallowedTools');
  expect(dtIdx).toBeGreaterThanOrEqual(0);
  expect(argv[dtIdx + 1]).toBe(EXPECTED_HEADLESS_DISALLOWED_TOOLS.join(','));
});

// ---------- persona effort → --effort ----------

test('buildClaudeSpawnArgs: effort appends --effort <level>; null/inherit/absent add no token', () => {
  const base = { prompt: 'x', model: 'sonnet', sessionId: 'sid', resume: false };
  const args = buildClaudeSpawnArgs({ ...base, effort: 'high' });
  expect(args[args.indexOf('--effort') + 1]).toBe('high');
  expect(args.indexOf('--model')).toBeGreaterThanOrEqual(0);
  for (const effort of [null, 'inherit', undefined]) {
    expect(buildClaudeSpawnArgs({ ...base, effort })).not.toContain('--effort');
  }
});

test('executeJob: persona effort reaches the child as --effort; inherit yields no --effort token', async () => {
  const globalAgentsDir = path.join(tmpHome, '.claude', 'agents');
  writePersona(globalAgentsDir, 'effort-high', ['model: opus', 'effort: high'], 'body');
  writePersona(globalAgentsDir, 'effort-inherit', ['model: opus', 'effort: inherit'], 'body');

  const high = await runJobWithAgentType({ agentType: 'effort-high' });
  expect(high.argv[high.argv.indexOf('--effort') + 1]).toBe('high');
  expect(high.argv[high.argv.indexOf('--model') + 1]).toBe('opus');

  const inherit = await runJobWithAgentType({ agentType: 'effort-inherit' });
  expect(inherit.argv).not.toContain('--effort');
  expect(inherit.argv).not.toContain('inherit');
});

test('executeJob: a PRD-level job.effort outranks the persona effort in the child argv', async () => {
  writePersona(path.join(tmpHome, '.claude', 'agents'), 'effort-max', ['model: opus', 'effort: max'], 'body');
  const { result, argv } = await runJobWithAgentType({ agentType: 'effort-max', effort: 'medium' });
  expect(result.exitCode).toBe(0);
  expect(argv[argv.indexOf('--effort') + 1]).toBe('medium');
});

test("executeJob: a job with no agentType spawns with sm's effort, not the Settings one; a PRD effort still wins", async () => {
  const smFile = path.join(tmpHome, '.claude', 'agents', 'sm.md');
  const settingsFile = path.join(tmpHome, '.claude', 'settings.json');
  writePersona(path.dirname(smFile), 'sm', ['model: opus', 'effort: high'], 'You are sm.');
  fs.writeFileSync(settingsFile, JSON.stringify({ effortLevel: 'low' }));
  try {
    const { result, argv } = await runJobWithAgentType({ agentType: undefined });
    expect(result.exitCode).toBe(0);
    expect(argv[argv.indexOf('--effort') + 1]).toBe('high');

    const own = await runJobWithAgentType({ agentType: undefined, effort: 'max' });
    expect(own.argv[own.argv.indexOf('--effort') + 1]).toBe('max');
  } finally {
    fs.rmSync(smFile, { force: true });
    fs.rmSync(settingsFile, { force: true });
  }
});

// ---------- a same-name project file never changes a global agent ----------

test('executeJob: a frontmatter-only project file is ignored — --model/--effort and the body come from the global persona', async () => {
  const globalAgentsDir = path.join(tmpHome, '.claude', 'agents');
  writePersona(globalAgentsDir, 'fixture-exec', ['model: sonnet', 'effort: low'], 'You are fixture-exec. Global body.');

  const { result, argv } = await runJobWithAgentType({
    agentType: 'fixture-exec',
    overlay: { name: 'fixture-exec', frontmatter: ['model: claude-opus-4-6', 'effort: high'], body: '' },
  });

  expect(result.exitCode).toBe(0);
  expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
  expect(argv[argv.indexOf('--effort') + 1]).toBe('low');
  expect(argv[argv.indexOf('--append-system-prompt') + 1]).toBe('You are fixture-exec. Global body.');
});

// ---------- persona defaultEstimateMinutes → armed wall-clock budget ----------

test('executeJob: a PRD with no estimateMinutes arms the wall-clock budget at 3x the persona defaultEstimateMinutes', async () => {
  const budget = require('../scheduler/budget.cjs');
  writePersona(path.join(tmpHome, '.claude', 'agents'), 'est-persona', ['model: opus', 'defaultEstimateMinutes: 20'], 'body');
  const real = budget.computeJobBudgetMs;
  const armed = [];
  budget.computeJobBudgetMs = (...a) => { const r = real(...a); armed.push({ est: a[0], ms: r }); return r; };
  let out;
  try {
    out = await runJobWithAgentType({ agentType: 'est-persona' });
  } finally {
    budget.computeJobBudgetMs = real;
  }
  expect(out.result.exitCode).toBe(0);
  expect(armed.length).toBeGreaterThan(0);
  expect(armed[0].est).toBe(20);
  const expected = Math.min(Math.max(20 * 3 * 60_000, budget.JOB_BUDGET_FLOOR_MS), budget.JOB_BUDGET_CEILING_MS);
  expect(armed[0].ms).toBe(expected);
});

// ---------- pre-spawn argv guard ----------

test('executeJob: a persona system prompt over 131072 bytes is never spawned and resolves launchError argv_too_large', async () => {
  // resolvePrdPersonaForSpawn caps real persona bodies (6000 chars), so the
  // oversized --append-system-prompt is injected by stubbing the resolver.
  const agentModelResolve = require('../lib/claude/agentModelResolve.cjs');
  const real = agentModelResolve.resolvePrdPersonaForSpawn;
  agentModelResolve.resolvePrdPersonaForSpawn = async (...a) => ({
    ...(await real(...a)), systemPrompt: 'x'.repeat(131072), model: 'opus',
  });
  writePersona(path.join(tmpHome, '.claude', 'agents'), 'big-persona', ['model: opus'], 'body');
  const mainCwd = fs.mkdtempSync(path.join(tmpHome, 'sm-prd-persona-big-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-prd-persona-bigrun-'));
  const slug = `2359-test-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'Do the thing.', 'utf8');
  process.env.SM_CLAUDE_BIN = writeClaudeStub();
  try {
    const result = await executeJob({ slug, cwd: mainCwd, agentType: 'big-persona' }, runDir, mainCwd, () => Promise.resolve());
    expect(result.exitCode).toBe(-1);
    expect(result.launchError).toBe('argv_too_large');
    expect(fs.existsSync(path.join(mainCwd, 'argv.marker'))).toBe(false);
    const metaFile = fs.readdirSync(runDir).find((f) => f.endsWith('.meta.json'));
    expect(metaFile).toBeTruthy();
    const meta = JSON.parse(fs.readFileSync(path.join(runDir, metaFile), 'utf8'));
    expect(meta.error).toContain('--append-system-prompt');
  } finally {
    agentModelResolve.resolvePrdPersonaForSpawn = real;
    fs.rmSync(mainCwd, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
