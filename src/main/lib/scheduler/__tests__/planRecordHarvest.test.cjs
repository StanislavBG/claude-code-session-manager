'use strict';
// Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/planRecordHarvest.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OPS_ROOT_DIR } = require('../../opsOwnership.cjs');
const { harvestPlanRecords, MAX_BYTES } = require('../planRecordHarvest.cjs');

const EPIC = 'abc123-epic';
let tmp;
let worktreeDir;
let projectRoot;

function srcDir(epicId = EPIC) {
  return path.join(worktreeDir, OPS_ROOT_DIR, 'plan-records', epicId);
}
function destDir(epicId = EPIC) {
  return path.join(projectRoot, OPS_ROOT_DIR, 'plan-records', epicId);
}
function writeSrc(name, text, epicId = EPIC) {
  fs.mkdirSync(srcDir(epicId), { recursive: true });
  fs.writeFileSync(path.join(srcDir(epicId), name), text);
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-harvest-')));
  worktreeDir = path.join(tmp, 'worktree');
  projectRoot = path.join(tmp, 'project');
  fs.mkdirSync(worktreeDir);
  fs.mkdirSync(projectRoot);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('harvestPlanRecords', () => {
  it('copies top-level .md records into the main checkout', () => {
    writeSrc('plan.md', '# Plan\n');
    writeSrc('wave-2.md', 'two\n');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.copied, [path.join(destDir(), 'plan.md'), path.join(destDir(), 'wave-2.md')]);
    assert.equal(fs.readFileSync(path.join(destDir(), 'plan.md'), 'utf8'), '# Plan\n');
  });

  it('overwrites an existing record and is idempotent', () => {
    writeSrc('plan.md', 'v1\n');
    harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    writeSrc('plan.md', 'v2\n');
    const a = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    const b = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(a, b);
    assert.equal(a.copied.length, 1);
    assert.equal(fs.readFileSync(path.join(destDir(), 'plan.md'), 'utf8'), 'v2\n');
    assert.deepEqual(fs.readdirSync(destDir()), ['plan.md']);
  });

  it('skips symlinks, folders and disallowed names with a reason', () => {
    writeSrc('real.md', 'ok\n');
    const outside = path.join(tmp, 'secret.md');
    fs.writeFileSync(outside, 'secret\n');
    fs.symlinkSync(outside, path.join(srcDir(), 'link.md'));
    fs.mkdirSync(path.join(srcDir(), 'sub.md'));
    writeSrc('notes.txt', 'x');
    writeSrc('bad name.md', 'x');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(res.copied, [path.join(destDir(), 'real.md')]);
    const reasons = Object.fromEntries(res.skipped.map((s) => [path.basename(s.path), s.reason]));
    assert.equal(reasons['link.md'], 'symlink');
    assert.equal(reasons['sub.md'], 'directory');
    assert.equal(reasons['notes.txt'], 'name not allowed');
    assert.equal(reasons['bad name.md'], 'name not allowed');
    assert.equal(fs.existsSync(path.join(destDir(), 'link.md')), false);
  });

  it('skips files over 1 MiB', () => {
    writeSrc('big.md', 'a'.repeat(MAX_BYTES + 1));
    writeSrc('edge.md', 'a'.repeat(MAX_BYTES));
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(res.copied, [path.join(destDir(), 'edge.md')]);
    assert.equal(res.skipped.length, 1);
    assert.match(res.skipped[0].reason, /^oversize/);
    assert.equal(fs.existsSync(path.join(destDir(), 'big.md')), false);
  });

  it('refuses an unsafe epicId without touching disk', () => {
    for (const epicId of ['../escape', 'Upper', '-lead', '', 'a/b', undefined]) {
      const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId });
      assert.deepEqual(res.copied, []);
      assert.equal(res.skipped.length, 1);
      assert.equal(res.skipped[0].reason, 'unsafe epicId');
    }
    assert.equal(fs.existsSync(path.join(projectRoot, OPS_ROOT_DIR)), false);
  });

  it('is a no-op when worktreeDir equals projectRoot', () => {
    fs.mkdirSync(path.join(projectRoot, OPS_ROOT_DIR, 'plan-records', EPIC), { recursive: true });
    fs.writeFileSync(path.join(destDir(), 'plan.md'), 'x');
    const res = harvestPlanRecords({ worktreeDir: projectRoot, projectRoot, epicId: EPIC });
    assert.deepEqual(res, { copied: [], skipped: [] });
  });

  it('returns an empty result when the source folder is missing', () => {
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(res, { copied: [], skipped: [] });
    assert.equal(fs.existsSync(destDir()), false);
  });

  it('never throws when the injected fs fails', () => {
    writeSrc('plan.md', 'x');
    const fsImpl = { ...fs, readFileSync: () => { throw new Error('boom'); } };
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, fsImpl });
    assert.deepEqual(res.copied, []);
    assert.match(res.skipped[0].reason, /copy failed: boom/);
  });
});

describe('harvestPlanRecords declaredPaths', () => {
  const FOREIGN = 'parent-epic-f93dac99';
  const rel = (folder, name) => `${OPS_ROOT_DIR}/plan-records/${folder}/${name}`;

  it('(a) copies a declared record from a foreign epic folder', () => {
    writeSrc('validate.md', '# V\n', FOREIGN);
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'validate.md')] });
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.copied, [path.join(destDir(FOREIGN), 'validate.md')]);
    assert.equal(fs.readFileSync(path.join(destDir(FOREIGN), 'validate.md'), 'utf8'), '# V\n');
  });

  it('(b) skips malformed or escaping declared paths and writes nothing', () => {
    writeSrc('x.md', 'x', FOREIGN);
    fs.mkdirSync(path.join(srcDir(FOREIGN), 'sub'), { recursive: true });
    fs.writeFileSync(path.join(srcDir(FOREIGN), 'sub', 'y.md'), 'y');
    const bad = [
      `${OPS_ROOT_DIR}/plan-records/../plan-records/${FOREIGN}/x.md`,
      `${OPS_ROOT_DIR}/plan-records/${FOREIGN}/../${FOREIGN}/x.md`,
      rel('Bad_Folder', 'x.md'),
      rel(FOREIGN, 'x.txt'),
      rel(FOREIGN, 'sub/y.md'),
      `${OPS_ROOT_DIR}/plan-records/${FOREIGN}/x.md\0`,
      'src/main/x.md',
      42,
    ];
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: bad });
    assert.deepEqual(res.copied, []);
    assert.equal(res.skipped.length, bad.length);
    for (const sk of res.skipped) assert.ok(sk.reason && typeof sk.reason === 'string');
    assert.equal(fs.existsSync(path.join(projectRoot, OPS_ROOT_DIR)), false);
  });

  it('(c) reports a declared but missing record', () => {
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'gone.md')] });
    assert.deepEqual(res.copied, []);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].reason, 'declared plan record not found in worktree');
  });

  it('(d) copies a record in the own folder that is also declared exactly once', () => {
    writeSrc('plan.md', 'p');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(EPIC, 'plan.md'), `./${rel(EPIC, 'plan.md')}`] });
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.copied, [path.join(destDir(), 'plan.md')]);
  });

  it('(e) skips a symlinked declared record', () => {
    const outside = path.join(tmp, 'secret.md');
    fs.writeFileSync(outside, 'secret');
    fs.mkdirSync(srcDir(FOREIGN), { recursive: true });
    fs.symlinkSync(outside, path.join(srcDir(FOREIGN), 'link.md'));
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'link.md')] });
    assert.deepEqual(res.copied, []);
    assert.equal(res.skipped[0].reason, 'symlink');
    assert.equal(fs.existsSync(path.join(destDir(FOREIGN), 'link.md')), false);
  });
  it('(f) skips a declared record whose epic folder is a symlink', () => {
    const outsideDir = path.join(tmp, 'outside-folder');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leak.md'), 'leak');
    fs.mkdirSync(path.dirname(srcDir(FOREIGN)), { recursive: true });
    fs.symlinkSync(outsideDir, srcDir(FOREIGN));
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'leak.md')] });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.skipped, [{ path: srcDir(FOREIGN), reason: 'symlinked parent refused' }]);
    assert.equal(fs.existsSync(path.join(destDir(FOREIGN), 'leak.md')), false);
  });
  it('(f2) skips a declared record whose epic folder path is a regular file', () => {
    fs.mkdirSync(path.dirname(srcDir(FOREIGN)), { recursive: true });
    fs.writeFileSync(srcDir(FOREIGN), 'not a dir');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'x.md')] });
    assert.deepEqual(res.copied, []);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].reason, 'declared epic folder is not a directory');
  });

  it('(g) an unsafe epicId still copies a valid declared record and reports the epicId skip', () => {
    writeSrc('validate.md', '# V\n', FOREIGN);
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: '../escape', declaredPaths: [rel(FOREIGN, 'validate.md')] });
    assert.deepEqual(res.copied, [path.join(destDir(FOREIGN), 'validate.md')]);
    assert.deepEqual(res.skipped, [{ path: '../escape', reason: 'unsafe epicId' }]);
    assert.equal(fs.readFileSync(path.join(destDir(FOREIGN), 'validate.md'), 'utf8'), '# V\n');
  });

  it('(h) an unsafe epicId with no declared paths copies nothing', () => {
    writeSrc('plan.md', 'p', 'Upper');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: 'Upper', declaredPaths: [] });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.skipped, [{ path: 'Upper', reason: 'unsafe epicId' }]);
    assert.equal(fs.existsSync(path.join(projectRoot, OPS_ROOT_DIR)), false);
  });

  it('(i) cross-Epic declared record with no existing destination is copied', () => {
    writeSrc('v.md', 'new\n', FOREIGN);
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'v.md')] });
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.copied, [path.join(destDir(FOREIGN), 'v.md')]);
    assert.equal(fs.readFileSync(path.join(destDir(FOREIGN), 'v.md'), 'utf8'), 'new\n');
  });

  it('(j) cross-Epic declared record never overwrites an existing destination', () => {
    fs.mkdirSync(destDir(FOREIGN), { recursive: true });
    const dest = path.join(destDir(FOREIGN), 'v.md');
    const original = Buffer.from('original record\n');
    fs.writeFileSync(dest, original);
    writeSrc('v.md', 'attacker\n', FOREIGN);
    const src = path.join(srcDir(FOREIGN), 'v.md');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'v.md')] });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.skipped, [{ path: src, reason: 'exists in another Epic folder; not overwritten' }]);
    assert.deepEqual(fs.readFileSync(dest), original);
  });

  it('(j2) a destination created by another writer just before the link is not overwritten, no temp left', () => {
    writeSrc('v.md', 'mine\n', FOREIGN);
    const dest = path.join(destDir(FOREIGN), 'v.md');
    const fsImpl = {
      ...fs,
      linkSync: (a, b) => {
        fs.writeFileSync(b, 'other writer\n'); // lands between any pre-check and the link
        return fs.linkSync(a, b);
      },
    };
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'v.md')], fsImpl });
    assert.deepEqual(res.copied, []);
    assert.equal(res.skipped[0].reason, 'exists in another Epic folder; not overwritten');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'other writer\n');
    assert.deepEqual(fs.readdirSync(destDir(FOREIGN)), ['v.md']);
  });

  it('(j3) a missing cross-Epic destination is created with the record bytes, no temp left', () => {
    writeSrc('v.md', 'mine\n', FOREIGN);
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'v.md')] });
    assert.deepEqual(res.skipped, []);
    assert.equal(fs.readFileSync(path.join(destDir(FOREIGN), 'v.md'), 'utf8'), 'mine\n');
    assert.deepEqual(fs.readdirSync(destDir(FOREIGN)), ['v.md']);
  });

  it('(k) cross-Epic declared record does not follow a destination symlink', () => {
    fs.mkdirSync(destDir(FOREIGN), { recursive: true });
    const target = path.join(tmp, 'target.md');
    fs.writeFileSync(target, 'target\n');
    fs.symlinkSync(target, path.join(destDir(FOREIGN), 'v.md'));
    writeSrc('v.md', 'attacker\n', FOREIGN);
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'v.md')] });
    assert.deepEqual(res.copied, []);
    assert.equal(res.skipped[0].reason, 'exists in another Epic folder; not overwritten');
    assert.equal(fs.readFileSync(target, 'utf8'), 'target\n');
    assert.ok(fs.lstatSync(path.join(destDir(FOREIGN), 'v.md')).isSymbolicLink());
  });

  it('(l) own-folder record still overwrites, declared or not', () => {
    fs.mkdirSync(destDir(), { recursive: true });
    fs.writeFileSync(path.join(destDir(), 'plan.md'), 'old\n');
    writeSrc('plan.md', 'new\n');
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(EPIC, 'plan.md')] });
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.copied, [path.join(destDir(), 'plan.md')]);
    assert.equal(fs.readFileSync(path.join(destDir(), 'plan.md'), 'utf8'), 'new\n');
  });
});

describe('harvestPlanRecords symlinked parents', () => {
  const FOREIGN = 'parent-epic-f93dac99';
  const rel = (folder, name) => `${OPS_ROOT_DIR}/plan-records/${folder}/${name}`;
  const opsDir = () => path.join(worktreeDir, OPS_ROOT_DIR);
  const recordsDir = () => path.join(opsDir(), 'plan-records');

  /** An outside tree shaped like plan-records/, with one record per folder. */
  function outsideRecords() {
    const outside = path.join(tmp, 'outside-records');
    for (const folder of [EPIC, FOREIGN]) {
      fs.mkdirSync(path.join(outside, folder), { recursive: true });
      fs.writeFileSync(path.join(outside, folder, 'leak.md'), 'leak');
    }
    return outside;
  }

  it('a symlinked plan-records/ dir copies nothing in either pass', () => {
    const outside = outsideRecords();
    fs.mkdirSync(opsDir(), { recursive: true });
    fs.symlinkSync(outside, recordsDir());
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'leak.md')] });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.skipped, [
      { path: recordsDir(), reason: 'symlinked parent refused' },
      { path: recordsDir(), reason: 'symlinked parent refused' },
    ]);
    assert.equal(fs.existsSync(path.join(projectRoot, OPS_ROOT_DIR)), false);
  });

  it('a symlinked session-manager-operations/ dir copies nothing', () => {
    const outsideOps = path.join(tmp, 'outside-ops');
    fs.mkdirSync(outsideOps);
    fs.symlinkSync(outsideRecords(), path.join(outsideOps, 'plan-records'));
    fs.symlinkSync(outsideOps, opsDir());
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'leak.md')] });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.skipped.map((s) => s.reason), ['symlinked parent refused', 'symlinked parent refused']);
    assert.ok(res.skipped.every((s) => s.path === opsDir()));
    assert.equal(fs.existsSync(path.join(projectRoot, OPS_ROOT_DIR)), false);
  });

  it('a symlinked own epic folder copies nothing in pass 1', () => {
    const outside = outsideRecords();
    fs.mkdirSync(recordsDir(), { recursive: true });
    fs.symlinkSync(path.join(outside, EPIC), srcDir());
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.skipped, [{ path: srcDir(), reason: 'symlinked parent refused' }]);
    assert.equal(fs.existsSync(path.join(destDir(), 'leak.md')), false);
  });

  it('a symlinked declared epic folder is refused while a normal one still copies', () => {
    const outside = outsideRecords();
    fs.mkdirSync(recordsDir(), { recursive: true });
    fs.symlinkSync(path.join(outside, FOREIGN), srcDir(FOREIGN));
    writeSrc('plan.md', 'p');
    writeSrc('ok.md', 'ok', 'other-epic');
    const res = harvestPlanRecords({
      worktreeDir, projectRoot, epicId: EPIC,
      declaredPaths: [rel(FOREIGN, 'leak.md'), rel('other-epic', 'ok.md')],
    });
    assert.deepEqual(res.copied, [path.join(destDir(), 'plan.md'), path.join(destDir('other-epic'), 'ok.md')]);
    assert.deepEqual(res.skipped, [{ path: srcDir(FOREIGN), reason: 'symlinked parent refused' }]);
    assert.equal(fs.existsSync(path.join(destDir(FOREIGN), 'leak.md')), false);
  });

  it('a normal tree with no symlinks copies as before', () => {
    writeSrc('plan.md', '# Plan\n');
    writeSrc('v.md', 'v\n', FOREIGN);
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'v.md')] });
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.copied, [path.join(destDir(), 'plan.md'), path.join(destDir(FOREIGN), 'v.md')]);
  });

  it('still works with an injected fsImpl', () => {
    writeSrc('plan.md', 'x');
    const calls = [];
    const fsImpl = { ...fs, lstatSync: (p) => { calls.push(p); return fs.lstatSync(p); } };
    const res = harvestPlanRecords({ worktreeDir, projectRoot, epicId: EPIC, fsImpl });
    assert.deepEqual(res.copied, [path.join(destDir(), 'plan.md')]);
    assert.ok(calls.includes(opsDir()) && calls.includes(recordsDir()));
  });
});

describe('harvestPlanRecords with a launch folder inside the worktree', () => {
  const FOREIGN = 'other-epic';
  const rel = (epicId, name) => `${OPS_ROOT_DIR}/plan-records/${epicId}/${name}`;
  let launchDir;
  function writeAt(root, epicId, name, text) {
    const file = path.join(root, rel(epicId, name));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const read = (epicId, name) => fs.readFileSync(path.join(destDir(epicId), name), 'utf8');
  beforeEach(() => {
    launchDir = path.join(worktreeDir, 'packages', 'app');
    fs.mkdirSync(launchDir, { recursive: true });
  });

  it('copies records from both folders; the launch folder wins a clash', () => {
    writeAt(launchDir, EPIC, 'launch.md', 'launch\n');
    writeAt(worktreeDir, EPIC, 'top.md', 'top\n');
    writeAt(launchDir, EPIC, 'both.md', 'from launch\n');
    writeAt(worktreeDir, EPIC, 'both.md', 'from top\n');
    writeAt(launchDir, FOREIGN, 'f.md', 'from launch\n');
    writeAt(worktreeDir, FOREIGN, 'f.md', 'from top\n');
    const res = harvestPlanRecords({ worktreeDir, launchDir, projectRoot, epicId: EPIC, declaredPaths: [rel(FOREIGN, 'f.md')] });
    assert.deepEqual(res.skipped, []);
    assert.equal(res.copied.length, 4);
    assert.equal(read(EPIC, 'launch.md'), 'launch\n');
    assert.equal(read(EPIC, 'top.md'), 'top\n');
    assert.equal(read(EPIC, 'both.md'), 'from launch\n');
    assert.equal(read(FOREIGN, 'f.md'), 'from launch\n');
  });

  it('reports a declared record missing from both folders once, and not at all when one has it', () => {
    writeAt(launchDir, FOREIGN, 'a.md', 'a\n');
    writeAt(worktreeDir, FOREIGN, 'b.md', 'b\n');
    const declaredPaths = [rel(FOREIGN, 'a.md'), rel(FOREIGN, 'b.md'), rel(FOREIGN, 'gone.md'), 'out/bad.md'];
    const res = harvestPlanRecords({ worktreeDir, launchDir, projectRoot, epicId: EPIC, declaredPaths });
    assert.equal(res.copied.length, 2);
    assert.equal(res.skipped.length, 2);
    assert.equal(res.skipped.filter((s) => s.reason === 'declared plan record not found in worktree').length, 1);
    assert.equal(res.skipped.filter((s) => s.path === 'out/bad.md').length, 1);
  });

  it('a launch folder equal to the worktree top copies each record once', () => {
    writeAt(worktreeDir, EPIC, 'plan.md', 'x\n');
    const res = harvestPlanRecords({ worktreeDir, launchDir: worktreeDir, projectRoot, epicId: EPIC });
    assert.deepEqual(res, { copied: [path.join(destDir(), 'plan.md')], skipped: [] });
  });

  it('never reads through a symlinked launch folder, nor one outside the worktree', () => {
    const outside = path.join(tmp, 'outside');
    writeAt(outside, EPIC, 'secret.md', 'no\n');
    fs.rmdirSync(launchDir);
    fs.symlinkSync(outside, launchDir);
    for (const dir of [launchDir, outside]) {
      const res = harvestPlanRecords({ worktreeDir, launchDir: dir, projectRoot, epicId: EPIC });
      assert.deepEqual(res.copied, []);
      assert.equal(res.skipped.length, 1);
    }
  });
});
