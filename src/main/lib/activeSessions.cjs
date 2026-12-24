'use strict';

// activeSessions.cjs — returns distinct on-disk project cwds with an active
// session within maxAgeMin minutes. Used by the feedback sweep (PRD 102) to
// narrow scanning to projects the user is actually working in.
//
// Detection is transcript-based only (scans ~/.claude/projects/*/*.jsonl
// mtimes). It has zero dependency on ~/.claude/knowledge-log/prompts.jsonl,
// which PRD 356-retire purges along with its capture hook.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { KIND_CONFIG: WORKTREE_KIND_CONFIG } = require('./git/gitWorktree.cjs');
const { OPS_ROOT_DIR } = require('./opsOwnership.cjs');
const cwdClassify = require('./cwdClassify.cjs');
const { worktreeMainRootOf } = cwdClassify;

const HOME = os.homedir();
const TMPDIR = os.tmpdir();
// Both spellings of the temp folder: on macOS os.tmpdir() is /var/… while
// transcripts record its realpath, /private/var/….
const TMPDIR_SPELLINGS = (() => {
  try { return [...new Set([TMPDIR, fs.realpathSync(TMPDIR)])]; } catch { return [TMPDIR]; }
})();

// The last-resort drop targets for addCwd's tmp guard.
//   - exactDropCwds: dropped only on an EXACT match — os.tmpdir() itself
//     (e.g. `/tmp`), in either spelling. NOT a prefix match: this codebase's own test suite
//     routinely stubs HOME to a tmp dir and nests a fake project cwd
//     underneath it, a legitimate, unrelated use of os.tmpdir() that a
//     blanket prefix match would wrongly drop.
//   - prefixDropRoots: dropped on an exact match OR any nested path — the two
//     managed worktree roots (both live under os.tmpdir() per gitWorktree
//     .cjs's KIND_CONFIG). Nothing but managed worktree checkouts is ever
//     created under these roots, so a prefix match here is safe. A resolvable
//     worktree (managed or user-made, anywhere on disk) is already handled by
//     worktreeMainRootOf above; this guard only catches what that resolution
//     could not — e.g. a bare, .git-less worktree-root directory.
const TMP_DROP_ROOTS = {
  exactDropCwds: TMPDIR_SPELLINGS,
  get prefixDropRoots() { return [WORKTREE_KIND_CONFIG.job.root, WORKTREE_KIND_CONFIG.epic.root]; },
};

// Test-harness project cwds live at <tmpdir>/sst-*/…. They are never real
// projects, and leaking them into the active list made the renderer's batched
// config:watch hit 618 "Path outside allowed boundaries" rejects. Only the
// `sst-` first segment is matched, so test-stubbed HOMEs that are not sst-*
// dirs (see the exactDropCwds note above) are still kept.
function isSstHarnessCwd(cwd) {
  return TMPDIR_SPELLINGS.some((tmp) => {
    const rel = path.relative(tmp, cwd);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return rel.split(path.sep)[0].startsWith('sst-');
  });
}

// Transcript reads only need the last line with a `cwd` field — a few dozen
// lines is always enough. 64 KB keeps peak RSS proportionate.
const TAIL_BYTES = 64 * 1024;
// A single transcript line (base64 render, big tool result) can exceed TAIL_BYTES
// and leave the tail with no complete `cwd` row. Only on that miss the tail
// grows (x16 per step) up to MAX_TAIL_BYTES, then up to MAX_FALLBACK_FILES
// newest transcripts are tried before the project is given up on.
const MAX_TAIL_BYTES = 1024 * 1024;
const MAX_FALLBACK_FILES = 5;
const TAIL_GROWTH = 16;

// Safety cap on distinct cwds to bound result set size. O(1) extra space.
const MAX_CWDS = 50;

// The disk scan (readdirSync of every dir under ~/.claude/projects — 2209
// dirs / 8.8 GB observed — plus a statSync per transcript, ~270 ms warm) is
// the expensive part. allProjectCwds() and activeProjectCwds() used to each
// pay their own full scan under separate (projectsDir, maxAgeMin, maxCwds)
// cache keys even though they read the same on-disk facts. Now the scan runs
// ONCE per projectsDir and is cached as a flat per-project record
// {rawCwd, newestMtimeMs}; every view (any maxAgeMin/maxCwds combination)
// filters/sorts that one record in memory instead of touching disk again.
//
// Invalidation: projectsDir's own mtime (bumps when a project DIRECTORY is
// added/removed — NOT when an existing transcript gains a line, which is
// fine: a project already in the list stays in the list) plus a short TTL
// as the backstop for everything else. Same mtime-keyed idiom as
// scheduler/prdParser.cjs's dirCache and queueHistory.cjs's historyCacheKey.
// TTL sits above the 60 s dispatch-loop interval (scheduler POLL_INTERVAL_MS) so
// one pass never re-scans cold. Cached arrays are frozen — shared, never mutated.
// Stale-while-revalidate: once a projectsDir has been scanned at least once,
// an expired cache entry is served to the (synchronous) caller as-is, and at
// most one background fs.promises rescan is kicked off to refresh it. Only
// the very first scan of a given projectsDir pays the synchronous cost —
// every expiry after that is a cache read plus a fire-and-forget refresh.
const CACHE_TTL_MS = 120_000;
// Bounds how many project dirs the async rescan reads concurrently.
const RESCAN_CONCURRENCY = 32;
const EMPTY_CWDS = Object.freeze([]);
// projectsDir -> { dirMtimeMs, cachedAt, records, dirs, refreshPromise }
// `dirs` is Map<projectDirName, {rawCwd, newestMtimeMs, newestFile, newestSize}> — the
// per-dir record cache that lets a changed projectsDir rescan only the added dirs.
const rawScanCache = new Map();

// rawCwd -> classifyCwd result. Never holds kind 'unknown' (an unresolvable
// .git may resolve later). Bounded; cleared when exceeded or on a full first scan.
const CLASSIFY_MEMO_MAX = 20000;
const classifyMemo = new Map();
function classifyMemoized(rawCwd) {
  const hit = classifyMemo.get(rawCwd);
  if (hit) return hit;
  const classified = cwdClassify.classifyCwd(rawCwd);
  if (classified.kind !== 'unknown') {
    if (classifyMemo.size >= CLASSIFY_MEMO_MAX) classifyMemo.clear();
    classifyMemo.set(rawCwd, classified);
  }
  return classified;
}

/**
 * Forces the next activeProjectCwds/allProjectCwds call to revalidate. Keeps the
 * per-dir Map and classify memo (a full rescan of thousands of dirs is the cost
 * this exists to avoid): entries are only marked stale so the next scan takes
 * the incremental path. `deep` also re-lists/re-stats every KNOWN dir, tail-reading
 * only those whose newest transcript changed.
 */
function bustProjectCwdCache({ deep = false } = {}) {
  for (const entry of rawScanCache.values()) {
    entry.dirMtimeMs = NaN;
    entry.cachedAt = 0;
    if (deep) entry.forceDeep = true;
  }
}

/** Test isolation: the old full clear (cache + classify memo). */
function __resetProjectCwdCacheForTests() {
  rawScanCache.clear();
  classifyMemo.clear();
}

// The ops-root folder name. A transcript's `cwd` can point INSIDE it whenever
// an agent `cd`s into an artifact directory (a PRD folder, prompt-sessions,
// scheduler/state) — Claude Code records the new absolute cwd on every
// subsequent row, and this scan reads the LAST such row. Left unnormalized,
// that subdirectory is handed to consumers as if it were a project, and
// queueStore.writeSplit materializes a whole second ops root beneath it:
// `<project>/session-manager-operations/scheduler/epics/<id>/prds/session-
// manager-operations/scheduler/state/queue.json`, holding `{"jobs": []}`.
// Observed live on 2026-08-30 in starry-night-ships: 14 such stubs, mtimes
// spanning 8 days, one per directory an agent had cd'd into.
//
// Truncating at the segment is strictly better than dropping the row: the
// ancestor IS the project the agent was working in, so the active-project
// signal survives instead of being silently lost.
const OPS_DIRNAME = OPS_ROOT_DIR;

/**
 * projectRootOf(cwd) → the project root for a cwd that may sit inside an ops
 * tree and/or a linked git worktree. Returns cwd unchanged when neither
 * applies, or when the worktree cannot be proven (kind `unknown` — callers that
 * WRITE must consult classifyCwd; this stays total so dispatch never breaks).
 * The classification itself (outermost ops truncation, then worktree
 * resolution) lives in cwdClassify.cjs.
 */
function projectRootOf(cwd) {
  return cwdClassify.classifyCwd(cwd).projectRoot ?? cwd;
}

/**
 * readTailLines(filePath, maxBytes) → string[]
 * Reads at most maxBytes from the END of filePath and splits into non-empty lines.
 * O(1) in file size (bounded read). Returns [] on any I/O error.
 */
function readTailLines(filePath, maxBytes) {
  let buf;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return [];
    const readSize = Math.min(maxBytes, stat.size);
    const fd = fs.openSync(filePath, 'r');
    try {
      buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  return buf.toString('utf8').split('\n').filter((l) => l.trim());
}

function fileSizeSync(fp) {
  try { return fs.statSync(fp).size; } catch { return 0; }
}

/** lastCwdInLines(lines) → the `cwd` of the last parseable row that has one, or null. */
function lastCwdInLines(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if (row && row.cwd) return row.cwd;
  }
  return null;
}

/** True when the cached entry's newest transcript is unchanged (name, mtime, size). */
function sameNewest(prev, newest) {
  return !!prev && prev.newestFile === newest.tf && prev.newestMtimeMs === newest.mtimeMs
    && prev.newestSize === newest.size;
}

/**
 * scanOneProjectDirSync(projDir, prev?) → {rawCwd, newestMtimeMs} | null
 * Newest *.jsonl's mtime plus its last parseable `cwd`, for one project dir.
 * With `prev` (a cached entry), the tail read is skipped entirely when the newest
 * transcript's name, mtime and size are unchanged.
 */
function scanOneProjectDirSync(projDir, prev) {
  let entries;
  try {
    entries = fs.readdirSync(projDir).filter((f) => f.endsWith('.jsonl'));
  } catch { return null; }

  const files = [];
  for (const tf of entries) {
    const fp = path.join(projDir, tf);
    try { const st = fs.statSync(fp); files.push({ fp, tf, mtimeMs: st.mtimeMs, size: st.size }); } catch { continue; }
  }
  if (!files.length) return { rawCwd: null, newestFile: null, newestMtimeMs: 0, newestSize: 0 };
  files.sort((x, y) => y.mtimeMs - x.mtimeMs);
  const newestMtimeMs = files[0].mtimeMs;
  const newestFile = files[0].tf;
  const newestSize = files[0].size;
  if (sameNewest(prev, files[0])) return { ...prev, newestMtimeMs };

  for (const { fp } of files.slice(0, MAX_FALLBACK_FILES)) {
    let size = TAIL_BYTES;
    for (;;) {
      const rawCwd = lastCwdInLines(readTailLines(fp, size));
      if (rawCwd) return { rawCwd, newestMtimeMs, newestFile, newestSize };
      if (size >= MAX_TAIL_BYTES || size >= fileSizeSync(fp)) break;
      size = Math.min(size * TAIL_GROWTH, MAX_TAIL_BYTES);
    }
  }
  // No cwd found: cache the negative result under the same newest-file fingerprint.
  return { rawCwd: null, newestMtimeMs, newestFile, newestSize };
}

/**
 * scanProjectsDir(projectsDir) → {rawCwd, newestMtimeMs}[] | null
 *
 * The first scan of a given projectsDir is synchronous (readdirSync of
 * projectsDir, then per project dir as above) and its result is cached.
 * A fresh cache entry (same dirMtimeMs, within TTL) is returned as-is.
 * Once the dir's own mtime changes (a project dir was added/removed), the
 * next call rescans synchronously and returns the new result — a stale
 * record would otherwise hide a just-registered project from this caller.
 * Only when dirMtimeMs is unchanged and the TTL has expired is the stale
 * record returned as-is, with startAsyncRefresh kicking off at most one
 * background fs.promises rescan to refresh it for the next caller. Returns
 * null when projectsDir is missing/unreadable and no record has ever been
 * cached for it.
 */
function scanProjectsDir(projectsDir) {
  let dirMtimeMs;
  try {
    dirMtimeMs = fs.statSync(projectsDir).mtimeMs;
  } catch {
    // Missing/unreadable dir: any prior cache entry must not survive to be
    // handed back once the dir later appears — drop it rather than caching
    // this empty result.
    rawScanCache.delete(projectsDir);
    return null;
  }
  const cached = rawScanCache.get(projectsDir);
  const now0 = Date.now();
  if (cached && cached.dirMtimeMs === dirMtimeMs && now0 - cached.cachedAt < CACHE_TTL_MS) {
    return cached.records;
  }

  // Same mtime, TTL expired: a prior successful scan exists and the dir
  // itself hasn't changed, so serve it stale and refresh in the background
  // rather than blocking this synchronous caller.
  if (cached && cached.dirMtimeMs === dirMtimeMs) {
    startAsyncRefresh(projectsDir);
    return cached.records;
  }

  // Either the first-ever scan of this projectsDir, or the dir's mtime
  // changed (a project was added/removed) — must be synchronous, since a
  // stale record would hide the change from this caller.
  let slugs;
  try { slugs = fs.readdirSync(projectsDir); } catch { rawScanCache.delete(projectsDir); return null; }

  // Incremental: reuse every already-known dir's entry, scan only added names,
  // drop names that vanished.
  if (!cached) classifyMemo.clear();
  const prevDirs = cached ? cached.dirs : null;
  const deep = !!(cached && cached.forceDeep);
  const dirs = new Map();
  for (const slug of slugs) {
    const known = prevDirs && prevDirs.get(slug);
    if (known && !deep) { dirs.set(slug, known); continue; }
    const rec = scanOneProjectDirSync(path.join(projectsDir, slug), known || undefined);
    if (rec) dirs.set(slug, rec);
  }

  const records = Object.freeze([...dirs.values()].filter((d) => d.rawCwd));
  rawScanCache.set(projectsDir, { dirMtimeMs, cachedAt: now0, records, dirs, refreshPromise: null });
  return records;
}

/**
 * readTailLinesAsync(filePath, maxBytes) → Promise<string[]>
 * fs.promises counterpart of readTailLines, used only by the async rescan.
 */
async function readTailLinesAsync(filePath, maxBytes) {
  let buf;
  let fh;
  try {
    const stat = await fsp.stat(filePath);
    if (stat.size === 0) return [];
    const readSize = Math.min(maxBytes, stat.size);
    fh = await fsp.open(filePath, 'r');
    buf = Buffer.alloc(readSize);
    await fh.read(buf, 0, readSize, stat.size - readSize);
  } catch {
    return [];
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
  return buf.toString('utf8').split('\n').filter((l) => l.trim());
}

/**
 * scanOneProjectDirAsync(projDir, prev?) → Promise<{rawCwd, newestMtimeMs} | null>
 * fs.promises counterpart of scanOneProjectDirSync, used only by the async rescan.
 */
async function scanOneProjectDirAsync(projDir, prev) {
  let entries;
  try {
    entries = (await fsp.readdir(projDir)).filter((f) => f.endsWith('.jsonl'));
  } catch { return null; }

  const files = [];
  for (const tf of entries) {
    const fp = path.join(projDir, tf);
    try { const st = await fsp.stat(fp); files.push({ fp, tf, mtimeMs: st.mtimeMs, size: st.size }); } catch { continue; }
  }
  if (!files.length) return { rawCwd: null, newestFile: null, newestMtimeMs: 0, newestSize: 0 };
  files.sort((x, y) => y.mtimeMs - x.mtimeMs);
  const newestMtimeMs = files[0].mtimeMs;
  const newestFile = files[0].tf;
  const newestSize = files[0].size;
  if (sameNewest(prev, files[0])) return { ...prev, newestMtimeMs };

  for (const { fp } of files.slice(0, MAX_FALLBACK_FILES)) {
    let size = TAIL_BYTES;
    for (;;) {
      const rawCwd = lastCwdInLines(await readTailLinesAsync(fp, size));
      if (rawCwd) return { rawCwd, newestMtimeMs, newestFile, newestSize };
      let fileSize = 0;
      try { fileSize = (await fsp.stat(fp)).size; } catch { /* gone: stop growing */ }
      if (size >= MAX_TAIL_BYTES || size >= fileSize) break;
      size = Math.min(size * TAIL_GROWTH, MAX_TAIL_BYTES);
    }
  }
  // No cwd found: cache the negative result under the same newest-file fingerprint.
  return { rawCwd: null, newestMtimeMs, newestFile, newestSize };
}

/**
 * rescanProjectsDirAsync(projectsDir) → Promise<{dirMtimeMs, records}>
 * The background counterpart of the first-scan branch in scanProjectsDir:
 * same semantics, entirely fs.promises, with the per-project-dir reads
 * bounded to RESCAN_CONCURRENCY in flight at once. A top-level failure
 * (missing dir, unreadable) is left to throw/reject — startAsyncRefresh's
 * caller catches it, logs once, and keeps the old cached record.
 */
async function rescanProjectsDirAsync(projectsDir, prevDirs) {
  const dirMtimeMs = (await fsp.stat(projectsDir)).mtimeMs;
  const slugs = await fsp.readdir(projectsDir);

  const dirs = new Map();
  let nextIdx = 0;
  async function worker() {
    for (;;) {
      const i = nextIdx++;
      if (i >= slugs.length) return;
      const rec = await scanOneProjectDirAsync(
        path.join(projectsDir, slugs[i]), prevDirs && prevDirs.get(slugs[i]),
      );
      if (rec) dirs.set(slugs[i], rec);
    }
  }
  const workerCount = Math.min(RESCAN_CONCURRENCY, slugs.length);
  await Promise.all(Array.from({ length: workerCount }, worker));

  const records = Object.freeze([...dirs.values()].filter((d) => d.rawCwd));
  return { dirMtimeMs, records, dirs };
}

/**
 * startAsyncRefresh(projectsDir) → Promise<void>
 * Kicks off at most one in-flight background rescan per projectsDir — later
 * calls while one is in flight get back the same promise instead of starting
 * another. On success the cache entry is swapped atomically; on failure the
 * old record is kept and the error is logged once. Never throws/rejects
 * into a synchronous caller — scanProjectsDir never awaits this.
 */
function startAsyncRefresh(projectsDir) {
  const entry = rawScanCache.get(projectsDir);
  if (!entry) return Promise.resolve();
  if (entry.refreshPromise) return entry.refreshPromise;

  const promise = rescanProjectsDirAsync(projectsDir, entry.dirs)
    .then((result) => {
      const current = rawScanCache.get(projectsDir);
      if (!current) return; // busted mid-flight; nothing to swap into
      rawScanCache.set(projectsDir, {
        dirMtimeMs: result.dirMtimeMs, cachedAt: Date.now(), records: result.records, dirs: result.dirs, refreshPromise: null,
      });
    })
    .catch((err) => {
      console.error(`[activeSessions] async rescan of ${projectsDir} failed, keeping stale record: ${err.message}`);
      const current = rawScanCache.get(projectsDir);
      if (current) current.refreshPromise = null;
    });

  entry.refreshPromise = promise;
  return promise;
}

/**
 * __waitForPendingRefresh(projectsDir) → Promise<void>
 * Test-only hook: awaits the in-flight async rescan for projectsDir, if any.
 * Resolves immediately when no refresh is in flight.
 */
function __waitForPendingRefresh(projectsDir) {
  const entry = rawScanCache.get(projectsDir);
  return entry && entry.refreshPromise ? entry.refreshPromise : Promise.resolve();
}

/**
 * deriveCwds(records, maxAgeMin, maxCwds, tmpDropRoots) → string[]
 *
 * Filters/sorts a scanProjectsDir() record into the view activeProjectCwds/
 * allProjectCwds promise: age cutoff, ops-root/worktree normalization,
 * dedup, existence check, and the maxCwds cap — identical semantics to the
 * old per-call scan, now performed in memory against the shared record.
 */
function deriveCwds(records, maxAgeMin, maxCwds, tmpDropRoots) {
  // maxAgeMin === Infinity means "every project ever seen, no recency filter"
  // (allProjectCwds below). Date.now() - Infinity is -Infinity, which every
  // mtime clears — spelled out here because it reads like an accident.
  const cutoffMs = Date.now() - maxAgeMin * 60 * 1000;
  const seen = new Set();
  const result = [];
  // Read once per call: the TMP_DROP_ROOTS getters do mkdirSync work, so
  // reading them per record cost ~66% of each allProjectCwds() call.
  const prefixDropRoots = tmpDropRoots.prefixDropRoots;
  const exactDropCwds = tmpDropRoots.exactDropCwds;

  function addCwd(rawCwd) {
    if (!rawCwd || typeof rawCwd !== 'string') return;
    // Normalize an ops-internal cwd up to its project root BEFORE any of the
    // checks below — the stray-ops-root incident (see OPS_DIRNAME above) got
    // through precisely because such a path is absolute and does exist.
    const classified = classifyMemoized(rawCwd);
    // `unknown` (a .git file we cannot resolve) is non-registrable: registering
    // it would hand every consumer a project whose ops writes are refused.
    if (classified.kind === 'unknown') return;
    const cwd = classified.projectRoot;
    // Must be ABSOLUTE. A relative fragment would pass the statSync below
    // whenever it happens to resolve against THIS process's own cwd, and
    // every consumer (queueStore.projectStateDir, prdLocations) then joins
    // it into an ops-root path that lands somewhere arbitrary. Callers key
    // whole per-project state off these strings — a project is a cwd, and a
    // cwd is an absolute path.
    if (!cwd || !path.isAbsolute(cwd)) return;
    // Drop-guard of last resort: a cwd that is (or sits inside) a known
    // worktree-scratch root after projectRootOf's normalization is one
    // worktreeMainRootOf could not resolve to a main tree — never a real
    // project.
    if (exactDropCwds.includes(cwd)) return;
    const isUnderPrefixDropRoot = prefixDropRoots.some((root) => {
      if (cwd === root) return true;
      const rel = path.relative(root, cwd);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (isUnderPrefixDropRoot) return;
    if (isSstHarnessCwd(cwd)) return;
    if (seen.has(cwd) || result.length >= maxCwds) return;
    // Must exist AND be a directory — a transcript naming a since-deleted
    // path, or a file, is not a project.
    try { if (!fs.statSync(cwd).isDirectory()) return; } catch { return; }
    seen.add(cwd);
    result.push(cwd);
  }

  for (const { rawCwd, newestMtimeMs } of records) {
    if (result.length >= maxCwds) break;
    if (newestMtimeMs < cutoffMs) continue;
    addCwd(rawCwd);
  }

  return Object.freeze(result);
}

/**
 * activeProjectCwds(maxAgeMin = 90, opts?) → string[]
 *
 * Returns distinct, on-disk project cwds that have an open/active session
 * within the last maxAgeMin minutes.
 *
 * Sole detection path: scan ~/.claude/projects/*​/  for transcript *.jsonl
 *   files modified within maxAgeMin, read `cwd` from the last parseable line
 *   of the newest transcript per project dir.
 *   Complexity: O(P × L) over P project dirs, each bounded-tail read (64 KB) —
 *   paid once per TTL window (see scanProjectsDir), shared across views.
 *
 * opts (for testing):
 *   projectsDir   — override the default ~/.claude/projects path
 *   tmpDropRoots  — override the tmp guard's drop roots (default TMP_DROP_ROOTS)
 */
function activeProjectCwds(maxAgeMin = 90, {
  projectsDir = path.join(HOME, '.claude', 'projects'),
  maxCwds = MAX_CWDS,
  tmpDropRoots = TMP_DROP_ROOTS,
} = {}) {
  const records = scanProjectsDir(projectsDir);
  if (!records) return EMPTY_CWDS;
  return deriveCwds(records, maxAgeMin, maxCwds, tmpDropRoots);
}

/**
 * allProjectCwds(opts?) → string[]
 *
 * Every project cwd this machine has ever opened a Claude session in, with NO
 * recency filter — the same transcript scan, minus the cutoff.
 *
 * Recency is the right question for "which projects should I sweep for new
 * feedback". It is the WRONG question for "which projects own PRDs": a
 * project that has been quiet for 90 minutes still owns its queued work, and
 * treating its PRD dir as non-existent makes reconcile() read absence as
 * deletion. (2026-07-31: 142 PRDs across 6 quiet projects went unscannable.)
 *
 * The cap is raised well above activeProjectCwds' 50 because this list is
 * historical rather than "currently in flight".
 */
function allProjectCwds(opts = {}) {
  return activeProjectCwds(Infinity, { maxCwds: 500, ...opts });
}

module.exports = {
  activeProjectCwds,
  allProjectCwds,
  projectRootOf,
  worktreeMainRootOf,
  isSstHarnessCwd,
  bustProjectCwdCache,
  __resetProjectCwdCacheForTests,
  __waitForPendingRefresh,
};
