/**
 * guardSpawnSettings.cjs — builds the Claude Code settings object carrying
 * Session Manager's four PreToolUse guard hooks for ONE claude spawn, and
 * writes it to a stable file for `claude --settings <file>`.
 *
 * Why: Epic chats and scheduler jobs run in git worktrees that carry only
 * tracked files, so guards written into an untracked project
 * .claude/settings.json never load there; `--settings` does.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { GUARD_DEFS, checkGuard } = require('./delegationReadiness.cjs');
const { shimPath: guardShimPath, ensureGuardShimsOrError } = require('../guardShims.cjs');
const { nodeShellCommand } = require('../appRuntime.cjs');
const { writeTextAtomic } = require('../util/atomicFs.cjs');

/**
 * @param {{ spawnCwd: string, homeDir?: string }} opts
 * @returns {{ hooks: { PreToolUse: Array<{ matcher: string, hooks: Array<{ type: string, command: string }> }> } } | null}
 */
function buildGuardSpawnSettings({ spawnCwd, homeDir = os.homedir() }) {
  const byMatcher = new Map();
  for (const def of Object.values(GUARD_DEFS)) {
    if (checkGuard(def, { cwd: spawnCwd, homeDir }).ok) continue;
    if (!byMatcher.has(def.matcher)) byMatcher.set(def.matcher, []);
    byMatcher.get(def.matcher).push({
      type: 'command',
      command: nodeShellCommand(guardShimPath(def.scriptBasename, homeDir)),
    });
  }
  if (byMatcher.size === 0) return null;
  return {
    hooks: {
      PreToolUse: [...byMatcher].map(([matcher, hooks]) => ({ matcher, hooks })),
    },
  };
}

/**
 * Write the settings to <homeDir>/.claude/session-manager/spawn-settings/
 * guards-<sha1[0..12]>.json (content-addressed) and return its absolute path.
 * Returns null (logged, never thrown) when nothing needs injecting or the
 * shims cannot be ensured.
 *
 * @param {{ spawnCwd: string, homeDir?: string, deps?: { ensureShims?: (homeDir: string) => Promise<any> } }} opts
 * @returns {Promise<string | null>}
 */
async function writeGuardSpawnSettingsFile({ spawnCwd, homeDir = os.homedir(), deps = {} }) {
  const ensureShims = deps.ensureShims || ensureGuardShimsOrError;
  try {
    const settings = buildGuardSpawnSettings({ spawnCwd, homeDir });
    if (!settings) return null;
    const shimError = await ensureShims(homeDir);
    if (shimError) {
      console.warn(`[guardSpawnSettings] guard shims unavailable: ${shimError.error ?? shimError}`);
      return null;
    }
    const content = `${JSON.stringify(settings, null, 2)}\n`;
    const hash = crypto.createHash('sha1').update(content).digest('hex').slice(0, 12);
    const dir = path.join(homeDir, '.claude', 'session-manager', 'spawn-settings');
    const file = path.join(dir, `guards-${hash}.json`);
    if (fs.existsSync(file)) return file;
    fs.mkdirSync(dir, { recursive: true });
    await writeTextAtomic(file, content);
    return file;
  } catch (err) {
    console.warn(`[guardSpawnSettings] could not write spawn settings: ${err?.message ?? err}`);
    return null;
  }
}

/** Every tool class guard-tool-risk.cjs can mark (Bash rules, file writes, MCP calls), plus
 * WebFetch/WebSearch, which it only observes for environment would-block reports. */
const TOOL_RISK_MATCHER = 'Bash|Write|Edit|NotebookEdit|WebFetch|WebSearch|mcp__.*';

/**
 * Settings carrying ONLY the guard-tool-risk PreToolUse hook, for headless
 * spawns (scheduler jobs, Tasks) whose worktree never sees the project's
 * untracked .claude/settings.json.
 * @param {{ homeDir?: string }} [opts]
 */
function buildToolRiskGuardSettings({ homeDir = os.homedir() } = {}) {
  return {
    hooks: {
      PreToolUse: [{
        matcher: TOOL_RISK_MATCHER,
        hooks: [{ type: 'command', command: nodeShellCommand(guardShimPath('guard-tool-risk.cjs', homeDir)) }],
      }],
    },
  };
}

/**
 * Write buildToolRiskGuardSettings() content-addressed to
 * <homeDir>/.claude/session-manager/spawn-settings/tool-risk-<sha1[0..12]>.json
 * after the shims are ensured. Returns its path, or null (logged, never thrown).
 *
 * @param {{ homeDir?: string, deps?: { ensureShims?: (homeDir: string) => Promise<any> } }} [opts]
 * @returns {Promise<string | null>}
 */
async function writeToolRiskGuardSettingsFile({ homeDir = os.homedir(), deps = {} } = {}) {
  const ensureShims = deps.ensureShims || ensureGuardShimsOrError;
  try {
    const shimError = await ensureShims(homeDir);
    if (shimError) {
      console.warn(`[guardSpawnSettings] tool-risk guard shim unavailable: ${shimError.error ?? shimError}`);
      return null;
    }
    const content = `${JSON.stringify(buildToolRiskGuardSettings({ homeDir }), null, 2)}\n`;
    const hash = crypto.createHash('sha1').update(content).digest('hex').slice(0, 12);
    const dir = path.join(homeDir, '.claude', 'session-manager', 'spawn-settings');
    const file = path.join(dir, `tool-risk-${hash}.json`);
    if (fs.existsSync(file)) return file;
    fs.mkdirSync(dir, { recursive: true });
    await writeTextAtomic(file, content);
    return file;
  } catch (err) {
    console.warn(`[guardSpawnSettings] could not write tool-risk spawn settings: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * The CLI keeps only the LAST --settings value. When args already carry one
 * inline JSON --settings, fold the guard file's PreToolUse hooks into that
 * JSON instead of adding a second --settings. `args` is null when nothing was
 * merged; `reason` then names why:
 *   'no-inline-settings' | 'inline-not-object' | 'guard-unreadable' |
 *   'guard-not-object' | 'guard-no-pretooluse'
 * @param {string[]} args
 * @param {string} guardSettingsPath
 * @returns {{ args: string[]|null, reason: null|'no-inline-settings'|'inline-not-object'|'guard-unreadable'|'guard-not-object'|'guard-no-pretooluse' }}
 */
function explainGuardMerge(args, guardSettingsPath) {
  const i = Array.isArray(args) ? args.indexOf('--settings') : -1;
  if (i === -1 || typeof args[i + 1] !== 'string') return { args: null, reason: 'no-inline-settings' };
  let inline;
  try { inline = JSON.parse(args[i + 1]); } catch { return { args: null, reason: 'inline-not-object' }; }
  if (!inline || typeof inline !== 'object' || Array.isArray(inline)) return { args: null, reason: 'inline-not-object' };
  let guard;
  try { guard = JSON.parse(fs.readFileSync(guardSettingsPath, 'utf8')); } catch { return { args: null, reason: 'guard-unreadable' }; }
  if (!guard || typeof guard !== 'object' || Array.isArray(guard)) return { args: null, reason: 'guard-not-object' };
  const guardHooks = guard.hooks && Array.isArray(guard.hooks.PreToolUse) ? guard.hooks.PreToolUse : null;
  if (!guardHooks) return { args: null, reason: 'guard-no-pretooluse' };
  const hooks = inline.hooks && typeof inline.hooks === 'object' ? inline.hooks : {};
  const pre = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const merged = { ...inline, hooks: { ...hooks, PreToolUse: [...pre, ...guardHooks] } };
  const out = args.slice();
  out[i + 1] = JSON.stringify(merged);
  return { args: out, reason: null };
}

/**
 * Thin wrapper over explainGuardMerge: the merged args, or null.
 * @param {string[]} args
 * @param {string} guardSettingsPath
 * @returns {string[]|null}
 */
function mergeGuardIntoInlineSettingsArgs(args, guardSettingsPath) {
  return explainGuardMerge(args, guardSettingsPath).args;
}

module.exports = {
  explainGuardMerge,
  mergeGuardIntoInlineSettingsArgs,
  buildGuardSpawnSettings,
  writeGuardSpawnSettingsFile,
  TOOL_RISK_MATCHER,
  buildToolRiskGuardSettings,
  writeToolRiskGuardSettingsFile,
};
