'use strict';

/**
 * loginItemIpc.cjs — registers the `loginItem:*` IPC handlers over a login-item module built by
 * lib/process/loginItem.cjs (createLoginItem). Local renderer only; no remote/relay command reaches it.
 *   loginItem:status       → the module's status()
 *   loginItem:set-enabled  { enabled: boolean } → { ok: true, status } | { ok: false, error }
 */

const { z } = require('zod');

const schemas = {
  setEnabled: z.object({ enabled: z.boolean() }).strict(),
};

/**
 * @param {{ ipcMain: any, loginItem: { status: () => any, setEnabled: (on: boolean) => Promise<any> } }} opts
 */
let activeLoginItem = null;

/** loginItem:status (also the app.option loginItem op). */
function getLoginItemStatus() {
  if (!activeLoginItem) throw new Error('loginItem not registered');
  return activeLoginItem.status();
}

/** loginItem:set-enabled body (also the app.option_set loginItem op). */
async function setLoginItemEnabled(payload) {
  const parsed = schemas.setEnabled.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, error: `Invalid payload: ${parsed.error.issues.map((i) => i.message).join('; ') || 'expected { enabled: boolean }'}` };
  }
  if (!activeLoginItem) return { ok: false, error: 'loginItem not registered' };
  try {
    const status = await activeLoginItem.setEnabled(parsed.data.enabled);
    return { ok: true, status };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function registerLoginItemIpc({ ipcMain, loginItem }) {
  activeLoginItem = loginItem;
  ipcMain.handle('loginItem:status', () => getLoginItemStatus());
  ipcMain.handle('loginItem:set-enabled', async (_event, payload) => setLoginItemEnabled(payload));
}

module.exports = { registerLoginItemIpc, getLoginItemStatus, setLoginItemEnabled };
