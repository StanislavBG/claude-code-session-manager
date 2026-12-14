// @ts-check
/**
 * sandboxPlaceholders.cjs — clean up bubblewrap mount placeholders.
 *
 * When the sandbox (bubblewrap) masks a deny-listed path that does not exist,
 * it creates an empty (0-byte) regular file on the HOST at that path to have a
 * bind-mount target, and leaves it there after the run. Two harms follow:
 *  - our own denyWrite of `<projectRoot>/.claude/environments` turns that dir
 *    into a 0-byte file, so later code expecting a directory fails with
 *    ENOTDIR (the Burrow incident, 2026-12-13: headless jobs stopped starting);
 *  - in-place runs leave CLI-protected placeholders (.bashrc, .gitconfig,
 *    .claude/commands, .mcp.json, .idea, .vscode, …) in the main checkout.
 *
 * prepareDenyWriteDirs replaces such a placeholder with a real directory before
 * a run; sweepSandboxPlaceholders removes leftover 0-byte, untracked
 * placeholders after runs (skipped while a sibling job is busy in the root).
 *
 * The path list was confirmed by a live killed-run probe on 2026-12-13 (real
 * claude CLI os-sandbox run, SIGKILLed mid-Bash): 24 placeholders, including
 * .claude/settings.json and .claude/settings.local.json (0 bytes = invalid JSON).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execGit } = require('../git/gitExec.cjs');

/** Root-relative paths observed as bwrap placeholders (Burrow 2026-12-13). */
const SANDBOX_PLACEHOLDER_PATHS = Object.freeze([
  '.claude/environments', '.claude/commands', '.claude/hooks', '.claude/routines',
  '.claude/workflows', '.claude/output-styles', '.claude/agents', '.claude/skills',
  '.claude/launch.json', '.claude/loop.md', '.claude/scheduled_tasks.json',
  '.bashrc', '.bash_profile', '.profile', '.zshrc', '.zprofile', '.gitconfig',
  '.gitmodules', '.mcp.json', '.ripgreprc', '.idea', '.vscode',
  '.claude/settings.json', '.claude/settings.local.json',
]);

/** @typedef {(msg: string) => void} LogFn */

/** @param {unknown} e */
function errMsg(e) {
  return e instanceof Error ? e.message : String(e);
}

/**
 * @param {string} abs
 * @returns {boolean} true for a regular, non-symlink, 0-byte file.
 */
function isEmptyRegularFile(abs) {
  try {
    const st = fs.lstatSync(abs);
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
}

/**
 * @param {string[]} dirs absolute directory paths
 * @param {{ log?: LogFn }} [opts]
 * @returns {{ created: string[], replaced: string[], failed: string[] }}
 */
function prepareDenyWriteDirs(dirs, opts = {}) {
  const log = opts.log || (() => {});
  /** @type {string[]} */ const created = [];
  /** @type {string[]} */ const replaced = [];
  /** @type {string[]} */ const failed = [];
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    try {
      if (isEmptyRegularFile(dir)) {
        fs.unlinkSync(dir);
        replaced.push(dir);
        log(`[sandbox] removed 0-byte placeholder file at ${dir}`);
      }
      let exists = true;
      try { fs.lstatSync(dir); } catch { exists = false; }
      if (!exists) {
        fs.mkdirSync(dir, { recursive: true });
        created.push(dir);
      }
    } catch (e) {
      failed.push(dir);
      log(`[sandbox] could not prepare ${dir}: ${errMsg(e)}`);
    }
  }
  return { created, replaced, failed };
}

/**
 * @param {string} root
 * @param {{ log?: LogFn, git?: (cwd: string, args: string[]) => Promise<string>, isBusy?: () => boolean }} [opts]
 * @returns {Promise<string[]>} removed root-relative paths
 */
async function sweepSandboxPlaceholders(root, opts = {}) {
  const log = opts.log || (() => {});
  const git = opts.git || execGit;
  const isBusy = opts.isBusy || (() => false);
  try {
    if (isBusy()) return [];
    const candidates = SANDBOX_PLACEHOLDER_PATHS.filter((rel) => isEmptyRegularFile(path.join(root, rel)));
    if (candidates.length === 0) return [];
    let out;
    try {
      out = await git(root, ['ls-files', '-z', '--', ...candidates]);
    } catch (e) {
      log(`[sandbox] placeholder sweep skipped, git ls-files failed: ${errMsg(e)}`);
      return [];
    }
    const tracked = new Set(String(out || '').split('\0').filter(Boolean));
    if (isBusy()) return [];
    /** @type {string[]} */ const removed = [];
    for (const rel of candidates) {
      if (tracked.has(rel)) continue;
      const abs = path.join(root, rel);
      if (!isEmptyRegularFile(abs)) continue;
      try { fs.unlinkSync(abs); removed.push(rel); } catch { /* leave it */ }
    }
    if (removed.length) log(`[sandbox] removed placeholder files in ${root}: ${removed.join(', ')}`);
    return removed;
  } catch (e) {
    log(`[sandbox] placeholder sweep failed: ${errMsg(e)}`);
    return [];
  }
}

module.exports = {
  SANDBOX_PLACEHOLDER_PATHS,
  isEmptyRegularFile,
  prepareDenyWriteDirs,
  sweepSandboxPlaceholders,
};
