'use strict';
/**
 * ambientService.cjs — the main-process Ambient Agent service. Owns state
 * (off/listening/thinking/acting/speaking) and runs each recorded human turn:
 * plain-code fast path (parseTurn) -> intent judge -> plan check (+ spoken
 * confirm gate) -> driver -> spoken reply. The model never decides control
 * flow; plain code validates every target against live state.
 */

/**
 * @typedef {Object} AmbientServiceDeps
 * @property {any} ledger  createTurnLedger() instance
 * @property {any} registry  createDriverRegistry() instance with builtin drivers
 * @property {(input: any, opts: any) => Promise<any>} judgeTurn
 * @property {(text: string) => any} parseTurn
 * @property {() => Array<{epicId: string, title: string, cwd: string}>} listSessions  from the active index
 * @property {() => string[]} [knownProjectCwds]  sync, cached known project cwds
 * @property {() => Array<{name: string, kind: string, summary?: string, sensitive?: boolean}>} listOps
 * @property {(name: string, op: any) => boolean} isAmbientAllowed
 * @property {() => {model?: string}} readSettings
 * @property {(channel: string, payload: any) => void} emit
 * @property {(text: string) => any} speak
 * @property {() => any} stopSpeaking
 * @property {() => number} now
 * @property {(fn: () => void, ms: number) => any} setTimeout
 * @property {(t: any) => void} [clearTimeout]
 * @property {() => Promise<string|null>} [newProjectParentDir]  where a spoken new_project goes
 */

const CONFIRM_MS = 30000;
const MAX_QUEUE = 3;
const MAX_LAST = 10;
const QUESTION_MS = 120000;
const STOP_BUDGET_MS = 1200;
const MAX_NEEDS = 5;
const DESKTOP_FALLBACK_SAY = 'Desktop control is not available here, so I can start a session for that.';
const ACTIVITY_MAP = { focus: 'Opening session', dictate: 'Sending prompt', new_session: 'Starting session', new_project: 'Creating project', desktop: 'Controlling the desktop' };
const speakFallbackMs = (text) => Math.max(4000, 90 * String(text || '').length);
const turnParse = require('./turnParse.cjs');
const { TURN_TEXT_MAX } = require('./turnLedger.cjs');

function defaultDeps() {
  const { createTurnLedger } = require('./turnLedger.cjs');
  const { createDriverRegistry } = require('./drivers.cjs');
  const { createBuiltinDrivers } = require('./builtinDrivers.cjs');
  const ledger = createTurnLedger();
  const registry = createDriverRegistry();
  for (const d of createBuiltinDrivers({ ledger })) registry.registerDriver(d);
  return {
    ledger,
    registry,
    judgeTurn: (...a) => require('./intent.cjs').judgeTurn(...a),
    parseTurn: (t) => require('./turnParse.cjs').parseTurn(t),
    listSessions: () => [],
    knownProjectCwds: () => [],
    listOps: () => [],
    isAmbientAllowed: (...a) => require('./ambientOps.cjs').isAmbientAllowed(...a),
    readSettings: () => require('./ambientSettings.cjs').readAmbientSettings(),
    emit: () => {},
    speak: () => {},
    stopSpeaking: () => {},
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t),
  };
}

/** @param {Partial<AmbientServiceDeps>} [input] */
function createAmbientService(input) {
  /** @type {AmbientServiceDeps} */
  const deps = /** @type {any} */ ({ ...(input && input.useDefaults ? defaultDeps() : {}), ...(input || {}) });
  const clearT = deps.clearTimeout || ((t) => { try { clearTimeout(t); } catch { /* */ } });

  let enabled = false;
  let state = 'off'; // base state; status() shows 'speaking' over it while speech is live
  /** @type {null | {summary: string, driver: string, step?: number, steps?: number}} */
  let activity = null;
  /** live utterances: {text, timer} */
  let speeches = [];
  /** @type {Array<{epicId: string, title: string, question: string, at: number}>} */
  let needs = [];
  let lastFocusedEpic = null;
  let drivers = [];
  let rawDrivers = [];
  const DRIVER_STATUS_TIMEOUT_MS = 2000;
  const lastTurns = [];
  /** @type {Array<{turnId: string, parsed: any, entry: any}>} */
  const queue = [];
  let running = false;
  let current = null; // { controller, gen }
  let gen = 0;
  /** FIFO of open confirmations; [0] is the one shown. */
  /** @type {Array<{confirmId: string, summary: string, at: number, ms: number, external: boolean, settle: (v: any) => void, cancel: () => void}>} */
  const confirms = [];
  let confirmSeq = 0;
  let drainPromise = Promise.resolve();

  const safe = (fn) => { try { const r = fn(); if (r && typeof r.catch === 'function') r.catch(() => {}); return r; } catch { return undefined; } };
  function emitStatus(entry) {
    safe(() => {
      const st = status();
      if (entry) st.entry = entry;
      deps.emit('ambient:status', st);
    });
  }
  function setState(s) {
    state = enabled ? s : 'off';
    if (state !== 'acting') activity = null;
    emitStatus();
  }
  function effState() { return enabled && speeches.length ? 'speaking' : state; }
  function clearSpeeches() { for (const sp of speeches) if (sp.timer != null) clearT(sp.timer); speeches = []; }
  function endSpeech(sp) {
    const i = speeches.indexOf(sp);
    if (i < 0) return;
    speeches.splice(i, 1);
    if (!speeches.length) { emitStatus(); maybeFinishOff(); }
  }
  /** Renderer TTS state: false = playback finished; ends every live utterance. */
  function speakState(on) {
    if (on !== false || !speeches.length) return;
    clearSpeeches();
    emitStatus();
    maybeFinishOff();
  }
  /** Pending farewell-off: { timer, resolve, promise } while 'Ambient is off.' plays. */
  let pendingOff = null;
  function maybeFinishOff() { if (pendingOff && !speeches.length) haltAll({ quiet: true }); }
  function sysEntry(text) { emitStatus({ at: deps.now(), who: 'agent', kind: 'system', text }); }
  function pushLast(e) { lastTurns.push(e); while (lastTurns.length > MAX_LAST) lastTurns.shift(); }

  /** Recently spoken texts, for stripping mic echo off voice turns. @type {{text: string, startedAt: number}[]} */
  const recentSpoken = [];
  const MAX_RECENT_SPOKEN = 5;
  function keptSpoken() {
    const now = deps.now();
    for (let i = recentSpoken.length - 1; i >= 0; i--) {
      const r = recentSpoken[i];
      if (now - r.startedAt > Math.max(20000, speakFallbackMs(r.text)) + 5000) recentSpoken.splice(i, 1);
    }
    return recentSpoken.map((r) => r.text);
  }

  /**
   * The model's own question (action 'none'), while it is the last thing said. A yes/no with nothing
   * pending answers it. Any other speech or a settled confirmation clears it, so a stray 'yes' meant
   * for a confirmation never reaches the model as an approval.
   * @type {null | {at: number}}
   */
  let openQuestion = null;
  function takeOpenQuestion() {
    const q = openQuestion;
    openQuestion = null;
    return !!q && deps.now() - q.at <= QUESTION_MS;
  }

  /** @param {{code?: string}} [meta]  code => a kind 'error' transcript entry */
  function speakOut(text, entry, meta) {
    openQuestion = null;
    if (!text) return;
    recentSpoken.push({ text, startedAt: deps.now() });
    while (recentSpoken.length > MAX_RECENT_SPOKEN) recentSpoken.shift();
    if (entry) entry.say = text; else pushLast({ at: deps.now(), source: 'agent', text: '', say: text });
    if (enabled) {
      const sp = { text, timer: null };
      speeches.push(sp);
      sp.timer = safe(() => deps.setTimeout(() => endSpeech(sp), speakFallbackMs(text)));
    }
    safe(() => deps.speak(text));
    const e = { at: deps.now(), who: 'agent', kind: meta && meta.code ? 'error' : 'agent', text };
    if (meta && meta.code) e.code = meta.code;
    emitStatus(e);
  }

  function audit(turnId, action, ok, say) {
    safe(() => deps.ledger.audit({ kind: 'action', turnId, action, ok, say }));
  }

  function refreshDrivers() {
    return safe(() => Promise.resolve(deps.registry.listDrivers()).then((l) => {
      rawDrivers = (Array.isArray(l) ? l : []).filter((d) => d && typeof d === 'object');
      drivers = rawDrivers.map((d) => (d.reason !== undefined ? { id: d.id, ready: d.ready, reason: d.reason } : { id: d.id, ready: d.ready }));
      emitStatus();
    }));
  }

  // Re-reads driver status (bounded by the registry's 2 s status timeout) so desktop modes are current.
  async function refreshDriversBounded() {
    let t;
    try {
      await Promise.race([
        Promise.resolve(refreshDrivers()),
        new Promise((resolve) => { t = deps.setTimeout(resolve, DRIVER_STATUS_TIMEOUT_MS); }),
      ]);
    } catch { /* keep the previous driver list */ } finally { if (t !== undefined) clearT(t); }
  }

  // Richer driver list for the intent judge only; status().drivers keeps its slim shape.
  function judgeDrivers() {
    return rawDrivers.map((d) => {
      const out = { id: d.id };
      if (typeof d.title === 'string') out.title = d.title;
      out.ready = d.ready;
      if (d.reason !== undefined) out.reason = d.reason;
      if (Array.isArray(d.modes)) out.modes = d.modes.filter((m) => typeof m === 'string');
      if (typeof d.driveNote === 'string') out.driveNote = d.driveNote;
      if (typeof d.permissionNote === 'string') out.permissionNote = d.permissionNote;
      const acts = safe(() => {
        const drv = typeof deps.registry.getDriver === 'function' ? deps.registry.getDriver(d.id) : null;
        if (!drv || typeof drv.actions !== 'function') return undefined;
        const a = drv.actions();
        return Array.isArray(a) ? a.filter((x) => x && typeof x === 'object').map((x) => ({ name: x.name, summary: x.summary })) : undefined;
      });
      if (acts) out.actions = acts;
      return out;
    });
  }

  function status() {
    const es = effState();
    const st = { enabled: enabled && !pendingOff, state: pendingOff ? 'off' : es, drivers: drivers.slice(), lastTurns: lastTurns.map((t) => ({ ...t })) };
    const c = confirms[0];
    if (pendingOff) st.pendingOff = true;
    else if (es === 'speaking') st.speaking = { text: speeches[speeches.length - 1].text };
    if (es === 'acting' && activity) st.activity = { ...activity };
    st.needs = needs.map(({ epicId, title, question }) => ({ epicId, title, question }));
    const ws = safe(() => deps.readSettings());
    if (ws && ws.widget) st.widget = { ...ws.widget };
    if (c) st.pending = { confirmId: c.confirmId, summary: c.summary, countdownS: Math.max(0, Math.ceil((c.at + c.ms - deps.now()) / 1000)) };
    return st;
  }

  /** Settle (false) every confirmation matching pred; shows the next head if the head went. */
  function denyWhere(pred) {
    // queued ones first (silently), then the head, so only a surviving next one is spoken
    for (const c of confirms.slice().reverse()) if (pred(c)) c.settle(false);
  }
  function denyPending() { denyWhere(() => true); }

  function showHead() {
    const c = confirms[0];
    if (c) speakOut(c.summary);
    emitStatus();
  }

  function removeConfirm(confirmId) {
    const i = confirms.findIndex((c) => c.confirmId === confirmId);
    if (i < 0) return false;
    confirms.splice(i, 1);
    openQuestion = null;
    if (i === 0) showHead();
    return true;
  }

  /** Queue a confirmation (FIFO); speaks its summary when it reaches the head; resolves <= ms after the request. */
  function askConfirm(summary, ms = CONFIRM_MS, onAnswer, opts = {}) {
    const confirmId = opts.confirmId || ('c' + (++confirmSeq));
    let timer = null;
    let quiet = false;
    let done = false;
    const out = { confirmId, promise: /** @type {Promise<boolean>} */ (Promise.resolve(false)), timedOut: false };
    const p = new Promise((resolve) => {
      const settle = (v) => {
        if (done) return;
        done = true;
        if (timer !== null) clearT(timer);
        resolve(v === true);
        removeConfirm(confirmId);
      };
      confirms.push({ confirmId, summary, at: deps.now(), ms, external: !!opts.external, settle, cancel: () => { quiet = true; settle(false); } });
      timer = deps.setTimeout(() => { if (!done) out.timedOut = true; settle(false); }, ms);
    });
    if (confirms.length === 1) showHead();
    else emitStatus();
    if (onAnswer) p.then((v) => { if (!quiet) safe(() => onAnswer(v)); });
    out.promise = p;
    return out;
  }

  function answer({ confirmId, approved } = /** @type {any} */ ({})) {
    const c = confirms[0];
    if (!c || (confirmId && c.confirmId !== confirmId)) return { ok: false, reason: 'no-pending' };
    c.settle(approved === true);
    return { ok: true };
  }

  function addExternalConfirm({ confirmId, summary, countdownS, onAnswer } = /** @type {any} */ ({})) {
    const ms = Math.max(1, Number(countdownS) || 30) * 1000;
    const id = (confirmId && !confirms.some((c) => c.confirmId === confirmId)) ? String(confirmId) : undefined;
    const c = askConfirm(String(summary || 'Confirm?'), ms, onAnswer, { confirmId: id, external: true });
    return { ok: true, confirmId: c.confirmId };
  }

  /** Settled elsewhere (e.g. main-window dialog): drop the entry (shown or queued) without calling onAnswer. */
  function cancelExternalConfirm(confirmId) {
    const c = confirmId ? confirms.find((x) => x.confirmId === confirmId) : null;
    if (!c) return { ok: false, reason: 'no-pending' };
    c.cancel();
    emitStatus();
    return { ok: true };
  }

  function say(text) { if (typeof text === 'string' && text) speakOut(text); }
  function reportFocus(epicId) { if (typeof epicId === 'string' && epicId) { lastFocusedEpic = epicId; removeNeeds(epicId); } }

  function addNeeds({ epicId, title, question } = /** @type {any} */ ({})) {
    if (typeof epicId !== 'string' || !epicId) return { ok: false, reason: 'invalid-input' };
    needs = needs.filter((n) => n.epicId !== epicId);
    needs.unshift({ epicId, title: String(title || ''), question: String(question || '').slice(0, 140), at: deps.now() });
    if (needs.length > MAX_NEEDS) needs.length = MAX_NEEDS;
    emitStatus();
    return { ok: true };
  }
  function removeNeeds(epicId) {
    const n = needs.length;
    needs = needs.filter((x) => x.epicId !== epicId);
    if (needs.length !== n) emitStatus();
  }

  /** Owner Stop: halt everything and log it. */
  function stop() { return haltAll({ quiet: false }); }

  /** Shared halt; quiet = farewell completion (no 'Stopped' entry). */
  function haltAll({ quiet }) {
    gen += 1;
    if (current) safe(() => current.controller.abort());
    queue.length = 0;
    openQuestion = null;
    const hadConfirm = confirms.length > 0;
    denyPending();
    safe(() => deps.stopSpeaking());
    clearSpeeches();
    if (!quiet) sysEntry(hadConfirm ? 'Stopped · confirm denied' : 'Stopped');
    const stopAll = Promise.resolve(safe(() => deps.registry.stopAll())).catch(() => {});
    if (pendingOff) {
      const p = pendingOff; pendingOff = null;
      if (p.timer != null) clearT(p.timer);
      enabled = false; setState('off');
      p.resolve(true);
    }
    if (enabled) setState('listening');
    return Promise.race([stopAll, new Promise((r) => deps.setTimeout(r, STOP_BUDGET_MS))]).then(() => { if (enabled && !running) setState('listening'); });
  }

  function setEnabled(on, { silent = false, farewell = '' } = {}) {
    if (on && pendingOff) {
      const p = pendingOff; pendingOff = null;
      if (p.timer != null) clearT(p.timer);
      p.resolve(false);
      emitStatus();
    } else if (!on && farewell && pendingOff) {
      return { ...status(), offDone: pendingOff.promise };
    } else if (!on && farewell && enabled) {
      /** @type {any} */
      const p = { timer: null, resolve: null, promise: null };
      p.promise = new Promise((r) => { p.resolve = r; });
      pendingOff = p;
      speakOut(String(farewell));
      if (pendingOff === p) p.timer = safe(() => deps.setTimeout(() => { if (pendingOff === p) haltAll({ quiet: true }); }, Math.min(8000, speakFallbackMs(farewell))));
      emitStatus();
      return { ...status(), offDone: p.promise };
    } else if (on && !enabled) {
      enabled = true; setState('listening'); refreshDrivers();
      if (!silent) speakOut('Ambient is on.');
    } else if (!on && enabled) {
      // a plain off racing a pending farewell completes it quietly (no 'Stopped' entry)
      if (pendingOff) haltAll({ quiet: true }); else stop();
      enabled = false; setState('off');
    }
    return status();
  }

  function projectCwds() { const l = safe(() => deps.knownProjectCwds()); return Array.isArray(l) ? l.filter((c) => typeof c === 'string' && c) : []; }
  function projects() { const path = require('path'); return projectCwds().map((cwd) => ({ cwd, name: path.basename(cwd.replace(/\/+$/, '')) || cwd })); }
  function sessions() { const l = safe(() => deps.listSessions()); return Array.isArray(l) ? l : []; }

  /** Run a driver action; never throws. */
  function activityFor(item, driverId, action, label) {
    const judged = typeof item.judgeSay === 'string' ? item.judgeSay.trim() : '';
    const key = driverId === 'desktop' ? 'desktop' : action.name;
    const summary = (judged || (label.startsWith('op:') ? 'Running ' + label.slice(3) : ACTIVITY_MAP[key] || 'Working')).slice(0, 60);
    const app = action.args && typeof action.args.app === 'string' && action.args.app ? action.args.app : '';
    const driver = driverId === 'desktop' ? (app ? 'Desktop · ' + app : 'Desktop') : 'Session Manager';
    return { summary, driver };
  }

  async function runDriver(item, driverId, action, label, confirmed) {
    const { turnId, entry } = item;
    const d = safe(() => deps.registry.getDriver(driverId));
    if (!d) { speakOut('That is not available.', entry, { code: 'driver-unavailable' }); audit(turnId, label, false, 'That is not available.'); return; }
    if (driverId === 'session' && action.name === 'dictate') removeNeeds(action.args.epicId);
    activity = activityFor(item, driverId, action, label);
    setState('acting');
    let r;
    let threw = false;
    try {
      r = await d.run(action, {
        turnId,
        signal: current.controller.signal,
        confirm: async (s) => (confirmed ? true : askConfirm(s).promise),
        say: (t) => speakOut(t),
        progress: (p) => {
          if (!activity || !p || typeof p !== 'object') return;
          if (Number.isFinite(p.step)) activity.step = Number(p.step);
          if (Number.isFinite(p.steps)) activity.steps = Number(p.steps);
          emitStatus();
        },
      });
    } catch { threw = true; r = { ok: false, say: 'That did not work.' }; }
    if (current.controller.signal.aborted) return;
    const ok = !!(r && r.ok === true);
    if (ok && r.silent === true) { audit(turnId, label, true, typeof r.say === 'string' ? r.say : ''); return; }
    const sayText = (r && typeof r.say === 'string' && r.say) || (ok ? 'Done.' : 'That did not work.');
    if (ok && driverId === 'session' && action.name === 'focus') { lastFocusedEpic = action.args.epicId; removeNeeds(action.args.epicId); }
    const code = ok ? undefined : threw ? 'driver-error'
      : (r && typeof r.reason === 'string' && r.reason) || (r && typeof r.error === 'string' && r.error)
        || (r && r.detail && typeof r.detail.reason === 'string' && r.detail.reason) || 'driver-failed';
    speakOut(sayText, entry, code ? { code } : undefined);
    audit(turnId, label, ok, sayText);
  }

  function confirmQuestion(summary) {
    const SUFFIX = ' — say confirm or deny.';
    const t = String(summary || '').trim();
    if (t.endsWith(SUFFIX)) return t;
    const base = t.replace(/[.?!]+$/, '').trim();
    return (base || 'Please confirm') + SUFFIX;
  }

  async function gate(item, summary) {
    const c = askConfirm(confirmQuestion(summary));
    const yes = await c.promise;
    if (!yes && !current.controller.signal.aborted) {
      const msg = c.timedOut ? 'No answer, so I cancelled. Say it again when ready.' : 'Cancelled.';
      speakOut(msg, item.entry); audit(item.turnId, 'confirm', false, msg);
    }
    return yes && !current.controller.signal.aborted;
  }

  function findTarget(name) {
    const n = String(name).toLowerCase().trim();
    const s = sessions().find((x) => String(x.title || '').toLowerCase().trim() === n);
    return s ? s.epicId : null;
  }

  async function doDictate(item, epicId, text, needConfirm) {
    if (needConfirm) {
      const s = sessions().find((x) => x.epicId === epicId);
      if (!(await gate(item, `Send to ${s ? s.title : 'that session'}: "${text.slice(0, 80)}"?`))) return;
    }
    await runDriver(item, 'session', { name: 'dictate', args: { epicId, text } }, 'dictate', true);
  }

  async function processAgent(item) {
    const { turnId, parsed, entry } = item;
    const myGen = gen;
    setState('thinking');
    const opsAll = safe(() => deps.listOps());
    const ops = (Array.isArray(opsAll) ? opsAll : []).filter((o) => o && safe(() => deps.isAmbientAllowed(o.name, o)) === true);
    const settings = safe(() => deps.readSettings()) || {};
    let res;
    try {
      res = await deps.judgeTurn(
        { text: parsed.text, history: lastTurns.slice(0, -1).filter((t) => !t.ignored).map((t) => ({ source: t.source, text: t.text, say: t.say })), ops, sessions: sessions(), projects: projects(), drivers: judgeDrivers() },
        { model: settings.model, signal: current.controller.signal },
      );
    } catch { res = { say: "Sorry, I couldn't reach the model.", action: { kind: 'none' }, error: 'intent-failed' }; }
    if (myGen !== gen || current.controller.signal.aborted) return;
    if (!res || res.error || !res.action) {
      const s = (res && res.say) || "I didn't catch that.";
      speakOut(s, entry, { code: (res && typeof res.error === 'string' && res.error) || 'not-understood' }); audit(turnId, 'judge', false, s); return;
    }
    const a = res.action;
    if (typeof res.say === 'string') item.judgeSay = res.say;
    const live = sessions();
    const fail = (s, code) => { speakOut(s, entry, { code }); audit(turnId, a.kind, false, s); };
    switch (a.kind) {
      case 'none':
        speakOut(res.say, entry);
        if (typeof res.say === 'string' && res.say.trim().endsWith('?')) openQuestion = { at: deps.now() };
        audit(turnId, 'none', true, res.say); return;
      case 'ignore':
        // Background speech: silent for voice turns only (no speak, no agent entry, kept out of HISTORY).
        if (entry && entry.source === 'voice') { entry.ignored = true; audit(turnId, 'ignore', true, ''); return; }
        speakOut("I didn't catch that.", entry); audit(turnId, 'ignore', true, "I didn't catch that."); return;
      case 'focus':
        if (!live.some((s) => s.epicId === a.epicId)) return fail("I don't know that session.", 'unknown-session');
        return runDriver(item, 'session', { name: 'focus', args: { epicId: a.epicId } }, 'focus', true);
      case 'dictate':
        if (!live.some((s) => s.epicId === a.epicId)) return fail("I don't know that session.", 'unknown-session');
        return doDictate(item, a.epicId, a.text, a.epicId !== lastFocusedEpic || a.unsure === true);
      case 'new_session': {
        const rc = require('./builtinDrivers.cjs').resolveProjectCwd(a.cwd, projectCwds());
        if (!rc.ok) return fail(rc.say, 'unknown-project');
        let ask = res.say;
        if (a.fallbackFor === 'desktop') {
          await refreshDriversBounded();
          if (myGen !== gen || current.controller.signal.aborted) return;
          const desk = rawDrivers.find((d) => d.id === 'desktop');
          if (desk && (desk.ready === false || (Array.isArray(desk.modes) && !desk.modes.includes('drive')))) {
            ask = `${DESKTOP_FALLBACK_SAY} ${String(res.say || '').trim()}`.trim();
          }
        }
        if (!(await gate(item, ask))) return;
        const args = { cwd: rc.cwd, prompt: a.prompt || parsed.text };
        if (a.agentType) args.agentType = a.agentType;
        if (a.tag) args.tag = a.tag;
        return runDriver(item, 'session', { name: 'new_session', args }, 'new_session', true);
      }
      case 'new_project': {
        const vn = require('../projectFolder.cjs').validateProjectName(a.name);
        if (!vn.ok) return fail(`I can't use that name: ${vn.error}`, 'invalid-name');
        let parent = null;
        try { parent = deps.newProjectParentDir ? await deps.newProjectParentDir() : null; } catch { parent = null; }
        if (myGen !== gen || current.controller.signal.aborted) return;
        if (!parent) return fail("I don't know where to put new projects.", 'no-projects-dir');
        const folder = require('path').join(parent, vn.name);
        if (!(await gate(item, `Create the new project folder ${folder} and start a session in it?`))) return;
        const args = { name: vn.name, parentDir: parent };
        if (a.prompt) args.prompt = a.prompt;
        return runDriver(item, 'session', { name: 'new_project', args }, 'new_project', true);
      }
      case 'desktop':
        if (a.mode === 'drive') {
          await refreshDriversBounded();
          const desk = rawDrivers.find((d) => d.id === 'desktop');
          if (desk && Array.isArray(desk.modes) && !desk.modes.includes('drive')) {
            const why = typeof desk.driveNote === 'string' && desk.driveNote ? desk.driveNote : 'Desktop control cannot click or type on this desktop.';
            return fail(why, 'drive-unavailable');
          }
        }
        if (a.mode !== 'guide' && !(await gate(item, res.say))) return;
        return runDriver(item, 'desktop', { name: 'task', args: { text: a.text, mode: a.mode, ...(typeof a.app === 'string' && a.app ? { app: a.app } : {}) } }, 'desktop', true);
      case 'op': {
        const op = ops.find((o) => o.name === a.op);
        if (!op) return fail('That operation is not allowed by voice.', 'op-not-allowed');
        const oa = a.args && typeof a.args === 'object' ? a.args : {};
        // Entries that are not objects are left for the op's own schema to refuse.
        const targets = [oa, ...(Array.isArray(oa.epics) ? oa.epics.filter((e) => e && typeof e === 'object') : [])];
        const unknown = targets.some((t) => (typeof t.epicId === 'string' && !live.some((s) => s.epicId === t.epicId))
          || (typeof t.cwd === 'string' && !live.some((s) => s.cwd === t.cwd)));
        if (unknown) return fail("I don't know that session.", 'unknown-session');
        if (op.kind === 'set' && !(await gate(item, res.say))) return;
        return runDriver(item, 'sm', { name: 'op', args: { op: a.op, args: a.args, kind: op.kind } }, 'op:' + a.op, true);
      }
      default: return fail("I didn't catch that.", 'not-understood');
    }
  }

  async function processItem(item) {
    current = { controller: new AbortController(), gen };
    try {
      if (item.parsed.kind === 'dictate') {
        const p = item.parsed;
        const epicId = p.target ? findTarget(p.target) : lastFocusedEpic;
        if (!epicId) { speakOut('Which session?', item.entry, { code: 'unknown-session' }); audit(item.turnId, 'dictate', false, 'Which session?'); return; }
        await doDictate(item, epicId, p.text, false);
      } else {
        await processAgent(item);
      }
    } catch {
      speakOut('That did not work.', item.entry, { code: 'internal-error' });
    } finally {
      if (enabled && state !== 'off') setState('listening');
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length && enabled) await processItem(queue.shift());
    } finally { running = false; current = null; }
  }

  function handleTurn({ source, text } = /** @type {any} */ ({})) {
    if (!enabled || pendingOff) return { ok: false, reason: 'ambient-off' };
    // Strip the agent's own words first: the ledger is the human evidence for set operations.
    // Empty, over-long or non-string text goes to recordTurn as is, which refuses it.
    let heard = typeof text === 'string' ? text.trim() : text;
    if (source === 'voice' && typeof heard === 'string' && heard && heard.length <= TURN_TEXT_MAX) {
      const raw = heard;
      const kept = keptSpoken();
      const stripped = safe(() => turnParse.stripEcho(raw, kept));
      if (typeof stripped === 'string') heard = stripped;
      // Audit only: dropped words must never become a recorded turn.
      if (!heard) { audit(null, 'echo-dropped', true, raw); return { ok: true }; }
    }
    const turnId = safe(() => deps.ledger.recordTurn({ source, text: heard }));
    if (!turnId) return { ok: false, reason: 'invalid-turn' };
    const entry = { at: deps.now(), source, text: String(heard).trim(), say: '' };
    pushLast(entry);
    emitStatus({ at: entry.at, who: 'you', kind: 'you', text: entry.text, source: source === 'typed' ? 'typed' : 'voice' });
    let parsed = safe(() => deps.parseTurn(heard)) || { kind: 'empty' };
    if (source === 'voice' && parsed.kind === 'agent' && confirms.length) {
      const tail = safe(() => turnParse.answerTail(heard));
      if (tail === 'confirm' || tail === 'deny') parsed = { kind: tail };
    }
    // A yes to the agent's own question goes to the model as a normal turn; the confirm gate still applies.
    let declined = false;
    if ((parsed.kind === 'confirm' || parsed.kind === 'deny') && !confirms.length && takeOpenQuestion()) {
      if (parsed.kind === 'confirm') parsed = { kind: 'agent', text: entry.text };
      else declined = true;
    }
    switch (parsed.kind) {
      case 'stop': stop(); audit(turnId, 'stop', true, ''); break;
      case 'confirm': case 'deny':
        if (confirms.length) { answer({ confirmId: confirms[0].confirmId, approved: parsed.kind === 'confirm' }); audit(turnId, parsed.kind, true, ''); } else if (declined) { speakOut("Okay, I won't.", entry); audit(turnId, 'deny', true, "Okay, I won't."); } else speakOut('Nothing to confirm.', entry);
        break;
      case 'agent': case 'dictate':
        if (parsed.kind === 'agent') denyWhere((c) => !c.external);
        queue.push({ turnId, parsed, entry });
        if (queue.length > MAX_QUEUE) { queue.shift(); speakOut('Dropped one request.'); }
        if (!running) drainPromise = drain();
        break;
      default: break;
    }
    return { ok: true, turnId };
  }

  /** Test hook: resolves when the queue has drained. */
  async function idle() { while (running) await drainPromise; }

  /** Re-push status (e.g. after widget mode/corner persisted). */
  function refresh() { emitStatus(); }

  return { setEnabled, handleTurn, speakState, refresh, addNeeds, answer, addExternalConfirm, cancelExternalConfirm, say, reportFocus, stop, status, idle };
}

module.exports = { createAmbientService, defaultDeps, CONFIRM_MS };

/** Process-wide singleton (set by main at boot; read by agentOps/ops/ambient.cjs). */
let singleton = null;
function getAmbientService() { return singleton; }
function setAmbientService(svc) { singleton = svc || null; }
module.exports.getAmbientService = getAmbientService;
module.exports.setAmbientService = setAmbientService;
