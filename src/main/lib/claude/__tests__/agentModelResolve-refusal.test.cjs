'use strict';
// resolvePrdPersonaForSpawn refuses instead of falling back to
// "no persona + sonnet": a missing persona → persona_missing, a frontmatter
// that fails validatePersonaFrontmatter → persona_invalid. scheduler.cjs
// parks the job needs_review on either.
import { describe, it, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePrdPersonaForSpawn } = require('../agentModelResolve.cjs');
const { assertAgentTypeWritable } = require('../../prd/prdAgentType.cjs');
const { resolvePersona } = require('../../persona-macro/personaResolve.cjs');
const { shippedMissionsDir } = require('../../persona-macro/missionLibrary.cjs');

const noLog = () => {};

describe('resolvePrdPersonaForSpawn refusal', () => {
  it('refuses with persona_missing when the agentType resolves to no persona file', async () => {
    const reported = [];
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: 'ghost-persona',
      deps: { getPersonaBody: async () => null, reportDanglingAgentTypeOnce: (cwd, name) => reported.push([cwd, name]) },
    });
    expect(r.refusal).toEqual({ code: 'persona_missing', detail: expect.stringContaining("'ghost-persona'") });
    expect(r.model).toBeNull();
    expect(r.systemPrompt).toBeNull();
    expect(reported).toEqual([['/tmp/proj', 'ghost-persona']]);
  });

  it('refuses with persona_missing when the persona read throws (unreadable)', async () => {
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: 'dev-lead',
      deps: { getPersonaBody: async () => { throw new Error('EACCES'); }, reportDanglingAgentTypeOnce: noLog },
    });
    expect(r.refusal.code).toBe('persona_missing');
    expect(r.refusal.detail).toContain('EACCES');
  });

  it('refuses with persona_invalid when the frontmatter has no model', async () => {
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: 'builder',
      deps: { getPersonaBody: async () => ({ path: '/x/builder.md', text: '---\nname: builder\ntools: Read\n---\nBody.' }) },
    });
    expect(r.refusal.code).toBe('persona_invalid');
    expect(r.refusal.detail).toContain('model');
    expect(r.refusal.detail).toContain('/x/builder.md');
    expect(r.model).toBeNull();
    expect(r.personaPath).toBe('/x/builder.md');
  });

  it("refuses with persona_invalid when model is 'inherit'", async () => {
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: 'dev-lead',
      deps: { getPersonaBody: async () => ({ path: '/x/dev-lead.md', text: '---\nmodel: inherit\n---\nBody.' }) },
    });
    expect(r.refusal.code).toBe('persona_invalid');
  });

  it('refuses with persona_invalid on an unknown frontmatter key', async () => {
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: 'dev-lead',
      deps: { getPersonaBody: async () => ({ path: '/x/dev-lead.md', text: '---\nmodel: opus\nbogus: 1\n---\nBody.' }) },
    });
    expect(r.refusal.code).toBe('persona_invalid');
    expect(r.refusal.detail).toContain('bogus');
  });

  it("resolves a null agentType as 'dev-lead'", async () => {
    const names = [];
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: null,
      deps: { getPersonaBody: async ({ name }) => { names.push(name); return { path: '/x/dev-lead.md', text: '---\nmodel: opus\n---\nLead.' }; } },
    });
    expect(names).toEqual(['dev-lead']);
    expect(r.refusal).toBeNull();
    expect(r.model).toBe('opus');
    expect(r.systemPrompt).toBe('Lead.');
  });

  it('a null agentType with no dev-lead persona is refused, not spawned on a fallback', async () => {
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: null,
      deps: { getPersonaBody: async () => null, reportDanglingAgentTypeOnce: noLog },
    });
    expect(r.refusal.code).toBe('persona_missing');
    expect(r.refusal.detail).toContain("'dev-lead'");
  });

  it('a valid persona returns no refusal, its model, body, path and tools', async () => {
    const r = await resolvePrdPersonaForSpawn({
      cwd: '/tmp/proj',
      agentType: 'validator',
      deps: { getPersonaBody: async () => ({ path: '/x/validator.md', text: '---\nname: validator\nmodel: opus\ntools: Read, Grep\n---\nValidate.' }) },
    });
    expect(r).toEqual({ model: 'opus', systemPrompt: 'Validate.', personaPath: '/x/validator.md', tools: ['Read', 'Grep'], loadout: 'equipped', refusal: null });
  });
});

/** A project and an empty agents folder; `getPersonaBody` runs the real lookup. */
function sandbox(missionsDir = shippedMissionsDir()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-retired-'));
  const globalDir = path.join(root, 'agents');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(globalDir);
  fs.mkdirSync(cwd);
  const warnings = [];
  const deps = {
    globalDir, missionsDir, validatePath: (p) => p, listPersonas: async () => [{ name: 'sm' }],
    getPersonaBody: async ({ cwd: c, name }) => resolvePersona(c, name, deps),
    reportDanglingAgentTypeOnce: noLog,
    appendError: (e) => warnings.push(e),
  };
  return { root, globalDir, cwd, deps, warnings };
}

describe('the removed blender-artist mission', () => {
  const SAYS = [/mission loop/, /craft notes game-3d-assets/, /forma-artist for the Forma tools/];

  it('is refused when a PRD naming it is created', async () => {
    const { cwd, deps } = sandbox();
    for (const re of SAYS) await expect(assertAgentTypeWritable(cwd, 'blender-artist', deps)).rejects.toThrow(re);
  });

  it('is refused when a queued PRD naming it is dispatched', async () => {
    const { cwd, deps } = sandbox();
    const { refusal } = await resolvePrdPersonaForSpawn({ cwd, agentType: 'blender-artist', deps });
    expect(refusal.code).toBe('persona_missing');
    for (const re of SAYS) expect(refusal.detail).toMatch(re);
  });

  it.each([['a global agent', 'agents'], ['a project agent', 'project/.claude/agents'], ['a project mission', 'project/.claude/missions']])(
    'still resolves from %s', async (_n, dir) => {
      const { root, cwd, deps } = sandbox();
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, 'blender-artist.md'), '---\nname: blender-artist\nmodel: opus\n---\nMine.\n');
      await expect(assertAgentTypeWritable(cwd, 'blender-artist', deps)).resolves.toBeUndefined();
      const r = await resolvePrdPersonaForSpawn({ cwd, agentType: 'blender-artist', deps });
      expect(r.refusal).toBeNull();
      expect(r.systemPrompt).toBe('Mine.');
    });

  /** The refusal text of creating a PRD and of dispatching a queued one. */
  async function bothAnswers(cwd, deps, agentType = 'blender-artist') {
    const created = await assertAgentTypeWritable(cwd, agentType, deps).then(() => null, (e) => e.message);
    const { refusal, personaPath } = await resolvePrdPersonaForSpawn({ cwd, agentType, deps });
    return { created, refusal, personaPath };
  }

  const PLACES = [['a global agent', 'agents'], ['a project mission', 'project/.claude/missions'], ['a project agent', 'project/.claude/agents']];
  const BROKEN = [
    ['an unclosed frontmatter', (f) => fs.writeFileSync(f, '---\nname: blender-artist\nmodel: opus\nMine.\n'), /frontmatter is not closed/],
    ['Windows line endings', (f) => fs.writeFileSync(f, '---\r\nname: blender-artist\r\n---\r\nMine.\r\n'), /first line must be exactly ---/],
    ['a folder in its place', (f) => fs.mkdirSync(f), /is unreadable \(EISDIR\)/],
    ['an unknown frontmatter key', (f) => fs.writeFileSync(f, '---\nmodel: opus\nbogus: 1\n---\nMine.\n'), /unknown frontmatter key\(s\): bogus/],
  ];
  it.each(PLACES.flatMap(([place, dir]) => BROKEN.map(([what, write, says]) => [place, what, dir, write, says])))(
    'create and dispatch both name %s with %s', async (_p, _w, dir, write, says) => {
      const { root, cwd, deps } = sandbox();
      const file = path.join(root, dir, 'blender-artist.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file);
      const { created, refusal, personaPath } = await bothAnswers(cwd, deps);
      expect(refusal.code).toBe('persona_invalid');
      expect(refusal.detail).toContain(file);
      expect(refusal.detail).toMatch(says);
      expect(refusal.detail).not.toMatch(/no longer ships/);
      expect(personaPath).toBe(file);
      expect(created).toBe(`persona_invalid: ${refusal.detail}`);
    });

  it('a file the app may not read is named with the reason', async () => {
    const { globalDir, cwd, deps } = sandbox();
    const file = path.join(globalDir, 'blender-artist.md');
    fs.writeFileSync(file, '---\nmodel: opus\n---\nMine.\n');
    deps.validatePath = () => { throw new Error('Path outside allowed boundaries'); };
    const { created, refusal } = await bothAnswers(cwd, deps);
    expect(refusal.detail).toContain(`${file} is rejected by validatePath (Path outside allowed boundaries)`);
    expect(created).toBe(`persona_invalid: ${refusal.detail}`);
  });

  it('a readable project agent still wins over a broken project mission', async () => {
    const { cwd, deps } = sandbox();
    for (const [dir, text] of [['missions', '---\nopen\n'], ['agents', '---\nmodel: opus\n---\nMine.\n']]) {
      fs.mkdirSync(path.join(cwd, '.claude', dir), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.claude', dir, 'blender-artist.md'), text);
    }
    expect(await bothAnswers(cwd, deps)).toMatchObject({ created: null, refusal: null });
  });

  it('a broken file of any other name behaves as before', async () => {
    const { globalDir, cwd, deps } = sandbox();
    fs.writeFileSync(path.join(globalDir, 'my-agent.md'), '---\nmodel: opus\nMine.\n');
    const { created, refusal } = await bothAnswers(cwd, deps, 'my-agent');
    expect(created).toBeNull();
    expect(refusal.code).toBe('persona_missing');
    expect(refusal.detail).toContain('does not resolve to a readable mission or agent file');
  });
});

describe('craft notes named by a mission', () => {
  it('forma-artist gets a line from every section of game-3d-assets', async () => {
    const note = fs.readFileSync(path.join(shippedMissionsDir(), '..', 'craft', 'game-3d-assets.md'), 'utf8');
    const sections = note.split(/^## /m).slice(1).map((s) => s.split('\n').filter((l) => l.trim()));
    expect(sections.length).toBeGreaterThan(5);
    const { systemPrompt, refusal } = await resolvePrdPersonaForSpawn({ agentType: 'forma-artist' });
    expect(refusal).toBeNull();
    expect(systemPrompt).toContain('You are the forma-artist');
    for (const [title, line] of sections) expect(systemPrompt, title).toContain(line);
    // The mission's own text repeats none of them.
    const own = fs.readFileSync(path.join(shippedMissionsDir(), 'forma-artist.md'), 'utf8');
    for (const line of note.split('\n').filter((l) => l.trim())) expect(own).not.toContain(line);
  });

  it('a missing note is logged once and the mission still loads', async () => {
    const missionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-craft-missions-'));
    fs.writeFileSync(path.join(missionsDir, 'sculptor.md'), '---\nname: sculptor\ncraft: no-such-note, game-3d-assets\n---\nSculpt.\n');
    const { cwd, deps, warnings } = sandbox(missionsDir);
    for (let i = 0; i < 2; i += 1) {
      const r = await resolvePrdPersonaForSpawn({ cwd, agentType: 'sculptor', deps });
      expect(r.refusal).toBeNull();
      expect(r.systemPrompt).toMatch(/^Sculpt\.\n\n# Craft: 3D assets/);
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ cwd, level: 'warn', message: expect.stringContaining('"no-such-note"') });
  });

  it('notes are added after the length cap of a project mission', async () => {
    const { cwd, deps } = sandbox();
    const dir = path.join(cwd, '.claude', 'missions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'long-one.md'), `---\nname: long-one\ncraft: game-3d-assets\n---\n${'x'.repeat(7000)}\n`);
    const { systemPrompt } = await resolvePrdPersonaForSpawn({ cwd, agentType: 'long-one', deps });
    expect(systemPrompt).toContain('[Truncated');
    expect(systemPrompt).toContain('Never claim a visual quality you did not look at.');
  });
});
