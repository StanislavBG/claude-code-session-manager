import { describe, it, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readEpicGoalForPlanReview } = require('../scheduler.cjs');

function setup(sessions) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-obj-'));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-obj-proj-agents-'));
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-obj-glob-agents-'));
  const indexPath = path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json');
  if (sessions) {
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    fs.writeFileSync(indexPath, JSON.stringify({ sessions, events: {} }));
  }
  return { cwd, projectDir, globalDir, indexPath };
}

const lines = [];
for (let i = 0; lines.join('\n').length < 2600; i++) lines.push(`Line ${i} of the opening prompt with some words in it.`);
const LONG = lines.join('\n');

describe('readEpicGoalForPlanReview', () => {
  it('clips a long prompt on a whole line and names index, epic and persona', () => {
    const t = setup({ e1: { title: 'T', agentType: 'dev-lead', openingPrompt: LONG } });
    const persona = path.join(t.globalDir, 'dev-lead.md');
    fs.writeFileSync(persona, '# p');
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    const parts = out.split('\n');
    const marker = parts.pop();
    expect(out.startsWith('T\n\n')).toBe(true);
    expect(lines).toContain(parts[parts.length - 1]);
    expect(marker).toContain(t.indexPath);
    expect(marker).toContain('sessions["e1"]');
    expect(marker).toContain(`agent file: ${persona}`);
    expect(marker.startsWith('[Epic opening prompt cut at')).toBe(true);
  });

  it.each([['directory'], ['ELOOP symlink']])('omits the persona when the global path is unusable (%s)', (kind) => {
    const t = setup({ e1: { title: 'T', agentType: 'dev-lead', openingPrompt: LONG } });
    const g = path.join(t.globalDir, 'dev-lead.md');
    if (kind === 'directory') fs.mkdirSync(g); else fs.symlinkSync(g, g);
    fs.writeFileSync(path.join(t.projectDir, 'dev-lead.md'), '# p');
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    expect(out).toContain('[Epic opening prompt cut at');
    expect(out).not.toContain('agent file:');
  });

  it('prefers the global persona over the project one', () => {
    const t = setup({ e1: { title: 'T', agentType: 'dev-lead', openingPrompt: LONG } });
    const glob = path.join(t.globalDir, 'dev-lead.md');
    fs.writeFileSync(glob, 'g');
    fs.writeFileSync(path.join(t.projectDir, 'dev-lead.md'), 'p');
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    expect(out).toContain(`agent file: ${glob}]`);
  });

  it('falls back to a project-only persona', () => {
    const t = setup({ e1: { title: 'T', agentType: 'dev-lead', openingPrompt: LONG } });
    const proj = path.join(t.projectDir, 'dev-lead.md');
    fs.writeFileSync(proj, 'p');
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    expect(out).toContain(`agent file: ${proj}]`);
  });

  it('returns a short prompt whole with no marker', () => {
    const t = setup({ e1: { title: 'T', agentType: 'dev-lead', openingPrompt: '  short prompt\nline two ' } });
    expect(readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir }))
      .toBe('T\n\nshort prompt\nline two');
  });

  it.each([[undefined], ['../x'], ['dev-lead']])('omits persona clause for agentType %s without a file', (agentType) => {
    const t = setup({ e1: { title: 'T', agentType, openingPrompt: LONG } });
    fs.writeFileSync(path.join(t.cwd, 'x.md'), 'x');
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    expect(out).toContain('[Epic opening prompt cut at');
    expect(out).not.toContain('agent file:');
  });

  it('returns the title only when there is no openingPrompt', () => {
    const t = setup({ e1: { title: 'Only title' } });
    expect(readEpicGoalForPlanReview(t.cwd, 'e1')).toBe('Only title');
  });

  it('returns empty for unknown epic or missing index', () => {
    const t = setup({ e1: { title: 'T' } });
    expect(readEpicGoalForPlanReview(t.cwd, 'nope')).toBe('');
    expect(readEpicGoalForPlanReview(t.cwd, '__proto__')).toBe('');
    const m = setup(null);
    expect(readEpicGoalForPlanReview(m.cwd, 'e1')).toBe('');
  });
});

describe('readEpicGoalForPlanReview AIM sections', () => {
  const ACTOR = 'A'.repeat(3000);
  const MISSION = 'M'.repeat(800);
  it('puts mission first when sections carry a mission', () => {
    const t = setup({ e1: { title: 'T', agentType: 'dev-lead', openingPrompt: LONG,
      sections: [{ kind: 'actor', label: 'Actor', text: ACTOR }, { kind: 'Mission', label: 'Mission', text: MISSION }] } });
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    expect(out.startsWith(`T\n\n${MISSION}`)).toBe(true);
    expect(out).toContain(ACTOR);
  });
  it('keeps the openingPrompt result without sections', () => {
    const t = setup({ e1: { title: 'T', openingPrompt: 'short' } });
    expect(readEpicGoalForPlanReview(t.cwd, 'e1')).toBe('T\n\nshort');
  });
  it('falls back to openingPrompt when no mission entry exists', () => {
    const t = setup({ e1: { title: 'T', openingPrompt: 'short', sections: [{ kind: 'actor', label: 'A', text: ACTOR }] } });
    expect(readEpicGoalForPlanReview(t.cwd, 'e1')).toBe('T\n\nshort');
  });
  it('clips sections over 4000 chars on a whole line with the reordered-objective marker', () => {
    const big = Array.from({ length: 120 }, (_, i) => `Actor line ${i} with some words in it here.`).join('\n');
    const t = setup({ e1: { title: 'T', openingPrompt: LONG,
      sections: [{ kind: 'actor', text: big }, { kind: 'mission', text: MISSION }] } });
    const out = readEpicGoalForPlanReview(t.cwd, 'e1', { projectDir: t.projectDir, globalDir: t.globalDir });
    expect(out.startsWith(`T\n\n${MISSION}`)).toBe(true);
    const parts = out.split('\n');
    const marker = parts.pop();
    expect(big.split('\n')).toContain(parts[parts.length - 1]);
    expect(marker.startsWith('[Epic objective (Mission, Input, Actor order) cut at')).toBe(true);
    expect(marker).toContain('sessions["e1"].openingPrompt (stored in Actor, Input, Mission order)');
  });
  it('falls back to openingPrompt when an entry lacks string text', () => {
    const t = setup({ e1: { title: 'T', openingPrompt: 'short',
      sections: [{ kind: 'mission', text: MISSION }, { kind: 'actor', text: 42 }] } });
    expect(readEpicGoalForPlanReview(t.cwd, 'e1')).toBe('T\n\nshort');
  });
});
