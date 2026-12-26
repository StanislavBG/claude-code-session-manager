'use strict';

/**
 * desktopStopCommand.cjs — `--desktop-stop` on a second launch (an OS custom shortcut running
 * the launcher) stops the running desktop task and the Ambient turn. The one stop key that works
 * on Wayland desktops without the GlobalShortcuts portal. A first launch ignores the flag:
 * only the second-instance handler in index.cjs reads it.
 */

const DESKTOP_STOP_FLAG = '--desktop-stop';

function wantsDesktopStop(argv) {
  return Array.isArray(argv) && argv.includes(DESKTOP_STOP_FLAG);
}

const DEFAULTS = {
  abandonConfirms: () => require('./desktopAdminRoutes.cjs').getConfirmBroker().abandonAll(),
  stopTask: () => require('./desktopAdminRoutes.cjs').getDesktopRuntime().stopTask(),
  stopAmbient: () => require('../ambient/ambientBoot.cjs').getAmbientRuntime()?.service.stop(),
};

/** Runs one stop now; a throw or a rejection is logged by name and goes no further. */
async function attempt(name, fn) {
  try {
    await fn();
  } catch (e) {
    console.warn(`[desktop-stop] could not stop the ${name}:`, e && e.message ? e.message : e);
  }
}

/**
 * Starts all three stops synchronously, each independent of the others. Never throws or rejects.
 * @param {{abandonConfirms?: () => any, stopTask?: () => any, stopAmbient?: () => any}} [deps]
 * @returns {Promise<void>} resolves once every stop has settled
 */
async function stopFromCommand(deps) {
  const d = { ...DEFAULTS, ...deps };
  await Promise.all([
    attempt('waiting confirms', d.abandonConfirms),
    attempt('desktop task', d.stopTask),
    attempt('Ambient turn', d.stopAmbient),
  ]);
}

module.exports = { DESKTOP_STOP_FLAG, wantsDesktopStop, stopFromCommand };
