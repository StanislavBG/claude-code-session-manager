// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
import { describe, it, expect, afterAll } from 'vitest';
const { validatePersonaFrontmatter } = require('../personaFrontmatterSchema.cjs');
const { splitFrontmatter } = require('../../prd/prdFrontmatter.cjs');
const { listShippedMissions, resolveShippedMission, shippedMissionsDir } = require('../missionLibrary.cjs');
const { MANAGED_PERSONA_KEYS } = require('../../../agentLibrary.cjs');

const SM_PATH = path.resolve(__dirname, '../../../../seed/agents/sm.md');
const missionsDir = shippedMissionsDir();
// Empty, so model and effort come from the bundled sm.md, never this machine's own.
const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-schema-agents-'));
afterAll(() => fs.rmSync(globalDir, { recursive: true, force: true }));

/** @param {string} id @returns {Record<string, string>} */
function missionFm(id) {
  const mission = resolveShippedMission(id, { globalDir, missionsDir });
  if (!mission) throw new Error(`shipped mission '${id}' does not resolve`);
  return mission.fm;
}

describe('validatePersonaFrontmatter', () => {
  it('accepts a valid shipped mission (dev-lead)', () => {
    expect(validatePersonaFrontmatter(missionFm('dev-lead'))).toEqual({ ok: true });
  });

  it('rejects an unknown key and names it', () => {
    const r = validatePersonaFrontmatter({ ...missionFm('dev-lead'), bogusKey: 'x' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.includes('bogusKey'))).toBe(true);
  });

  it('rejects a persona with no model and names `model`', () => {
    const { model: _drop, ...fm } = missionFm('dev-lead');
    const r = validatePersonaFrontmatter(fm);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.includes('model'))).toBe(true);
  });

  it('rejects `model: inherit` and names `model`', () => {
    const r = validatePersonaFrontmatter({ ...missionFm('dev-lead'), model: 'inherit' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.some((e) => e.includes('model'))).toBe(true);
  });

  it('rejects an empty model', () => {
    const r = validatePersonaFrontmatter({ ...missionFm('dev-lead'), model: '  ' });
    expect(r.ok).toBe(false);
  });

  it('rejects a non-object', () => {
    expect(validatePersonaFrontmatter(null).ok).toBe(false);
  });

  it('accepts every managed key', () => {
    /** @type {Record<string, string>} */
    const fm = {};
    for (const k of MANAGED_PERSONA_KEYS) fm[k] = 'x';
    fm.model = 'opus';
    expect(validatePersonaFrontmatter(fm)).toEqual({ ok: true });
  });

  it('the seed sm.md passes', () => {
    expect(validatePersonaFrontmatter(splitFrontmatter(fs.readFileSync(SM_PATH, 'utf8')).fm)).toEqual({ ok: true });
  });

  // Listed from the folder, so a mission that fails to resolve fails its test instead of vanishing.
  const missions = fs.readdirSync(missionsDir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -'.md'.length));
  it('finds shipped missions, and all of them resolve', () => {
    expect(missions.length).toBeGreaterThan(0);
    expect(listShippedMissions({ globalDir, missionsDir })).toEqual([...missions].sort());
  });
  for (const id of missions) {
    it(`mission ${id} passes`, () => {
      expect(validatePersonaFrontmatter(missionFm(id))).toEqual({ ok: true });
    });
  }
});
