// @ts-check
/**
 * sandboxWidenGuard.cjs — pure rule: which changed paths create or edit a job sandbox
 * environment file (`.claude/environments/*` or `.claude/session-manager/environments/*`, any
 * depth). The fix-plan landing guard refuses an auto-fix touching one: widening the sandbox is a
 * security decision for the Epic's lead session, never an auto-fix.
 */
'use strict';

const SANDBOX_WIDEN_MESSAGE =
  "An auto-fix may not create or widen a job sandbox environment; the Epic's lead session runs the step outside the sandbox or approves the change.";

/** @param {unknown} p @returns {boolean} */
function isSandboxEnvironmentPath(p) {
  if (typeof p !== 'string') return false;
  const segs = p.replace(/\\/g, '/').split('/');
  return segs.some((seg, i) => {
    if (seg !== '.claude') return false;
    if (segs[i + 1] === 'environments') return i + 2 < segs.length && segs[i + 2] !== '';
    return segs[i + 1] === 'session-manager' && segs[i + 2] === 'environments' && i + 3 < segs.length && segs[i + 3] !== '';
  });
}

/**
 * @param {unknown} paths
 * @returns {string[]} matching paths, input order, de-duplicated
 */
function sandboxEnvironmentPaths(paths) {
  if (!Array.isArray(paths)) return [];
  /** @type {string[]} */
  const out = [];
  for (const p of paths) {
    if (isSandboxEnvironmentPath(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

/** @param {string[]} paths @returns {string} */
function describeSandboxWiden(paths) {
  return `fix plan changes sandbox environment ${paths.join(', ')} — not landed; ${SANDBOX_WIDEN_MESSAGE}`;
}

module.exports = { sandboxEnvironmentPaths, describeSandboxWiden, SANDBOX_WIDEN_MESSAGE };
