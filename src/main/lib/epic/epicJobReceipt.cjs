/**
 * epicJobReceipt.cjs — sums the scheduler run metadata (`<runId>/<slug>.meta.json`)
 * of one Epic's PRDs, every attempt included, into a cost/usage receipt.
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
// Same rule as terminalRunOutcome.cjs: a run dir older than this no longer gains meta files.
const IMMUTABLE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * t: run start in epoch ms (NaN when not a run dir name). slugs: meta files seen by the last
 * good listing. final: that listing began when the folder was already old, so it is kept for good.
 * settledAt: `clock` when the last listing settled, good or failed (0 = never).
 * @typedef {{ t: number, slugs: Set<string>, final: boolean, settledAt: number }} RunEntry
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
function setSlugs(/** @type {ReceiptIndex} */ index, runId, /** @type {RunEntry} */ entry, /** @type {Set<string>} */ slugs) {
  for (const slug of entry.slugs) {
    if (slugs.has(slug)) continue;
    const runs = index.bySlug.get(slug);
    runs?.delete(runId);
    if (runs?.size === 0) index.bySlug.delete(slug);
  }
  for (const slug of slugs) {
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
      index.runs.set(runId, { t: runIdToMs(runId), slugs: new Set(), final: false, settledAt: 0 });
    }
  }
  // A listing older than one already applied may lack newer folders: it must not prune them.
  if (startedAt < index.rootListedAt) return;
  index.rootListedAt = startedAt;
  const present = new Set(names);
  for (const [runId, entry] of index.runs) {
    if (present.has(runId)) continue;
    setSlugs(index, runId, entry, new Set());
    index.runs.delete(runId);
  }
}

/** Lists one run dir into the index, joining a listing already in flight. Never rejects. */
function listRun(/** @type {ReceiptIndex} */ index, root, runId, old) {
  const pending = index.inflight.get(runId);
  if (pending) return pending;
  const listing = (async () => {
    /** @type {Set<string>} */
    const slugs = new Set();
    let ok = false;
    try {
      for (const f of await fsp.readdir(path.join(root, runId))) {
        if (f.endsWith(META_SUFFIX)) slugs.add(f.slice(0, -META_SUFFIX.length));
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
        if (entry && entry.t >= since) hits.push({ runId, slug, t: entry.t });
      }
    }
    hits.sort((a, b) => a.t - b.t || (a.slug < b.slug ? -1 : 1));

    for (const { runId, slug, t } of hits) {
      const meta = await readJson(path.join(root, runId, slug + META_SUFFIX));
      if (!meta || typeof meta !== 'object' || meta.cwd !== cwd) continue;
      let row = per.get(slug);
      if (!row) {
        row = { slug, runs: 0, costUsd: 0, lastExitCode: null, lastFinishedAt: null, lastAt: -Infinity };
        per.set(slug, row);
      }
      out.runs += 1;
      row.runs += 1;
      if (typeof meta.totalCostUsd === 'number' && Number.isFinite(meta.totalCostUsd)) {
        out.costUsd += meta.totalCostUsd;
        out.costKnownRuns += 1;
        row.costUsd += meta.totalCostUsd;
      }
      out.outputTokens += num(meta.outputTokens);
      out.numTurns += num(meta.numTurns);
      out.durationMs += num(meta.durationMs);
      const finishedAt = typeof meta.finishedAt === 'number' ? meta.finishedAt : null;
      const at = finishedAt != null ? finishedAt : t;
      if (at >= row.lastAt) {
        row.lastAt = at;
        row.lastExitCode = typeof meta.exitCode === 'number' ? meta.exitCode : null;
        row.lastFinishedAt = finishedAt;
      }
    }

    out.byPrd = [...per.values()]
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
      .map(({ slug, runs, costUsd, lastExitCode, lastFinishedAt }) => ({ slug, runs, costUsd, lastExitCode, lastFinishedAt }));
  } catch { /* never reject — return what was gathered */ }
  return out;
}

module.exports = { gatherEpicJobReceipt, __resetReceiptIndexForTests };
