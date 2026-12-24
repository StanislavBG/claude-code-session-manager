'use strict';
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpHome, realHome, mod, srcDir;
const MODS = ['../personaUpgrade.cjs', '../../../seedAgentPersonas.cjs', '../../../config.cjs'];
const purge = () => { for (const m of MODS) { try { delete require.cache[require.resolve(m)]; } catch { /* */ } } };
const persona = (v, model, body) => `---\nname: sm\nmodel: ${model}\nseedVersion: ${v}\n---\n${body}\n`;
const sha = (text) => require('../../../seedAgentPersonas.cjs').personaBodyHash(text);
const installedPath = () => path.join(tmpHome, '.claude', 'agents', 'sm.md');

let realSched;
beforeEach(() => {
  realHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-upgrade-test-'));
  process.env.HOME = tmpHome;
  realSched = process.env.SM_SCHEDULER_HOME;
  process.env.SM_SCHEDULER_HOME = path.join(tmpHome, '.claude', 'session-manager');
  purge();
  mod = require('../personaUpgrade.cjs');
  srcDir = path.join(tmpHome, 'seed');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(path.dirname(installedPath()), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'sm.md'), persona(3, 'opus', 'NEW BODY'));
});
afterEach(() => {
  process.env.HOME = realHome;
  if (realSched === undefined) delete process.env.SM_SCHEDULER_HOME; else process.env.SM_SCHEDULER_HOME = realSched;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  purge();
});

test('skip recorded: edited persona behind bundled', () => {
  const r = mod.personaUpgradeFor('sm', persona(2, 'opus', 'MY BODY'), { shippedSeeds: {}, srcDir });
  expect(r).toMatchObject({ installedVersion: 2, bundledVersion: 3, edited: true, bundledBody: 'NEW BODY' });
});

test('shipped body is not edited', () => {
  const old = persona(2, 'opus', 'OLD');
  const r = mod.personaUpgradeFor('sm', old, { shippedSeeds: { sm: [{ bodySha256: sha(old), fm: {} }] }, srcDir });
  expect(r.edited).toBe(false);
});

test('same or newer returns null', () => {
  expect(mod.personaUpgradeFor('sm', persona(3, 'opus', 'X'), { shippedSeeds: {}, srcDir })).toBeNull();
  expect(mod.personaUpgradeFor('sm', persona(4, 'opus', 'X'), { shippedSeeds: {}, srcDir })).toBeNull();
});

test('take-new: backup, user model kept, body replaced', async () => {
  const old = persona(2, 'sonnet', 'MY BODY');
  fs.writeFileSync(installedPath(), old);
  const { backupPath, seedVersion } = await mod.takeBundledPersona('sm', { shippedSeeds: {}, srcDir });
  expect(seedVersion).toBe(3);
  expect(fs.readFileSync(backupPath, 'utf8')).toBe(old);
  const next = fs.readFileSync(installedPath(), 'utf8');
  expect(next).toContain('model: sonnet');
  expect(next).toContain('NEW BODY');
  expect(next).not.toContain('MY BODY');
  expect(next).toContain('seedVersion: 3');
});

test('dismiss until next bump', async () => {
  const text = persona(2, 'opus', 'MY');
  await mod.dismissPersonaUpgrade('sm', 3);
  expect(mod.readDismissals()).toEqual({ sm: 3 });
  expect(mod.personaUpgradeFor('sm', text, { shippedSeeds: {}, srcDir })).toBeNull();
  fs.writeFileSync(path.join(srcDir, 'sm.md'), persona(4, 'opus', 'NEWER'));
  expect(mod.personaUpgradeFor('sm', text, { shippedSeeds: {}, srcDir })).toMatchObject({ bundledVersion: 4 });
});

test('name outside PERSONAS refused; malformed dismissals read as {}', async () => {
  expect(mod.personaUpgradeFor('nope', persona(1, 'x', 'y'), { srcDir })).toBeNull();
  await expect(mod.dismissPersonaUpgrade('nope', 2)).rejects.toThrow();
  await expect(mod.dismissPersonaUpgrade('sm', 0)).rejects.toThrow();
  await expect(mod.takeBundledPersona('nope', { srcDir })).rejects.toThrow();
  const p = path.join(tmpHome, '.claude', 'session-manager');
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, 'persona-upgrade-dismissals.json'), '{bad');
  expect(mod.readDismissals()).toEqual({});
});

test('dismissPersonaUpgrade resolves { ok: true }', async () => {
  await expect(mod.dismissPersonaUpgrade('sm', 3)).resolves.toEqual({ ok: true });
});

test('take-new backs up the installed file byte-for-byte, even when it is not valid utf8', async () => {
  const old = Buffer.concat([Buffer.from(persona(2, 'sonnet', 'MY BODY')), Buffer.from([0xff, 0x0a])]);
  fs.writeFileSync(installedPath(), old);
  const { backupPath } = await mod.takeBundledPersona('sm', { shippedSeeds: {}, srcDir });
  expect(Buffer.compare(fs.readFileSync(backupPath), old)).toBe(0);
  expect(fs.readFileSync(backupPath).equals(old)).toBe(true);
  expect(backupPath).toBe(require('../../../seedAgentPersonas.cjs').backupPathFor('sm', old));
});

// ---- retire / reset-to-default ----
const { execFileSync } = require('node:child_process');
const agentsDir = () => path.join(tmpHome, '.claude', 'agents');
const seedFile = (n) => fs.readFileSync(path.join(__dirname, '../../../../seed/agents', `${n}.md`), 'utf8');
function shippedArchitect() {
  const { SHIPPED_PERSONA_SEEDS } = require('../shippedPersonaSeeds.cjs');
  const seeds = require('../../../seedAgentPersonas.cjs');
  const root = path.join(__dirname, '../../../../..');
  for (const e of SHIPPED_PERSONA_SEEDS.architect) {
    try {
      const t = execFileSync('git', ['show', `${e.commit}:src/seed/agents/architect.md`], { cwd: root, encoding: 'utf8' });
      if (seeds.personaBodyHash(t) === e.bodySha256) return t;
    } catch { /* try next */ }
  }
  throw new Error('no shipped architect text reachable');
}
// An injected shipped forma-artist version, so these tests never depend on a file the app no longer ships.
const FORMA = '---\nname: forma-artist\nmodel: opus\neffort: high\nmcpServers: forma, jolteon, bonedry\nseedVersion: 1\n---\n\nforma body\n';
const formaSeeds = () => ({ shippedSeeds: { 'forma-artist': [{ bodySha256: sha(FORMA), fm: { model: 'opus', effort: 'high', mcpServers: 'forma, jolteon, bonedry' } }] } });
const put = (n, t) => { fs.mkdirSync(agentsDir(), { recursive: true }); fs.writeFileSync(path.join(agentsDir(), `${n}.md`), t); };
const has = (n) => fs.existsSync(path.join(agentsDir(), `${n}.md`));
const withSm = () => put('sm', seedFile('sm'));

test('unedited architect with sm present is retired with a backup', async () => {
  const t = shippedArchitect(); put('architect', t); withSm();
  expect(mod.personaRetireFor('architect', t)).toEqual({ kind: 'retired', replacedBy: 'sm', edited: false });
  const r = await mod.retirePersona('architect');
  expect(fs.readFileSync(r.backupPath, 'utf8')).toBe(t);
  expect(has('architect')).toBe(false);
});

test('edited architect body is kept', async () => {
  put('architect', shippedArchitect() + '\nmine\n'); withSm();
  const t = fs.readFileSync(path.join(agentsDir(), 'architect.md'), 'utf8');
  expect(mod.personaRetireFor('architect', t).edited).toBe(true);
  await expect(mod.retirePersona('architect')).rejects.toThrow('edited_kept');
  expect((await mod.resetToDefaultConfiguration()).kept).toContainEqual({ name: 'architect', reason: 'edited' });
});

test('changed frontmatter counts as edited', async () => {
  const t = shippedArchitect().replace(/^model: .*$/m, 'model: haiku');
  put('architect', t); withSm();
  expect(mod.personaRetireFor('architect', t).edited).toBe(true);
  await expect(mod.retirePersona('architect')).rejects.toThrow('edited_kept');
});

test.each([
  ['effort', /^effort: .*$/m, 'effort: low'],
  ['mcpServers', /^mcpServers: .*$/m, 'mcpServers: forma'],
])('changed %s frontmatter counts as edited and is kept', async (_f, re, line) => {
  const t = FORMA.replace(re, line);
  expect(t).not.toBe(FORMA);
  put('forma-artist', t); withSm();
  expect(mod.personaRetireFor('forma-artist', t, formaSeeds()).edited).toBe(true);
  await expect(mod.retirePersona('forma-artist', formaSeeds())).rejects.toThrow('edited_kept');
  expect((await mod.resetToDefaultConfiguration(formaSeeds())).kept).toContainEqual({ name: 'forma-artist', reason: 'edited' });
  expect(has('forma-artist')).toBe(true);
});

test('sm absent and seeder disabled -> replacement_missing', async () => {
  process.env.SM_SEED_AGENT_PERSONAS_DISABLE = '1';
  try {
    put('architect', shippedArchitect());
    await expect(mod.retirePersona('architect')).rejects.toThrow('replacement_missing');
    expect(has('architect')).toBe(true);
    expect((await mod.resetToDefaultConfiguration()).kept).toContainEqual({ name: 'architect', reason: 'replacement_missing' });
  } finally { delete process.env.SM_SEED_AGENT_PERSONAS_DISABLE; }
});

test('architect and the ten former shipped agents are all replaced by sm', () => {
  expect(mod.RETIRED_PERSONAS).toEqual(Object.fromEntries([
    'architect', 'blender-artist', 'competitive-analyst', 'competitive-researcher', 'demo-video-builder', 'dev-lead',
    'forma-artist', 'md-network-curator', 'plan-reviewer', 'project-home-builder', 'validator',
  ].map((n) => [n, { replacedBy: 'sm' }])));
});

test('unedited forma-artist is retired, removed, and never reinstalled', async () => {
  put('forma-artist', FORMA); withSm();
  expect(mod.personaRetireFor('forma-artist', FORMA, formaSeeds())).toEqual({ kind: 'retired', replacedBy: 'sm', edited: false });
  expect((await mod.resetToDefaultConfiguration(formaSeeds())).removed).toEqual(['forma-artist']);
  expect(has('forma-artist')).toBe(false);
  expect(require('../../../seedAgentPersonas.cjs').ensureBundledPersona('forma-artist').reason).toBe('not_bundled');
});

test('sm and user personas are never touched', async () => {
  withSm(); put('my-agent', '---\nname: my-agent\n---\nhi\n');
  expect(mod.personaRetireFor('sm', seedFile('sm'))).toBeNull();
  expect(mod.personaRetireFor('my-agent', 'x')).toBeNull();
  expect(mod.personaRetireFor('constructor', 'x')).toBeNull();
  await expect(mod.retirePersona('my-agent')).rejects.toThrow('not_retirable');
  expect(await mod.resetToDefaultConfiguration()).toEqual({ removed: [], kept: [] });
  expect(has('my-agent') && has('sm')).toBe(true);
});

test('dismiss / undismiss retire; upgrade dismissal preserves retire keys', async () => {
  const t = FORMA; put('forma-artist', t); withSm();
  await mod.dismissPersonaRetire('forma-artist');
  expect(mod.personaRetireFor('forma-artist', t)).toBeNull();
  await mod.dismissPersonaUpgrade('sm', 2);
  expect(mod.readDismissals()['retire:forma-artist']).toBe(1);
  expect((await mod.resetToDefaultConfiguration()).kept).toContainEqual({ name: 'forma-artist', reason: 'dismissed' });
  await mod.undismissPersonaRetire('forma-artist');
  expect(mod.personaRetireFor('forma-artist', t)).not.toBeNull();
});

test('doomed validateWrite deletes nothing and leaves no backup; missing file -> not_installed', async () => {
  const t = FORMA; put('forma-artist', t); withSm();
  purge();
  const cfg = require('../../../config.cjs');
  const spy = vi.spyOn(cfg, 'validateWrite').mockImplementation(() => { throw new Error('nope'); });
  mod = require('../personaUpgrade.cjs');
  await expect(mod.retirePersona('forma-artist', formaSeeds())).rejects.toThrow('nope');
  spy.mockRestore();
  expect(has('forma-artist')).toBe(true);
  expect(fs.existsSync(path.join(tmpHome, '.claude', 'session-manager', 'persona-backups'))).toBe(false);
  await expect(mod.retirePersona('blender-artist')).rejects.toThrow('not_installed');
});
