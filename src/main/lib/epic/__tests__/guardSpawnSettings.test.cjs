/**
 * guardSpawnSettings.test.cjs — temp HOME + temp cwd; never touches real ~/.claude.
 * Run: timeout 300 npx vitest run src/main/lib/epic/__tests__/guardSpawnSettings.test.cjs
 */
import { test, expect, afterEach, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildGuardSpawnSettings, writeGuardSpawnSettingsFile } = require('../guardSpawnSettings.cjs');
const { GUARD_DEFS } = require('../delegationReadiness.cjs');
const { shimPath } = require('../../guardShims.cjs');
const { nodeShellCommand } = require('../../appRuntime.cjs');

let home;
let cwd;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gss-home-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gss-cwd-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

function writeCwdSettings(defs) {
  const real = path.join(home, 'real-scripts');
  fs.mkdirSync(real, { recursive: true });
  const PreToolUse = defs.map((def) => {
    const script = path.join(real, def.scriptBasename);
    fs.writeFileSync(script, '');
    return { matcher: def.matcher, hooks: [{ type: 'command', command: `node ${script}` }] };
  });
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse } }));
}

test('all four guards for an empty cwd, shared matcher entry', () => {
  const s = buildGuardSpawnSettings({ spawnCwd: cwd, homeDir: home });
  const defs = Object.values(GUARD_DEFS);
  const matchers = new Set(defs.map((d) => d.matcher));
  expect(s.hooks.PreToolUse).toHaveLength(matchers.size);
  const cmds = s.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
  expect(cmds.sort()).toEqual(defs.map((d) => nodeShellCommand(shimPath(d.scriptBasename, home))).sort());
  const write = s.hooks.PreToolUse.find((e) => e.matcher === 'Write|Edit|NotebookEdit');
  expect(write.hooks).toHaveLength(2);
  for (const e of s.hooks.PreToolUse) for (const h of e.hooks) expect(h.type).toBe('command');
});

test('dedupes a guard already effective in spawnCwd settings', () => {
  writeCwdSettings([GUARD_DEFS.destructiveGit]);
  const s = buildGuardSpawnSettings({ spawnCwd: cwd, homeDir: home });
  const cmds = s.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
  expect(cmds).toHaveLength(3);
  expect(cmds.some((c) => c.includes('guard-destructive-git'))).toBe(false);
});

test('null when all four are effective', async () => {
  writeCwdSettings(Object.values(GUARD_DEFS));
  expect(buildGuardSpawnSettings({ spawnCwd: cwd, homeDir: home })).toBeNull();
  expect(await writeGuardSpawnSettingsFile({ spawnCwd: cwd, homeDir: home })).toBeNull();
});

test('identical content gives same path and no rewrite', async () => {
  const a = await writeGuardSpawnSettingsFile({ spawnCwd: cwd, homeDir: home });
  expect(a).toMatch(/spawn-settings[\\/]guards-[0-9a-f]{12}\.json$/);
  expect(path.isAbsolute(a)).toBe(true);
  expect(JSON.parse(fs.readFileSync(a, 'utf8')).hooks.PreToolUse.length).toBeGreaterThan(0);
  const past = new Date(Date.now() - 100000);
  fs.utimesSync(a, past, past);
  const mtime = fs.statSync(a).mtimeMs;
  const b = await writeGuardSpawnSettingsFile({ spawnCwd: cwd, homeDir: home });
  expect(b).toBe(a);
  expect(fs.statSync(a).mtimeMs).toBe(mtime);
});

test('shim failure gives null', async () => {
  const r = await writeGuardSpawnSettingsFile({
    spawnCwd: cwd,
    homeDir: home,
    deps: { ensureShims: async () => ({ ok: false, action: 'error', error: 'boom' }) },
  });
  expect(r).toBeNull();
  expect(fs.existsSync(path.join(home, '.claude', 'session-manager', 'spawn-settings'))).toBe(false);
});

const { writeToolRiskGuardSettingsFile, TOOL_RISK_MATCHER } = require('../guardSpawnSettings.cjs');

test('writeToolRiskGuardSettingsFile: content-addressed file with only the tool-risk hook', async () => {
  const f = await writeToolRiskGuardSettingsFile({ homeDir: home });
  expect(path.isAbsolute(f)).toBe(true);
  expect(path.dirname(f)).toBe(path.join(home, '.claude', 'session-manager', 'spawn-settings'));
  expect(f).toMatch(/tool-risk-[0-9a-f]{12}\.json$/);
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  expect(s).toEqual({
    hooks: {
      PreToolUse: [{
        matcher: 'Bash|Write|Edit|NotebookEdit|WebFetch|WebSearch|mcp__.*',
        hooks: [{ type: 'command', command: nodeShellCommand(shimPath('guard-tool-risk.cjs', home)) }],
      }],
    },
  });
  expect(TOOL_RISK_MATCHER).toBe('Bash|Write|Edit|NotebookEdit|WebFetch|WebSearch|mcp__.*');
  // shims were ensured first
  expect(fs.existsSync(shimPath('guard-tool-risk.cjs', home))).toBe(true);
  const past = new Date(Date.now() - 100000);
  fs.utimesSync(f, past, past);
  const mtime = fs.statSync(f).mtimeMs;
  expect(await writeToolRiskGuardSettingsFile({ homeDir: home })).toBe(f);
  expect(fs.statSync(f).mtimeMs).toBe(mtime);
});

test('writeToolRiskGuardSettingsFile: shim failure → null, nothing written', async () => {
  const r = await writeToolRiskGuardSettingsFile({
    homeDir: home,
    deps: { ensureShims: async () => ({ ok: false, action: 'error', error: 'boom' }) },
  });
  expect(r).toBeNull();
  expect(fs.existsSync(path.join(home, '.claude', 'session-manager', 'spawn-settings'))).toBe(false);
});

test('writeToolRiskGuardSettingsFile: a throwing ensureShims → null, never throws', async () => {
  const r = await writeToolRiskGuardSettingsFile({ homeDir: home, deps: { ensureShims: async () => { throw new Error('x'); } } });
  expect(r).toBeNull();
});

describe('mergeGuardIntoInlineSettingsArgs', () => {
  const { mergeGuardIntoInlineSettingsArgs: merge, buildToolRiskGuardSettings: build } = require('../guardSpawnSettings.cjs');
  const fsx = require('node:fs');
  const osx = require('node:os');
  const px = require('node:path');
  const guardFile = () => {
    const f = px.join(fsx.mkdtempSync(px.join(osx.tmpdir(), 'sm-merge-')), 'g.json');
    fsx.writeFileSync(f, JSON.stringify(build({ homeDir: '/h' })));
    return f;
  };
  it('no --settings → null', () => {
    expect(merge(['-p'], guardFile())).toBeNull();
  });
  it('non-JSON --settings value → null', () => {
    expect(merge(['--settings', '/some/file.json'], guardFile())).toBeNull();
  });
  it('unreadable guard file → null', () => {
    expect(merge(['--settings', '{}'], guardFile() + '.missing')).toBeNull();
  });
  it('valid → one --settings holding the original keys and both PreToolUse lists', () => {
    const f = guardFile();
    const guardPre = JSON.parse(fsx.readFileSync(f, 'utf8')).hooks.PreToolUse;
    const ownPre = [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'own' }] }];
    const out = merge(['-p', '--settings', JSON.stringify({ a: 1, b: 'x', hooks: { PreToolUse: ownPre } })], f);
    expect(out.filter((x) => x === '--settings')).toHaveLength(1);
    const s = JSON.parse(out[out.indexOf('--settings') + 1]);
    expect(s.a).toBe(1);
    expect(s.b).toBe('x');
    expect(s.hooks.PreToolUse).toEqual([...ownPre, ...guardPre]);
  });
});

describe('explainGuardMerge', () => {
  const { explainGuardMerge: explain, mergeGuardIntoInlineSettingsArgs: merge, buildToolRiskGuardSettings: build } = require('../guardSpawnSettings.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-explain-'));
  const write = (name, v) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); return f; };
  const good = write('good.json', build({ homeDir: '/h' }));
  const cases = [
    ['no-inline-settings', ['-p'], good],
    ['no-inline-settings', ['-p', '--settings'], good],
    ['inline-not-object', ['--settings', '/x.json'], good],
    ['inline-not-object', ['--settings', '[1]'], good],
    ['guard-unreadable', ['--settings', '{}'], good + '.missing'],
    ['guard-unreadable', ['--settings', '{}'], write('bad.json', '{nope')],
    ['guard-not-object', ['--settings', '{}'], write('arr.json', [1, 2])],
    ['guard-not-object', ['--settings', '{}'], write('num.json', 5)],
    ['guard-no-pretooluse', ['--settings', '{}'], write('nohooks.json', { hooks: {} })],
  ];
  it.each(cases)('%s', (reason, args, p) => {
    const r = explain(args, p);
    expect(r).toEqual({ args: null, reason });
    expect(merge(args, p)).toBe(r.args);
  });
  it('success → reason null, args equal the wrapper', () => {
    const args = ['--settings', '{"a":1}'];
    const r = explain(args, good);
    expect(r.reason).toBeNull();
    expect(Array.isArray(r.args)).toBe(true);
    expect(merge(args, good)).toEqual(r.args);
  });
});
