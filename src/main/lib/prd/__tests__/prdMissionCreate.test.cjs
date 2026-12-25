/**
 * prdMissionCreate.test.cjs — the optional `mission` brief on a PRD create,
 * driven through the registered /admin/scheduler/create-prd and create-prds
 * route handlers. Every case runs for one PRD and for a batch.
 *
 * Run: timeout 120 npx vitest run src/main/lib/prd/__tests__/prdMissionCreate.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, describe } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const config = require('../../../config.cjs');
const { registerAdminRoute, createPrd, createPrdBatch, STANDARDS_PATH } = require('../prdCreate.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');
const { parsePrdFile } = require('../prdFrontmatter.cjs');
const { normalizeMissionBrief } = require('../../scheduler/missionBrief.cjs');
const { setMissionLoopReadyForTest, MISSION_LOOP_NOT_READY_ERROR } = require('../../scheduler/missionLoopSwitch.cjs');
const gitExec = require('../../git/gitExec.cjs');
const gitWorktree = require('../../git/gitWorktree.cjs');
const { markProjectDir } = require('../../../../../tests/helpers/projectMarker.cjs');

let tmp;
let cwd;
let outDir;
let allocations;
let routes;
let remote;
let savedDisable;

const git = (dir, ...args) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
], { cwd: dir, stdio: 'pipe' });

function makeProject(dir) {
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  markProjectDir(dir);
  fs.writeFileSync(path.join(dir, 'docs', 'look.md'), 'look');
  config.addAllowedRoot(dir);
  return dir;
}

beforeEach(() => {
  setMissionLoopReadyForTest(true);
  savedDisable = process.env.SM_JOB_WORKTREE_DISABLE;
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prd-mission-create-')));
  outDir = path.join(tmp, 'out');
  fs.mkdirSync(outDir);
  cwd = makeProject(path.join(tmp, 'project'));
  git(cwd, 'init', '-q');
  git(cwd, 'add', 'docs/look.md');
  git(cwd, 'commit', '-q', '-m', 'init');
  allocations = 0;
  remote = {
    async allocateParallelGroup() { return 900 + allocations++; },
    async readPrd() { return { ok: false }; },
    async writePrd(slug, body) {
      const p = path.join(outDir, `${slug}.md`);
      fs.writeFileSync(p, body);
      return { ok: true, path: p };
    },
    async listPrds() { return { prds: [], total: 0, limit: 0, offset: 0, hasMore: false }; },
  };
  routes = new Map();
  registerAdminRoute({ registerRoute: (method, url, handler) => routes.set(`${method} ${url}`, handler) }, remote);
});

afterEach(() => {
  setMissionLoopReadyForTest(null);
  if (savedDisable === undefined) delete process.env.SM_JOB_WORKTREE_DISABLE;
  else process.env.SM_JOB_WORKTREE_DISABLE = savedDisable;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const QUALITY = { id: 'feel', name: 'Feel', guide: 'Reads well.\nNo filler.', pass: 7 };
const brief = (o = {}) => ({ outcome: '  A "good": page  ', references: ['docs/look.md'], qualities: [QUALITY], ...o });
const prd = (slug, o = {}) => ({
  title: `T ${slug}`, slug, goal: 'g', acceptanceCriteria: ['a'], implementationNotes: 'n',
  gate: ['test -f a.txt'], files: ['a.txt'], cwd, ...o,
});
const written = () => fs.readdirSync(outDir).sort();
const read = (f) => fs.readFileSync(path.join(outDir, f), 'utf8');

async function call(route, payload) {
  let status = 0;
  let out = '';
  await routes.get(`POST /admin/scheduler/${route}`)(
    Readable.from([Buffer.from(JSON.stringify(payload))]),
    { writeHead(s) { status = s; }, end(b) { out = b; } },
  );
  return { status, body: JSON.parse(out) };
}

// Both shapes answer as { status, error, rows }: a batch puts a good PRD first,
// so a refusal also proves nothing else was written.
const WAYS = [
  ['one PRD', async (p) => {
    const { status, body } = await call('create-prd', p);
    return { status, error: body.error, row: body };
  }],
  ['a batch', async (p) => {
    const { status, body } = await call('create-prds', { prds: [prd('plain-first'), p] });
    if (body.errors) expect(body.errors.map((e) => e.index)).toEqual([1]);
    if (body.prds) expect(body.prds[0].mission).toBe(false);
    return { status, error: body.errors?.[0].error, row: body.prds?.[1] };
  }],
];

describe.each(WAYS)('mission on %s', (_name, create) => {
  const refused = async (p) => {
    const r = await create(p);
    expect(r.status).toBe(400);
    expect(written()).toEqual([]);
    expect(allocations).toBe(0);
    return r.error;
  };

  test('the normalized brief is written and the PRD runs on maker', async () => {
    const r = await create(prd('m', { mission: brief() }));
    expect(r.status).toBe(200);
    expect(r.row.mission).toBe(true);
    const text = read(r.row.filename);
    expect(text.match(/^mission: /gm)).toHaveLength(1);
    const { frontmatter } = parsePrdFile(text);
    expect(frontmatter.mission).toEqual(normalizeMissionBrief(brief()).value);
    expect(frontmatter.mission).toMatchObject({ outcome: 'A "good": page', maxRounds: 4, noGainRounds: 2 });
    expect(frontmatter.agentType).toBe('maker');
  });

  test('a build that cannot run the loop refuses a mission and still takes a plain PRD', async () => {
    setMissionLoopReadyForTest(false);
    expect(await refused(prd('m', { mission: brief() }))).toContain(MISSION_LOOP_NOT_READY_ERROR);
    expect((await create(prd('p'))).status).toBe(200);
  });

  test('another named mission is kept', async () => {
    const r = await create(prd('m', { mission: brief(), agentType: 'forma-artist' }));
    expect(r.status).toBe(200);
    expect(parsePrdFile(read(r.row.filename)).frontmatter.agentType).toBe('forma-artist');
  });

  test.each([
    ['unknown key', { extra: 1 }],
    ['no qualities', { qualities: [] }],
    ['path outside the project', { references: ['../secret'] }],
  ])('a bad brief is refused with the brief error: %s', async (_n, o) => {
    const want = normalizeMissionBrief(brief(o));
    expect(want.ok).toBe(false);
    expect(await refused(prd('m', { mission: brief(o) }))).toContain(want.error);
  });

  test.each(['validator', 'plan-reviewer', 'judge', 'report-handler'])('agentType %s is refused', async (agentType) => {
    const extra = agentType === 'validator' ? { gate: ['none'] } : {};
    const error = await refused(prd('m', { mission: brief(), agentType, ...extra }));
    expect(error).toMatch(/mission loop/);
    expect(error).toContain(agentType);
  });

  test('deliverable artifact is refused, declared or derived from the files', async () => {
    expect(await refused(prd('m', { mission: brief(), deliverable: 'artifact', artifactPaths: ['x.md'] })))
      .toMatch(/mission loop.*artifact/);
    const files = ['session-manager-operations/plan-records/abc/note.md'];
    expect(await refused(prd('m', { mission: brief(), files }))).toMatch(/mission loop.*artifact/);
  });

  test('a missing reference is refused by path', async () => {
    const error = await refused(prd('m', { mission: brief({ references: ['docs/look.md', 'docs/gone.md'] }) }));
    expect(error).toContain('docs/gone.md');
    expect(error).not.toContain('docs/look.md');
  });

  describe('a reference that is not in HEAD', () => {
    const put = (rel, text = 'x') => { fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true }); fs.writeFileSync(path.join(cwd, rel), text); };
    const errorFor = (...refs) => refused(prd('m', { mission: brief({ references: ['docs/look.md', ...refs] }) }));

    test('untracked, gitignored and staged-only files are refused by path', async () => {
      put('.gitignore', 'ignored.md\n');
      for (const f of ['docs/new.md', 'docs/ignored.md', 'docs/staged.md']) put(f);
      git(cwd, 'add', 'docs/staged.md');
      const error = await errorFor('docs/new.md', 'docs/ignored.md', 'docs/staged.md');
      expect(error).toContain('docs/new.md, docs/ignored.md, docs/staged.md');
      expect(error).toMatch(/not committed/);
      expect(error).not.toContain('docs/look.md');
    });

    test('odd names are read literally; a link needs itself and its target committed', async () => {
      put('docs/a [1]*.md');
      put('docs/loose.md');
      fs.symlinkSync('docs', path.join(cwd, 'linked'));
      fs.symlinkSync('loose.md', path.join(cwd, 'docs', 'dangling.md'));
      git(cwd, '--literal-pathspecs', 'add', 'docs/a [1]*.md', 'linked', 'docs/dangling.md');
      git(cwd, 'commit', '-q', '-m', 'more');
      fs.symlinkSync('docs', path.join(cwd, 'unlinked'));
      const references = ['docs/a [1]*.md', 'linked/look.md'];
      expect((await create(prd('ok', { mission: brief({ references }) }))).status).toBe(200);
      for (const f of written()) fs.rmSync(path.join(outDir, f));
      allocations = 0;
      const error = await errorFor('docs/dangling.md', 'unlinked/look.md', 'docs/loose.md');
      expect(error).toContain('docs/dangling.md, unlinked/look.md, docs/loose.md');
    });

    test.each([
      ['a timeout', Object.assign(new Error('Command failed: git'), { killed: true }), /timed out/],
      ['a git error', Object.assign(new Error('Command failed: git'), { code: 128, stderrText: 'fatal: bad object HEAD\n' }), /fatal: bad object HEAD/],
    ])('%s is not taken for an uncommitted file', async (_n, failure, want) => {
      const real = gitExec.execGit;
      gitExec.execGit = async (dir, args, opts) => { if (args[0] === 'ls-tree') throw failure; return real(dir, args, opts); };
      try {
        const error = await errorFor();
        expect(error).toMatch(/git could not say/);
        expect(error).toMatch(want);
        expect(error).not.toMatch(/not committed|untracked/);
      } finally { gitExec.execGit = real; }
    });
  });

  describe('craft', () => {
    beforeEach(() => {
      fs.mkdirSync(path.join(cwd, '.claude', 'craft'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.claude', 'craft', 'posters.md'), 'Big shapes first.');
    });

    test('a shipped and a project note are written to the brief', async () => {
      const craft = ['game-3d-assets', 'posters'];
      const r = await create(prd('m', { mission: brief({ craft }) }));
      expect(r.status).toBe(200);
      expect(parsePrdFile(read(r.row.filename)).frontmatter.mission.craft).toEqual(craft);
    });

    test('an unknown id is refused with the known ones', async () => {
      const error = await refused(prd('m', { mission: brief({ craft: ['posters', 'nope'] }) }));
      expect(error).toMatch(/craft: no usable note "nope" \(not found\); known notes: .*game-3d-assets.*posters/);
    });

    test('a fourth or a repeated id is refused', async () => {
      expect(await refused(prd('m', { mission: brief({ craft: ['a', 'b', 'c', 'd'] }) }))).toMatch(/craft/);
      expect(await refused(prd('m', { mission: brief({ craft: ['posters', 'posters'] }) }))).toMatch(/craft\[1\]/);
    });
  });

  describe('no job worktree', () => {
    // The refusal must carry the reason createWorktree itself gives.
    const refusalsAt = async (dir) => {
      const wt = await gitWorktree.createJobWorktree({ cwd: dir, slug: 'probe' });
      expect(wt.ok).toBe(false);
      cwd = dir;
      return { worktree: wt.reason, create: await refused(prd('m', { mission: brief() })) };
    };

    test('not a git repository', async () => {
      const r = await refusalsAt(makeProject(path.join(tmp, 'no-git')));
      expect(r.worktree).toMatch(/not a git repository/);
      expect(r.create).toMatch(/a mission loop needs/);
      expect(r.create).not.toMatch(/not committed|untracked/);
      expect(r.create).toContain(r.worktree);
    });

    test('isolation off', async () => {
      process.env.SM_JOB_WORKTREE_DISABLE = '1';
      const r = await refusalsAt(cwd);
      expect(r.worktree).toMatch(/SM_JOB_WORKTREE_DISABLE/);
      expect(r.create).toContain(r.worktree);
    });

    test('project folder not committed', async () => {
      // A plain subfolder cwd resolves to the repo top; a link to it stays the project.
      const repo = path.join(tmp, 'mono');
      fs.mkdirSync(repo);
      git(repo, 'init', '-q');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
      const link = path.join(tmp, 'link');
      fs.symlinkSync(makeProject(path.join(repo, 'sub')), link);
      const r = await refusalsAt(link);
      expect(r.worktree).toMatch(/not committed in its repo: sub/);
      expect(r.create).toContain(r.worktree);
    });

    test('a repository without a commit', async () => {
      const dir = makeProject(path.join(tmp, 'unborn'));
      git(dir, 'init', '-q');
      const r = await refusalsAt(dir);
      expect(r.worktree).toMatch(/no commit/);
      expect(r.create).toContain(r.worktree);
    });

    test('a PRD without mission is still accepted', async () => {
      process.env.SM_JOB_WORKTREE_DISABLE = '1';
      expect((await create(prd('m'))).status).toBe(200);
    });
  });

  test('sizing warnings are for PRDs without mission only', async () => {
    const big = { acceptanceCriteria: Array.from({ length: 9 }, (_, i) => `c${i}`) };
    const sized = (row) => row.warnings.filter((w) => /sizing limit/.test(w));
    expect(sized((await create(prd('p', big))).row)).toHaveLength(1);
    expect(sized((await create(prd('m', { ...big, mission: brief() }))).row)).toEqual([]);
  });

  test('without mission the file is byte for byte what it was', async () => {
    const r = await create(prd('p'));
    expect(r.row.mission).toBe(false);
    const text = read(r.row.filename);
    const pick = (key) => text.match(new RegExp(`^${key}: .*$`, 'm'))[0];
    expect(text).toBe([
      '---', 'title: T p', `cwd: ${cwd}`, 'createdVia: scheduler-api', pick('issuedAt'), 'agentType: dev-lead', pick('planId'),
      'criteria: [{"id":"ac-1","statement":"a","check":{"kind":"manual"}}]', '---',
      '# Goal', '', 'g', '', '# Acceptance criteria', '', '- [ ] ac-1: a', '',
      '# Files', '', 'Change only these files. If the work needs another file, change it and say why in your report.', '', '- a.txt', '',
      '# Implementation notes', '', 'n', '', '# Out of scope', '', '- (none)', '',
      '# Gate', '', 'Run these commands last, in order. Each must exit 0.', '', '```gate', 'test -f a.txt', '```', '',
      '## Engineering standards', '', 'Your system prompt carries the ordered run contract.',
      `\`${STANDARDS_PATH}\` holds the reasoning behind each contract line (Performance, Debugging,`,
      'API reuse, TDD, Execution discipline) — read the section a line points at when it is unclear;',
      'do not re-read the whole file every run.', '',
    ].join('\n'));
  });
});

test('a repeated create answers for the file already there, not for the new input', async () => {
  const sourcePromptId = 'epic-1';
  const dir = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', sourcePromptId, 'prds');
  fs.mkdirSync(dir, { recursive: true });
  const first = await createPrd(prd('held', { mission: brief() }), remote);
  fs.copyFileSync(first.prdPath, path.join(dir, first.filename));
  fs.writeFileSync(path.join(dir, '5-plain.md'), '---\ntitle: T plain\n---\nb\n');

  const held = await call('create-prd', prd('held', { mission: brief(), sourcePromptId }));
  expect(held.body).toMatchObject({ alreadyExisted: true, mission: true });
  const plain = await call('create-prd', prd('plain', { mission: brief(), sourcePromptId }));
  expect(plain.body).toMatchObject({ alreadyExisted: true, mission: false });
});

describe('planId and missionParent belong to createPrdBatch\'s own caller', () => {
  const FORGED = { planId: 'pl-forged', missionParent: '1-forged' };
  const fmOf = (f) => parsePrdFile(read(f)).frontmatter;
  const clean = (f) => {
    expect(read(f)).not.toContain('forged');
    expect(fmOf(f)).not.toHaveProperty('missionParent');
  };

  test('opts carry them; the same keys on an entry are discarded', async () => {
    const r = await createPrdBatch([prd('a', FORGED), prd('b')], remote, { planId: 'pl-real', missionParent: '9-parent' });
    expect(r.ok).toBe(true);
    for (const p of r.prds) expect(fmOf(p.filename)).toMatchObject({ planId: 'pl-real', missionParent: '9-parent' });
    clean((await createPrdBatch([prd('c', FORGED)], remote)).prds[0].filename);
    clean((await createPrd(prd('d', FORGED), remote)).filename);
  });

  test('sent over HTTP they are discarded, on an entry and beside the entries', async () => {
    const one = await call('create-prd', prd('a', FORGED));
    const batch = await call('create-prds', { ...FORGED, prds: [prd('b', FORGED)] });
    expect([one.status, batch.status]).toEqual([200, 200]);
    clean(one.body.filename);
    clean(batch.body.prds[0].filename);
  });

  test('sent over IPC (chat:create-prd) they are discarded', () => {
    const parsed = schemas.schedulerCreatePrd.parse(prd('a', FORGED));
    for (const k of Object.keys(FORGED)) expect(parsed).not.toHaveProperty(k);
  });

  test('a malformed value in opts refuses the batch', async () => {
    for (const bad of [{ planId: 'a b' }, { missionParent: 'a\ngate: none' }]) {
      expect((await createPrdBatch([prd('a')], remote, bad)).ok).toBe(false);
    }
    expect(written()).toEqual([]);
  });
});
