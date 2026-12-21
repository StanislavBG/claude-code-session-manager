'use strict';
/**
 * ambientOps.cjs — which agent ops the Ambient Agent may run in-process
 * (agentOps.runOpForAmbient). Set ops: only the explicit allow-set. Get ops:
 * any non-sensitive get. A deny substring always wins over the allow-set.
 */

const AMBIENT_ALLOW_SET = Object.freeze(new Set([
  'app.settings_set',
  'app.option_set',
  'voice.set_engine',
  'voice.set_tts',
  'voice.set_turn_detector',
  'desktop.run_task',
  'epic.comment',
  'epic.approve',
  'feedback.customer_submit',
  'ambient.set_enabled',
]));

const AMBIENT_DENY = Object.freeze(['mint', 'purge', 'publish', 'delete', 'remove', 'task_switch', 'install', 'uninstall', 'merge', 'discard']);

/** @param {string} opName @param {{ kind?: string, sensitive?: boolean } | null | undefined} op */
function isAmbientAllowed(opName, op) {
  if (typeof opName !== 'string' || !opName || !op) return false;
  if (AMBIENT_DENY.some((s) => opName.includes(s))) return false;
  if (op.kind === 'get') return op.sensitive !== true;
  if (op.kind === 'set') return AMBIENT_ALLOW_SET.has(opName);
  return false;
}

module.exports = { AMBIENT_ALLOW_SET, AMBIENT_DENY, isAmbientAllowed };
