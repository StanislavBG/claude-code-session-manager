/**
 * prdListCache.cjs — in-memory cache of the flat rows scheduler.cjs's
 * listPrdsInternal() builds, one per PRD file, valid while the file's stat
 * is unchanged.
 *
 * Why: every listing re-read and re-parsed every PRD file; 5773 files took
 * 6 s (over 60 s in the busy app) on 2026-12-24, against 0.34 s to stat them.
 *
 * Callers pass entries already run through flattenPrdEntry, so no cached
 * string keeps a PRD body alive. Pure — no fs.
 */
'use strict';

const { LRUCache } = require('../util/lruCache.cjs');

const DEFAULT_MAX_ENTRIES = 20000;
// ctimeMs catches an edit that restored mtime; dev + ino catch a replaced file.
const STAT_KEYS = ['dev', 'ino', 'ctimeMs', 'mtimeMs', 'size'];

/** Copy of a flat entry that shares no array with it. */
function copyEntry(entry) {
  const out = { ...entry };
  for (const k of Object.keys(out)) {
    if (Array.isArray(out[k])) out[k] = out[k].slice();
  }
  return out;
}

/** @param {{ maxEntries?: number }} [opts] past maxEntries the least recently used entry is dropped */
function createPrdListCache({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const lru = new LRUCache(maxEntries);
  return {
    /** A fresh copy of the cached entry, or undefined when absent or the file changed. */
    get(filePath, stat) {
      const hit = lru.get(filePath);
      if (!hit || STAT_KEYS.some((k) => hit.stat[k] !== stat[k])) return undefined;
      return copyEntry(hit.entry);
    },
    /** `stat` must be taken BEFORE the file was read, so an edit in between is a miss next time. */
    set(filePath, stat, entry) {
      const { dev, ino, ctimeMs, mtimeMs, size } = stat;
      lru.set(filePath, { stat: { dev, ino, ctimeMs, mtimeMs, size }, entry: copyEntry(entry) });
    },
    size: () => lru.size,
  };
}

module.exports = { createPrdListCache, DEFAULT_MAX_ENTRIES };
