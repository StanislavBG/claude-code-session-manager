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

function logFixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtrl-'));
  const home = path.join(root, 'home'); const projects = path.join(root, 'projects');
  const rec = path.join(projects, 'p', 'session-manager-operations', 'plan-records', 'e1');
  fs.mkdirSync(rec, { recursive: true });
  const verdicts = [];
  for (const [rel, body] of Object.entries(files)) {
    const fp = path.join(home, 'scheduled-plans', 'runs', rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, body);
    verdicts.push({ prd: path.basename(rel).replace(/(\.investigation)?\.log$/, ''), verdict: 'VERIFIED' });
  }
  fs.writeFileSync(path.join(rec, 'a.verdicts.json'), JSON.stringify({ at: '2026-12-01T00:00:00Z', verdicts }));
  return { home, projects };
}
const runArgs = (args) => {
  try { return { code: 0, out: execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8' }) }; }
  catch (e) { return { code: e.status, out: String(e.stdout) }; }
};
const REAL = (arm) => `[scheduler] model-trial: arm=${arm} model=claude-x goal=g1\n`;

test('fallback: real line in nested runs/<runId>/<slug>.log counts', () => {
  const f = logFixture({ 'r1/01-a.log': 'x\n' + REAL('trial'), 'r2/02-b.log': '  ' + REAL('control') });
  const r = runArgs(['--home', f.home, '--projects', f.projects, '--min', '1']);
  expect(r.out).toContain('trial=1 control=1'); expect(r.code).toBe(0);
});
test('fallback: quoted line does not count', () => {
  const f = logFixture({ 'r1/01-a.log': `{"tool_result":"${REAL('trial').trim()}"}\nsee ${REAL('control')}` });
  expect(runArgs(['--home', f.home, '--projects', f.projects, '--min', '1']).out).toContain('trial=0 control=0');
});
test('fallback: top-level log and .investigation.log are skipped', () => {
  const f = logFixture({ 'r1/01-a.investigation.log': REAL('trial'), '03-c.log': REAL('control') });
  expect(runArgs(['--home', f.home, '--projects', f.projects, '--min', '1']).out).toContain('trial=0 control=0');
});
test('--min 0 exits 0 on empty data', () => {
  const r = runArgs(['--home', '/nonexistent/h', '--projects', '/nonexistent/p', '--min', '0']);
  expect(r.code).toBe(0); expect(r.out).toContain('min=0');
});
for (const bad of [['--min', 'abc'], ['--min', '-1'], ['--min', '1.5'], ['--min']]) {
  test(`invalid ${bad.join(' ')} means min=15`, () => {
    const r = runArgs(['--home', '/nonexistent/h', '--projects', '/nonexistent/p', ...bad]);
    expect(r.code).toBe(1); expect(r.out).toContain('min=15'); expect(r.out).toContain('NOT READY');
  });
}

const runEnv = (args, smHome) => {
  try { return { code: 0, out: execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, SM_SCHEDULER_HOME: smHome } }) }; }
  catch (e) { return { code: e.status, out: String(e.stdout) }; }
};
test('no --home: reads SM_SCHEDULER_HOME via schedulerHome()', () => {
  const f = fixture(); const r = runEnv(['--projects', f.projects], f.home);
  expect(r.code).toBe(0); expect(r.out).toContain('trial=15 control=15');
});
test('no --home: nonexistent SM_SCHEDULER_HOME never crashes', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mtrm-')), 'missing');
  const r = runEnv(['--projects', path.join(missing, 'p')], missing);
  expect(r.code).toBe(1); expect(r.out).toContain('trial=0 control=0');
});
test('--home beats SM_SCHEDULER_HOME', () => {
  const a = fixture({ trial: 15, control: 15 }); const b = fixture({ trial: 3, control: 2 });
  const r = runEnv(['--home', b.home, '--projects', b.projects], a.home);
  expect(r.out).toContain('trial=3 control=2'); expect(r.code).toBe(1);
});
