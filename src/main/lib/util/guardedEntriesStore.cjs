// @ts-check
'use strict';

/**
 * guardedEntriesStore.cjs — read and write a { version: 1, entries: [] } JSON
 * store file without losing a bad one. A file that exists but cannot be read or
 * parsed, or has no entries array, reads as empty, is copied to <file>.corrupt
 * (replacing an older copy) and is logged once, before a write replaces it.
 * removeEntries deletes matching entries; it throws on a bad file instead.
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

  /**
   * The entries for a removal: a bad file throws, so a purge never reports success
   * over text it did not delete, and no copy of that text is made.
   * @param {string} file
   * @returns {T[]}
   */
  function readEntriesStrict(file) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      const { code, message } = /** @type {NodeJS.ErrnoException} */ (err);
      if (code === 'ENOENT') return [];
      throw new Error(`${name}: ${file} cannot be read (${code ?? message})`);
    }
    let data;
    // The parser's own message quotes the file's text, so it is left out.
    try { data = JSON.parse(text); } catch { throw new Error(`${name}: ${file} is not valid JSON`); }
    if (!Array.isArray(data?.entries)) throw new Error(`${name}: ${file} has no entries array`);
    return data.entries.filter(isEntry);
  }

  /**
   * Delete the entries that match. Writes only when one matches and dryRun is not true.
   * Throws, and changes nothing, when the file exists but is unusable.
   * @param {(e: T) => boolean} match
   * @param {{ dryRun?: boolean }} [opts]
   * @returns {{ removed: number, file: string }} removed: the matches, also in a dry run
   */
  function removeEntries(match, { dryRun = false } = {}) {
    const file = filePath();
    const entries = readEntriesStrict(file);
    const left = entries.filter((e) => !match(e));
    const removed = entries.length - left.length;
    if (removed > 0 && dryRun !== true) {
      badFile = null; // the file was just read as good, so the write must not move it aside
      writeEntries(left);
    }
    return { removed, file };
  }

  return { readEntries, writeEntries, removeEntries };
}

module.exports = { createGuardedEntriesStore };
