/**
 * prdListCache.cjs — in-memory cache of the flat rows scheduler.cjs's
 * listPrdsInternal() builds, one per PRD file, valid while the file's stat
 * is unchanged.
 *
 * Why: every listing re-read and re-parsed every PRD file; 5773 files took
 * 6 s (over 60 s in the busy app) on 2026-12-24, against 0.34 s to stat them.
 *
 * No entry cap: listings scan in a fixed order, so a capped LRU one file too
 * small evicts every row just before it is needed. The caller drops rows whose
 * file is gone instead, with keepOnly and keepDirs.
 *
 * Callers pass entries already run through flattenPrdEntry, so no cached
 * string keeps a PRD body alive. Pure — no fs.
 */
'use strict';

const path = require('node:path');

// ctimeMs catches an edit that restored mtime; dev + ino catch a replaced file.
const STAT_KEYS = ['dev', 'ino', 'ctimeMs', 'mtimeMs', 'size'];

/** The fields of an fs.Stats that tell whether a file changed. */
function pickStat({ dev, ino, ctimeMs, mtimeMs, size }) {
  return { dev, ino, ctimeMs, mtimeMs, size };
}

/** True when both stats describe the same, unchanged file. */
function sameStat(a, b) {
  return STAT_KEYS.every((k) => a[k] === b[k]);
}

/** Copy of a flat entry that shares no array with it. */
function copyEntry(entry) {
  const out = { ...entry };
  for (const k of Object.keys(out)) {
    if (Array.isArray(out[k])) out[k] = out[k].slice();
  }
  return out;
}

/** File paths and directories are absolute. */
function createPrdListCache() {
  const dirs = new Map(); // directory -> Map(file name -> { stat, entry })
  return {
    /** A fresh copy of the cached entry, or undefined when absent or the file changed. */
    get(filePath, stat) {
      const hit = dirs.get(path.dirname(filePath))?.get(path.basename(filePath));
      return hit && sameStat(hit.stat, stat) ? copyEntry(hit.entry) : undefined;
    },
    /** `stat` must be taken BEFORE the file was read, so an edit in between is a miss next time. */
    set(filePath, stat, entry) {
      const dir = path.dirname(filePath);
      let rows = dirs.get(dir);
      if (!rows) dirs.set(dir, rows = new Map());
      rows.set(path.basename(filePath), { stat: pickStat(stat), entry: copyEntry(entry) });
    },
    /** Drop the rows of `dir` whose file name is not in `fileNames`; its subdirectories are untouched. */
    keepOnly(dir, fileNames) {
      const key = path.resolve(dir);
      const rows = dirs.get(key);
      if (!rows) return;
      const live = new Set(fileNames);
      for (const name of rows.keys()) if (!live.has(name)) rows.delete(name);
      if (rows.size === 0) dirs.delete(key);
    },
    /** Drop every row of each cached directory for which `keep(dir)` is false. */
    keepDirs(keep) {
      for (const dir of dirs.keys()) if (!keep(dir)) dirs.delete(dir);
    },
    size() {
      let n = 0;
      for (const rows of dirs.values()) n += rows.size;
      return n;
    },
  };
}

module.exports = { createPrdListCache, pickStat, sameStat };
