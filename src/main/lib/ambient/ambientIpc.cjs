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
 *   ambient:open-session {epicId}             show/focus main window, push ambient:focus-epic to it, service.reportFocus
 *   ambient:fit          {width, height}      resize the widget, saved corner stays anchored
 *   ambient:set-mode     {mode}               persist widget.mode, then service.refresh
 *   ambient:speak-state  {speaking}           service.speakState
 *
 * While on, desktop confirm-broker requests are spoken + answerable here (wireDesktopConfirm).
 * Subscribes to chatRunner.onNeedsInput: while on, adds a needs entry and says '<title> needs you.'
 * Pushes to every live window: ambient:state, ambient:speak, ambient:stop-speaking.
 * Handlers never throw: bad payload -> {ok:false, reason:'invalid-input'};
 * a throw -> {ok:false, reason:'internal-error'}.
 */

function makePush(getWindows) {
  return (channel, payload) => {
    let wins = [];
    try { wins = getWindows() || []; } catch { wins = []; }
    for (const w of wins) {
      // ambient:* is desktop-only (remote 'deny' in apiSurface.json) — sendToWindow, never sendIfAlive.
      try { require('../sendToRenderer.cjs').sendToWindow(w, channel, payload); } catch { /* window gone */ }
    }
  };
}

const ANNOUNCE_WINDOW_MS = 60_000;

async function defaultGetEpicTitle(cwd, epicId) {
  const { getEpicRecord } = require('../epic/epicOutsideRead.cjs');
  const rec = await getEpicRecord(cwd, { id: epicId });
  return rec && typeof rec.title === 'string' ? rec.title : '';
}

/**
 * While Ambient is on, say '<title> needs you.' when an Epic chat turn ends
 * asking the human a question. At most one announcement per sessionId per 60 s.
 * sessionId is the chat id; epicId is the session's id, which the title and the needs entry go by.
 */
function wireNeedsYou({ svc, onNeedsInput, getEpicTitle = defaultGetEpicTitle, now = () => Date.now(), stamps = new Map() }) {
  const last = stamps;
  const inFlight = new Set();
  return onNeedsInput(async ({ sessionId, epicId = sessionId, cwd, text }) => {
    let marked = false;
    try {
      const st = svc.status();
      if (!st || !st.enabled) return;
      const t = now();
      for (const [k, v] of last) if (t - v >= ANNOUNCE_WINDOW_MS) last.delete(k);
      if (inFlight.has(sessionId)) return;
      const prev = last.get(sessionId);
      if (prev !== undefined && t - prev < ANNOUNCE_WINDOW_MS) return;
      inFlight.add(sessionId);
      marked = true;
      let title = '';
      try { title = String((await getEpicTitle(cwd, epicId)) || '').trim(); } catch { title = ''; }
      if (typeof svc.addNeeds === 'function') {
        const question = String(text || '').trim().slice(0, 140);
        try { svc.addNeeds({ epicId, title: title || 'A session', question }); } catch { /* */ }
      }
      await svc.say(`${title || 'A session'} needs you.`);
      last.set(sessionId, now());
    } catch (e) {
      console.warn(`[ambientIpc] needs-you: ${e && e.message}`);
    } finally {
      if (marked) inFlight.delete(sessionId);
    }
  });
}

/**
 * While Ambient is on, every desktop confirm-broker request becomes a pending
 * spoken confirmation ('<summary> — confirm?'); the service's answer settles the
 * broker. A broker settle from elsewhere (main-window dialog, countdown, stop)
 * clears the widget's pending entry. Returns { enable, disable }.
 */
function wireDesktopConfirm({ svc, getBroker }) {
  let offs = [];
  function disable() { for (const off of offs) { try { off(); } catch { /* */ } } offs = []; }
  function enable() {
    if (offs.length) return;
    let broker;
    try { broker = getBroker(); } catch { broker = null; }
    if (!broker || typeof broker.onRequest !== 'function') return;
    offs.push(broker.onRequest(({ confirmId, summary, countdownS }) => {
      svc.addExternalConfirm({
        confirmId,
        summary: `${String(summary || '').trim() || 'Desktop action'} — confirm?`,
        countdownS,
        onAnswer: (approved) => { try { broker.answer({ confirmId, approved: approved === true }); } catch { /* */ } },
      });
    }));
    if (typeof broker.onSettle === 'function') {
      offs.push(broker.onSettle(({ confirmId }) => { try { svc.cancelExternalConfirm(confirmId); } catch { /* */ } }));
    }
  }
  return { enable, disable };
}

function defaultGetBroker() { return require('../desktop/desktopAdminRoutes.cjs').getConfirmBroker(); }

function registerAmbientIpc(ipcMain, { schemas, getWindows, runtime, onNeedsInput, getEpicTitle, now, getConfirmBroker, getWidgetWindow, fitWindow, getMainWindow }) {
  const widgetWin = getWidgetWindow || (() => require('./ambientWindow.cjs').getAmbientWindow());
  const fit = fitWindow || ((w, size) => require('./ambientWindow.cjs').fitAmbientWindow(w, size));
  if (getWindows) runtime.attachPush(makePush(getWindows));
  const svc = runtime.service;
  const subscribe = onNeedsInput || require('../../chatRunner.cjs').onNeedsInput;
  wireNeedsYou({ svc, onNeedsInput: subscribe, getEpicTitle, now });
  const desk = wireDesktopConfirm({ svc, getBroker: getConfirmBroker || defaultGetBroker });
  const syncDesk = (on) => { if (on) desk.enable(); else desk.disable(); };
  if (typeof runtime.onEnabledChanged === 'function') runtime.onEnabledChanged(syncDesk);
  try { const st = svc.status(); if (st && st.enabled) desk.enable(); } catch { /* */ }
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

  handle('ambient:set-enabled', schemas.ambientSetEnabled, async ({ enabled }) =>
    require('./ambientBoot.cjs').persistAndApplyEnabled(runtime, enabled));
  handle('ambient:turn', schemas.ambientTurn, async (d) => svc.handleTurn(d));
  handle('ambient:stop', null, async () => { await svc.stop(); return { ok: true }; });
  handle('ambient:answer', schemas.ambientAnswer, async (d) => svc.answer(d));
  handle('ambient:status', null, async () => ({ ok: true, status: svc.status() }));
  handle('ambient:focus-report', schemas.ambientFocus, async ({ epicId }) => { svc.reportFocus(epicId); return { ok: true }; });
  handle('ambient:open-session', schemas.ambientOpenSession, async ({ epicId }) => {
    let w = null;
    try { w = getMainWindow ? getMainWindow() : null; } catch { w = null; }
    if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return { ok: false, reason: 'no-window' };
    try { if (typeof w.isMinimized === 'function' && w.isMinimized()) w.restore(); else if (typeof w.restore === 'function') w.restore(); } catch { /* */ }
    try { w.show(); } catch { /* */ }
    try { w.focus(); } catch { /* */ }
    try { require('../sendToRenderer.cjs').sendToWindow(w, 'ambient:focus-epic', { epicId }); } catch (e) { console.warn(`[ambientIpc] open-session push: ${e && e.message}`); }
    svc.reportFocus(epicId);
    return { ok: true };
  });
  handle('ambient:fit', schemas.ambientFit, async ({ width, height }) => {
    const w = widgetWin();
    const bounds = w ? fit(w, { width, height }) : null;
    return bounds ? { ok: true, bounds } : { ok: false, reason: 'no-window' };
  });
  handle('ambient:set-mode', schemas.ambientSetMode, async ({ mode }) => {
    const r = await runtime.writeSettings({ widget: { mode } });
    if (!r || !r.ok) return { ok: false, reason: 'settings-write-failed' };
    if (typeof svc.refresh === 'function') svc.refresh();
    return { ok: true, mode };
  });
  handle('ambient:speak-state', schemas.ambientSpeakState, async ({ speaking }) => { svc.speakState(speaking); return { ok: true }; });
}

module.exports = { registerAmbientIpc, makePush, wireNeedsYou, wireDesktopConfirm };
