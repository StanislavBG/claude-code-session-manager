/**
 * scheduler/prdParser.cjs — PRD file parsing + dir-mtime cache.
 *
 * Extracted from scheduler.cjs to keep the main scheduler module focused on
 * its state machine + executor. No mutable scheduler state lives here; the
 * cache is module-private and keyed by absolute file path.
 *
 * Two-level cache for reconcile():
 *   - dirCache: per prds/ dir path → { mtimeMs, files } — invalidated when that
 *     dir's files are added/removed. Keyed by path because scheduler.cjs scans
 *     every Epic prds/ dir in parallel and dirs often share one mtime tick.
 *   - fileCache: per-PRD parse, valid while the file's own stat (dev, ino,
 *     ctime, mtime, size) is unchanged — survives across dir-cache
 *     invalidations so adding ONE new PRD doesn't re-parse the other 197.
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { splitFrontmatter, parseInlineList, parseFixes, parsePreflightValue, parseMission, isValidMissionParent, PRD_EFFORT_LEVELS } = require('../lib/prd/prdFrontmatter.cjs');
const { deriveEpicIdFromPrdPath } = require('../lib/prd/prdLocations.cjs');
const { pickStat, sameStat } = require('../lib/prd/prdListCache.cjs');
const { parseFilesSection } = require('../lib/prd/prdGateFiles.cjs');
const { reportDanglingAgentTypeOnce } = require('../lib/prd/prdAgentType.cjs');
const { VOICE_ID_RE } = require('../lib/demo-video-kit/voiceLibrary.cjs');
const { isCalendarDate } = require('../lib/scheduler/waitLimit.cjs');

/**
 * Expand a PRD `cwd` value to an absolute path.
 * - `~/...` or `~` alone → absolute under os.homedir()
 * - Already-absolute paths pass through unchanged.
 * - Bare relative paths → joined onto os.homedir().
 * null/empty returns null (caller falls back to defaultCwd).
 */
function expandCwd(cwd) {
  if (!cwd) return null;
  if (cwd === '~' || cwd.startsWith('~/')) return path.join(os.homedir(), cwd.slice(1));
  if (path.isAbsolute(cwd)) return cwd;
  return path.join(os.homedir(), cwd);
}

// Hard cap to keep one malformed PRD (e.g. a binary blob accidentally renamed
// .md) from wedging the main thread. PRDs are PRDs, not media files; 1 MB is
// already ~25k lines and well beyond any legitimate authored doc.
const PRD_READ_MAX_BYTES = 1024 * 1024;

const prdDirCache = new Map(); // prdsDir -> { mtimeMs, files } (files = sorted absolute paths)
const prdFileCache = new Map(); // path -> { stat, parsed }

/**
 * `artifactPaths: [a, b]` → ['a', 'b'] — the inline-list form only, same
 * shape prdFrontmatter.cjs's parsePrdFile (runVerify's artifact exemption,
 * executeJob's finish variant) recognizes. Empty / absent / malformed → null.
 */
function parseArtifactPaths(raw) {
  if (typeof raw !== 'string') return null;
  const list = parseInlineList(raw);
  return list && list.length > 0 ? list : null;
}

/**
 * Parse a PRD file from disk without any caching. Reads bytes once, decodes
 * frontmatter, and folds in the parallel-group number from the filename when
 * frontmatter doesn't specify one.
 */
async function parsePrdRaw(filePath) {
  const text = await fsp.readFile(filePath, 'utf8');
  const { fm, body } = splitFrontmatter(text);

  const base = path.basename(filePath, '.md');
  const groupFromName = (() => {
    const m = base.match(/^(\d+)-/);
    return m ? Number(m[1]) : null;
  })();
  const cwd = expandCwd(fm.cwd || null);

  // Read-time tolerance for the agentType FK (throw on write, report on
  // read — prdAgentType.cjs's header): a persona renamed/deleted after this
  // PRD was written must not stop the PRD from loading. Best-effort only —
  // never lets a logging failure affect parsing.
  if (fm.agentType && cwd) reportDanglingAgentTypeOnce(cwd, fm.agentType, { filePath });

  return {
    slug: base,
    path: filePath,
    title: fm.title || base,
    // Parent slug a fix plan heals; the scheduler stamps it (stampFixOfInFixPlan).
    fixOf: typeof fm.fixOf === 'string' && fm.fixOf.trim() ? fm.fixOf.trim() : null,
    cwd,
    estimateMinutes: fm.estimateMinutes ? Number(fm.estimateMinutes) || null : null,
    parallelGroup: (fm.parallelGroup ? Number(fm.parallelGroup) || null : null) ?? groupFromName ?? 99,
    // Optional traceability back to the PromptTicket.id (PRD 748) that was
    // classified 'develop' and spawned this PRD (PRD 749). Additive — absent
    // on every PRD authored before this field existed. When frontmatter
    // omits it, fall back to the owning Epic dir name (PRD 830) — a PRD's
    // file location already IS its Epic membership, so hand-authored PRDs
    // dropped straight into an Epic's prds/ dir still get real linkage
    // instead of null.
    sourcePromptId: fm.sourcePromptId || deriveEpicIdFromPrdPath(filePath) || null,
    // The Epic this PRD actually belongs to, derived purely from its location
    // (epic dir name == epic id, 1:1 by design — prdLocations.deriveEpicIdFromPrdPath).
    // Deliberately separate from sourcePromptId: that field is *intent* and
    // can be stale or hand-written wrong in frontmatter (real rows in
    // queue.json exist where sourcePromptId and sourceTabId disagree), while
    // this one is *fact* on disk. Every surface that shows "which Epic is this
    // from" reads this, so Scheduler and Epics can't drift apart.
    epicId: deriveEpicIdFromPrdPath(filePath),
    // Optional traceability back to the chat tab that queued this PRD (PRD
    // 761) — read back at job completion to route a status prompt via
    // enqueueExternalPrompt (PRD 753). Additive — absent on every PRD
    // authored before this field existed.
    sourceTabId: fm.sourceTabId || null,
    // Explicit cross-PRD ordering (PRD 832): `dependsOn: [<slug>, <slug>]`
    // or a comma-separated string. Replaces the retired shared-NN-means-
    // parallel convention — a job is eligible only once every listed slug's
    // queue row is completed (a slug with no row is treated as already
    // done/archived, matching retireCompletedSlugs semantics).
    dependsOn: parseDependsOn(fm.dependsOn),
    // Earlier PRDs this one repairs ({ prd, missKind, reason }[]); null when
    // absent/malformed/empty. reconcile() copies it onto the queue row.
    fixes: (() => { const l = typeof fm.fixes === 'string' ? parseFixes(fm.fixes) : null; return l && l.length ? l : null; })(),
    // Declared touch-list from the body's `# Files` section ([] when absent).
    files: parseFilesSection(body),
    // Provenance stamp (PRD-authoring lockdown): set only by prdCreate.cjs's
    // buildPrdBody (create) or the update-prd route's legacy-adopt patch
    // (migration/manual adopt). A PRD discovered on disk with no value here
    // was never written through the sanctioned API path — reconcile()
    // quarantines it instead of queuing it to run.
    createdVia: fm.createdVia || null,
    issuedAt: fm.issuedAt || null,
    // Explicit fix-plan provenance stamp (PRD 1131) — written only by
    // spawnInvestigation's own prompt template (see scheduler.cjs's
    // buildInvestigationPrompt). Only a literal `true` opts in, matching
    // quietMachine's parse semantics below; reconcile() is the sole reader
    // that turns this (plus createdVia's absence) into a fix-plan verdict —
    // see lib/scheduler/fixPlanSlug.cjs's classifyDiscoveredFixPlan.
    isFixPlan: fm.isFixPlan === 'true',
    // WHO executes this PRD (persona name) — distinct from `tag` (work
    // type). Absent on every PRD authored before this field existed; the
    // dependent follow-up PRD (scheduler-launch-as-persona) resolves this
    // into a launch decision, which this module does not do.
    agentType: fm.agentType || null,
    // Wave-authoring decision (scheduler wave-disposition PRD): 'append' or
    // 'new-head', set only when createPrd() actually had a disposition to
    // record — see prdCreate.cjs/prdDisposition.cjs. Absent on every PRD
    // authored before this field existed, and on any PRD that never needed
    // the decision (first-ever PRD in its Epic, or one with its own explicit
    // dependsOn).
    disposition: (fm.disposition === 'append' || fm.disposition === 'new-head') ? fm.disposition : null,
    // Durable wave identity (createPrd-stamped); malformed values read as absent.
    planId: (typeof fm.planId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(fm.planId)) ? fm.planId : null,
    // Macro press that minted this PRD (prdFrontmatter.cjs MACRO_ID_RE); malformed reads as absent.
    macroId: (typeof fm.macroId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fm.macroId.trim())) ? fm.macroId.trim() : null,
    // Artifact-only declaration (PRD 3114): copied onto queue rows so the
    // row-based artifact-only checks in scheduler.cjs see it. Exactly
    // 'artifact' else null; artifactPaths = non-empty strings, else null.
    deliverable: (typeof fm.deliverable === 'string' && fm.deliverable.trim() === 'artifact') ? 'artifact' : null,
    artifactPaths: parseArtifactPaths(fm.artifactPaths),
    effort: (typeof fm.effort === 'string' && PRD_EFFORT_LEVELS.includes(fm.effort.trim())) ? fm.effort.trim() : null,
    // In-process-only library voice (voiceLibrary.cjs VOICE_ID_RE); executeJob hands it to the job as SM_VOICE_ID.
    voiceId: (typeof fm.voiceId === 'string' && VOICE_ID_RE.test(fm.voiceId.trim())) ? fm.voiceId.trim() : null,
    // Optional precondition command (preflightCheck.cjs); reconcile copies it
    // onto the queue row so spawnJob can hold the job while it exits non-zero.
    preflight: typeof fm.preflight === 'string' ? parsePreflightValue(rawFrontmatterValue(text, 'preflight')) : null,
    // What the preflight waits for, and the last date it may wait (waitLimit.cjs).
    waitsFor: typeof fm.waitsFor === 'string' ? parsePreflightValue(rawFrontmatterValue(text, 'waitsFor')) : null,
    waitUntil: isCalendarDate(fm.waitUntil) ? fm.waitUntil : null,
    // A mission PRD's brief (one-line JSON object); null when absent or broken.
    mission: typeof fm.mission === 'string' ? parseMission(rawFrontmatterValue(text, 'mission')) : null,
    // Full slug of the mission PRD that split this one off (missionChildren.cjs).
    missionParent: isValidMissionParent(fm.missionParent) ? fm.missionParent : null,
    planReview: typeof fm.planReview === 'string' && fm.planReview.trim().toLowerCase() === 'required' ? 'required' : null,
    // Opt-in exclusive-lease flag (PRD 1107, quietMachineLease.cjs +
    // schedulerBatch.cjs's pickNextBatch). Only a literal `true` opts in —
    // matches prdFrontmatter.cjs's applyKey semantics for this field.
    quietMachine: fm.quietMachine === 'true',
    // Explicit opt-out of the wall-clock budget kill (scheduler.cjs's budget
    // watchdog) — only a literal `true` opts out, matching quietMachine's
    // parse semantics above. quietMachine jobs are NOT exempt; this is the
    // only way to get no wall-clock kill ceiling.
    budgetExempt: fm.budgetExempt === 'true',
    body: body.trim(),
  };
}

/**
 * The unstripped value of one frontmatter key. splitFrontmatter strips a
 * value's outer quotes, which breaks a JSON-string `preflight` with escaped
 * inner quotes; parsePreflightValue needs the raw form.
 */
function rawFrontmatterValue(text, key) {
  const end = text.indexOf('\n---', 4);
  const block = end === -1 ? '' : text.slice(4, end);
  const m = block.match(new RegExp(`^${key}\\s*:\\s*(.*?)\\s*$`, 'm'));
  return m ? m[1] : '';
}

/** `[a, b]` / `a, b` / `a` → ['a','b']; anything else → []. */
function parseDependsOn(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  return inner
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter((s) => /^[A-Za-z0-9][\w.-]*$/.test(s));
}

/**
 * List `.md` PRD files under the given dir. Caches the result per dir path,
 * validated by that dir's mtime, so repeated reconcile() calls don't re-read
 * every dir.
 * Pass `prdsDir` so the scheduler can keep ownership of its PRDS_DIR path
 * without this module needing to know it.
 */
async function listPrdFiles(prdsDir) {
  let dirMtime;
  try {
    dirMtime = (await fsp.stat(prdsDir)).mtimeMs;
  } catch {
    dirMtime = -1;
  }
  const hit = prdDirCache.get(prdsDir);
  if (hit && hit.mtimeMs === dirMtime) return hit.files;
  let entries;
  try {
    entries = await fsp.readdir(prdsDir);
  } catch (e) {
    // Only a missing dir is an empty listing. Any other failure (EACCES, EIO,
    // ENOTDIR) is thrown so reconcile can skip orphan drops for that project
    // instead of mistaking an unreadable dir for an empty one (5841).
    if (e && e.code === 'ENOENT') entries = [];
    else throw e;
  }
  const files = entries
    .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
    .map((f) => path.join(prdsDir, f))
    .sort();
  // Drop this dir's file-cache entries whose path is no longer on disk so the
  // map doesn't accumulate ghosts after archives/deletes. Other dirs' entries
  // are theirs to prune.
  if (prdFileCache.size > 0) {
    const live = new Set(files);
    const dirKey = path.dirname(path.join(prdsDir, 'x')); // normalized, no trailing sep
    for (const k of prdFileCache.keys()) {
      if (path.dirname(k) === dirKey && !live.has(k)) prdFileCache.delete(k);
    }
  }
  prdDirCache.set(prdsDir, { mtimeMs: dirMtime, files });
  return files;
}

/**
 * Parse a PRD with a stat-aware cache. Returns the cached object when the
 * file's stat is unchanged; ctime and size catch an edit that kept the mtime.
 * Throws if the file exceeds the size cap.
 */
async function parsePrd(filePath) {
  let st;
  try {
    st = await fsp.stat(filePath);
  } catch {
    // fall back to direct parse (will throw the original ENOENT to caller)
    return parsePrdRaw(filePath);
  }
  if (st.size > PRD_READ_MAX_BYTES) {
    // Evict any stale cached entry so callers see this as a parse miss.
    prdFileCache.delete(filePath);
    throw new Error(`PRD too large (${st.size}B > ${PRD_READ_MAX_BYTES}B): ${filePath}`);
  }
  const cached = prdFileCache.get(filePath);
  if (cached && sameStat(cached.stat, st)) {
    return cached.parsed;
  }
  // Evict BEFORE re-parsing so a parse exception leaves the cache empty
  // rather than holding a stale-good entry for the new stat.
  prdFileCache.delete(filePath);
  const parsed = await parsePrdRaw(filePath);
  prdFileCache.set(filePath, { stat: pickStat(st), parsed });
  return parsed;
}

/**
 * Drop every dir-cache and file-cache entry whose folder is not in `dirs`.
 * listPrdFiles prunes only within the folder it lists, so a folder the
 * scheduler stopped scanning altogether (a removed Epic's prds/) would keep
 * its entries for the life of the process. scheduler.cjs calls this once per
 * pass with the full candidate folder list.
 * @param {Iterable<string>} dirs
 */
function retainPrdDirs(dirs) {
  const norm = (d) => path.dirname(path.join(d, 'x')); // normalized, no trailing sep
  const live = new Set();
  for (const d of dirs) live.add(norm(d));
  for (const k of prdDirCache.keys()) {
    if (!live.has(norm(k))) prdDirCache.delete(k);
  }
  for (const k of prdFileCache.keys()) {
    if (!live.has(path.dirname(k))) prdFileCache.delete(k);
  }
}

/** Test-only: current cache keys. */
function _cacheKeys() {
  return { dirs: [...prdDirCache.keys()], files: [...prdFileCache.keys()] };
}

/** Test-only: drop both cache layers so successive runs see fresh disk state. */
function _resetCache() {
  prdDirCache.clear();
  prdFileCache.clear();
}

// ────────────────────────────────────────────── group allocation
//
// `NN` (the filename prefix, parsed above by groupFromName) is both the
// authoring counter AND the parallel-group key the scheduler groups by.
// Two authors computing "max NN in prds/" concurrently can allocate the
// same NN for unrelated PRDs, which silently merges two projects' work
// into one parallel group (incident 2026-07-14/2026-07-15, PRDs 05-11 vs
// 06-09, then 545 collided again). allocateParallelGroup() closes that
// race with an O(n) full-directory scan (not a caller-narrowed glob — see
// PRD_AUTHORING.md's `'^10[0-9]'` cautionary example) plus an O_EXCL
// reservation file, so two concurrent callers can never walk away with
// the same new NN.
//
// A reservation is a zero-byte `.reserved-<NN>` file created with the
// 'wx' (O_CREAT|O_EXCL) flag — the OS guarantees only one of two racing
// `open()` calls for the same path succeeds. Reservations are counted
// alongside real `NN-slug.md` files when computing the next max, so a
// crash between "reserve NN" and "author NN-slug.md" just permanently
// retires that one NN rather than wedging future allocations. This keeps
// the filesystem itself as the single source of truth (no separate
// `.next-nn`/registry file that could drift out of sync with prds/).
//
// Callers who want an EXISTING group (deliberate parallel siblings, e.g.
// three PRDs sharing 545) never call this — they just write the shared
// `NN-` prefix directly, same as today. This function only mints NEW
// group numbers.

const RESERVATION_RE = /^\.reserved-(\d+)$/;
const GROUP_PREFIX_RE = /^(\d+)-/;
const MAX_RESERVE_ATTEMPTS = 1000;

// Auto-archiving completed PRDs (see queueOps.cjs's autoArchiveCompleted)
// moves old `NN-*.md` files out of prdsDir into prds-archived/, which would
// let maxParallelGroupInUse's directory scan regress once the highest-NN
// files age out — a later allocation could then reissue an already-used NN
// and collide with an archived group. A high-water-mark sidecar closes that:
// once a scan or allocation has seen NN, the allocator never returns
// anything ≤ NN again, even if every file at or above NN is later archived.
// Sidecar (not queue.json) so this module stays self-contained and testable
// against a bare tmp dir, matching the `.reserved-NN` marker convention.
const MAX_GROUP_FILE = '.max-allocated-group';

async function readHighWaterMark(prdsDir) {
  try {
    const raw = await fsp.readFile(path.join(prdsDir, MAX_GROUP_FILE), 'utf8');
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function writeHighWaterMark(prdsDir, n) {
  // Re-read immediately before writing so two concurrent allocations that
  // both raced past the caller's earlier read can't have the smaller `n`
  // land last and regress the persisted mark below the larger one. Narrows
  // (does not fully eliminate) the race; the reservation markers remain the
  // authoritative concurrency guard, this file is a best-effort backstop
  // for after files are archived away.
  const current = await readHighWaterMark(prdsDir);
  if (n <= current) return;

  const dest = path.join(prdsDir, MAX_GROUP_FILE);
  // `n` itself is unique per concurrent caller (the reservation marker each
  // caller holds guarantees no two callers ever share a candidate), so it
  // doubles as a collision-free tmp-file suffix — process.pid + Date.now()
  // is NOT safe here since concurrent allocateParallelGroup calls in the
  // same process can land in the same millisecond.
  const tmp = `${dest}.tmp-${n}-${process.pid}`;
  await fsp.writeFile(tmp, String(n), 'utf8');
  await fsp.rename(tmp, dest);
}

/**
 * Highest `NN` currently in use under prdsDir, across real `NN-slug.md`
 * PRD files (any digit count, unpadded or not — matches groupFromName
 * above) AND in-flight `.reserved-NN` markers. Full directory scan, no
 * narrowed glob. Returns 0 if the directory is empty/missing.
 */
async function maxParallelGroupInUse(prdsDir) {
  let entries;
  try {
    entries = await fsp.readdir(prdsDir);
  } catch {
    return 0;
  }
  let max = 0;
  for (const name of entries) {
    if (name.startsWith('.')) {
      const rm = name.match(RESERVATION_RE);
      if (rm) max = Math.max(max, Number(rm[1]));
      continue;
    }
    if (!name.endsWith('.md')) continue;
    const m = name.match(GROUP_PREFIX_RE);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * Bound the `.reserved-NN` marker pile. Markers far below the highest
 * reserved NN protect nothing (the O_EXCL race only matters for candidates
 * near the floor, and `.max-allocated-group` already keeps the allocator
 * monotonic), so keep the newest `keep` numbers and delete older markers
 * whose mtime is also older than `minAgeMs`. Returns { removed, kept }.
 */
async function pruneStaleReservations(prdsDir, { keep = 100, minAgeMs = 3600000, now = Date.now() } = {}) {
  let entries;
  try {
    entries = await fsp.readdir(prdsDir);
  } catch {
    return { removed: 0, kept: 0 };
  }
  const markers = [];
  let max = 0;
  for (const name of entries) {
    const m = name.match(RESERVATION_RE);
    if (!m) continue;
    const nn = Number(m[1]);
    markers.push({ name, nn });
    max = Math.max(max, nn);
  }
  const cutoff = max - keep;
  let removed = 0;
  for (const { name, nn } of markers) {
    if (nn > cutoff) continue;
    try {
      const st = await fsp.stat(path.join(prdsDir, name));
      if (now - st.mtimeMs <= minAgeMs) continue;
      await fsp.unlink(path.join(prdsDir, name));
      removed += 1;
    } catch {
      // raced with another remover, or unreadable — leave it
    }
  }
  return { removed, kept: markers.length - removed };
}

/**
 * Atomically allocate a brand-new parallel-group number under prdsDir.
 * Returns the reserved NN. Reservation survives a crash mid-allocation
 * (the `.reserved-NN` marker just sits there forever, retiring that one
 * number) and never wedges future callers, since each attempt only needs
 * the marker for its OWN candidate to not already exist.
 */
async function allocateParallelGroup(prdsDir, { extraFloor = 0 } = {}) {
  await fsp.mkdir(prdsDir, { recursive: true });
  const scanMax = await maxParallelGroupInUse(prdsDir);
  const highWater = await readHighWaterMark(prdsDir);
  // extraFloor (PRD 832): the caller's max across OTHER dirs sharing the
  // project's number space (epic prds/ dirs, prds-archived) — numbers are
  // unique per project, never merely per directory.
  const floor = Math.max(scanMax, highWater, extraFloor);
  let candidate = floor + 1;
  for (let attempt = 0; attempt < MAX_RESERVE_ATTEMPTS; attempt += 1) {
    const markerPath = path.join(prdsDir, `.reserved-${candidate}`);
    let fh;
    try {
      fh = await fsp.open(markerPath, 'wx');
    } catch (e) {
      if (e && e.code === 'EEXIST') {
        candidate += 1;
        continue;
      }
      throw e;
    }
    await fh.close();
    // Persist the new floor before returning so a later archive of every
    // NN-*.md file (including this one) can never regress the allocator
    // below it.
    if (candidate > highWater) {
      await writeHighWaterMark(prdsDir, candidate);
    }
    try {
      let keep = 100;
      try {
        const k = require('../lib/opsRetentionSettings.cjs').read().reservedMarkersKeep;
        if (Number.isFinite(k) && k >= 0) keep = k;
      } catch { /* default */ }
      await pruneStaleReservations(prdsDir, { keep });
    } catch {
      // best-effort; never fail an allocation over housekeeping
    }
    return candidate;
  }
  throw new Error(`allocateParallelGroup: exhausted ${MAX_RESERVE_ATTEMPTS} reservation attempts starting at ${candidate}`);
}

module.exports = {
  parsePrdRaw,
  parsePrd,
  listPrdFiles,
  allocateParallelGroup,
  pruneStaleReservations,
  maxParallelGroupInUse,
  PRD_READ_MAX_BYTES,
  retainPrdDirs,
  _resetCache,
  _cacheKeys,
};
