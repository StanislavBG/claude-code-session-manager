/**
 * scheduler.spawnArgs.test.cjs — PRD scheduler-tool-risk-wiring: a job's argv
 * loads guard-tool-risk via --settings <file>, and its clearance list is
 * stamped from PRD riskTools + persona tools.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler.spawnArgs.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome;
let originalHome;
let sched;
let buildJobSandboxSettings;
let legacyEnvironment;

/** The environment profile the scheduler resolves for a persona with no `environment:` frontmatter. */
function makeLegacyEnvironment() {
  const { jobEnvironmentName } = require('../lib/claude/jobSandboxPolicy.cjs');
  const { BUILTIN_ENVIRONMENTS } = require('../lib/claude/environmentProfiles.cjs');
  return {
    legacyEnvironment(agentType) {
      const id = jobEnvironmentName({ agentType });
      return id ? { id, profile: BUILTIN_ENVIRONMENTS[id] } : null;
    },
  };
}
let writeToolRiskGuardSettingsFile;

const BASE = { model: 'opus', effort: null, sessionId: 'sess-1', resume: false, systemPrompt: 'You are dev-lead.', toolScope: null };

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-spawnargs-'));
  process.env.HOME = tmpHome;
  sched = require('../scheduler.cjs');
  ({ buildJobSandboxSettings } = require('../lib/claude/jobSandboxPolicy.cjs'));
  ({ legacyEnvironment } = makeLegacyEnvironment());
  ({ writeToolRiskGuardSettingsFile } = require('../lib/epic/guardSpawnSettings.cjs'));
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function policy(agentType, deps) {
  return buildJobSandboxSettings({
    agentType,
    environment: legacyEnvironment(agentType),
    worktreeDir: path.join(tmpHome, 'wt'),
    projectRoot: path.join(tmpHome, 'proj'),
    homeDir: tmpHome,
    tmpDir: os.tmpdir(),
    deps,
    // These tests pin the report-mode argv (missing deps → tool rules); enforce refuses instead.
    mode: 'report',
  });
}

test('no sandboxArgs: --settings <path> sits right before --dangerously-skip-permissions', () => {
  const p = '/tmp/x/tool-risk-abc.json';
  const args = sched.buildClaudeSpawnArgs({ ...BASE, riskGuardSettingsPath: p });
  const i = args.indexOf('--settings');
  expect(args[i + 1]).toBe(p);
  expect(args[i + 2]).toBe('--dangerously-skip-permissions');
  const dis = args.indexOf('--disallowedTools');
  expect(i).toBeLessThan(dis);
  expect(args[dis + 2]).toBe('--output-format');
  expect(args.filter((a) => a === '--settings')).toHaveLength(1);
});

test('resume spawn carries --settings too', () => {
  const args = sched.buildClaudeSpawnArgs({ ...BASE, resume: true, riskGuardSettingsPath: '/tmp/r.json' });
  expect(args[args.indexOf('--settings') + 1]).toBe('/tmp/r.json');
  expect(args).toContain('--resume');
});

test('null/absent path: argv unchanged from today', () => {
  const a = sched.buildClaudeSpawnArgs({ ...BASE });
  const b = sched.buildClaudeSpawnArgs({ ...BASE, riskGuardSettingsPath: null });
  expect(b).toEqual(a);
  expect(a).not.toContain('--settings');
});

test('sandbox argv with inline --settings: guard hooks merged into that one --settings (CLI keeps only the last)', async () => {
  const file = await writeToolRiskGuardSettingsFile({ homeDir: tmpHome });
  expect(file).toBeTruthy();
  for (const p of [policy('dev-lead', { available: true, missing: [] }), policy('dev-lead', { available: false, missing: ['bwrap'] })]) {
    const args = sched.buildClaudeSpawnArgs({ ...BASE, sandboxArgs: p.argv, riskGuardSettingsPath: file });
    expect(args.filter((a) => a === '--settings')).toHaveLength(1);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.permissions).toEqual(p.settings.permissions);
    expect(settings.sandbox).toEqual(p.settings.sandbox);
    const cmds = settings.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    expect(cmds.some((c) => c.includes('guard-tool-risk.cjs'))).toBe(true);
    const dis = args.indexOf('--disallowedTools');
    expect(args.indexOf('--settings')).toBeLessThan(dis);
    expect(args[dis + 2]).toBe('--output-format');
  }
});

test('jobRiskToolsClearance: PRD riskTools + persona MCP/Bash(...) tools, parseRule-valid only, deduped', () => {
  const out = sched.jobRiskToolsClearance(
    ['Bash(npm publish:*)', 'not a rule', 'mcp__stripe__refund'],
    ['Read', 'Bash', 'mcp__bilko-host__publish_static_project', 'Bash(npm publish:*)', 'Edit'],
  );
  expect(out).toEqual(['Bash(npm publish:*)', 'mcp__stripe__refund', 'mcp__bilko-host__publish_static_project']);
  expect(sched.jobRiskToolsClearance(undefined, null)).toEqual([]);
  expect(JSON.stringify(sched.jobRiskToolsClearance([], []))).toBe('[]');
});

test('buildClaudeSpawnArgs appends skill deny args for a persona without the carrying pack, omits them with it', async () => {
  const { resolveSkillDeny } = require('../lib/claude/personaToolScope.cjs');
  const deps = {
    listPacks: () => ({ packs: [{ id: 'dev', skills: ['session-manager-dev:develop'] }] }),
    listUnpackedSkills: () => [],
    getBuiltinTools: async () => ({ tools: [], skills: [] }),
  };
  const deny = '--disallowedTools=Skill(session-manager-dev:develop)';
  const without = await resolveSkillDeny({ packs: [], loadout: 'equipped', deps });
  const withPack = await resolveSkillDeny({ packs: ['dev'], loadout: 'equipped', deps });
  expect(sched.buildClaudeSpawnArgs({ ...BASE, skillDeny: without.args })).toContain(deny);
  expect(sched.buildClaudeSpawnArgs({ ...BASE, skillDeny: withPack.args })).not.toContain(deny);
  expect(sched.buildClaudeSpawnArgs({ ...BASE }).some((a) => a.includes('Skill('))).toBe(false);
});

// ---------- prompt cache (PRD 5969) ----------
const PC = { settingsFragment: { skillListingBudgetFraction: 0.003, enabledPlugins: { 'x@y': false } }, agentDeny: ['--disallowedTools=Agent(foo)'], excludeDynamicArgs: ['--exclude-dynamic-system-prompt-sections'] };
const countSettings = (a) => a.filter((x) => x === '--settings').length;

test('promptCache absent: argv unchanged', () => {
  expect(sched.buildClaudeSpawnArgs({ ...BASE })).toEqual(sched.buildClaudeSpawnArgs({ ...BASE, promptCache: null }));
});

test('promptCache neither case: one --settings, agent-deny + exclude flag present', () => {
  const a = sched.buildClaudeSpawnArgs({ ...BASE, promptCache: PC });
  expect(countSettings(a)).toBe(1);
  expect(JSON.parse(a[a.indexOf('--settings') + 1]).skillListingBudgetFraction).toBe(0.003);
  expect(a).toContain('--disallowedTools=Agent(foo)');
  expect(a[a.indexOf('--append-system-prompt') + 2]).toBe('--exclude-dynamic-system-prompt-sections');
});

test('promptCache sandbox case: fragment merged into the inline --settings', () => {
  const sandboxArgs = ['--settings', JSON.stringify({ sandbox: { enabled: true } })];
  const a = sched.buildClaudeSpawnArgs({ ...BASE, sandboxArgs, promptCache: PC });
  expect(countSettings(a)).toBe(1);
  const s = JSON.parse(a[a.indexOf('--settings') + 1]);
  expect(s.sandbox.enabled).toBe(true);
  expect(s.enabledPlugins['x@y']).toBe(false);
});

test('promptCache risk-file case: guard file inlined plus fragment', () => {
  const f = path.join(tmpHome, 'risk-guard.json');
  fs.writeFileSync(f, JSON.stringify({ hooks: { PreToolUse: [] } }));
  const a = sched.buildClaudeSpawnArgs({ ...BASE, riskGuardSettingsPath: f, promptCache: PC });
  expect(countSettings(a)).toBe(1);
  expect(a).not.toContain(f);
  const s = JSON.parse(a[a.indexOf('--settings') + 1]);
  expect(s.hooks).toEqual({ PreToolUse: [] });
  expect(s.skillListingBudgetFraction).toBe(0.003);
});

function pcDeps({ settings, agents = {}, throwDir = false } = {}) {
  return {
    readFileSync: () => { if (settings === undefined) throw new Error('ENOENT'); return settings; },
    readdirSync: (d) => { if (throwDir) throw new Error('EACCES'); return agents[d] || []; },
    excludeDynamicSectionsArgs: () => ['--x'],
  };
}

test('buildJobPromptCache: happy path', () => {
  const { ENABLED_KEY } = require('../seedDevPlugin.cjs');
  const home = '/h'; const cwd = '/c';
  const r = sched.buildJobPromptCache({
    personaResolution: { loadout: 'dev', tools: ['Read'] }, cwd, home,
    deps: pcDeps({ settings: JSON.stringify({ enabledPlugins: { 'a@b': true, [ENABLED_KEY]: true } }), agents: { '/h/.claude/agents': ['p1.md', 'x.txt'], '/c/.claude/agents': ['p1.md', 'p2.md'] } }),
  });
  expect(r.promptCache.settingsFragment.enabledPlugins).toEqual({ 'a@b': false });
  expect(r.promptCache.agentDeny).toEqual(['--disallowedTools=Agent(p1)', '--disallowedTools=Agent(p2)']);
  expect(r.promptCache.excludeDynamicArgs).toEqual(['--x']);
  expect(r.pluginsOff).toBe(1);
  expect(r.agentsDenied).toBe(2);
});

test('buildJobPromptCache failure cases never throw', () => {
  const ag = { '/h/.claude/agents': ['p1.md'] };
  const base = { cwd: '/c', home: '/h' };
  for (const settings of [undefined, '{nope']) {
    const r = sched.buildJobPromptCache({ ...base, personaResolution: { loadout: 'dev', tools: ['Read'] }, deps: pcDeps({ settings, agents: ag }) });
    expect(r.pluginsOff).toBe(0);
    expect(r.agentsDenied).toBe(1);
    expect(r.promptCache.settingsFragment.skillListingBudgetFraction).toBe(0.003);
  }
  const s = JSON.stringify({ enabledPlugins: { 'a@b': true } });
  expect(sched.buildJobPromptCache({ ...base, personaResolution: { loadout: 'dev', tools: ['Read'] }, deps: pcDeps({ settings: s, throwDir: true }) }).promptCache.agentDeny).toEqual([]);
  for (const loadout of ['unbound', 'undecided', undefined]) {
    expect(sched.buildJobPromptCache({ ...base, personaResolution: { loadout, tools: ['Read'] }, deps: pcDeps({ settings: s, agents: ag }) }).pluginsOff).toBe(0);
  }
  for (const tools of [undefined, ['Agent'], ['Task'], ['*']]) {
    const r = sched.buildJobPromptCache({ ...base, personaResolution: { loadout: 'dev', tools }, deps: pcDeps({ settings: s, agents: ag }) });
    expect(r.promptCache.agentDeny).toEqual([]);
    expect(r.pluginsOff).toBe(1);
  }
  expect(() => sched.buildJobPromptCache({})).not.toThrow();
});

test('applyPromptCacheEnv: key set, launchEnv wins', () => {
  expect(sched.applyPromptCacheEnv({}, null).CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('5m');
  expect(sched.applyPromptCacheEnv({}, { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }).CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('1h');
});

test('formatPromptCacheLog including zeros', () => {
  expect(sched.formatPromptCacheLog({ pluginsOff: 0, agentsDenied: 0 })).toBe('[scheduler] prompt-cache: plugins-off=0 agents-denied=0');
  expect(sched.formatPromptCacheLog({ pluginsOff: 2, agentsDenied: 3 })).toBe('[scheduler] prompt-cache: plugins-off=2 agents-denied=3');
});

// ---------- probe ordering (PRD 5987) ----------
const caps = require('../lib/claude/claudeCliCaps.cjs');
const SNAPSHOT = [
  '-p', '--model', 'opus', '--append-system-prompt', 'You are dev-lead.', '--strict-mcp-config',
  '--settings', '{"sandbox":{"enabled":true}}', '--permission-prompts', 'none',
  '--disallowedTools', 'ScheduleWakeup,CronCreate,CronDelete,CronList,Monitor,AskUserQuestion,EnterPlanMode,ExitPlanMode,EnterWorktree,ExitWorktree',
  '--disallowedTools=Skill(x:y)', '--output-format', 'stream-json', '--verbose', '--session-id', 'sess-1',
];
const helpStub = (text, { async = false } = {}) => (file, args, opts, cb) => {
  if (async) setImmediate(() => cb(null, text)); else cb(null, text);
};

afterAll(() => {
  caps._setExecFileForTest(null);
  caps._resetForTest();
});

test('buildClaudeSpawnArgs literal argv snapshot (no promptCache)', async () => {
  await caps.ensureCliCapsProbed();
  caps._resetForTest();
  caps._setExecFileForTest(helpStub('Usage: claude\n  --permission-prompts <mode>\n'));
  await caps.ensureCliCapsProbed();
  const args = sched.buildClaudeSpawnArgs({
    ...BASE,
    sandboxArgs: ['--settings', '{"sandbox":{"enabled":true}}'],
    skillDeny: ['--disallowedTools=Skill(x:y)'],
  });
  expect(args).toEqual(SNAPSHOT);
});

test('buildJobPromptCacheAfterProbe awaits a late probe', async () => {
  caps._resetForTest();
  caps._setExecFileForTest(helpStub('--permission-prompts\n--exclude-dynamic-system-prompt-sections\n', { async: true }));
  const p = sched.buildJobPromptCacheAfterProbe({ cwd: tmpHome, home: tmpHome });
  expect(caps.excludeDynamicSectionsArgs()).toEqual([]);
  const r = await p;
  expect(r.promptCache.excludeDynamicArgs).toContain('--exclude-dynamic-system-prompt-sections');
});

test('buildJobPromptCacheAfterProbe: probe error or throw resolves with []', async () => {
  for (const stub of [(f, a, o, cb) => cb(new Error('ENOENT')), () => { throw new Error('boom'); }]) {
    caps._resetForTest();
    caps._setExecFileForTest(stub);
    const r = await sched.buildJobPromptCacheAfterProbe({ cwd: tmpHome, home: tmpHome });
    expect(r.promptCache.excludeDynamicArgs).toEqual([]);
  }
});

test('executeJob: the spawned child receives the prompt cache built after the CLI probe', async () => {
  const claudeStub = require('../../../tests/helpers/claudeStub.cjs');
  // A fresh, late (async) probe: a cache built before it resolves has no exclude flag.
  caps._resetForTest();
  caps._setExecFileForTest(helpStub('--permission-prompts\n--exclude-dynamic-system-prompt-sections\n', { async: true }));
  const mainCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-spawnargs-main-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-spawnargs-run-'));
  const prevBin = process.env.SM_CLAUDE_BIN;
  try {
    const slug = `6052-cache-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
    const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
    fs.mkdirSync(prdsDir, { recursive: true });
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'Capture argv.', 'utf8');
    process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
      require('fs').writeFileSync(require('path').join(process.cwd(), 'argv.marker'), JSON.stringify(process.argv.slice(2)), 'utf8');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
      process.exit(0);
    ` });
    const result = await sched.executeJob({ slug, cwd: mainCwd }, runDir, mainCwd, () => Promise.resolve());
    expect(result.exitCode).toBe(0);
    const argv = JSON.parse(fs.readFileSync(path.join(mainCwd, 'argv.marker'), 'utf8'));
    expect(argv).toContain('--exclude-dynamic-system-prompt-sections');
    expect(argv.indexOf('--exclude-dynamic-system-prompt-sections')).toBeLessThan(argv.indexOf('--output-format'));
  } finally {
    caps._setExecFileForTest(null);
    caps._resetForTest();
    if (prevBin === undefined) delete process.env.SM_CLAUDE_BIN; else process.env.SM_CLAUDE_BIN = prevBin;
    fs.rmSync(mainCwd, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
