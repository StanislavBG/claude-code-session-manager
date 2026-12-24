'use strict';

/**
 * planRecordHarvest.cjs — copy the plan records a job wrote inside its git
 * worktree (`<ops>/plan-records/<epic-id>/*.md`, never committed) into the
 * main checkout's `plan-records/<epic-id>/`, writing as the namespace owner
 * ('scheduler'), so they survive worktree teardown without a commit.
 *
 * Never throws: every refusal is reported in `skipped` with a reason.
 */

const fs = require('node:fs');
const path = require('node:path');
const { OPS_ROOT_DIR, opsPath, checkOpsWrite, assertOpsWrite } = require('../opsOwnership.cjs');
const { writeTextAtomicSync, writeJsonAtomic } = require('../util/atomicFs.cjs');

const NAMESPACE = 'plan-records';
const WRITER = 'scheduler';
const MAX_BYTES = 1024 * 1024;
const NAME_RE = /^[A-Za-z0-9._-]+\.md$/;
const EPIC_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function errMsg(e) {
  return e && e.message ? e.message : String(e);
}

const DECLARED_PREFIX = `${OPS_ROOT_DIR}/${NAMESPACE}/`;
const CROSS_EPIC_EXISTS = 'exists in another Epic folder; not overwritten';
const SYMLINKED_PARENT = 'symlinked parent refused';
const MISSING_RECORD = 'declared plan record not found in worktree';
/** copyOne's missingReason while another source folder is still to be read: say nothing. */
const MISSING_ELSEWHERE = 'missing here; next source folder still to read';

/**
 * refusedParent(chain) → { path, reason } | null
 * lstat-checks each source parent in order (outermost first) without ever
 * following a link. A symlink anywhere in the chain is refused; a missing
 * entry ends the check (nothing below it exists to copy); any other lstat
 * error is refused too, so an unreadable parent never lets a pass through.
 * @param {string[]} chain @param {typeof fs} [fsImpl]
 * @returns {{ path: string, reason: string } | null}
 */
function refusedParent(chain, fsImpl = fs) {
  for (const p of chain) {
    let st;
    try {
      st = fsImpl.lstatSync(p);
    } catch (e) {
      if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
      return { path: p, reason: `cannot check parent: ${errMsg(e)}` };
    }
    if (st.isSymbolicLink()) return { path: p, reason: SYMLINKED_PARENT };
  }
  return null;
}

/**
 * destExists(dest) → true when anything (file, folder, symlink — never
 * followed) sits at `dest`. Any lstat error other than ENOENT counts as
 * existing, so an unreadable destination is never overwritten.
 * @param {string} dest @param {typeof fs} [fsImpl]
 */
function destExists(dest, fsImpl = fs) {
  try {
    fsImpl.lstatSync(dest);
    return true;
  } catch (e) {
    return !(e && /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT');
  }
}

/**
 * createExclusive(dest, text, fsImpl) → true when created, false when `dest`
 * already existed (EEXIST). Writes a temp file beside `dest`, then hard-links
 * it into place: link fails with EEXIST rather than overwriting, so create-only
 * is one atomic step with no check-then-write gap. The temp file is always
 * removed. Other errors throw.
 * @param {string} dest @param {string} text @param {any} [fsImpl]
 */
function createExclusive(dest, text, fsImpl = fs) {
  const link = fsImpl.linkSync || fs.linkSync;
  const unlink = fsImpl.unlinkSync || fs.unlinkSync;
  const mkdir = fsImpl.mkdirSync || fs.mkdirSync;
  const write = fsImpl.writeFileSync || fs.writeFileSync;
  const dir = path.dirname(dest);
  mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(dest)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    write(tmp, text, { encoding: 'utf8', flag: 'wx' });
    try {
      link(tmp, dest);
    } catch (e) {
      if (e && /** @type {NodeJS.ErrnoException} */ (e).code === 'EEXIST') return false;
      throw e;
    }
    return true;
  } finally {
    try { unlink(tmp); } catch { /* already gone */ }
  }
}

/**
 * launchChain(wtRoot, launchDir) → { chain, reason? }: every folder from just
 * below `wtRoot` down to `launchDir`, outermost first. Empty when there is no
 * separate launch folder; `reason` is set when it is not inside the worktree.
 * @param {string} wtRoot @param {unknown} launchDir
 * @returns {{ chain: string[], reason?: string }}
 */
function launchChain(wtRoot, launchDir) {
  if (!launchDir) return { chain: [] };
  if (typeof launchDir !== 'string' || !path.isAbsolute(launchDir)) return { chain: [], reason: 'launch folder must be an absolute path' };
  const rel = path.relative(wtRoot, path.resolve(launchDir));
  if (!rel) return { chain: [] };
  const segs = rel.split(path.sep);
  if (path.isAbsolute(rel) || segs[0] === '..') return { chain: [], reason: 'launch folder is outside the worktree' };
  return { chain: segs.map((_, i) => path.join(wtRoot, ...segs.slice(0, i + 1))) };
}

/**
 * parseDeclaredPath(p) → { folder, name } | { reason }
 * A declared record must be exactly
 * `session-manager-operations/plan-records/<epic-folder>/<name>.md` (posix,
 * repo-relative), with no `..` segment and no NUL byte.
 */
function parseDeclaredPath(p) {
  if (typeof p !== 'string' || !p) return { reason: 'declared path is not a string' };
  if (p.includes('\0')) return { reason: 'declared path contains a NUL byte' };
  const posix = p.replace(/\\/g, '/');
  if (posix.split('/').includes('..')) return { reason: 'declared path contains ..' };
  if (path.posix.isAbsolute(posix)) return { reason: 'declared path is absolute' };
  const norm = path.posix.normalize(posix);
  if (!norm.startsWith(DECLARED_PREFIX)) return { reason: 'declared path is not under plan-records/' };
  const parts = norm.slice(DECLARED_PREFIX.length).split('/');
  if (parts.length !== 2) return { reason: 'declared path must be plan-records/<epic-folder>/<name>.md' };
  const [folder, name] = parts;
  if (!EPIC_ID_RE.test(folder)) return { reason: 'declared epic folder not allowed' };
  if (!NAME_RE.test(name)) return { reason: 'name not allowed' };
  return { folder, name };
}

/**
 * harvestPlanRecords({ worktreeDir, launchDir, projectRoot, epicId, declaredPaths, fsImpl })
 *   → { copied: string[], skipped: { path, reason }[] }
 * Copies every record in the job's own `plan-records/<epicId>/` folder, plus
 * each well-formed `declaredPaths` entry (the PRD's frontmatter
 * artifactPaths), whose folder may be a different Epic's — create-only there:
 * an existing destination in another Epic's folder is never overwritten.
 * `launchDir` (optional) is the folder inside `worktreeDir` the job ran in, for
 * a project in a subfolder of its repo: it is harvested first and wins when
 * both folders hold the same record; the worktree top is still harvested.
 * `copied` holds destination absolute paths.
 */
function harvestPlanRecords({ worktreeDir, launchDir, projectRoot, epicId, declaredPaths = [], fsImpl = fs } = {}) {
  /** @type {string[]} */
  const copied = [];
  /** @type {{ path: string, reason: string }[]} */
  const skipped = [];
  /** @type {Set<string>} source paths already handled */
  const seen = new Set();
  /** @type {Set<string>} `<folder>/<name>` records found in an earlier source folder */
  const taken = new Set();

  /**
   * Copy one record `src` to `plan-records/<folder>/<name>` in the main
   * checkout with every safety check. Returns false when `missingReason` is
   * set and the source does not exist (reported with that reason).
   * @param {string} src @param {string} folder @param {string} name
   * @param {string} [missingReason]
   * @param {boolean} [createOnly] another Epic's folder: never overwrite an
   *   existing destination (checked with lstat, so a symlink counts as existing)
   */
  function copyOne(src, folder, name, missingReason, createOnly = false) {
    seen.add(src);
    const key = `${folder}/${name}`;
    if (taken.has(key)) return;
    try {
      if (!NAME_RE.test(name)) { skipped.push({ path: src, reason: 'name not allowed' }); return; }
      let st;
      try {
        st = fsImpl.lstatSync(src);
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          if (missingReason === MISSING_ELSEWHERE) return;
          if (missingReason) { skipped.push({ path: src, reason: missingReason }); return; }
        }
        throw e;
      }
      taken.add(key);
      if (st.isSymbolicLink()) { skipped.push({ path: src, reason: 'symlink' }); return; }
      if (st.isDirectory()) { skipped.push({ path: src, reason: 'directory' }); return; }
      if (!st.isFile()) { skipped.push({ path: src, reason: 'not a regular file' }); return; }
      if (st.size > MAX_BYTES) { skipped.push({ path: src, reason: `oversize (${st.size} > ${MAX_BYTES} bytes)` }); return; }

      const destDir = path.resolve(opsPath(projectRoot, NAMESPACE, folder));
      const dest = path.resolve(opsPath(projectRoot, NAMESPACE, folder, name));
      if (path.dirname(dest) !== destDir) { skipped.push({ path: src, reason: 'destination escapes plan-records folder' }); return; }
      if (dest === src) return;
      const verdict = checkOpsWrite(dest, WRITER);
      if (!verdict.ok) { skipped.push({ path: src, reason: `write refused: ${verdict.error}` }); return; }
      assertOpsWrite(dest, WRITER);

      const text = fsImpl.readFileSync(src, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) { skipped.push({ path: src, reason: 'oversize after read' }); return; }
      if (createOnly) {
        if (!createExclusive(dest, text, fsImpl)) { skipped.push({ path: src, reason: CROSS_EPIC_EXISTS }); return; }
        copied.push(dest);
        return;
      }
      writeTextAtomicSync(dest, text);
      copied.push(dest);
    } catch (e) {
      skipped.push({ path: src, reason: `copy failed: ${errMsg(e)}` });
    }
  }

  /**
   * Both passes over one source folder.
   * @param {string} root @param {string[]} parents folders between the worktree
   *   top and `root` (inclusive), checked for symlinks like the ops folders
   * @param {boolean} isLast the last source folder: only it reports a missing
   *   or malformed declared path, so two folders never report it twice
   */
  function harvestFrom(root, parents, isLast) {
    const ownFolderSafe = typeof epicId === 'string' && EPIC_ID_RE.test(epicId);
    const opsSrc = path.join(root, OPS_ROOT_DIR);
    const recordsSrc = path.join(opsSrc, NAMESPACE);

    // Pass 1: everything in the job's own plan-records/<epicId>/ folder.
    folderPass: {
      if (!ownFolderSafe) break folderPass;
      const srcDir = path.join(recordsSrc, epicId);
      let destDir;
      try {
        destDir = path.resolve(opsPath(projectRoot, NAMESPACE, epicId));
      } catch (e) {
        skipped.push({ path: srcDir, reason: `destination refused: ${errMsg(e)}` });
        break folderPass;
      }
      if (destDir === srcDir) break folderPass;
      // Never read through a symlinked session-manager-operations/,
      // plan-records/ or epic folder: it could point outside the worktree.
      const refused = refusedParent([...parents, opsSrc, recordsSrc, srcDir], fsImpl);
      if (refused) { skipped.push(refused); break folderPass; }
      let srcStat;
      try {
        srcStat = fsImpl.lstatSync(srcDir);
      } catch {
        break folderPass; // no records written by this job in its own folder
      }
      if (!srcStat.isDirectory()) {
        skipped.push({ path: srcDir, reason: 'source is not a directory' });
        break folderPass;
      }
      let names;
      try {
        names = fsImpl.readdirSync(srcDir).map(String).sort();
      } catch (e) {
        skipped.push({ path: srcDir, reason: `cannot list source: ${errMsg(e)}` });
        break folderPass;
      }
      for (const name of names) copyOne(path.join(srcDir, name), epicId, name);
    }

    // Pass 2: records the PRD declared in frontmatter artifactPaths.
    const declared = Array.isArray(declaredPaths) ? declaredPaths : [];
    // The shared parents are checked once; a symlink there refuses the pass.
    const sharedRefused = declared.length ? refusedParent([...parents, opsSrc, recordsSrc], fsImpl) : null;
    if (sharedRefused) skipped.push(sharedRefused);
    for (const p of sharedRefused ? [] : declared) {
      const parsed = parseDeclaredPath(p);
      if (!('folder' in parsed)) { if (isLast) skipped.push({ path: String(p), reason: parsed.reason }); continue; }
      const src = path.join(recordsSrc, parsed.folder, parsed.name);
      if (seen.has(src)) continue;
      // Pass 1 refuses a symlinked/non-directory own folder; hold every
      // declared folder to the same rule so a declaration cannot bypass it.
      const folderDir = path.dirname(src);
      const folderRefused = refusedParent([folderDir], fsImpl);
      if (folderRefused) { seen.add(src); skipped.push(folderRefused); continue; }
      let folderStat = null;
      try { folderStat = fsImpl.lstatSync(folderDir); } catch { /* missing: copyOne reports */ }
      if (folderStat && (!folderStat.isDirectory())) {
        seen.add(src);
        skipped.push({ path: src, reason: 'declared epic folder is not a directory' });
        continue;
      }
      // Another Epic's folder is create-only: a job may add a record there
      // (a validator writing into the Epic it validates) but never overwrite one.
      copyOne(src, parsed.folder, parsed.name, isLast ? MISSING_RECORD : MISSING_ELSEWHERE, parsed.folder !== epicId);
    }
  }

  try {
    // An unsafe epicId only disqualifies pass 1 (the job's own folder); each
    // declared path is validated on its own in pass 2.
    const ownFolderSafe = typeof epicId === 'string' && EPIC_ID_RE.test(epicId);
    if (!ownFolderSafe) skipped.push({ path: String(epicId), reason: 'unsafe epicId' });
    if (typeof worktreeDir !== 'string' || !path.isAbsolute(worktreeDir)
      || typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
      skipped.push({ path: String(worktreeDir), reason: 'worktreeDir and projectRoot must be absolute paths' });
      return { copied, skipped };
    }
    if (path.resolve(worktreeDir) === path.resolve(projectRoot)) return { copied, skipped };
    const wtRoot = path.resolve(worktreeDir);
    const launch = launchChain(wtRoot, launchDir);
    if (launch.reason) skipped.push({ path: String(launchDir), reason: launch.reason });
    if (launch.chain.length) harvestFrom(launch.chain[launch.chain.length - 1], launch.chain, false);
    harvestFrom(wtRoot, [], true);
  } catch (e) {
    skipped.push({ path: String(worktreeDir), reason: `harvest failed: ${errMsg(e)}` });
  }
  return { copied, skipped };
}

/**
 * saveValidatorVerdicts({ cwd, epicId, validateSlug, record, write, appendEvent })
 *   → Promise<string> (the written path)
 * Writes `plan-records/<epicId>/<validateSlug>.verdicts.json` as the namespace
 * owner, then appends one `validator.verdict` { validateSlug, verdicts:
 * [{ prd, verdict }] } event to the Epic's event log. A write failure rejects
 * (the caller logs it); an event-log append failure is logged, never thrown.
 */
async function saveValidatorVerdicts({
  cwd, epicId, validateSlug, record, write = writeJsonAtomic, appendEvent = null,
} = {}) {
  const file = opsPath(cwd, NAMESPACE, epicId, `${validateSlug}.verdicts.json`);
  assertOpsWrite(file, WRITER);
  await write(file, record);
  try {
    const append = appendEvent || require('../epic/epicEventLog.cjs').appendEpicEvent;
    const rows = Array.isArray(record && record.verdicts) ? record.verdicts : [];
    await append(cwd, epicId, {
      kind: 'validator.verdict',
      validateSlug,
      verdicts: rows
        .filter((v) => v && typeof v === 'object')
        .map((v) => ({ prd: String(v.prd ?? ''), verdict: String(v.verdict ?? '') })),
    });
  } catch (e) {
    console.error('[planRecordHarvest] validator.verdict event append failed', epicId, validateSlug, errMsg(e));
  }
  return file;
}

module.exports = { harvestPlanRecords, saveValidatorVerdicts, parseDeclaredPath, MAX_BYTES, NAME_RE, EPIC_ID_RE };
