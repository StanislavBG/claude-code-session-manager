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
 * @property {() => Array<{name: string, kind: string, summary?: string, sensitive?: boolean}>} listOps
 * @property {(name: string, op: any) => boolean} isAmbientAllowed
 * @property {() => {model?: string}} readSettings
 * @property {(channel: string, payload: any) => void} emit
 * @property {(text: string) => any} speak
 * @property {() => any} stopSpeaking
 * @property {() => number} now
 * @property {(fn: () => void, ms: number) => any} setTimeout
 * @property {(t: any) => void} [clearTimeout]
 */

const CONFIRM_MS = 30000;
const MAX_QUEUE = 3;
const MAX_LAST = 10;
const STOP_BUDGET_MS = 1200;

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
  let state = 'off';
  let lastFocusedEpic = null;
  let drivers = [];
  const lastTurns = [];
  /** @type {Array<{turnId: string, parsed: any, entry: any}>} */
  const queue = [];
  let running = false;
  let current = null; // { controller, gen }
  let gen = 0;
  let pending = null; // { confirmId, settle(bool) }
  let confirmSeq = 0;
  let drainPromise = Promise.resolve();

  const safe = (fn) => { try { const r = fn(); if (r && typeof r.catch === 'function') r.catch(() => {}); return r; } catch { return undefined; } };
  function emitStatus() { safe(() => deps.emit('ambient:status', status())); }
  function setState(s) { state = enabled ? s : 'off'; emitStatus(); }
  function pushLast(e) { lastTurns.push(e); while (lastTurns.length > MAX_LAST) lastTurns.shift(); }

  function speakOut(text, entry) {
    if (!text) return;
    if (entry) entry.say = text; else pushLast({ at: deps.now(), source: 'agent', text: '', say: text });
    const prev = state;
    if (enabled) setState('speaking');
    safe(() => deps.speak(text));
    if (enabled && state === 'speaking') setState(prev === 'speaking' ? 'listening' : prev);
  }

  function audit(turnId, action, ok, say) {
    safe(() => deps.ledger.audit({ kind: 'action', turnId, action, ok, say }));
  }

  function refreshDrivers() {
    safe(() => Promise.resolve(deps.registry.listDrivers()).then((l) => {
      drivers = (Array.isArray(l) ? l : []).map((d) => (d.reason !== undefined ? { id: d.id, ready: d.ready, reason: d.reason } : { id: d.id, ready: d.ready }));
      emitStatus();
    }));
  }

  function status() {
    return { enabled, state, drivers: drivers.slice(), lastTurns: lastTurns.map((t) => ({ ...t })) };
  }

  function denyPending() {
    if (pending) { const p = pending; pending = null; p.settle(false); }
  }

  /** Speak a summary and wait <= ms for answer(). */
  function askConfirm(summary, ms = CONFIRM_MS, onAnswer) {
    denyPending();
    const confirmId = 'c' + (++confirmSeq);
    let timer = null;
    let quiet = false;
    const p = new Promise((resolve) => {
      const settle = (v) => {
        if (timer !== null) clearT(timer);
        if (pending && pending.confirmId === confirmId) pending = null;
        resolve(v === true);
      };
      pending = { confirmId, settle, cancel: () => { quiet = true; settle(false); } };
      timer = deps.setTimeout(() => settle(false), ms);
    });
    speakOut(summary);
    if (onAnswer) p.then((v) => { if (!quiet) safe(() => onAnswer(v)); });
    return { confirmId, promise: p };
  }

  function answer({ confirmId, approved } = /** @type {any} */ ({})) {
    if (!pending || (confirmId && pending.confirmId !== confirmId)) return { ok: false, reason: 'no-pending' };
    const p = pending; pending = null; p.settle(approved === true);
    return { ok: true };
  }

  function addExternalConfirm({ confirmId, summary, countdownS, onAnswer } = /** @type {any} */ ({})) {
    const ms = Math.max(1, Number(countdownS) || 30) * 1000;
    const c = askConfirm(String(summary || 'Confirm?'), ms, onAnswer);
    if (confirmId && pending && pending.confirmId === c.confirmId) pending.confirmId = confirmId;
    return { ok: true, confirmId: confirmId || c.confirmId };
  }

  /** Settled elsewhere (e.g. main-window dialog): drop the pending entry without calling onAnswer. */
  function cancelExternalConfirm(confirmId) {
    if (!pending || !confirmId || pending.confirmId !== confirmId) return { ok: false, reason: 'no-pending' };
    const p = pending; pending = null; p.cancel();
    emitStatus();
    return { ok: true };
  }

  function say(text) { if (typeof text === 'string' && text) speakOut(text); }
  function reportFocus(epicId) { if (typeof epicId === 'string' && epicId) lastFocusedEpic = epicId; }

  function stop() {
    gen += 1;
    if (current) safe(() => current.controller.abort());
    queue.length = 0;
    denyPending();
    safe(() => deps.stopSpeaking());
    const stopAll = Promise.resolve(safe(() => deps.registry.stopAll())).catch(() => {});
    if (enabled) setState('listening');
    return Promise.race([stopAll, new Promise((r) => deps.setTimeout(r, STOP_BUDGET_MS))]).then(() => { if (enabled && !running) setState('listening'); });
  }

  function setEnabled(on, { silent = false } = {}) {
    if (on && !enabled) {
      enabled = true; setState('listening'); refreshDrivers();
      if (!silent) speakOut('Ambient is on.');
    } else if (!on && enabled) {
      stop();
      enabled = false; setState('off');
    }
    return status();
  }

  function sessions() { const l = safe(() => deps.listSessions()); return Array.isArray(l) ? l : []; }

  /** Run a driver action; never throws. */
  async function runDriver(item, driverId, action, label, confirmed) {
    const { turnId, entry } = item;
    const d = safe(() => deps.registry.getDriver(driverId));
    if (!d) { speakOut('That is not available.', entry); audit(turnId, label, false, 'That is not available.'); return; }
    setState('acting');
    let r;
    try {
      r = await d.run(action, {
        turnId,
        signal: current.controller.signal,
        confirm: async (s) => (confirmed ? true : askConfirm(s).promise),
        say: (t) => speakOut(t),
      });
    } catch { r = { ok: false, say: 'That did not work.' }; }
    if (current.controller.signal.aborted) return;
    const ok = !!(r && r.ok === true);
    const sayText = (r && typeof r.say === 'string' && r.say) || (ok ? 'Done.' : 'That did not work.');
    if (ok && driverId === 'session' && action.name === 'focus') lastFocusedEpic = action.args.epicId;
    speakOut(sayText, entry);
    audit(turnId, label, ok, sayText);
  }

  async function gate(item, summary) {
    const c = askConfirm(summary);
    const yes = await c.promise;
    if (!yes && !current.controller.signal.aborted) { speakOut('Cancelled.', item.entry); audit(item.turnId, 'confirm', false, 'Cancelled.'); }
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
        { text: parsed.text, history: lastTurns.slice(0, -1).map((t) => ({ source: t.source, text: t.text, say: t.say })), ops, sessions: sessions(), drivers },
        { model: settings.model, signal: current.controller.signal },
      );
    } catch { res = { say: "Sorry, I couldn't reach the model.", action: { kind: 'none' }, error: 'intent-failed' }; }
    if (myGen !== gen || current.controller.signal.aborted) return;
    if (!res || res.error || !res.action) {
      const s = (res && res.say) || "I didn't catch that.";
      speakOut(s, entry); audit(turnId, 'judge', false, s); return;
    }
    const a = res.action;
    const live = sessions();
    const fail = (s) => { speakOut(s, entry); audit(turnId, a.kind, false, s); };
    switch (a.kind) {
      case 'none': speakOut(res.say, entry); audit(turnId, 'none', true, res.say); return;
      case 'focus':
        if (!live.some((s) => s.epicId === a.epicId)) return fail("I don't know that session.");
        return runDriver(item, 'session', { name: 'focus', args: { epicId: a.epicId } }, 'focus', true);
      case 'dictate':
        if (!live.some((s) => s.epicId === a.epicId)) return fail("I don't know that session.");
        return doDictate(item, a.epicId, a.text, a.epicId !== lastFocusedEpic);
      case 'new_session': {
        if (!live.some((s) => s.cwd === a.cwd)) return fail("I don't know that project.");
        if (!(await gate(item, res.say))) return;
        const args = { cwd: a.cwd, prompt: a.prompt || parsed.text };
        if (a.agentType) args.agentType = a.agentType;
        if (a.tag) args.tag = a.tag;
        return runDriver(item, 'session', { name: 'new_session', args }, 'new_session', true);
      }
      case 'desktop':
        if (a.mode !== 'guide' && !(await gate(item, res.say))) return;
        return runDriver(item, 'desktop', { name: 'task', args: { text: a.text, mode: a.mode } }, 'desktop', true);
      case 'op': {
        const op = ops.find((o) => o.name === a.op);
        if (!op) return fail('That operation is not allowed by voice.');
        if (op.kind === 'set' && !(await gate(item, res.say))) return;
        return runDriver(item, 'sm', { name: 'op', args: { op: a.op, args: a.args } }, 'op:' + a.op, true);
      }
      default: return fail("I didn't catch that.");
    }
  }

  async function processItem(item) {
    current = { controller: new AbortController(), gen };
    try {
      if (item.parsed.kind === 'dictate') {
        const p = item.parsed;
        const epicId = p.target ? findTarget(p.target) : lastFocusedEpic;
        if (!epicId) { speakOut('Which session?', item.entry); audit(item.turnId, 'dictate', false, 'Which session?'); return; }
        await doDictate(item, epicId, p.text, false);
      } else {
        await processAgent(item);
      }
    } catch {
      speakOut('That did not work.', item.entry);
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
    if (!enabled) return { ok: false, reason: 'ambient-off' };
    const turnId = safe(() => deps.ledger.recordTurn({ source, text }));
    if (!turnId) return { ok: false, reason: 'invalid-turn' };
    const entry = { at: deps.now(), source, text: String(text).trim(), say: '' };
    pushLast(entry);
    const parsed = safe(() => deps.parseTurn(text)) || { kind: 'empty' };
    switch (parsed.kind) {
      case 'stop': stop(); audit(turnId, 'stop', true, ''); break;
      case 'confirm': case 'deny':
        if (pending) { answer({ confirmId: pending.confirmId, approved: parsed.kind === 'confirm' }); audit(turnId, parsed.kind, true, ''); } else speakOut('Nothing to confirm.', entry);
        break;
      case 'agent': case 'dictate':
        if (parsed.kind === 'agent') denyPending();
        queue.push({ turnId, parsed, entry });
        if (queue.length > MAX_QUEUE) { queue.shift(); speakOut('Dropped one request.'); }
        if (!running) drainPromise = drain();
        break;
      default: break;
    }
    emitStatus();
    return { ok: true, turnId };
  }

  /** Test hook: resolves when the queue has drained. */
  async function idle() { while (running) await drainPromise; }

  return { setEnabled, handleTurn, answer, addExternalConfirm, cancelExternalConfirm, say, reportFocus, stop, status, idle };
}

module.exports = { createAmbientService, defaultDeps, CONFIRM_MS };

/** Process-wide singleton (set by main at boot; read by agentOps/ops/ambient.cjs). */
let singleton = null;
function getAmbientService() { return singleton; }
function setAmbientService(svc) { singleton = svc || null; }
module.exports.getAmbientService = getAmbientService;
module.exports.setAmbientService = setAmbientService;
