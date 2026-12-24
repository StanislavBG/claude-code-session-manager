/**
 * scheduler-scratch-gate-subfolder.test.cjs — the two checks that re-run a gate
 * in a scratch worktree (the baseline gate, the finish-review kill heal) run it
 * in the project's own subfolder of that worktree, and link dependencies there.
 * A project folder that cannot be placed in the scratch checkout is
 * 'unavailable', never a gate result. Real git repos, real gate runner.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-gate-subfolder-')));
process.env.HOME = tmpHome;
for (const k of Object.keys(process.env)) if (k.startsWith('SM_')) delete process.env[k];
process.env.SM_AUTOFIX_DISABLE = '1';

// scheduler.cjs destructures linkDependencyDirs at load, so record calls (and
// still do the real work) by wrapping it before the require below.
const worktreeDeps = require('../lib/git/worktreeDeps.cjs');
const realLink = worktreeDeps.linkDependencyDirs;
let linkCalls = [];
worktreeDeps.linkDependencyDirs = (args) => { linkCalls.push(args); return realLink(args); };

const gitWorktree = require('../lib/git/gitWorktree.cjs');
const { runGateShadow, runFinishReviewKillHeal, awaitGateShadowIdle, broadcast } = require('../scheduler.cjs');
const { resolveEpicPrdWriteDir } = require('../lib/prd/prdLocations.cjs');
const { bustCwdCache, projectQueuePath } = require('../lib/scheduler/queueStore.cjs');

const SUB = 'packages/app';

function git(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8' }); }

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A gate script that logs where it ran, then prints and exits as told. */
const gateScript = (log, line, code) => `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), deps: fs.existsSync('node_modules/dep') }) + '\\n');
console.log(${JSON.stringify(line)});
process.exit(${code});
`;

/**
 * @param {string} name
 * @param {{ sub: string, row: object, code: number, subInBase?: boolean, subInHead?: boolean }} opts
 *   sub '' = the project is the repo root.
 */
function setup(name, { sub, row, code, subInBase = true, subInHead = true }) {
  const repo = path.join(tmpHome, name);
  const cwd = path.join(repo, sub);
  const log = path.join(tmpHome, `${name}.log`);
  fs.mkdirSync(cwd, { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 't@example.com'], repo);
  git(['config', 'user.name', 'T'], repo);
  write(path.join(repo, '.gitignore'), 'session-manager-operations/\nnode_modules\n');
  // The decoy at the top gives the opposite answer, so a wrong folder shows.
  if (sub) write(path.join(repo, 'gate.cjs'), gateScript(log, 'top-level decoy', code === 0 ? 1 : 0));
  const project = () => write(path.join(cwd, 'gate.cjs'), gateScript(log, 'FAIL  src/a.test.cjs > s > t', code));
  if (subInBase) project();
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', 'base'], repo);
  const base = git(['rev-parse', 'HEAD'], repo).trim();
  if (subInHead) project();
  write(path.join(repo, 'work.txt'), 'done\n');
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', 'landed'], repo);
  const head = git(['rev-parse', 'HEAD'], repo).trim();
  write(path.join(cwd, 'node_modules', 'dep', 'index.js'), '');

  write(path.join(tmpHome, '.claude', 'projects', `${name}-slug`, 't.jsonl'), JSON.stringify({ cwd }) + '\n');
  bustCwdCache();
  const slug = `01-${name}`;
  const runId = `run-${name}`;
  write(path.join(resolveEpicPrdWriteDir(cwd, 'gate-epic'), `${slug}.md`),
    `---\ntitle: T\ncwd: ${cwd}\nestimateMinutes: 5\n---\n# Acceptance criteria\n\n- [ ] Gate: \`timeout 30 node gate.cjs\`\n`);
  write(path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', runId, `${slug}.verdicts.json`),
    JSON.stringify({ verdict: row.verifierVerdict, reason: 'gate red: src/a.test.cjs failed' }));
  const queuePath = projectQueuePath(cwd); // ops state sits at the repo root
  const job = {
    slug, status: 'needs_review', cwd, runId, landedCommit: head, guardHeadBefore: base,
    startedAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: new Date().toISOString(), ...row,
  };
  write(queuePath, JSON.stringify({ jobs: [job] }));
  return {
    repo, cwd, job,
    row: () => JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs.find((j) => j.slug === slug),
    /** Gate runs outside the project's own checkout, i.e. in the scratch. */
    scratchRuns: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
      .filter((r) => r.cwd !== cwd),
  };
}

const CHECKS = [
  {
    name: 'baseline gate',
    prefix: 'sm-baseline-gate-',
    code: 1,
    status: 'red',
    row: { verifierVerdict: 'sentinel_fail' },
    absent: { subInBase: false },
    async run(t) {
      const { baseline } = await runGateShadow(t.job);
      return { status: baseline.outcome.status, gateReason: baseline.outcome.reason, reason: baseline.reason };
    },
    doneReason: 'baseline-identical',
    unavailableReason: 'base-unavailable',
  },
  {
    name: 'finish-review kill heal',
    prefix: 'sm-finish-review-heal-',
    code: 0,
    status: 'green',
    row: { verifierVerdict: 'budget_exceeded', budgetKillPhase: 'finish-review' },
    absent: { subInBase: false, subInHead: false },
    async run(t) {
      const rec = await runFinishReviewKillHeal(t.job);
      return { status: rec.gateStatus, gateReason: rec.gateReason, reason: rec.reason };
    },
    doneReason: 'gate-green',
    unavailableReason: 'gate-not-runnable',
  },
];

beforeEach(() => { linkCalls = []; });

afterEach(async () => {
  vi.restoreAllMocks();
  await awaitGateShadowIdle();
  await broadcast({ flush: true });
  fs.rmSync(path.join(tmpHome, '.claude', 'projects'), { recursive: true, force: true });
  bustCwdCache();
});

afterAll(() => {
  worktreeDeps.linkDependencyDirs = realLink;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe.each(CHECKS)('$name', (check) => {
  const id = check.prefix.replace(/^sm-|-$/g, '');

  function assertScratchGone(t) {
    assert.equal(git(['worktree', 'list', '--porcelain'], t.repo).match(/^worktree /gm).length, 1, 'scratch unregistered');
    const left = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`${check.prefix}${process.pid}-`));
    assert.deepEqual(left, [], 'scratch folder removed by its top path');
  }

  async function assertUnavailable(t, gateReason) {
    const r = await check.run(t);
    assert.equal(r.status, 'unavailable');
    assert.match(r.gateReason, gateReason);
    assert.equal(r.reason, check.unavailableReason);
    assert.deepEqual(linkCalls, [], 'no dependencies linked');
    assert.deepEqual(t.scratchRuns(), [], 'no gate run in the scratch');
    assert.equal(t.row().status, 'needs_review');
    assertScratchGone(t);
  }

  test.each([['subfolder', SUB], ['repo-root', '']])('%s project: gate and dependencies use its own folder', async (kind, sub) => {
    const t = setup(`${id}-${kind}`, { sub, row: check.row, code: check.code });
    const r = await check.run(t);
    const runs = t.scratchRuns();
    assert.equal(runs.length, 1);
    const top = sub ? path.dirname(path.dirname(runs[0].cwd)) : runs[0].cwd;
    assert.ok(path.basename(top).startsWith(check.prefix), runs[0].cwd);
    assert.equal(runs[0].cwd, path.join(top, sub));
    assert.equal(runs[0].deps, true, 'dependencies linked beside the gate');
    assert.equal(linkCalls.length, 1);
    assert.equal(linkCalls[0].mainCwd, t.cwd);
    assert.equal(path.basename(linkCalls[0].worktreeCwd), path.basename(runs[0].cwd));
    assert.equal(r.status, check.status);
    assert.equal(r.reason, check.doneReason);
    assert.equal(t.row().status, 'completed');
    assertScratchGone(t);
  });

  test('project folder lookup fails: unavailable, nothing linked or run', async () => {
    const t = setup(`${id}-lookup`, { sub: SUB, row: check.row, code: check.code });
    vi.spyOn(gitWorktree, 'projectFolderInRepo')
      .mockResolvedValue({ inRepo: false, hasCommit: false, prefix: '', committed: false });
    await assertUnavailable(t, /not found in its repo/);
    assert.equal(t.scratchRuns().length, 0, 'no gate run in the scratch');
  });

  test('subfolder absent from the scratch checkout: unavailable, nothing linked or run', async () => {
    const t = setup(`${id}-absent`, { sub: SUB, row: check.row, code: check.code, ...check.absent });
    if (check.absent.subInHead === false) assert.equal(fs.existsSync(path.join(t.cwd, 'gate.cjs')), false);
    await assertUnavailable(t, /not in the scratch checkout: packages\/app/);
    assert.equal(t.scratchRuns().length, 0, 'no gate run in the scratch');
  });
});
