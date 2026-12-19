// @ts-check
/**
 * tokenAttributionHandlers.cjs — `history:token-attribution` IPC. Reads the last
 * 7 days of Claude Code transcripts (main + subagents/), classifies each call's
 * run kind, dedupes by message.id and feeds lib/usage/tokenAttribution.cjs.
 *
 * Scale: ~10K folders / ~1.4 GB per week on the owner's machine. Per-file rows
 * are memoized by path + mtimeMs + size, so only the first call is slow.
 */

'use strict';

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { computeTokenAttribution } = require('./lib/usage/tokenAttribution.cjs');
const { mapWithConcurrency, taskSessionIdSet } = require('./historyAggregator.cjs');

const WEEK_MS = 7 * 24 * 3600 * 1000;
const CONCURRENCY = 4;

/**
 * @typedef {{ id: string, kind: string, sessionId: string, ts: string, model: string, input: number,
 *   cacheWrite: number, cacheWrite1h: number, cacheRead: number, output: number }} Row
 * @typedef {{ path: string, mtimeMs: number, size: number, sessionId: string, subagent: boolean, folder: string }} FileInfo
 */

/** @type {Map<string, { mtimeMs: number, size: number, rows: Row[] }>} */
const memo = new Map();
/** @type {Map<string, Promise<ReturnType<typeof computeTokenAttribution>>>} */
const inFlight = new Map();
let parseCount = 0;

/** @param {unknown} v */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Parse one transcript into rows (kind filled later). Resolves null if unreadable.
 * @param {string} file @param {string} sessionId
 * @returns {Promise<Row[] | null>}
 */
async function parseFile(file, sessionId) {
  parseCount += 1;
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  const handle = fh;
  return new Promise((resolve) => {
    /** @type {Row[]} */
    const rows = [];
    let failed = false;
    const stream = handle.createReadStream({ encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const fail = () => { failed = true; rl.close(); };
    stream.on('error', fail);
    rl.on('error', fail);
    rl.on('line', (line) => {
      if (!line.includes('"usage"')) return;
      let obj;
      try { obj = JSON.parse(line); } catch { return; }
      const msg = obj && obj.message;
      if (!obj || obj.type !== 'assistant' || !msg || !msg.usage || typeof msg.id !== 'string') return;
      if (msg.model === '<synthetic>') return;
      const u = msg.usage;
      rows.push({
        id: msg.id,
        kind: '',
        sessionId,
        ts: typeof obj.timestamp === 'string' ? obj.timestamp : '',
        model: typeof msg.model === 'string' ? msg.model : '',
        input: num(u.input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
        cacheWrite1h: num(u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        output: num(u.output_tokens),
      });
    });
    rl.on('close', () => { stream.destroy(); resolve(failed ? null : rows); });
  });
}

/** @param {string} p */
async function statFile(p) {
  try { const s = await fsp.stat(p); return s.isFile() ? s : null; } catch { return null; }
}

/**
 * Every *.jsonl in the folder and in <folder>/<session>/subagents/ modified at/after cutoff.
 * @param {string} folderPath @param {string} folder @param {number} cutoff
 * @returns {Promise<FileInfo[]>}
 */
async function listFolder(folderPath, folder, cutoff) {
  /** @type {FileInfo[]} */
  const out = [];
  /** @type {import('fs').Dirent[]} */
  let entries;
  try { entries = await fsp.readdir(folderPath, { withFileTypes: true }); } catch { return out; }
  /** @param {string} p @param {boolean} subagent */
  const add = async (p, subagent) => {
    const s = await statFile(p);
    if (!s || s.mtimeMs < cutoff) return;
    out.push({ path: p, mtimeMs: s.mtimeMs, size: s.size, sessionId: path.basename(p, '.jsonl'), subagent, folder });
  };
  for (const e of entries) {
    const p = path.join(folderPath, e.name);
    if (e.isFile() && e.name.endsWith('.jsonl')) { await add(p, false); continue; }
    if (!e.isDirectory()) continue;
    let subs;
    try { subs = await fsp.readdir(path.join(p, 'subagents'), { withFileTypes: true }); } catch { continue; }
    for (const s of subs) {
      if (s.isFile() && s.name.endsWith('.jsonl')) await add(path.join(p, 'subagents', s.name), true);
    }
  }
  return out;
}

/** @param {FileInfo} f @param {Set<string>} taskIds */
function kindOf(f, taskIds) {
  if (f.subagent) return 'subagent';
  if (taskIds.has(f.sessionId)) return 'task';
  if (f.folder.includes('job-worktrees')) return 'job';
  if (f.folder.includes('epic-worktrees')) return 'epic';
  return 'main';
}

/**
 * Memo-key prefix for a scanned dir: normalized, ending in exactly one separator.
 * @param {string} dir
 * @returns {string}
 */
function dirPrefix(dir) {
  return path.join(path.resolve(dir), path.sep);
}

/**
 * Delete memo entries under `prefix` whose path is not in `live`.
 * @param {string} prefix
 * @param {Set<string>} [live]
 * @returns {void}
 */
function evictUnder(prefix, live) {
  for (const k of memo.keys()) {
    if (k.startsWith(prefix) && !(live && live.has(k))) memo.delete(k);
  }
}

/**
 * Eviction is scoped to the scanned projectsDir, so scans of different dirs keep
 * each other's memo. Scanned dirs are assumed disjoint (nested dirs out of scope).
 * @param {{ projectsDir?: string, nowMs?: number, taskIds?: Set<string> }} [opts]
 */
async function scan({ projectsDir, nowMs, taskIds } = {}) {
  const dir = path.resolve(projectsDir || path.join(os.homedir(), '.claude', 'projects'));
  const prefix = dirPrefix(dir);
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const cutoff = now - WEEK_MS;
  let ids = taskIds;
  if (!ids) {
    try { ids = await taskSessionIdSet(); } catch { ids = new Set(); }
  }
  const tids = ids || new Set();

  let folders;
  try { folders = await fsp.readdir(dir, { withFileTypes: true }); } catch { folders = null; }
  if (!folders) { evictUnder(prefix); return computeTokenAttribution([]); }

  /** @type {import('fs').Dirent[]} */
  const dirs = folders.filter((e) => e.isDirectory());
  const lists = await mapWithConcurrency(dirs, CONCURRENCY,
    /** @param {import('fs').Dirent} e */ (e) => listFolder(path.join(dir, e.name), e.name, cutoff));
  /** @type {FileInfo[]} */
  const files = lists.flat();

  const live = new Set(files.map((f) => f.path));
  evictUnder(prefix, live);

  const perFile = await mapWithConcurrency(files, CONCURRENCY, /** @param {FileInfo} f */ async (f) => {
    const hit = memo.get(f.path);
    if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) return { f, rows: hit.rows };
    const rows = await parseFile(f.path, f.sessionId);
    if (!rows) { memo.delete(f.path); return { f, rows: [] }; }
    memo.set(f.path, { mtimeMs: f.mtimeMs, size: f.size, rows });
    return { f, rows };
  });

  /** @type {Map<string, Row>} */
  const byId = new Map();
  for (const { f, rows } of perFile) {
    const kind = kindOf(f, tids);
    for (const r of rows) {
      const t = Date.parse(r.ts);
      if (!Number.isFinite(t) || t < cutoff) continue;
      const prev = byId.get(r.id);
      if (!prev || r.output > prev.output) byId.set(r.id, { ...r, kind });
    }
  }
  return computeTokenAttribution([...byId.values()]);
}

/**
 * In-flight key: projects dir + cutoff day (taskIds deliberately excluded).
 * @param {{ projectsDir?: string, nowMs?: number }} [opts]
 * @returns {string}
 */
function inFlightKey(opts = {}) {
  const dir = opts.projectsDir || path.join(os.homedir(), '.claude', 'projects');
  const now = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  return `${dir}|${Math.floor((now - WEEK_MS) / 86400000)}`;
}

/**
 * Concurrent calls with the same projectsDir + cutoff day share one in-flight promise.
 * @param {{ projectsDir?: string, nowMs?: number, taskIds?: Set<string> }} [opts]
 */
function gatherTokenAttribution(opts) {
  const key = inFlightKey(opts);
  const hit = inFlight.get(key);
  if (hit) return hit;
  const p = scan(opts).finally(() => { if (inFlight.get(key) === p) inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}

function registerTokenAttributionHandlers() {
  const { ipcMain } = require('electron');
  ipcMain.handle('history:token-attribution', async () => {
    try {
      return { ok: true, result: await gatherTokenAttribution({ nowMs: Date.now() }) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

const __testing = {
  parseCount: () => parseCount,
  memoKeys: () => [...memo.keys()],
  reset: () => { memo.clear(); parseCount = 0; inFlight.clear(); },
};

module.exports = { gatherTokenAttribution, registerTokenAttributionHandlers, __testing };
