// @ts-check
'use strict';

/**
 * Pure helpers that shrink the per-session startup prefix of an unattended
 * `claude -p` run (scheduler job or Task): smaller skill listing, plugins off
 * for bound loadouts, persona agents denied, 5-minute cache TTL.
 */

const fs = require('fs');

const HEADLESS_SKILL_LISTING_BUDGET_FRACTION = 0.003;
const HEADLESS_PROMPT_CACHE_ENV = Object.freeze({ CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' });

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** @param {unknown} v @returns {v is Record<string, unknown>} */
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}

/**
 * @param {{ enabledPlugins?: unknown, keepKeys?: string[], loadout?: string|null }} opts
 * @returns {Record<string, boolean>}
 */
function pluginsOffForLoadout({ enabledPlugins, keepKeys, loadout } = {}) {
  if (!loadout || loadout === 'unbound' || loadout === 'undecided') return {};
  if (!isPlainObject(enabledPlugins)) return {};
  const keep = new Set(Array.isArray(keepKeys) ? keepKeys : []);
  /** @type {Record<string, boolean>} */
  const out = {};
  for (const [k, v] of Object.entries(enabledPlugins)) {
    if (v === true && !keep.has(k)) out[k] = false;
  }
  return out;
}

/**
 * @param {{ personaNames?: string[], personaTools?: unknown }} opts
 * @returns {string[]}
 */
function agentDenyArgs({ personaNames, personaTools } = {}) {
  if (!Array.isArray(personaTools)) return [];
  if (personaTools.some((t) => t === 'Agent' || t === 'Task' || t === '*')) return [];
  const kept = new Set();
  for (const t of personaTools) {
    if (typeof t !== 'string') continue;
    const m = /^(?:Agent|Task)\((.+)\)$/.exec(t);
    if (m) kept.add(m[1]);
  }
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const n of Array.isArray(personaNames) ? personaNames : []) {
    if (typeof n !== 'string' || !SAFE_NAME.test(n) || kept.has(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(`--disallowedTools=Agent(${n})`);
  }
  return out;
}

/**
 * Merge `fragment` into the first `--settings` value of `args` (inline JSON or
 * a file path, which is replaced by merged inline JSON), or append one.
 * Returns args unchanged (same reference) when nothing safe can be merged.
 * @param {string[]} args
 * @param {Record<string, unknown>} fragment
 * @param {{ readFileSync?: (p: string, enc: 'utf8') => string }} [deps]
 * @returns {string[]}
 */
function mergeInlineSettings(args, fragment, deps = {}) {
  if (!isPlainObject(fragment) || Object.keys(fragment).length === 0) return args;
  const read = deps.readFileSync || ((p, enc) => fs.readFileSync(p, enc));
  const i = args.indexOf('--settings');
  if (i === -1) return [...args, '--settings', JSON.stringify(fragment)];
  const value = args[i + 1];
  if (typeof value !== 'string' || value === '') return args;
  /** @type {unknown} */
  let base;
  if (value.trim().startsWith('{')) {
    try { base = JSON.parse(value); } catch { return args; }
  } else {
    try { base = JSON.parse(read(value, 'utf8')); } catch { return args; }
  }
  if (!isPlainObject(base)) return args;
  /** @type {Record<string, unknown>} */
  const merged = { ...base, ...fragment };
  if (isPlainObject(fragment.enabledPlugins)) {
    const prev = isPlainObject(base.enabledPlugins) ? base.enabledPlugins : {};
    merged.enabledPlugins = { ...prev, ...fragment.enabledPlugins };
  }
  const out = args.slice();
  out[i + 1] = JSON.stringify(merged);
  return out;
}

module.exports = {
  HEADLESS_SKILL_LISTING_BUDGET_FRACTION,
  HEADLESS_PROMPT_CACHE_ENV,
  pluginsOffForLoadout,
  agentDenyArgs,
  mergeInlineSettings,
};
