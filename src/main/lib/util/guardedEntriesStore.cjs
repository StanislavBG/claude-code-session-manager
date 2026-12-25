// @ts-check
'use strict';

/**
 * guardedEntriesStore.cjs — read and write a { version: 1, entries: [] } JSON
 * store file without losing a bad one. A file that exists but cannot be read or
 * parsed, or has no entries array, reads as empty, is copied to <file>.corrupt
 * (replacing an older copy) and is logged once, before a write replaces it.
 * Everything is synchronous, so a caller's read-modify-write cannot interleave.
 */

const fs = require('node:fs');
const { writeJsonAtomicSync } = require('./atomicFs.cjs');

/** @param {string} file */
function corruptPath(file) {
  return `${file}.corrupt`;
}

/**
 * One store. Each call keeps its own memory of the bad file it last saw.
 * @template T
 * @param {{ name: string, filePath: () => string, isEntry: (e: unknown) => e is T }} opts
 *   name: the log prefix; filePath: resolved on every call; isEntry: other entries are left out.
 */
function createGuardedEntriesStore({ name, filePath, isEntry }) {
  /**
   * The bad store file last seen. Its key lets the many reads of one bad file
   * copy and log it once.
   * @type {{ key: string, copied: boolean } | null}
   */
  let badFile = null;

  /**
   * Copy a bad store file aside and log it, before a later write replaces it.
   * @param {string} file
   * @param {unknown} err
   */
  function keepBadFile(file, err) {
    let key = file;
    try {
      const { ino, size, mtimeMs } = fs.statSync(file);
      key = `${file}|${ino}|${size}|${mtimeMs}`;
    } catch { /* the path alone is the key */ }
    if (badFile?.key === key) return;
    let copied = true;
    try { fs.copyFileSync(file, corruptPath(file)); } catch { copied = false; }
    badFile = { key, copied };
    const kept = copied ? `copied to ${corruptPath(file)}` : 'it could not be copied; the next write moves it aside';
    console.error(`[${name}] ${file} is unusable, read as empty (${kept}):`, err instanceof Error ? err.message : err);
  }

  /** @returns {T[]} */
  function readEntries() {
    let file;
    try { file = filePath(); } catch { return []; }
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data?.entries)) throw new Error('no entries array');
      badFile = null;
      return data.entries.filter(isEntry);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') badFile = null;
      else keepBadFile(file, err);
      return [];
    }
  }

  /**
   * Always call right after readEntries, so badFile describes the file on disk.
   * @param {T[]} entries
   */
  function writeEntries(entries) {
    const file = filePath();
    if (badFile && !badFile.copied) {
      fs.renameSync(file, corruptPath(file));
      badFile = null;
    }
    writeJsonAtomicSync(file, { version: 1, entries });
  }

  return { readEntries, writeEntries };
}

module.exports = { createGuardedEntriesStore };
