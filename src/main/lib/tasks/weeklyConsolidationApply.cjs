'use strict';

/**
 * weeklyConsolidationApply.cjs — applies the weekly review's edit list.
 *
 * The model that wrote the list read untrusted transcripts, so it gets no
 * write tool: this module decides what may be written and where. Rows that
 * need the owner are returned, never applied. Every write is backed up,
 * verified by the project's doc checks and undone in full when they fail.
 *
 * The checkout is shared with the human and other sessions: never stash,
 * `git checkout` or `reset --hard` here, and commit only our own paths.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execGit } = require('../git/gitExec.cjs');
const { resolveDefaultBranch, getCurrentBranch, withCheckoutLock } = require('../git/gitWorktree.cjs');
const { writeTextAtomic } = require('../util/atomicFs.cjs');
const { encodeCwd } = require('../util/encodeCwd.cjs');
const { OPS_ROOT_DIR } = require('../opsOwnership.cjs');

const BLOCK_BEGIN = '<<<EDITS';
const BLOCK_END = 'EDITS>>>';
const APPLY_KINDS = new Set(['verify', 'organize', 'housekeeping']);
const EDITABLE_OPS_FOLDERS = new Set(['architecture', 'manual']);
const PERMISSION_LINE = /allow|permission|approve|without asking|--dangerously|tools:/i;
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const ROW_ID = /^[\w.-]{1,60}$/;
const BACKUPS_KEPT = 8;
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}T/;
/** The commit runs the project's hooks, which may run its whole gate. */
const COMMIT_TIMEOUT_MS = 10 * 60_000;
/** Pseudo row id in `notApplied` for a record that was not written. */
const RECORD_ID = 'record';

const errText = (/** @type {any} */ e) => String(e?.stderrText || e?.message || e).trim();
const oneLine = (/** @type {any} */ v) => String(v).replace(/\s+/g, ' ').trim();

/** A row or path that may not be applied; the message is the reason. */
class Refusal extends Error {}

// ---------------------------------------------------------------- parsing

/**
 * @param {any} text the model's answer
 * @returns {{ rows: any[], error: string|null }} never throws
 */
function parseEdits(text) {
  const fail = (/** @type {string} */ error) => ({ rows: [], error });
  if (typeof text !== 'string') return fail('no text to read the edit list from');
  const start = text.indexOf(BLOCK_BEGIN);
  const end = text.lastIndexOf(BLOCK_END);
  if (start === -1 || end < start) return fail(`no ${BLOCK_BEGIN} … ${BLOCK_END} block`);
  const body = text.slice(start + BLOCK_BEGIN.length, end).trim()
    .replace(/^```(?:json)?\s*\n/, '').replace(/\n\s*```$/, '');
  let rows;
  try {
    rows = JSON.parse(body);
  } catch (e) {
    return fail(`the edit list is not valid JSON: ${errText(e)}`);
  }
  if (!Array.isArray(rows)) return fail('the edit list is not a JSON array');
  if (rows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
    return fail('the edit list holds an entry that is not an object');
  }
  return { rows, error: null };
}

/** Why this op list cannot be applied by shape alone, else null. */
function opsShapeError(/** @type {any} */ ops) {
  if (!Array.isArray(ops) || !ops.length) return 'the row has no edits';
  for (const op of ops) {
    if (!op || typeof op !== 'object' || typeof op.file !== 'string') return 'an edit names no file';
    if (!path.isAbsolute(op.file) || op.file.includes('\0')) return `not an absolute path: ${op.file}`;
    const isEdit = 'old' in op || 'new' in op;
    if (Number(isEdit) + Number('delete' in op) + Number('create' in op) !== 1) {
      return `an edit must be one of old/new, delete or create: ${op.file}`;
    }
    if (isEdit && (typeof op.old !== 'string' || !op.old || typeof op.new !== 'string')) {
      return `old and new must be text, and old not empty: ${op.file}`;
    }
    if ('delete' in op && op.delete !== true) return `delete must be true: ${op.file}`;
    if ('create' in op && typeof op.create !== 'string') return `create must be text: ${op.file}`;
  }
  return null;
}

// --------------------------------------------------------- owner or apply

const inside = (/** @type {string} */ root, /** @type {string} */ file) => {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** Lower-cased segments below cwd: macOS and Windows ignore case. */
const segments = (/** @type {string} */ cwd, /** @type {string} */ file) =>
  path.relative(cwd, file).toLowerCase().split(path.sep);

/** The text after one op. Null when `old` does not occur exactly once. */
function applyOp(/** @type {string} */ text, /** @type {any} */ op) {
  if (op.delete) return '';
  if ('create' in op) return op.create;
  const at = text.indexOf(op.old);
  if (at === -1 || text.indexOf(op.old, at + 1) !== -1) return null;
  return text.slice(0, at) + op.new + text.slice(at + op.old.length);
}

/** Lines present in only one of the two texts, counting repeats. */
function changedLines(/** @type {string} */ before, /** @type {string} */ after) {
  /** @type {Map<string, number>} */
  const count = new Map();
  for (const l of before.split(/\r?\n/)) count.set(l, (count.get(l) || 0) + 1);
  for (const l of after.split(/\r?\n/)) count.set(l, (count.get(l) || 0) - 1);
  return [...count].filter(([, n]) => n !== 0).map(([l]) => l);
}

const needsOwnerByKind = (/** @type {any} */ row) =>
  !APPLY_KINDS.has(row?.kind) || row.changesPermissions !== false;

/** True when wording about permissions is watched in this file (ac-3). */
function holdsPermissions(/** @type {string[]} */ segs) {
  const rel = segs.join('/');
  return ['agents.md', 'claude.md', 'skill.md'].includes(segs[segs.length - 1])
    || /^src\/seed\/(missions|agents)\//.test(rel)
    || /^plugins\/.+\/agents\//.test(rel);
}

/** True for a skill, mission, agent or command file: its frontmatter grants tools. */
const hasGrantingFrontmatter = (/** @type {string[]} */ segs) => segs[segs.length - 1] === 'skill.md'
  || segs.slice(0, -1).some((s) => ['skills', 'missions', 'agents', 'commands'].includes(s));

/**
 * 'owner' when a human must decide, else 'apply'. 'apply' is no permission to
 * write: applyWeeklyEdits still refuses bad paths and texts that do not match.
 * @param {any} row
 * @param {{ cwd: string, memoryDir: string, readFile: (file: string) => string }} o
 * @returns {'owner'|'apply'}
 */
function classifyRow(row, { cwd, memoryDir, readFile }) {
  if (needsOwnerByKind(row) || opsShapeError(row.ops)) return 'owner';
  /** @type {Map<string, { before: string, after: string }>} */
  const texts = new Map();
  for (const op of row.ops) {
    const file = path.normalize(op.file);
    const segs = segments(cwd, file);
    const isMemory = inside(memoryDir, file);
    if (!isMemory && segs[0] === '.claude' && !(segs[1] === 'skills' && file.endsWith('.md'))) return 'owner';
    let t = texts.get(file);
    if (!t) {
      let before = '';
      try {
        before = readFile(file);
      } catch (/** @type {any} */ e) {
        // A missing file holds nothing to protect; applying refuses it.
        if (e?.code !== 'ENOENT') return 'owner';
      }
      t = { before, after: before };
      texts.set(file, t);
    }
    // No unique match: applying refuses the row, so there is no change to judge.
    t.after = applyOp(t.after, op) ?? t.after;
    if (isMemory) continue;
    const frontmatter = (/** @type {string} */ s) => FRONTMATTER.exec(s)?.[0] ?? null;
    if (hasGrantingFrontmatter(segs) && frontmatter(t.before) !== frontmatter(t.after)) return 'owner';
    if (holdsPermissions(segs) && changedLines(t.before, t.after).some((l) => PERMISSION_LINE.test(l))) return 'owner';
  }
  return 'apply';
}

// ------------------------------------------------------------------- git

const git = (/** @type {string} */ cwd, /** @type {string[]} */ args, opts = {}) =>
  execGit(cwd, ['--literal-pathspecs', ...args], opts);

const gitOk = async (/** @type {string} */ cwd, /** @type {string[]} */ args) => {
  try { await git(cwd, args); return true; } catch { return false; }
};

/** check-ignore takes plain paths and rejects --literal-pathspecs; exit 1 = not ignored. */
async function isIgnored(/** @type {string} */ cwd, /** @type {string} */ file) {
  try {
    await execGit(cwd, ['check-ignore', '-q', '--', file]);
    return true;
  } catch (/** @type {any} */ e) {
    if (e?.code === 1) return false;
    throw e;
  }
}

/** Why repo files may not be edited in this checkout now, else null. */
async function checkoutBlock(/** @type {string} */ cwd) {
  let inTree = '';
  try { inTree = (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim(); } catch { /* not a checkout */ }
  if (inTree !== 'true') return 'the project is not a git checkout';
  for (const [name, what] of [
    ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'],
  ]) {
    const p = (await git(cwd, ['rev-parse', '--git-path', name])).trim();
    if (fs.existsSync(path.resolve(cwd, p))) return `the checkout is in the middle of a ${what}`;
  }
  const branch = await getCurrentBranch(cwd);
  if (!branch) return 'the checkout is on a detached HEAD';
  if (!await gitOk(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])) return 'the checkout has no commit yet';
  const def = await resolveDefaultBranch(cwd);
  if (branch === def) return null;
  // init.defaultBranch may name a branch this repo never had.
  const defExists = await gitOk(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${def}`]);
  if (!defExists && ['main', 'master'].includes(branch)) return null;
  return `the checkout is on branch ${branch}, not on the default branch ${def}`;
}

// -------------------------------------------------------------- planning

/**
 * The real path an op writes to. Throws a Refusal.
 * @param {string} file
 * @param {{ cwd: string, memoryDir: string }} roots real paths
 */
function resolveTarget(file, roots) {
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Refusal(`a link that leads nowhere: ${file}`);
    try {
      real = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      throw new Refusal(`its folder does not exist: ${file}`);
    }
  }
  if (!file.endsWith('.md') || !real.endsWith('.md')) throw new Refusal(`not a .md file: ${file}`);
  const isMemory = inside(roots.memoryDir, real);
  if (!isMemory && !inside(roots.cwd, real)) throw new Refusal(`outside the project and its memory folder: ${file}`);
  if (!isMemory) {
    const segs = segments(roots.cwd, real);
    if (segs[0] === OPS_ROOT_DIR && !EDITABLE_OPS_FOLDERS.has(segs[1])) {
      throw new Refusal(`under ${OPS_ROOT_DIR}/ only architecture/ and manual/ may be edited: ${file}`);
    }
  }
  return { real, isMemory };
}

/**
 * @typedef {{ file: string, isMemory: boolean, original: string|null, mode: number|undefined, text: string|null }} Entry
 * `text`/`original` null = the file is absent.
 */

/** @returns {Entry} */
function loadEntry(/** @type {string} */ file, /** @type {boolean} */ isMemory) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { file, isMemory, original: null, mode: undefined, text: null };
  if (!st.isFile()) throw new Refusal(`not a regular file: ${file}`);
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Refusal(`not UTF-8 text: ${file}`);
  return { file, isMemory, original: text, mode: st.mode & 0o777, text };
}

/** Refuses a repo file that is untracked or holds someone's uncommitted work. */
async function assertCleanTracked(/** @type {string} */ cwd, /** @type {string} */ file) {
  if (!await gitOk(cwd, ['ls-files', '--error-unmatch', '--', file])) throw new Refusal(`not tracked by git: ${file}`);
  if ((await git(cwd, ['status', '--porcelain', '--untracked-files=no', '--', file])).trim()) {
    throw new Refusal(`has uncommitted changes: ${file}`);
  }
}

/**
 * Work out every row in memory; nothing is written.
 * @param {{ rows: any[], cwd: string, memoryDir: string, roots: { cwd: string, memoryDir: string }, repoBlock: string|null }} o
 */
async function planRows({ rows, cwd, memoryDir, roots, repoBlock }) {
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  /** @type {{ applied: string[], needsOwner: string[], notApplied: Array<{ id: string, reason: string }> }} */
  const out = { applied: [], needsOwner: [], notApplied: [] };
  const seen = new Set();

  /** The text a row sees: earlier rows' edits, else the disk. */
  const readFile = (/** @type {string} */ file) => {
    let key = file;
    try { key = fs.realpathSync(file); } catch { /* absent, or created by an earlier row */ }
    const e = entries.get(key);
    return e ? e.text ?? '' : fs.readFileSync(file, 'utf8');
  };

  /** One row → its changed entries, or null when it needs the owner. */
  const planRow = async (/** @type {any} */ row) => {
    if (needsOwnerByKind(row)) return null;
    const shape = opsShapeError(row.ops);
    if (shape) throw new Refusal(shape);
    if (classifyRow(row, { cwd, memoryDir, readFile }) === 'owner') return null;
    const targets = row.ops.map((/** @type {any} */ op) => ({ op, ...resolveTarget(op.file, roots) }));
    // Again on the real paths, so a link cannot hide what it points to.
    const realRow = { ...row, ops: targets.map((/** @type {any} */ t) => ({ ...t.op, file: t.real })) };
    if (classifyRow(realRow, { ...roots, readFile }) === 'owner') return null;

    /** @type {Map<string, Entry>} */
    const mine = new Map();
    for (const { op, real, isMemory } of targets) {
      if (!isMemory) {
        if (op.delete || 'create' in op) throw new Refusal(`only memory files may be created or deleted: ${op.file}`);
        if (repoBlock) throw new Refusal(repoBlock);
      }
      let e = mine.get(real);
      if (!e) {
        const known = entries.get(real);
        if (!known && !isMemory) await assertCleanTracked(roots.cwd, real);
        e = { ...(known || loadEntry(real, isMemory)) };
        mine.set(real, e);
      }
      if ('create' in op) {
        if (e.text !== null) throw new Refusal(`already exists: ${op.file}`);
      } else if (e.text === null) throw new Refusal(`does not exist: ${op.file}`);
      const next = applyOp(e.text ?? '', op);
      if (next === null) throw new Refusal(`the old text does not occur exactly once in ${op.file}`);
      if (next === e.text && !op.delete) throw new Refusal(`the edit changes nothing in ${op.file}`);
      e.text = op.delete ? null : next;
    }
    return mine;
  };

  for (const [i, row] of rows.entries()) {
    const usable = ROW_ID.test(String(row?.id ?? '')) && row.id !== RECORD_ID;
    const id = usable ? String(row.id) : `row-${i + 1}`;
    try {
      if (!usable) throw new Refusal('the row has no usable id');
      if (seen.has(id)) throw new Refusal('another row has the same id');
      seen.add(id);
      const mine = await planRow(row);
      if (!mine) {
        out.needsOwner.push(id);
        continue;
      }
      for (const [file, e] of mine) entries.set(file, e);
      out.applied.push(id);
    } catch (e) {
      out.notApplied.push({ id, reason: oneLine(errText(e)) });
    }
  }
  return { ...out, entries: [...entries.values()].filter((e) => e.text !== e.original) };
}

// ------------------------------------------------------- backup and record

/** Copy memoryDir to <backupRoot>/<cwd key>/<date-time>/; null when there is no memory. */
async function backupMemory(/** @type {{ memoryDir: string, backupRoot: string, cwd: string, now: Date }} */ o) {
  if (!fs.existsSync(o.memoryDir)) return null;
  const base = path.join(o.backupRoot, encodeCwd(o.cwd));
  await fsp.mkdir(base, { recursive: true, mode: 0o700 });
  const dest = path.join(base, o.now.toISOString().replace(/[:.]/g, '-'));
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  // Copied under another name first, so a half copy never counts as a backup.
  const partial = path.join(base, `partial-${process.pid}-${path.basename(dest)}`);
  try {
    await fsp.mkdir(partial, { mode: 0o700 });
    await fsp.cp(o.memoryDir, partial, { recursive: true, verbatimSymlinks: true });
    await fsp.chmod(partial, 0o700);
    await fsp.rename(partial, dest);
  } catch (e) {
    await fsp.rm(partial, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  try {
    const names = (await fsp.readdir(base)).filter((n) => BACKUP_NAME.test(n)).sort();
    for (const n of names.slice(0, -BACKUPS_KEPT)) await fsp.rm(path.join(base, n), { recursive: true, force: true });
  } catch { /* an extra old backup is harmless */ }
  return dest;
}

/** A free record path for the date. Throws a Refusal when the folder leads elsewhere. */
function recordPath(/** @type {string} */ cwd, /** @type {string} */ date) {
  const dir = path.join(cwd, OPS_ROOT_DIR, 'reviews', 'docs');
  let known = dir;
  while (!fs.lstatSync(known, { throwIfNoEntry: false })) known = path.dirname(known);
  if (fs.realpathSync(known) !== known) throw new Refusal(`the record folder goes through a link: ${known}`);
  for (let n = 1; ; n += 1) {
    const file = path.join(dir, `${date}-md-network-weekly${n > 1 ? `-${n}` : ''}.md`);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return file;
  }
}

function renderRecord(/** @type {any} */ recordText, /** @type {any} */ plan) {
  const ids = (/** @type {string[]} */ list) => list.join(', ') || 'none';
  return [
    String(recordText ?? '').trimEnd(), '', '## Applied', '',
    `- Applied: ${ids(plan.applied)}`,
    `- Waiting for the owner: ${ids(plan.needsOwner)}`,
    `- Not applied:${plan.notApplied.length ? '' : ' none'}`,
    ...plan.notApplied.map((/** @type {any} */ n) => `  - ${n.id}: ${n.reason}`),
    '',
  ].join('\n').trimStart();
}

// ---------------------------------------------------------- write and undo

/** The file's text now, null when absent. */
async function readNow(/** @type {string} */ file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (/** @type {any} */ e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
}

async function putText(/** @type {string} */ file, /** @type {string|null} */ text, /** @type {number|undefined} */ mode) {
  if (text === null) await fsp.unlink(file);
  else await writeTextAtomic(file, text, { mode });
}

/** Restore what this run wrote. Files changed by someone else since are left alone. */
async function undoWrites(/** @type {Entry[]} */ written) {
  /** @type {string[]} */
  const foreign = [];
  /** @type {string[]} */
  const errors = [];
  for (const e of [...written].reverse()) {
    try {
      if (await readNow(e.file) !== e.text) foreign.push(e.file);
      else await putText(e.file, e.original, e.mode);
    } catch (err) {
      errors.push(`${e.file}: ${errText(err)}`);
    }
  }
  return { foreign, errors };
}

/** One commit of exactly `paths`. Returns its sha. */
async function commitPaths(/** @type {{ cwd: string, paths: string[], newPath: string|null, subject: string, body: string }} */ o) {
  const headNow = async () => (await git(o.cwd, ['rev-parse', 'HEAD'])).trim();
  const before = await headNow();
  if (o.newPath) await git(o.cwd, ['add', '--', o.newPath]);
  try {
    await git(o.cwd, ['commit', '-m', o.subject, '-m', o.body, '--only', '--', ...o.paths],
      { timeout: COMMIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    // A slow post-commit hook can time out after the commit landed.
    const landed = await headNow() !== before
      && (await git(o.cwd, ['log', '-1', '--format=%B'])).trim() === `${o.subject}\n\n${o.body}`;
    if (!landed) throw e;
  }
  return headNow();
}

// ------------------------------------------------------------------ entry

/**
 * @typedef {{ status: 'green'|'red'|'none', command: string|null, tail: string }} CheckResult
 * @typedef {{ status: 'applied'|'nothing'|'undone'|'failed', commit: string|null, backupDir: string|null,
 *   applied: string[], needsOwner: string[], notApplied: Array<{ id: string, reason: string }>,
 *   checks: { before: CheckResult|null, after: CheckResult|null }, failure: string|null }} ApplyResult
 */

/** @returns {Promise<CheckResult>} a throw or an unknown answer is red */
async function check(/** @type {(cwd: string) => Promise<any>} */ runChecks, /** @type {string} */ cwd) {
  try {
    const r = await runChecks(cwd);
    const status = ['green', 'none'].includes(r?.status) ? r.status : 'red';
    return { status, command: r?.command ?? null, tail: String(r?.tail ?? '') };
  } catch (e) {
    return { status: 'red', command: null, tail: errText(e) };
  }
}

/**
 * Apply the rows that need no human. Never throws. A record that could not be
 * written shows up in `notApplied` with the id 'record'.
 * @param {{ cwd: string, memoryDir: string, rows: any[], recordText: string, date: string,
 *   runChecks: (cwd: string) => Promise<any>, backupRoot: string, deps?: { now?: () => Date } }} opts
 *   `date` is YYYY-MM-DD.
 * @returns {Promise<ApplyResult>}
 */
async function applyWeeklyEdits(opts) {
  /** @type {ApplyResult} */
  const result = {
    status: 'failed', commit: null, backupDir: null, applied: [], needsOwner: [], notApplied: [],
    checks: { before: null, after: null }, failure: null,
  };
  try {
    return await run(opts, result);
  } catch (e) {
    return { ...result, status: 'failed', applied: [], failure: errText(e) };
  }
}

/** @returns {Promise<ApplyResult>} */
async function run(/** @type {any} */ opts, /** @type {ApplyResult} */ result) {
  const { cwd, memoryDir, rows, recordText, date, runChecks, backupRoot, deps = {} } = opts;
  for (const [name, dir] of Object.entries({ cwd, memoryDir, backupRoot })) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error(`${name} must be an absolute path`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD');
  if (!Array.isArray(rows)) throw new Error('rows must be an array');
  const now = deps.now || (() => new Date());
  const roots = {
    cwd: fs.realpathSync(cwd),
    memoryDir: fs.existsSync(memoryDir) ? fs.realpathSync(memoryDir) : path.resolve(memoryDir),
  };
  const planWith = (/** @type {string|null} */ repoBlock) => planRows({ rows, cwd, memoryDir, roots, repoBlock });
  const report = (/** @type {any} */ plan) => {
    result.applied = plan.applied;
    result.needsOwner = plan.needsOwner;
    result.notApplied = plan.notApplied;
  };

  let repoBlock = await checkoutBlock(roots.cwd);
  let plan = await planWith(repoBlock);
  report(plan);
  if (!plan.applied.length) return { ...result, status: 'nothing' };

  result.checks.before = await check(runChecks, cwd);
  const wasRed = result.checks.before.status === 'red';

  try {
    result.backupDir = await backupMemory({ memoryDir: roots.memoryDir, backupRoot, cwd, now: now() });
  } catch (e) {
    const failure = `memory backup failed: ${errText(e)}`;
    return {
      ...result, status: 'failed', applied: [], failure,
      notApplied: [...plan.notApplied, ...plan.applied.map((id) => ({ id, reason: oneLine(failure) }))],
    };
  }

  // Planned again: the checks can take minutes, and the files may have moved on.
  repoBlock = await checkoutBlock(roots.cwd)
    || (wasRed ? `the doc checks were already failing: ${result.checks.before.command || 'unknown command'}` : null);
  plan = await planWith(repoBlock);
  report(plan);
  if (!plan.applied.length) return { ...result, status: 'nothing' };

  let recordFile = null;
  try {
    if (repoBlock) throw new Refusal(repoBlock);
    recordFile = recordPath(roots.cwd, date);
  } catch (e) {
    plan.notApplied.push({ id: RECORD_ID, reason: oneLine(errText(e)) });
  }

  /** @type {Entry[]} */
  const written = [];
  let staged = false;
  const undo = async (/** @type {string} */ why) => {
    const { foreign, errors } = await undoWrites(written);
    if (staged && recordFile) {
      try { await git(roots.cwd, ['reset', '-q', '--', recordFile]); } catch (e) { errors.push(`unstage: ${errText(e)}`); }
    }
    const failure = [
      why,
      ...(foreign.length ? [`Changed by someone else since, left alone: ${foreign.join(', ')}`] : []),
      ...(errors.length ? [`Could not be restored: ${errors.join('; ')}`] : []),
    ].join('\n');
    return {
      ...result, status: /** @type {'failed'|'undone'} */ (errors.length ? 'failed' : 'undone'), commit: null, applied: [], failure,
      notApplied: [...plan.notApplied, ...plan.applied.map((id) => ({ id, reason: `undone: ${oneLine(why).slice(0, 200)}` }))],
    };
  };

  try {
    const writes = [...plan.entries.filter((e) => e.isMemory), ...plan.entries.filter((e) => !e.isMemory)];
    if (recordFile) {
      writes.push({ file: recordFile, isMemory: false, original: null, mode: undefined, text: renderRecord(recordText, plan) });
    }
    for (const e of writes) {
      if (await readNow(e.file) !== e.original) throw new Error(`${e.file} changed while the edits were being applied`);
      await putText(e.file, e.text, e.mode);
      written.push(e);
    }

    const after = await check(runChecks, cwd);
    result.checks.after = after;
    if (!wasRed && (after.status === 'red' || (result.checks.before.status === 'green' && after.status === 'none'))) {
      const what = after.status === 'red' ? 'failed' : 'could no longer be found';
      const command = after.command || result.checks.before.command || 'unknown command';
      return await undo(`the doc checks ${what} after the edits: ${command}\n${after.tail}`.trim());
    }

    const repoWrites = written.filter((e) => !e.isMemory);
    if (repoWrites.length) {
      const recordIgnored = recordFile !== null && await isIgnored(roots.cwd, recordFile);
      const paths = repoWrites.map((e) => e.file).filter((f) => !(recordIgnored && f === recordFile));
      if (paths.length) {
        result.commit = await withCheckoutLock(roots.cwd, async () => {
          const block = await checkoutBlock(roots.cwd);
          if (block) throw new Error(block);
          for (const e of repoWrites) {
            if (await readNow(e.file) !== e.text) throw new Error(`${e.file} changed before the commit`);
          }
          staged = recordFile !== null && !recordIgnored;
          return commitPaths({
            cwd: roots.cwd, paths, newPath: staged ? recordFile : null,
            subject: `docs(md-network): weekly review ${date}`, body: `Applied rows: ${plan.applied.join(', ')}`,
          }).catch((e) => { throw new Error(`git commit failed: ${errText(e)}`); });
        });
      }
    }
  } catch (e) {
    return undo(errText(e));
  }
  return { ...result, status: 'applied' };
}

module.exports = { parseEdits, classifyRow, applyWeeklyEdits };
