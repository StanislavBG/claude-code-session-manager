import { test, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveShippedMission, shippedMissionsDir } = require('../missionLibrary.cjs');
const { validatePersonaFrontmatter } = require('../personaFrontmatterSchema.cjs');

const IDS = ['blender-artist', 'competitive-analyst', 'demo-video-builder', 'dev-lead', 'forma-artist',
  'judge', 'maker', 'md-network-curator', 'plan-reviewer', 'project-home-builder', 'report-handler', 'validator'];

test('missions folder holds exactly the twelve files', () => {
  expect(fs.readdirSync(shippedMissionsDir()).filter((f) => f.endsWith('.md')).sort()).toEqual(IDS.map((i) => `${i}.md`));
});

test.each(IDS)('%s resolves to sm model and effort and validates', (id) => {
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-'));
  const m = resolveShippedMission(id, { globalDir, missionsDir: shippedMissionsDir() });
  expect(m).not.toBeNull();
  expect(m.fm.model).toBe('opus');
  expect(m.fm.effort).toBe('medium');
  expect(validatePersonaFrontmatter(m.fm)).toEqual({ ok: true });
});
