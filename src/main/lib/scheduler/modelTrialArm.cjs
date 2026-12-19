// @ts-check
'use strict';
/**
 * modelTrialArm.cjs — pure helper for an opt-in, machine-local model trial:
 * splits dev-lead PRDs of chosen goal types into a trial or control arm by a
 * stable hash of the bare PRD slug. Config: ~/.claude/session-manager/model-trial.json.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { bareSlug } = require('../prd/depSlugResolve.cjs');

const GOAL_TYPES = ['primitive', 'wire', 'behavior', 'migration', 'doc', 'validate'];

/** @typedef {{ enabled: true, model: string, effort?: string, goalTypes: string[], share: number }} TrialConfig */

/**
 * @param {{ home?: string, deps?: { readFileSync: (p: string, enc: 'utf8') => string } }} [opts]
 * @returns {TrialConfig | null}
 */
function readTrialConfig({ home = os.homedir(), deps = { readFileSync: fs.readFileSync } } = {}) {
  let raw;
  try {
    raw = JSON.parse(deps.readFileSync(path.join(home, '.claude', 'session-manager', 'model-trial.json'), 'utf8'));
  } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.enabled !== true) return null;
  if (typeof raw.model !== 'string' || raw.model.length === 0) return null;
  if (!Array.isArray(raw.goalTypes)) return null;
  const goalTypes = raw.goalTypes.filter((/** @type {unknown} */ g) => typeof g === 'string');
  if (goalTypes.length === 0) return null;
  const share = typeof raw.share === 'number' && Number.isFinite(raw.share) && raw.share >= 0 && raw.share <= 1 ? raw.share : 0.5;
  /** @type {TrialConfig} */
  const cfg = { enabled: true, model: raw.model, goalTypes, share };
  if (typeof raw.effort === 'string' && raw.effort.length > 0) cfg.effort = raw.effort;
  return cfg;
}

/**
 * @param {{ slug: string, goalType: string | null | undefined, agentType: string | null | undefined, config: TrialConfig | null }} args
 * @returns {{ arm: 'trial', model: string, effort?: string } | { arm: 'control' } | null}
 */
function pickTrialArm({ slug, goalType, agentType, config }) {
  if (!config || agentType !== 'dev-lead') return null;
  if (typeof goalType !== 'string' || !config.goalTypes.includes(goalType)) return null;
  const hex = crypto.createHash('sha256').update(bareSlug(String(slug))).digest('hex').slice(0, 8);
  const u = parseInt(hex, 16) / 0x100000000;
  if (u < config.share) {
    /** @type {{ arm: 'trial', model: string, effort?: string }} */
    const out = { arm: 'trial', model: config.model };
    if (typeof config.effort === 'string' && config.effort.length > 0) out.effort = config.effort;
    return out;
  }
  return { arm: 'control' };
}

/**
 * @param {unknown} goalText
 * @returns {string | null}
 */
function goalTypeOf(goalText) {
  if (typeof goalText !== 'string') return null;
  const line = goalText.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return null;
  const idx = line.indexOf(':');
  if (idx <= 0) return null;
  const word = line.slice(0, idx).trim().toLowerCase();
  return GOAL_TYPES.includes(word) ? word : null;
}

module.exports = { readTrialConfig, pickTrialArm, goalTypeOf, GOAL_TYPES };
