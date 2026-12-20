'use strict';
/**
 * Ambient Agent stop hotkey: a global shortcut (ambient.json stopHotkey) live
 * only while Ambient is on. Respects globalShortcutPlan (XWayland can't grab
 * global keys). Never throws; refusal is a supported outcome.
 */
const { globalShortcutPlan } = require('../process/ozonePlatform.cjs');

let current = null; // accelerator currently registered by this module

function defaultDeps() {
  // eslint-disable-next-line global-require
  const { globalShortcut } = require('electron');
  return {
    globalShortcut,
    plan: () => globalShortcutPlan({
      platform: process.platform,
      sessionType: process.env.XDG_SESSION_TYPE,
      ozone: process.env.SM_OZONE_PLATFORM,
      display: process.env.WAYLAND_DISPLAY,
    }),
  };
}

function release(gs) {
  if (!current) return;
  try { gs.unregister(current); } catch { /* */ }
  current = null;
}

/** @returns {{registered: boolean, reason?: string}} */
function syncStopHotkey({ enabled, accelerator, onStop, deps } = {}) {
  try {
    const d = deps || defaultDeps();
    const gs = d.globalShortcut;
    if (!enabled) { release(gs); return { registered: false, reason: 'disabled' }; }
    if (current && current === accelerator) return { registered: true };
    release(gs);
    if (typeof accelerator !== 'string' || !accelerator) return { registered: false, reason: 'invalid-accelerator' };
    const plan = d.plan();
    if (plan !== 'register') return { registered: false, reason: String(plan || 'refused') };
    let ok = false;
    try {
      ok = gs.register(accelerator, () => { try { if (typeof onStop === 'function') onStop(); } catch { /* */ } });
    } catch { return { registered: false, reason: 'invalid-accelerator' }; }
    if (!ok) return { registered: false, reason: 'taken' };
    current = accelerator;
    return { registered: true };
  } catch (e) {
    return { registered: false, reason: (e && e.message) || 'error' };
  }
}

function unavailableMessage(reason) { return `Stop hotkey unavailable: ${reason}. Say stop or press Stop.`; }

function _reset() { current = null; }

module.exports = { syncStopHotkey, unavailableMessage, _reset };
