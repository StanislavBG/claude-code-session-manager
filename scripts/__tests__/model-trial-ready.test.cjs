'use strict';
import { test, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const SCRIPT = path.resolve(__dirname, '../model-trial-ready.cjs');

function fixture({ trial = 15, control = 15, extraLines = [], malformed = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtr-'));
  const home = path.join(root, 'home'); const projects = path.join(root, 'projects');
  const rec = path.join(projects, 'p', 'session-manager-operations', 'plan-records', 'e1');
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(rec, { recursive: true });
  const lines = []; const verdicts = [];
  for (let i = 0; i < trial; i++) { lines.push({ slug: `${100 + i}-t`, arm: 'trial' }); verdicts.push({ prd: `${100 + i}-t`, verdict: 'VERIFIED' }); }
  for (let i = 0; i < control; i++) { lines.push({ slug: `${200 + i}-c`, arm: 'control' }); verdicts.push({ prd: `${200 + i}-c`, verdict: 'REFUTED' }); }
  fs.writeFileSync(path.join(home, 'model-trial-runs.jsonl'), [...lines, ...extraLines].map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(rec, 'a.verdicts.json'), JSON.stringify({ at: '2026-12-01T00:00:00Z', verdicts }));
  if (malformed) fs.writeFileSync(path.join(rec, 'b.verdicts.json'), '{not json');
  return { home, projects };
}
const run = (home, projects) => {
  try { return { code: 0, out: execFileSync('node', [SCRIPT, '--home', home, '--projects', projects], { encoding: 'utf8' }) }; }
  catch (e) { return { code: e.status, out: String(e.stdout) }; }
};

test('ready when both arms have 15', () => {
  const f = fixture(); const r = run(f.home, f.projects);
  expect(r.code).toBe(0); expect(r.out).toContain('trial=15 control=15');
});
test('not ready below 15', () => {
  const f = fixture({ control: 14 }); expect(run(f.home, f.projects).code).toBe(1);
});
test('missing roots never crash', () => {
  const r = run('/nonexistent/h', '/nonexistent/p'); expect(r.code).toBe(1); expect(r.out).toContain('trial=0 control=0');
});
test('malformed verdict file is skipped', () => {
  const f = fixture({ malformed: true }); expect(run(f.home, f.projects).code).toBe(0);
});
test('duplicate slug counts once', () => {
  const f = fixture({ trial: 14, extraLines: [{ slug: '100-t', arm: 'trial' }] });
  const r = run(f.home, f.projects); expect(r.out).toContain('trial=14'); expect(r.code).toBe(1);
});
test('mixed slug counted in neither', () => {
  const f = fixture({ extraLines: [{ slug: '100-t', arm: 'control' }] });
  const r = run(f.home, f.projects); expect(r.out).toContain('trial=14 control=15'); expect(r.out).toContain('mixed=100-t'); expect(r.code).toBe(1);
});
