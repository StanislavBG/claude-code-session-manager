'use strict';

/**
 * smOwnLedger.cjs — RULE-17: a model call counts under the project whose code
 * makes it. Session Manager's internal `claude -p` calls (runClaudeP ledger
 * option, supervisor probe) record into Session Manager's OWN Tasks ledger;
 * the served project goes in caller.runId (servedRunId).
 *
 * smOwnLedgerCwd() order: env SM_OWN_LEDGER_CWD (absolute) → app package root
 * → first allProjectCwds() root that is the session-manager repo with an ops
 * dir. Null when none; cached after the first non-null; never creates an ops
 * root; never throws. The allProjectCwds scan runs only when the first two
 * miss, and only once successfully per process.
 */

const fs = require('node:fs');
const path = require('node:path');

let cached = null;

function isSmRoot(root) {
  try {
    if (typeof root !== 'string' || !path.isAbsolute(root)) return false;
    const { isSessionManagerRepo } = require('../feedback-remote/replyClaims.cjs');
    if (!isSessionManagerRepo(root)) return false;
    return fs.statSync(path.join(root, 'session-manager-operations')).isDirectory();
  } catch { return false; }
}

function rootOf(cwd) {
  try { return require('../activeSessions.cjs').projectRootOf(cwd); } catch { return null; }
}

/** @returns {string|null} */
function smOwnLedgerCwd() {
  try {
    const env = process.env.SM_OWN_LEDGER_CWD;
    if (typeof env === 'string' && env && path.isAbsolute(env)) return env;
    if (cached) return cached;
    const pkgRoot = rootOf(path.resolve(__dirname, '..', '..', '..', '..'));
    if (isSmRoot(pkgRoot)) { cached = /** @type {string} */ (pkgRoot); return cached; }
    const { allProjectCwds } = require('../activeSessions.cjs');
    for (const cwd of allProjectCwds() || []) {
      const r = rootOf(cwd);
      if (isSmRoot(r)) { cached = /** @type {string} */ (r); return cached; }
    }
    return null;
  } catch { return null; }
}

/** @param {unknown} cwd @returns {string} */
function servedRunId(cwd) {
  if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) return 'global';
  const r = rootOf(cwd);
  return String(typeof r === 'string' && r ? r : cwd).slice(0, 200);
}

function _resetForTests() { cached = null; }

module.exports = { smOwnLedgerCwd, servedRunId, _resetForTests };
