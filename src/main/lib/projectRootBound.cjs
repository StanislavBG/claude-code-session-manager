'use strict';
/**
 * projectRootBound.cjs — the one rule for "which folder may become an allowed
 * root" (config.addAllowedRoot). Every caller that registers a root routes
 * through isProjectRoot first.
 *
 * Rule: realpath the dir; refuse a filesystem root, HOME itself and any HOME
 * ancestor; accept anything inside HOME; outside HOME accept only a dir that
 * directly holds `.git` or the ops root (hasProjectMarker, no ancestor walk).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OPS_ROOT_DIR } = require('./opsOwnership.cjs');

/** True when realDir directly contains `.git` or the ops root dir. */
function hasProjectMarker(realDir) {
  if (typeof realDir !== 'string' || !realDir) return false;
  return fs.existsSync(path.join(realDir, '.git')) || fs.existsSync(path.join(realDir, OPS_ROOT_DIR));
}

const WARNED_CAP = 500;
const warned = new Set();
function warnOnce(p, reason) {
  if (warned.has(p)) return;
  // Bounded: clear when full so the set never grows for the process lifetime.
  if (warned.size >= WARNED_CAP) warned.clear();
  warned.add(p);
  console.warn(`[projectRootBound] refusing allowed root (${reason}): ${p}`);
}

/** rel is a strict descendant path (first segment not '..', not absolute, not empty). */
function isDescendantRel(rel) {
  if (!rel || path.isAbsolute(rel)) return false;
  return rel.split(path.sep)[0] !== '..';
}

/**
 * @param {unknown} dir
 * @param {{home?: string}} [deps]
 * @returns {{ok: boolean, realPath?: string, reason?: string}}
 */
function isProjectRoot(dir, deps = {}) {
  if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return { ok: false, reason: 'unresolvable' };
  let real;
  try { real = fs.realpathSync(dir); } catch { return { ok: false, reason: 'unresolvable' }; }
  const refuse = (reason) => { warnOnce(dir, reason); return { ok: false, realPath: real, reason }; };
  if (path.parse(real).root === real) return refuse('filesystem root');
  const rawHome = deps.home || os.homedir();
  let home;
  try { home = fs.realpathSync(rawHome); } catch { home = path.resolve(rawHome); }
  if (real === home) return refuse('home');
  if (isDescendantRel(path.relative(real, home))) return refuse('home ancestor');
  if (isDescendantRel(path.relative(home, real))) return { ok: true, realPath: real };
  if (hasProjectMarker(real)) return { ok: true, realPath: real };
  return refuse('no project marker outside home');
}

function __resetWarnedForTests() { warned.clear(); }
function __warnedSizeForTests() { return warned.size; }

module.exports = { isProjectRoot, hasProjectMarker, __resetWarnedForTests, __warnedSizeForTests, WARNED_CAP };
