'use strict';

/**
 * ambientIpc.cjs — renderer IPC for the Ambient Agent (main window now, the
 * floating widget later). The ONLY caller of service.handleTurn: a turn here is
 * a human utterance (voice final or typed text).
 *
 *   ambient:set-enabled  {enabled}            persist to ambient.json, then enable/disable
 *   ambient:turn         {source, text}       service.handleTurn
 *   ambient:stop         {}                   service.stop
 *   ambient:answer       {confirmId, approved} service.answer
 *   ambient:status       {}                   service.status
 *   ambient:focus-report {epicId}             service.reportFocus
 *
 * Pushes to every live window: ambient:state, ambient:speak, ambient:stop-speaking.
 * Handlers never throw: bad payload -> {ok:false, reason:'invalid-input'};
 * a throw -> {ok:false, reason:'internal-error'}.
 */

function makePush(getWindows) {
  return (channel, payload) => {
    let wins = [];
    try { wins = getWindows() || []; } catch { wins = []; }
    for (const w of wins) {
      try { if (w && !w.isDestroyed()) w.webContents.send(channel, payload); } catch { /* window gone */ }
    }
  };
}

function registerAmbientIpc(ipcMain, { schemas, getWindows, runtime }) {
  if (getWindows) runtime.attachPush(makePush(getWindows));
  const svc = runtime.service;
  const handle = (channel, schema, fn) => {
    ipcMain.handle(channel, async (_e, payload) => {
      try {
        let data = payload;
        if (schema) {
          const p = schema.safeParse(payload ?? {});
          if (!p.success) return { ok: false, reason: 'invalid-input' };
          data = p.data;
        } else if (payload != null && (typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length)) {
          return { ok: false, reason: 'invalid-input' };
        }
        return await fn(data);
      } catch (e) {
        console.warn(`[ambientIpc] ${channel}: ${e && e.message}`);
        return { ok: false, reason: 'internal-error' };
      }
    });
  };

  handle('ambient:set-enabled', schemas.ambientSetEnabled, async ({ enabled }) => {
    let w;
    try { w = await runtime.writeSettings({ enabled }); } catch { w = null; }
    if (!w || w.ok !== true) return { ok: false, reason: 'settings-write-failed' };
    return { ok: true, status: runtime.applyEnabled(enabled) };
  });
  handle('ambient:turn', schemas.ambientTurn, async (d) => svc.handleTurn(d));
  handle('ambient:stop', null, async () => { await svc.stop(); return { ok: true }; });
  handle('ambient:answer', schemas.ambientAnswer, async (d) => svc.answer(d));
  handle('ambient:status', null, async () => ({ ok: true, status: svc.status() }));
  handle('ambient:focus-report', schemas.ambientFocus, async ({ epicId }) => { svc.reportFocus(epicId); return { ok: true }; });
}

module.exports = { registerAmbientIpc, makePush };
