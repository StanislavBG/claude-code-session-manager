/**
 * agentModelResolve.test.cjs — unit tests for resolveEpicModel: the shared
 * persona-model resolver both EpicTerminalPane.tsx's Terminal-view launch
 * and chatRunner.cjs's headless Chat-view launch should agree with.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/agentModelResolve.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// One made-up seed longer than the cap, added to the shipped-hash list before
// the resolver loads it, so the hash rule is tested without a real seed file.
const SEED_NAME = 'fixture-seed';
const SEED_BODY = 's'.repeat(7000);
const seedsModule = require.resolve('../lib/persona-macro/shippedPersonaSeeds.cjs');
const realSeeds = require(seedsModule);
require.cache[seedsModule].exports = {
  ...realSeeds,
  SHIPPED_PERSONA_SEEDS: {
    ...realSeeds.SHIPPED_PERSONA_SEEDS,
    [SEED_NAME]: [{ bodySha256: createHash('sha256').update(SEED_BODY).digest('hex') }],
  },
};

const {
  FALLBACK_MODEL,
  resolveEpicModel,
  findAgentTypeByClaudeSessionId,
  readPersonaModel,
  resolvePrdPersonaForSpawn,
} = require('../lib/claude/agentModelResolve.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    await fsp.rm(d, { recursive: true, force: true });
  }
});

async function mkTmpDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeIndex(cwd, sessions) {
  const dir = path.join(cwd, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active-index.json'), JSON.stringify({ sessions, events: {} }, null, 2));
}

function writePersona(globalDir, name, frontmatter) {
  fs.mkdirSync(globalDir, { recursive: true });
  const lines = ['---', `name: ${name}`, ...frontmatter, '---', 'body'];
  fs.writeFileSync(path.join(globalDir, `${name}.md`), lines.join('\n'));
}

const noopValidatePath = (p) => p;

test('resolves the agentType persona model for a matching Epic', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-opus', agentType: 'opus-persona' } });
  writePersona(globalDir, 'opus-persona', ['model: opus']);

  const model = resolveEpicModel({
    cwd,
    claudeSessionId: 'sess-opus',
    deps: { globalDir, validatePath: noopValidatePath },
  });

  expect(model).toBe('opus');
});

test('falls back to the fallback model when the Epic has no agentType', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-none' } });

  const model = resolveEpicModel({ cwd, claudeSessionId: 'sess-none' });

  expect(model).toBe(FALLBACK_MODEL);
});

test("falls back when the persona's model is 'inherit'", async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-inherit', agentType: 'inherit-persona' } });
  writePersona(globalDir, 'inherit-persona', ['model: inherit']);

  const model = resolveEpicModel({
    cwd,
    claudeSessionId: 'sess-inherit',
    deps: { globalDir, validatePath: noopValidatePath },
  });

  expect(model).toBe(FALLBACK_MODEL);
});

test('falls back when no Epic matches the claudeSessionId', () => {
  const model = resolveEpicModel({ cwd: '/nonexistent-cwd-xyz', claudeSessionId: 'no-such-session' });
  expect(model).toBe(FALLBACK_MODEL);
});

test('never throws when cwd/claudeSessionId are missing', () => {
  expect(resolveEpicModel({})).toBe(FALLBACK_MODEL);
});

test('findAgentTypeByClaudeSessionId returns null for no match', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  writeIndex(cwd, {});
  expect(findAgentTypeByClaudeSessionId(cwd, 'missing')).toBeNull();
});

test('readPersonaModel returns null for a persona with no model field', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  writePersona(globalDir, 'no-model-persona', []);
  expect(readPersonaModel('no-model-persona', { cwd, globalDir, validatePath: noopValidatePath })).toBeNull();
});

test('readPersonaModel returns null (never throws) for a path-traversal agentType rejected by validatePath', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  const realValidatePath = (p) => {
    const real = path.resolve(p);
    if (!real.startsWith(path.resolve(globalDir) + path.sep)) throw new Error('outside allowed boundaries');
    return real;
  };
  expect(readPersonaModel('../../../etc/passwd', { cwd, globalDir, validatePath: realValidatePath })).toBeNull();
});

// READ side of the agentType FK: a persona that was valid when the Epic was
// created but got deleted afterward (rename/deletion in Agent Library) must
// still resolve to null, not throw — the WRITE side (epicMint.cjs's
// ensureEpic) is what refuses a bad reference at creation time.
test('readPersonaModel returns null (does not throw) for a persona deleted after the Epic was created, and logs it once via opsErrorLog', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-'); // never written to — simulates a deleted persona

  expect(() => readPersonaModel('deleted-persona', { globalDir, validatePath: noopValidatePath, cwd })).not.toThrow();
  expect(readPersonaModel('deleted-persona', { globalDir, validatePath: noopValidatePath, cwd })).toBeNull();

  const { todayFile } = require('../lib/telemetry/opsErrorLog.cjs');
  const lines = fs.readFileSync(todayFile(cwd), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const matches = lines.filter((l) => l.message.includes('deleted-persona'));
  // Logged once despite two readPersonaModel calls above — dedup key is (cwd, agentType).
  expect(matches).toHaveLength(1);
  expect(matches[0].level).toBe('warn');
});

// resolvePrdPersonaForSpawn — the PRD-path resolver scheduler.cjs's executeJob
// calls to turn a job's agentType into a --append-system-prompt body and a
// --model value (PRD 1115).

test('resolvePrdPersonaForSpawn returns the persona body and its own model, overriding the fallback', async () => {
  const result = await resolvePrdPersonaForSpawn({
    cwd: '/irrelevant',
    agentType: 'dev-lead',
    deps: {
      getPersonaBody: async ({ name }) => {
        expect(name).toBe('dev-lead');
        return { path: '/home/user/.claude/agents/dev-lead.md', text: '---\nmodel: opus\n---\nOperate methodically.' };
      },
    },
  });
  expect(result.model).toBe('opus');
  expect(result.systemPrompt).toBe('Operate methodically.');
  expect(result.personaPath).toBe('/home/user/.claude/agents/dev-lead.md');
});

test("resolvePrdPersonaForSpawn refuses (persona_invalid) a persona whose model is 'inherit' — no fallback model", async () => {
  const result = await resolvePrdPersonaForSpawn({
    cwd: '/irrelevant',
    agentType: 'dev-lead',
    deps: { getPersonaBody: async () => ({ path: '/x/dev-lead.md', text: '---\nmodel: inherit\n---\nBody text.' }) },
  });
  expect(result.model).toBeNull();
  expect(result.refusal.code).toBe('persona_invalid');
});

test('resolvePrdPersonaForSpawn refuses (persona_missing) without throwing when agentType no longer resolves to a persona file, and logs it once', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const call = () => resolvePrdPersonaForSpawn({
    cwd,
    agentType: 'ghost-persona',
    deps: { getPersonaBody: async () => null },
  });
  await expect(call()).resolves.toEqual({
    model: null, systemPrompt: null, personaPath: null, tools: null,
    refusal: { code: 'persona_missing', detail: expect.stringContaining("'ghost-persona'") },
  });
  await call(); // second call must not log a second line (dedup)

  const { todayFile } = require('../lib/telemetry/opsErrorLog.cjs');
  const lines = fs.readFileSync(todayFile(cwd), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const matches = lines.filter((l) => l.message.includes('ghost-persona'));
  expect(matches).toHaveLength(1);
  expect(matches[0].level).toBe('warn');
});

test("resolvePrdPersonaForSpawn resolves an absent agentType as 'dev-lead' (no silent fallback)", async () => {
  const names = [];
  const getPersonaBody = async ({ name }) => { names.push(name); return { path: '/x/dev-lead.md', text: '---\nmodel: opus\n---\nLead.' }; };
  const result = await resolvePrdPersonaForSpawn({ cwd: '/irrelevant', agentType: null, deps: { getPersonaBody } });
  expect(names).toEqual(['dev-lead']);
  expect(result).toEqual({ model: 'opus', systemPrompt: 'Lead.', personaPath: '/x/dev-lead.md', tools: null, loadout: 'undecided', refusal: null });
});

test('resolvePrdPersonaForSpawn returns the persona tools frontmatter as a parsed list, MCP names unchanged', async () => {
  const result = await resolvePrdPersonaForSpawn({
    cwd: '/irrelevant',
    agentType: 'blender-artist',
    deps: {
      getPersonaBody: async () => ({
        path: '/x/blender-artist.md',
        text: '---\nmodel: opus\ntools: Read, Bash, mcp__blender__execute_blender_code_for_cli\n---\nBody.',
      }),
    },
  });
  expect(result.tools).toEqual(['Read', 'Bash', 'mcp__blender__execute_blender_code_for_cli']);
});

test('resolvePrdPersonaForSpawn returns tools: null (not []) when the persona has no tools line', async () => {
  const result = await resolvePrdPersonaForSpawn({
    cwd: '/irrelevant',
    agentType: 'dev-lead',
    deps: { getPersonaBody: async () => ({ path: '/x/dev-lead.md', text: '---\nmodel: opus\n---\nBody.' }) },
  });
  expect(result.tools).toBeNull();
});

// Global-only resolution (personaResolve.cjs): a project can never change a
// global agent — a same-name `.claude/agents/<name>.md` is ignored.

test('resolveEpicModel ignores a same-name project file: the global persona model wins', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-overlay', agentType: 'shared-persona' } });
  writePersona(globalDir, 'shared-persona', ['model: opus']);
  const projectAgentsDir = path.join(cwd, '.claude', 'agents');
  writePersona(projectAgentsDir, 'shared-persona', ['model: haiku']);

  const model = resolveEpicModel({
    cwd,
    claudeSessionId: 'sess-overlay',
    deps: { globalDir, validatePath: noopValidatePath },
  });

  expect(model).toBe('opus');
});

test('agentModelResolve no longer exports isProjectOverlayPersonaPath', () => {
  expect(require('../lib/claude/agentModelResolve.cjs').isProjectOverlayPersonaPath).toBeUndefined();
});

test('resolveEpicModel falls through to the global persona when no same-name project file exists', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-global-only', agentType: 'global-only-persona' } });
  writePersona(globalDir, 'global-only-persona', ['model: opus']);

  const model = resolveEpicModel({
    cwd,
    claudeSessionId: 'sess-global-only',
    deps: { globalDir, validatePath: noopValidatePath },
  });

  expect(model).toBe('opus');
});

test('resolveEpicModel falls back to FALLBACK_MODEL (never throws) for a dangling agentType with no persona file anywhere, and logs it once', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-'); // never written to
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-dangling', agentType: 'ghost-persona' } });

  const call = () => resolveEpicModel({
    cwd,
    claudeSessionId: 'sess-dangling',
    deps: { globalDir, validatePath: noopValidatePath },
  });

  expect(call).not.toThrow();
  expect(call()).toBe(FALLBACK_MODEL);
  call(); // second call must not log a second line (dedup per (cwd, agentType))

  const { todayFile } = require('../lib/telemetry/opsErrorLog.cjs');
  const lines = fs.readFileSync(todayFile(cwd), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const matches = lines.filter((l) => l.message.includes('ghost-persona'));
  expect(matches).toHaveLength(1);
});

// Chat (chatRunner.cjs, in-process) and Terminal (EpicTerminalPane.tsx, via
// the agents:resolve-epic-model IPC added in this change) both call this
// exact function with the same { cwd, claudeSessionId } shape — so "the same
// Epic resolves identically in both views" is structural (one function, one
// call signature), not a coincidence of two implementations agreeing. This
// asserts the function is a pure, deterministic read of that Epic's global-
// resolved persona model, which is what makes that guarantee hold.
test('resolveEpicModel resolves identically for the same Epic across repeated calls (the guarantee Chat and Terminal both rely on)', async () => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  writeIndex(cwd, { 'epic-1': { id: 'epic-1', claudeSessionId: 'sess-shared', agentType: 'shared-epic-persona' } });
  writePersona(globalDir, 'shared-epic-persona', ['model: haiku']);

  const callArgs = { cwd, claudeSessionId: 'sess-shared', deps: { globalDir, validatePath: noopValidatePath } };
  const chatResult = resolveEpicModel(callArgs);
  const terminalResult = resolveEpicModel(callArgs); // simulates the IPC-forwarded call Terminal makes

  expect(chatResult).toBe('haiku');
  expect(terminalResult).toBe(chatResult);
});

// --model must never be left unpinned (CLAUDE.md model-pinning rule) on any
// of the three launch paths. resolvePrdPersonaForSpawn's own miss-path tests
// above already cover the scheduler call site; this covers the shared
// Chat/Terminal resolver.
test('resolveEpicModel never returns an empty/falsy --model value, even on every miss path', async () => {
  expect(resolveEpicModel({})).toBeTruthy();
  expect(resolveEpicModel({ cwd: '/nonexistent-cwd-xyz', claudeSessionId: 'no-such-session' })).toBeTruthy();
});

test('resolvePrdPersonaForSpawn caps the persona body at 6000 characters with a truncation notice naming the persona path', async () => {
  const longBody = 'x'.repeat(6500);
  const result = await resolvePrdPersonaForSpawn({
    cwd: '/irrelevant',
    agentType: 'dev-lead',
    deps: { getPersonaBody: async () => ({ path: '/home/user/.claude/agents/dev-lead.md', text: `---\nmodel: opus\n---\n${longBody}` }) },
  });
  expect(result.systemPrompt.startsWith('x'.repeat(6000))).toBe(true);
  expect(result.systemPrompt.length).toBeLessThan(longBody.length);
  expect(result.systemPrompt.toLowerCase()).toContain('truncat');
  expect(result.systemPrompt).toContain('/home/user/.claude/agents/dev-lead.md');
});

// Epic-level override (New Session card) > persona frontmatter > fallback.
test('an Epic-level model override beats the persona model; an Epic without the field resolves unchanged', async () => {
  const cwd = await mkTmpDir('sm-model-ovr-cwd-');
  const globalDir = await mkTmpDir('sm-model-ovr-agents-');
  writeIndex(cwd, {
    withOverride: { id: 'withOverride', claudeSessionId: 's-ovr', agentType: 'p', model: 'claude-opus-5' },
    legacy: { id: 'legacy', claudeSessionId: 's-old', agentType: 'p' },
    inheritOverride: { id: 'inheritOverride', claudeSessionId: 's-inh', agentType: 'p', model: 'inherit' },
  });
  writePersona(globalDir, 'p', ['model: haiku']);
  const deps = { globalDir, validatePath: (p) => p };
  expect(resolveEpicModel({ cwd, claudeSessionId: 's-ovr', deps })).toBe('claude-opus-5');
  expect(resolveEpicModel({ cwd, claudeSessionId: 's-old', deps })).toBe('haiku');
  expect(resolveEpicModel({ cwd, claudeSessionId: 's-inh', deps })).toBe('haiku');
});

// Shipped-text exemption: the app's own text is passed whole — a shipped
// mission by its source, an installed copy of an old seed by its body hash.
const { AGENT_BODY_CHAR_CAP, shippedBodyHash } = require('../lib/claude/agentModelResolve.cjs');
const { personaBodyHash } = require('../seedAgentPersonas.cjs');
const { splitFrontmatter } = require('../lib/prd/prdFrontmatter.cjs');
const { resolveShippedMission, shippedMissionsDir } = require('../lib/persona-macro/missionLibrary.cjs');
const DEMO_PATH = path.join(shippedMissionsDir(), 'demo-video-builder.md');
const demoText = () => fs.readFileSync(DEMO_PATH, 'utf8');
const spawnWith = (agentType, text) => resolvePrdPersonaForSpawn({
  cwd: '/irrelevant',
  agentType,
  deps: { getPersonaBody: async () => ({ path: `/x/${agentType}.md`, text }) },
});

test('a real shipped mission (demo-video-builder) is passed whole, uncapped', async () => {
  const globalDir = await mkTmpDir('sm-agentmodel-agents-');
  const mission = resolveShippedMission('demo-video-builder', { globalDir, missionsDir: shippedMissionsDir() });
  const result = await spawnRecord('demo-video-builder', mission);
  expect(result.systemPrompt).toBe(mission.body.trim());
  expect(result.systemPrompt.length).toBeGreaterThan(AGENT_BODY_CHAR_CAP);
  expect(result.systemPrompt).not.toContain('Truncated —');
});

test('a shipped-hash body plus one appended line is capped with the notice', async () => {
  const result = await spawnWith(SEED_NAME, `---\nmodel: opus\n---\n${SEED_BODY}\nextra line\n`);
  expect(result.systemPrompt.startsWith(SEED_BODY.slice(0, AGENT_BODY_CHAR_CAP))).toBe(true);
  expect(result.systemPrompt).toContain('Truncated —');
  expect(result.systemPrompt.length).toBeLessThan(AGENT_BODY_CHAR_CAP + 300);
});

test('a 7000-char persona with no manifest entry stays capped', async () => {
  const result = await spawnWith('not-shipped-persona', `---\nmodel: opus\n---\n${'y'.repeat(7000)}`);
  expect(result.systemPrompt).toContain('Truncated —');
});

test('shippedBodyHash is the same digest as personaBodyHash', () => {
  const body = splitFrontmatter(demoText().replace(/\r\n/g, '\n')).body.trim();
  expect(shippedBodyHash(body)).toBe(personaBodyHash(demoText()));
});

// A mission is the app's own text only when it shipped with the app.
const personaRecord = (source, body) => ({
  fm: { model: 'opus' }, body, text: `---\nmodel: opus\n---\n${body}`, path: `/x/${source}/some-work.md`,
  source, loadout: 'undecided', shadowedProjectPath: null,
});
const spawnRecord = (agentType, record) => resolvePrdPersonaForSpawn({
  cwd: '/irrelevant', agentType, deps: { getPersonaBody: async () => record },
});

test('a shipped mission is passed whole, whatever its length or hash', async () => {
  const body = 'm'.repeat(27000);
  const result = await spawnRecord('some-work', personaRecord('mission', body));
  expect(result.refusal).toBeNull();
  expect(result.systemPrompt).toBe(body);
});

test.each(['project-mission', 'global', 'project'])('a long body with source %s is capped with the notice', async (source) => {
  const result = await spawnRecord('some-work', personaRecord(source, 'm'.repeat(27000)));
  expect(result.systemPrompt.startsWith('m'.repeat(AGENT_BODY_CHAR_CAP))).toBe(true);
  expect(result.systemPrompt).toContain(`Truncated — /x/${source}/some-work.md`);
  expect(result.systemPrompt.length).toBeLessThan(AGENT_BODY_CHAR_CAP + 300);
});

test.each(['project-mission', 'global', 'project'])('a shipped-hash body with source %s is passed whole', async (source) => {
  const result = await spawnRecord(SEED_NAME, personaRecord(source, SEED_BODY));
  expect(result.systemPrompt).toBe(SEED_BODY);
});

test.each([
  ['resolves to nothing', async () => null],
  ['cannot be read', async () => { throw new Error('EACCES'); }],
])('the persona_missing detail says where it looked when the persona %s', async (_label, getPersonaBody) => {
  const cwd = await mkTmpDir('sm-agentmodel-cwd-');
  const { refusal } = await resolvePrdPersonaForSpawn({ cwd, agentType: 'ghost-work', deps: { getPersonaBody } });
  expect(refusal.code).toBe('persona_missing');
  expect(refusal.detail).toContain("'ghost-work'");
  expect(refusal.detail).toContain("looked in the shipped missions, ~/.claude/agents, and the project's .claude/missions and .claude/agents");
});
