'use strict';

/**
 * personaResolve.cjs — resolves an agentType to ONE persona file. Replaces
 * personaMerge.cjs's field merge (callers switch in later PRDs).
 *
 * RULES
 *   - An agent IS its global `~/.claude/agents/<name>.md`; a project can never
 *     change it. A same-name `<cwd>/.claude/agents/<name>.md` next to a global
 *     file is ignored (`shadowedProjectPath`) and reported once.
 *   - A project-only agent (no global twin) resolves from the project file.
 *   - Only ENOENT on the global path allows that fallback: a global file that
 *     exists but is unreadable, rejected by validatePath, or malformed
 *     (unclosed `---` fence) resolves to null and is reported once.
 *   - Never throws.
 *
 * SECURITY: only the two paths `epicMint.cjs`'s `resolvePersonaPaths` yields
 * are ever read, each through `validatePath`, and `PERSONA_NAME_RE` gates the
 * agentType before any path is built.
 *
 * Sync fs on purpose: `readOverlayAwarePersonaModel` must stay synchronous.
 */

const fs = require('node:fs');
const { splitFrontmatter } = require('../prd/prdFrontmatter.cjs');
const { resolvePersonaPaths } = require('../epic/epicMint.cjs');
const configMgr = require('../../config.cjs');
const { loadoutState } = require('./personaLoadout.cjs');

/** Filename-safe persona name: lowercase, hyphenated, matches the `.md` files on disk. */
const PERSONA_NAME_RE = /^[a-z][a-z0-9-]*$/;

const reportedIssues = new Set();

function reportOnce(deps, cwd, agentType, filePath, message) {
  const key = `${cwd}::${agentType}::${filePath}::${message}`;
  if (reportedIssues.has(key)) return;
  reportedIssues.add(key);
  try {
    const appendError = deps.appendError || require('../telemetry/opsErrorLog.cjs').appendError;
    appendError({
      cwd,
      scope: 'personaResolve',
      level: 'warn',
      message: `persona ${filePath} for agentType '${agentType}' ${message}`,
      meta: { agentType, path: filePath },
    });
  } catch { /* reporting must never break resolution */ }
}

function isEnoent(candidate) {
  try {
    fs.lstatSync(candidate);
    return false;
  } catch (e) {
    return !!e && e.code === 'ENOENT';
  }
}

/** { status: 'ok', path, text } | { status: 'missing' } | { status: 'error', reason } */
function readFile(candidate, validatePath) {
  if (isEnoent(candidate)) return { status: 'missing' };
  let real;
  try {
    real = validatePath(candidate);
  } catch {
    return { status: 'error', reason: 'is rejected by validatePath' };
  }
  try {
    return { status: 'ok', path: real, text: fs.readFileSync(real, 'utf8') };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', reason: 'is unreadable' };
  }
}

function hasMalformedFrontmatter(text) {
  return text.trimStart().startsWith('---') && splitFrontmatter(text).fmLineCount === 0;
}

function build(raw, source, shadowedProjectPath) {
  const { fm, body } = splitFrontmatter(raw.text);
  return { fm, body, text: raw.text, path: raw.path, source, loadout: loadoutState(fm), shadowedProjectPath };
}

/**
 * @param {string} cwd
 * @param {string} agentType
 * @param {{ validatePath?: Function, resolvePersonaPaths?: Function, globalDir?: string, projectDir?: string, appendError?: Function }} [deps]
 * @returns {null | { fm: Record<string,string>, body: string, text: string, path: string,
 *   source: 'global'|'project', loadout: 'undecided'|'bare'|'equipped'|'unbound', shadowedProjectPath: string|null }}
 */
function resolvePersona(cwd, agentType, deps = {}) {
  try {
    if (!agentType || typeof agentType !== 'string' || !PERSONA_NAME_RE.test(agentType)) return null;
    const validatePath = deps.validatePath || configMgr.validatePath;
    const resolvePaths = deps.resolvePersonaPaths || resolvePersonaPaths;
    const { projectPath, globalPath } = resolvePaths(cwd, agentType, deps);

    const g = readFile(globalPath, validatePath);
    if (g.status === 'error') {
      reportOnce(deps, cwd, agentType, globalPath, `${g.reason} — agent unresolvable (no project fallback)`);
      return null;
    }
    if (g.status === 'ok') {
      if (hasMalformedFrontmatter(g.text)) {
        reportOnce(deps, cwd, agentType, g.path, 'has malformed frontmatter (unclosed --- fence) — agent unresolvable (no project fallback)');
        return null;
      }
      let shadowed = null;
      if (projectPath) {
        const p = readFile(projectPath, validatePath);
        if (p.status === 'ok') {
          shadowed = p.path;
          reportOnce(deps, cwd, agentType, p.path, `is shadowed by the global persona ${g.path} — ignored; a project cannot change a global agent`);
        }
      }
      return build(g, 'global', shadowed);
    }
    if (!projectPath) return null;
    const p = readFile(projectPath, validatePath);
    if (p.status === 'error') {
      reportOnce(deps, cwd, agentType, projectPath, `${p.reason} — agent unresolvable`);
      return null;
    }
    if (p.status !== 'ok') return null;
    if (hasMalformedFrontmatter(p.text)) {
      reportOnce(deps, cwd, agentType, p.path, 'has malformed frontmatter (unclosed --- fence) — agent unresolvable');
      return null;
    }
    return build(p, 'project', null);
  } catch {
    return null;
  }
}

module.exports = { resolvePersona, PERSONA_NAME_RE };
