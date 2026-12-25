/**
 * epicJobReceipt.cjs — sums the scheduler run metadata (`<runId>/<slug>.meta.json`)
 * of one Epic's PRDs, every attempt included, into a cost/usage receipt. A mission loop's
 * earlier rounds (`<slug>.round-<n>….meta.json`, see rotateMissionRoundFiles) count too.
 *
 * Complexity: folder listings are cached per runs root and indexed by slug, so a repeat call
 * lists the runs root plus run dirs younger than 24 hours, then opens only wanted meta files
 * that exist (always read fresh). Never rejects: a missing runs dir, unreadable run dir or
 * malformed meta file is skipped.
 */

'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { runIdToMs } = require('../../loopEfficiencyHandlers.cjs');

const META_SUFFIX = '.meta.json';
// Names rotateMissionRoundFiles gives an earlier round. Slugs are kebab-case, so never hold the dot.
const ROUND_NAME = /^(.+)\.round-\d+(?:-lost-session)?(?:\.\d+)?$/;
// Same rule as terminalRunOutcome.cjs: a run dir older than this no longer gains meta files.
const IMMUTABLE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * t: run start in epoch ms (NaN when not a run dir name). slugs: slug -> its meta file names
 * without the suffix, plain and rounds, seen by the last good listing. final: that listing
 * began when the folder was already old, so it is kept for good.
 * settledAt: `clock` when the last listing settled, good or failed (0 = never).
 * @typedef {{ t: number, slugs: Map<string, string[]>, final: boolean, settledAt: number }} RunEntry
 * @typedef {{ runs: Map<string, RunEntry>, bySlug: Map<string, Set<string>>,
 *   inflight: Map<string, Promise<void>>, rootListedAt: number }} ReceiptIndex
 */

/** @type {Map<string, ReceiptIndex>} */
const indexes = new Map();
// Logical clock ordering call starts against listing completions across concurrent calls.
let clock = 0;

function __resetReceiptIndexForTests() {
  indexes.clear();
}

/** Replaces a run's slugs, touching only the index rows that changed. */
function setSlugs(/** @type {ReceiptIndex} */ index, runId, /** @type {RunEntry} */ entry, /** @type {Map<string, string[]>} */ slugs) {
  for (const slug of entry.slugs.keys()) {
    if (slugs.has(slug)) continue;
    const runs = index.bySlug.get(slug);
    runs?.delete(runId);
    if (runs?.size === 0) index.bySlug.delete(slug);
  }
  for (const slug of slugs.keys()) {
    if (entry.slugs.has(slug)) continue;
    let runs = index.bySlug.get(slug);
    if (!runs) index.bySlug.set(slug, runs = new Set());
    runs.add(runId);
  }
  entry.slugs = slugs;
}

/** Applies a successful runs-root listing: adds new names, drops vanished ones. */
function applyRootListing(/** @type {ReceiptIndex} */ index, /** @type {string[]} */ names, startedAt) {
  for (const runId of names) {
    if (!index.runs.has(runId)) {
      index.runs.set(runId, { t: runIdToMs(runId), slugs: new Map(), final: false, settledAt: 0 });
    }
  }
  // A listing older than one already applied may lack newer folders: it must not prune them.
  if (startedAt < index.rootListedAt) return;
  index.rootListedAt = startedAt;
  const present = new Set(names);
  for (const [runId, entry] of index.runs) {
    if (present.has(runId)) continue;
    setSlugs(index, runId, entry, new Map());
    index.runs.delete(runId);
  }
}

/** Lists one run dir into the index, joining a listing already in flight. Never rejects. */
function listRun(/** @type {ReceiptIndex} */ index, root, runId, old) {
  const pending = index.inflight.get(runId);
  if (pending) return pending;
  const listing = (async () => {
    /** @type {Map<string, string[]>} */
    const slugs = new Map();
    let ok = false;
    try {
      for (const f of await fsp.readdir(path.join(root, runId))) {
        if (!f.endsWith(META_SUFFIX)) continue;
        const name = f.slice(0, -META_SUFFIX.length);
        const slug = ROUND_NAME.exec(name)?.[1] ?? name;
        const names = slugs.get(slug);
        if (names) names.push(name); else slugs.set(slug, [name]);
      }
      ok = true;
    } catch { /* unreadable or gone — stays uncached, so a later call retries */ }
    index.inflight.delete(runId);
    const entry = index.runs.get(runId);
    if (!entry) return; // pruned meanwhile
    setSlugs(index, runId, entry, slugs);
    entry.final = ok && old;
    entry.settledAt = ++clock;
  })();
  index.inflight.set(runId, listing);
  return listing;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

async function readJson(p) {
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; }
}

/**
 * Identifies the run a meta describes, or null when it lacks the fields. Rounds of a mission
 * loop resume one session, so the times are part of it. showBestMissionRound copies the best
 * round's meta over the plain one, possibly into a later run folder: both give the same key.
 */
function runKey(slug, meta) {
  if (!meta.sessionId || !Number.isFinite(meta.startedAt) || !Number.isFinite(meta.finishedAt)) return null;
  return JSON.stringify([slug, meta.sessionId, meta.startedAt, meta.finishedAt]);
}

/**
 * `runs` counts run folders, not mission rounds; `costKnownRuns` those with a known cost.
 * @param {{ cwd: string, slugs: string[], sinceMs?: number, runsRoot?: string }} opts
 * @returns {Promise<{ runs: number, costUsd: number, costKnownRuns: number, outputTokens: number,
 *   numTurns: number, durationMs: number,
 *   byPrd: Array<{ slug: string, runs: number, costUsd: number, lastExitCode: number|null, lastFinishedAt: number|null }> }>}
 */
async function gatherEpicJobReceipt({ cwd, slugs, sinceMs, runsRoot } = /** @type {any} */ ({})) {
  const out = { runs: 0, costUsd: 0, costKnownRuns: 0, outputTokens: 0, numTurns: 0, durationMs: 0, byPrd: [] };
  try {
    const root = runsRoot || require('../scheduler/schedulerPaths.cjs').runsDir();
    const since = typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? sinceMs : -Infinity;
    // Slugs name files inside a run dir — reject anything that could escape it.
    const wanted = new Set((Array.isArray(slugs) ? slugs : [])
      .filter((s) => typeof s === 'string' && s && !s.includes('/') && !s.includes('\\') && s !== '.' && s !== '..'));
    /** @type {Map<string, { slug: string, runs: number, costUsd: number, lastExitCode: number|null, lastFinishedAt: number|null, lastAt: number }>} */
    const per = new Map();

    const startedAt = ++clock;
    let dirs;
    try { dirs = await fsp.readdir(root); } catch { return out; /* no runs dir */ }
    let index = indexes.get(root);
    if (!index) {
      index = { runs: new Map(), bySlug: new Map(), inflight: new Map(), rootListedAt: 0 };
      indexes.set(root, index);
    }
    applyRootListing(index, dirs, startedAt);

    const now = Date.now();
    for (const runId of dirs) {
      const entry = index.runs.get(runId);
      if (!entry || !Number.isFinite(entry.t) || entry.t < since) continue;
      // Also skip a listing that settled during this call: a concurrent call just did the work.
      if (entry.final || entry.settledAt > startedAt) continue;
      await listRun(index, root, runId, now - entry.t >= IMMUTABLE_AFTER_MS);
    }

    // Slug comes from the guarded wanted set; the index only says where its meta files exist.
    const hits = [];
    for (const slug of wanted) {
      for (const runId of index.bySlug.get(slug) || []) {
        const entry = index.runs.get(runId);
        if (entry && entry.t >= since) hits.push({ runId, slug, t: entry.t, names: entry.slugs.get(slug) || [] });
      }
    }
    hits.sort((a, b) => a.t - b.t || (a.slug < b.slug ? -1 : 1));

    /** @type {Set<string>} */
    const counted = new Set();
    for (const { runId, slug, t, names } of hits) {
      let found = false;
      let costKnown = false;
      for (const name of names) {
        const meta = await readJson(path.join(root, runId, name + META_SUFFIX));
        if (!meta || typeof meta !== 'object' || meta.cwd !== cwd) continue;
        found = true;
        let row = per.get(slug);
        if (!row) {
          row = { slug, runs: 0, costUsd: 0, lastExitCode: null, lastFinishedAt: null, lastAt: -Infinity };
          per.set(slug, row);
        }
        const hasCost = typeof meta.totalCostUsd === 'number' && Number.isFinite(meta.totalCostUsd);
        if (hasCost) costKnown = true;
        const key = runKey(slug, meta);
        if (!key || !counted.has(key)) {
          if (key) counted.add(key);
          if (hasCost) {
            out.costUsd += meta.totalCostUsd;
            row.costUsd += meta.totalCostUsd;
          }
          out.outputTokens += num(meta.outputTokens);
          out.numTurns += num(meta.numTurns);
          out.durationMs += num(meta.durationMs);
        }
        if (name !== slug) continue; // the plain meta alone tells how the run ended
        const finishedAt = typeof meta.finishedAt === 'number' ? meta.finishedAt : null;
        // A copy from an earlier folder finished before this folder began, yet it is this run's result.
        const at = finishedAt != null ? Math.max(finishedAt, t) : t;
        if (at >= row.lastAt) {
          row.lastAt = at;
          row.lastExitCode = typeof meta.exitCode === 'number' ? meta.exitCode : null;
          row.lastFinishedAt = finishedAt;
        }
      }
      if (!found) continue;
      out.runs += 1;
      per.get(slug).runs += 1;
      if (costKnown) out.costKnownRuns += 1;
    }

    out.byPrd = [...per.values()]
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      .map(({ slug, runs, costUsd, lastExitCode, lastFinishedAt }) => ({ slug, runs, costUsd, lastExitCode, lastFinishedAt }));
  } catch { /* never reject — return what was gathered */ }
  return out;
}

module.exports = { gatherEpicJobReceipt, __resetReceiptIndexForTests };
