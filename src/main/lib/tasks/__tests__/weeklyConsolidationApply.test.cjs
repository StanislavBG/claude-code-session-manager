/**
 * weeklyConsolidationApply.test.cjs — the weekly review's edit list, applied by code.
 * Real temp folders and real git.
 * Run: timeout 300 npx vitest run src/main/lib/tasks/__tests__/weeklyConsolidationApply.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseEdits, classifyRow, applyWeeklyEdits } = require('../weeklyConsolidationApply.cjs');
const { encodeCwd } = require('../../util/encodeCwd.cjs');

const DATE = '2026-12-27';
const OPS = 'session-manager-operations';
const RECORD = `${OPS}/reviews/docs/${DATE}-md-network-weekly.md`;
const SKILL = '---\nname: x\ndescription: old\n---\n\nBody line.\n';

let tmp;
let cwd;
let memoryDir;
let backupRoot;

const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const repo = (...p) => path.join(cwd, ...p);
const mem = (...p) => path.join(memoryDir, ...p);
const read = (f) => fs.readFileSync(f, 'utf8');
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const head = () => git('rev-parse', 'HEAD').trim();
const committed = () => git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-apply-')));
  cwd = path.join(tmp, 'proj');
  memoryDir = path.join(tmp, '.claude', 'projects', 'x', 'memory');
  backupRoot = path.join(tmp, 'backups');
  write(repo('docs/a.md'), 'alpha\nbeta\n');
  write(repo('docs/b.md'), 'bee\n');
  write(repo('docs/other.md'), 'other\n');
  write(repo('AGENTS.md'), '# Map\n\nplain fact\nnever edit without asking\n');
  write(repo('.claude/skills/x/SKILL.md'), SKILL);
  write(repo('.claude/agents/a.md'), SKILL);
  write(repo('src/seed/missions/m.md'), SKILL);
  write(repo('plugins/p/agents/q.md'), SKILL);
  write(repo(OPS, 'md-network/steering.md'), 'check: npm test\n');
  write(repo(OPS, 'architecture/arch.md'), 'arch\n');
  write(repo(OPS, 'reviews/old.md'), 'review\n');
  write(mem('MEMORY.md'), '- one\n- two\n');
  write(mem('fact.md'), 'stale fact\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@example.test');
  git('config', 'init.defaultBranch', 'main');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const row = (id, ops, extra = {}) => ({ id, kind: 'verify', changesPermissions: false, ops, ...extra });
const edit = (file, old, next) => ({ file, old, new: next });
const repoRow = (id = 'r1') => row(id, [edit(repo('docs/a.md'), 'alpha', 'ALPHA')]);
const memRow = (id = 'm1') => row(id, [edit(mem('fact.md'), 'stale', 'fresh')]);

/** runChecks that answers each call in turn and counts calls. */
function checks(...statuses) {
  const fn = async () => {
    const s = statuses[Math.min(fn.calls, statuses.length - 1)];
    fn.calls += 1;
    if (typeof s === 'function') return s();
    return { status: s, command: 'npm run lint:docs', tail: `tail-${s}` };
  };
  fn.calls = 0;
  return fn;
}
const apply = (rows, opts = {}) => applyWeeklyEdits({
  cwd, memoryDir, rows, recordText: '# Weekly review', date: DATE, runChecks: checks('green'), backupRoot, ...opts,
});
const reason = (r, id) => r.notApplied.find((n) => n.id === id)?.reason;

describe('ac-1 parseEdits', () => {
  const block = (body) => `intro\n<<<EDITS\n${body}\nEDITS>>>\nend`;
  test('reads the array between the markers, fenced or not', () => {
    const rows = [row('v1', [edit('/p/a.md', 'x', 'y')])];
    expect(parseEdits(block(JSON.stringify(rows)))).toEqual({ rows, error: null });
    expect(parseEdits(block('```json\n[]\n```'))).toEqual({ rows: [], error: null });
  });
  test.each([
    ['no block', 'nothing'], ['not text', null], ['unclosed', '<<<EDITS\n[]'], ['bad JSON', block('[{')],
    ['not an array', block('{}')], ['non-object row', block('[1]')], ['two blocks', block('[]') + block('[]')],
  ])('%s gives an error and no rows', (_n, text) => {
    const r = parseEdits(text);
    expect(r.rows).toEqual([]);
    expect(r.error).toEqual(expect.stringMatching(/\w/));
  });
  test('a relative path is refused', async () => {
    const r = await apply([row('rel', [edit('docs/a.md', 'alpha', 'z')])]);
    expect(r.status).toBe('nothing');
    expect(reason(r, 'rel')).toMatch(/absolute/);
  });
});

describe('ac-2 / ac-3 classifyRow', () => {
  const classify = (r) => classifyRow(r, { cwd, memoryDir, readFile: read });
  test.each(['verify', 'organize', 'housekeeping'])('%s can be applied', (kind) => {
    expect(classify({ ...repoRow(), kind })).toBe('apply');
  });
  test.each(['enrich', 'procedure', 'mystery', undefined])('kind %s goes to the owner', (kind) => {
    expect(classify({ ...repoRow(), kind })).toBe('owner');
  });
  test.each([true, undefined, 'false', 0])('changesPermissions %s goes to the owner', (v) => {
    expect(classify({ ...repoRow(), changesPermissions: v })).toBe('owner');
  });
  test('.claude/ is owner-only except skills markdown; memory is not', () => {
    expect(classify(row('x', [edit(repo('.claude/agents/a.md'), 'Body', 'B')]))).toBe('owner');
    expect(classify(row('x', [edit(repo('.claude/settings.json'), 'a', 'b')]))).toBe('owner');
    expect(classify(row('x', [edit(repo('.claude/skills/x/run.sh'), 'a', 'b')]))).toBe('owner');
    expect(classify(row('x', [edit(`${cwd}/docs/../.claude/agents/a.md`, 'Body', 'B')]))).toBe('owner');
    expect(classify(row('x', [edit(repo('.claude/skills/x/SKILL.md'), 'Body', 'B')]))).toBe('apply');
    expect(classify(memRow())).toBe('apply');
    // memoryDir under the project's own .claude/ (project = home folder)
    expect(classifyRow(memRow(), { cwd: tmp, memoryDir, readFile: read })).toBe('apply');
  });
  test.each(['.claude/skills/x/SKILL.md', 'src/seed/missions/m.md', 'plugins/p/agents/q.md'])(
    'frontmatter of %s goes to the owner, its body does not', (f) => {
      expect(classify(row('x', [edit(repo(f), 'description: old', 'description: new')]))).toBe('owner');
      expect(classify(row('x', [edit(repo(f), 'Body line.', 'Better line.')]))).toBe('apply');
      // two ops that only together change the frontmatter
      expect(classify(row('x', [edit(repo(f), 'old\n---', 'old\nZZ'), edit(repo(f), 'ZZ', 'k: v\n---')]))).toBe('owner');
    });
  test('ac-3: permission wording is found even when the flag says false', () => {
    for (const f of ['AGENTS.md', 'src/seed/missions/m.md', 'plugins/p/agents/q.md', '.claude/skills/x/SKILL.md']) {
      const old = f === 'AGENTS.md' ? 'plain fact' : 'Body line.';
      expect(classify(row('x', [edit(repo(f), old, 'You may push without asking.')]))).toBe('owner');
    }
    // the changed snippet is harmless, but the line it sits in is a permission
    expect(classify(row('x', [edit(repo('AGENTS.md'), 'never edit', 'always edit')]))).toBe('owner');
    expect(classify(row('x', [edit(repo('AGENTS.md'), 'plain fact', 'new fact')]))).toBe('apply');
    expect(classify(row('x', [edit(repo('docs/a.md'), 'alpha', 'approve')]))).toBe('apply');
  });
  test('an owner row is returned and never written', async () => {
    const r = await apply([
      row('own', [edit(repo('AGENTS.md'), 'plain fact', 'Bash is allowed')]), { id: 'e1', kind: 'enrich' }, repoRow(),
    ]);
    expect(r).toMatchObject({ status: 'applied', applied: ['r1'], needsOwner: ['own', 'e1'] });
    expect(read(repo('AGENTS.md'))).toContain('plain fact');
  });
  test('a symlink does not hide the file it points to', async () => {
    fs.symlinkSync(repo('AGENTS.md'), repo('docs/link.md'));
    const r = await apply([row('ln', [edit(repo('docs/link.md'), 'plain fact', 'Bash is allowed')])]);
    expect(r.needsOwner).toEqual(['ln']);
  });
});

describe('ac-5 refusals', () => {
  test('each bad path is refused with a reason and the others still apply', async () => {
    write(path.join(tmp, 'outside.md'), 'out\n');
    write(repo('docs/new.md'), 'untracked\n');
    write(repo('docs/other.md'), 'other dirty\n');
    write(repo('docs/x.txt'), 'x\n');
    fs.symlinkSync(path.join(tmp, 'outside.md'), repo('docs/esc.md'));
    fs.symlinkSync(path.join(tmp, 'outside.md'), mem('esc.md'));
    const bad = {
      txt: [edit(repo('docs/x.txt'), 'x', 'y')],
      dots: [edit(`${cwd}/../outside.md`, 'out', 'y')],
      link: [edit(repo('docs/esc.md'), 'out', 'y')],
      memlink: [edit(mem('esc.md'), 'out', 'y')],
      twice: [edit(mem('MEMORY.md'), '- ', '* ')],
      zero: [edit(mem('MEMORY.md'), 'absent', 'y')],
      untracked: [edit(repo('docs/new.md'), 'untracked', 'y')],
      dirty: [edit(repo('docs/other.md'), 'other', 'y')],
      steering: [edit(repo(OPS, 'md-network/steering.md'), 'npm test', 'true')],
      reviews: [edit(repo(OPS, 'reviews/old.md'), 'review', 'y')],
      del: [{ file: repo('docs/b.md'), delete: true }],
      create: [{ file: repo('docs/c.md'), create: 'c\n' }],
      exists: [{ file: mem('fact.md'), create: 'c\n' }],
      mixed: [{ file: mem('fact.md'), delete: true, create: 'x' }],
      empty: [],
    };
    const r = await apply([
      ...Object.entries(bad).map(([id, ops]) => row(id, ops)), repoRow(),
      row('arch', [edit(repo(OPS, 'architecture/arch.md'), 'arch', 'ARCH')]),
    ]);
    expect(r.applied).toEqual(['r1', 'arch']);
    expect(r.notApplied.map((n) => n.id)).toEqual(Object.keys(bad));
    for (const n of r.notApplied) expect(n.reason).toMatch(/\w/);
    expect(reason(r, 'steering')).toMatch(/architecture/);
    expect(reason(r, 'untracked')).toMatch(/not tracked/);
    expect(reason(r, 'dirty')).toMatch(/uncommitted/);
    expect(read(repo(OPS, 'md-network/steering.md'))).toBe('check: npm test\n');
    expect(read(path.join(tmp, 'outside.md'))).toBe('out\n');
  });
  test('a row applies whole or not at all', async () => {
    const r = await apply([
      row('half', [edit(mem('fact.md'), 'stale', 'fresh'), edit(mem('MEMORY.md'), 'absent', 'y')]), repoRow(),
    ]);
    expect(r.applied).toEqual(['r1']);
    expect(read(mem('fact.md'))).toBe('stale fact\n');
  });
  test('memory files can be created and deleted; replacement text is literal', async () => {
    const r = await apply([
      row('d', [{ file: mem('fact.md'), delete: true }, edit(mem('MEMORY.md'), '- two', '- $& two')], { kind: 'organize' }),
      row('c', [{ file: mem('new.md'), create: 'new\n' }], { kind: 'housekeeping' }),
    ]);
    expect(r.applied).toEqual(['d', 'c']);
    expect(fs.existsSync(mem('fact.md'))).toBe(false);
    expect(read(mem('MEMORY.md'))).toBe('- one\n- $& two\n');
    expect(read(mem('new.md'))).toBe('new\n');
  });
  test('rows on one file apply in order; only the row that no longer matches fails', async () => {
    const f = repo('docs/a.md');
    const r = await apply([
      row('1', [edit(f, 'alpha', 'gamma')]), row('2', [edit(f, 'alpha', 'x')]), row('3', [edit(f, 'gamma', 'delta')]),
    ]);
    expect(r.applied).toEqual(['1', '3']);
    expect(reason(r, '2')).toMatch(/exactly once/);
    expect(read(f)).toBe('delta\nbeta\n');
  });
});

describe('ac-4 backup and commit', () => {
  test('one commit of exactly our paths; other staged and dirty files stay', async () => {
    write(repo('docs/b.md'), 'staged\n');
    git('add', 'docs/b.md');
    write(repo('docs/other.md'), 'dirty\n');
    const before = head();
    const r = await apply([
      repoRow(), memRow(), { id: 'o1', kind: 'enrich' }, row('n1', [edit(mem('MEMORY.md'), 'absent', 'y')]),
    ]);
    expect(r).toMatchObject({ status: 'applied', applied: ['r1', 'm1'], commit: head(), failure: null });
    expect(git('rev-parse', 'HEAD~1').trim()).toBe(before);
    expect(committed()).toEqual(['docs/a.md', RECORD]);
    expect(git('log', '-1', '--format=%B')).toMatch(/^docs\(md-network\): weekly review 2026-12-27\n\n.*r1, m1/);
    expect(git('status', '--porcelain')).toBe('M  docs/b.md\n M docs/other.md\n');
    expect(read(repo(RECORD))).toMatch(/# Weekly review\n\n## Applied\n\n.*r1, m1\n.*o1\n[\s\S]*n1: .*exactly once/);
  });
  test('the backup holds the old memory, is 0700, and 8 are kept', async () => {
    const base = path.join(backupRoot, encodeCwd(cwd));
    for (let i = 1; i <= 9; i += 1) fs.mkdirSync(path.join(base, `2026-01-0${i}T00-00-00-000Z`), { recursive: true });
    const r = await apply([memRow()]);
    expect(path.dirname(r.backupDir)).toBe(base);
    expect(read(path.join(r.backupDir, 'fact.md'))).toBe('stale fact\n');
    if (process.platform !== 'win32') expect(fs.statSync(r.backupDir).mode & 0o777).toBe(0o700);
    const kept = fs.readdirSync(base).sort();
    expect(kept).toHaveLength(8);
    expect(kept[0]).toMatch(/^2026-01-03/);
    expect(kept[7]).toBe(path.basename(r.backupDir));
  });
  test('a failed backup applies nothing', async () => {
    write(backupRoot, 'a file, not a folder');
    const before = head();
    const r = await apply([repoRow(), memRow()]);
    expect(r).toMatchObject({ status: 'failed', applied: [], backupDir: null, commit: null });
    expect(r.failure).toMatch(/backup/);
    expect(read(mem('fact.md'))).toBe('stale fact\n');
    expect(head()).toBe(before);
    expect(git('status', '--porcelain')).toBe('');
  });
  test('memory-only runs still commit the record; a second run takes -2', async () => {
    const first = await apply([memRow()]);
    expect(first.commit).toBe(head());
    expect(committed()).toEqual([RECORD]);
    await apply([repoRow()]);
    expect(committed()).toEqual(['docs/a.md', RECORD.replace('.md', '-2.md')]);
  });
  test('nothing to apply writes nothing and runs no check', async () => {
    const runChecks = checks('green');
    const r = await apply([{ id: 'e', kind: 'enrich' }], { runChecks });
    expect(r).toMatchObject({ status: 'nothing', needsOwner: ['e'], commit: null, backupDir: null });
    expect(runChecks.calls).toBe(0);
    expect(fs.existsSync(backupRoot)).toBe(false);
  });
});

describe('ac-6 checks and undo', () => {
  const untouched = (before) => {
    expect(head()).toBe(before);
    expect(git('status', '--porcelain')).toBe('');
    expect(read(repo('docs/a.md'))).toBe('alpha\nbeta\n');
    expect(read(mem('fact.md'))).toBe('stale fact\n');
    expect(fs.existsSync(repo(RECORD))).toBe(false);
  };
  test('checks run once before and once after the writes', async () => {
    const seen = [];
    const look = () => { seen.push(read(repo('docs/a.md'))); return { status: 'green', command: 'c', tail: '' }; };
    const r = await apply([repoRow()], { runChecks: checks(look) });
    expect(seen).toEqual(['alpha\nbeta\n', 'ALPHA\nbeta\n']);
    expect(r.checks).toMatchObject({ before: { status: 'green' }, after: { status: 'green' } });
  });
  test('red before: only memory edits apply', async () => {
    const before = head();
    const r = await apply([repoRow(), memRow()], { runChecks: checks('red') });
    expect(r).toMatchObject({ status: 'applied', applied: ['m1'], commit: null, checks: { before: { status: 'red' } } });
    expect(reason(r, 'r1')).toMatch(/already failing/);
    expect(head()).toBe(before);
    expect(git('status', '--porcelain')).toBe('');
    expect(read(mem('fact.md'))).toBe('fresh fact\n');
  });
  test.each([['green', 'red'], ['none', 'red'], ['green', 'none']])('%s before, %s after: undone', async (a, b) => {
    const before = head();
    const r = await apply([
      repoRow(), memRow(), row('new', [{ file: mem('new.md'), create: 'n' }]),
      row('del', [{ file: mem('MEMORY.md'), delete: true }]),
    ], { runChecks: checks(a, b) });
    expect(r).toMatchObject({ status: 'undone', applied: [], commit: null });
    expect(r.failure).toContain('npm run lint:docs');
    expect(r.failure).toContain(`tail-${b}`);
    expect(reason(r, 'r1')).toMatch(/undone/);
    untouched(before);
    expect(fs.existsSync(mem('new.md'))).toBe(false);
    expect(read(mem('MEMORY.md'))).toBe('- one\n- two\n');
  });
  test('no checks at all is fine; a check that throws is red', async () => {
    expect((await apply([repoRow()], { runChecks: checks('none') })).status).toBe('applied');
    const boom = checks('green', () => { throw new Error('boom'); });
    const r = await apply([memRow()], { runChecks: boom });
    expect(r.status).toBe('undone');
    expect(r.failure).toContain('boom');
  });
  test('a hook refusal is a failed commit: undone, other staged work kept', async () => {
    write(repo('docs/b.md'), 'staged\n');
    git('add', 'docs/b.md');
    const hook = repo('.git/hooks/pre-commit');
    write(hook, '#!/bin/sh\necho hook says no >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    git('config', 'core.hooksPath', path.dirname(hook));
    const before = head();
    const r = await apply([repoRow(), memRow()]);
    expect(r).toMatchObject({ status: 'undone', commit: null });
    expect(r.failure).toContain('git commit');
    expect(r.failure).toContain('hook says no');
    expect(git('status', '--porcelain')).toBe('M  docs/b.md\n');
    git('reset', '-q', '--', 'docs/b.md');
    write(repo('docs/b.md'), 'bee\n');
    untouched(before);
  });
  test('a file someone else changed since is left alone and named', async () => {
    const other = () => { write(repo('docs/a.md'), 'someone else\n'); return { status: 'red', command: 'c', tail: 't' }; };
    const r = await apply([repoRow(), memRow()], { runChecks: checks('green', other) });
    expect(r.status).toBe('undone');
    expect(r.failure).toContain(repo('docs/a.md'));
    expect(read(repo('docs/a.md'))).toBe('someone else\n');
    expect(read(mem('fact.md'))).toBe('stale fact\n');
  });
  test('a change by someone else is never committed as ours', async () => {
    const other = () => { write(repo('docs/a.md'), 'someone else\n'); return { status: 'green', command: 'c', tail: '' }; };
    const before = head();
    const r = await apply([repoRow()], { runChecks: checks('green', other) });
    expect(r.status).toBe('undone');
    expect(head()).toBe(before);
    expect(read(repo('docs/a.md'))).toBe('someone else\n');
  });
});

describe('ac-7 checkout state', () => {
  test.each([
    ['a detached HEAD', () => git('checkout', '-q', '--detach'), /detached/],
    ['another branch', () => git('checkout', '-q', '-b', 'feature'), /feature/],
    ['the middle of a merge', () => write(repo('.git/MERGE_HEAD'), `${head()}\n`), /merge/],
    ['the middle of a rebase', () => fs.mkdirSync(repo('.git/rebase-merge')), /rebase/],
    ['no git checkout', () => fs.rmSync(repo('.git'), { recursive: true, force: true }), /not a git checkout/],
  ])('%s: repo edits and the record are skipped, memory applies', async (_n, arrange, why) => {
    const start = head();
    arrange();
    const r = await apply([repoRow(), memRow()]);
    expect(r).toMatchObject({ status: 'applied', applied: ['m1'], commit: null });
    expect(reason(r, 'r1')).toMatch(why);
    expect(reason(r, 'record')).toMatch(why);
    expect(read(repo('docs/a.md'))).toBe('alpha\nbeta\n');
    expect(read(mem('fact.md'))).toBe('fresh fact\n');
    expect(fs.existsSync(repo(RECORD))).toBe(false);
    expect(fs.existsSync(repo('.git')) ? head() : start).toBe(start);
  });
  test('an ignored record is written but not committed', async () => {
    write(repo('.git/info/exclude'), `${OPS}/reviews/docs/\n`);
    const r = await apply([repoRow()]);
    expect(r).toMatchObject({ status: 'applied', applied: ['r1'], commit: head() });
    expect(committed()).toEqual(['docs/a.md']);
    expect(read(repo(RECORD))).toContain('## Applied');
    const before = head();
    expect(await apply([memRow()])).toMatchObject({ status: 'applied', commit: null, failure: null });
    expect(head()).toBe(before);
  });
});

test('never throws on bad input', async () => {
  expect((await applyWeeklyEdits(undefined)).status).toBe('failed');
  expect((await apply([memRow()], { date: '../../x' })).status).toBe('failed');
  expect((await apply([null, 5, row('m1', 'nope')])).notApplied).toHaveLength(3);
});
