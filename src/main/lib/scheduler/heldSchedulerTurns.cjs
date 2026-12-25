'use strict';

/**
 * heldSchedulerTurns.cjs — the one place that decides whether a scheduler-started
 * chat turn (origin 'scheduler': PLAN SETTLED digests, job notices, auto-start
 * follow-ups) may start under the usage hold, and that keeps every message durably
 * until its send is accepted.
 *
 * Order: store, send, apply the result. So an app stop at any point leaves the message
 * in the store, marked as one that may have run; it is resent with a repeat warning.
 * - A first send: begin() stores the message, the caller sends it, finish() applies the
 *   result (cancel() when the caller did not send it).
 * - A resend: drain() does the same for each tab in turn, with all the tab's waiting
 *   messages as one coalesced prompt, oldest first.
 * - Before a drain the caller may give entries of due() to someone else: take() removes
 *   one, restore() puts it back.
 * - defer() only stores: a message the usage hold stopped, or one whose first send, made
 *   without begin, got no answer (reason 'unconfirmed-send').
 *
 * Store: schedulerPaths.heldSchedulerTurnsPath() — { version: 1, entries: [] }.
 * Each entry: { id, tabId, kind, prompt, sessionId, cwd, heldAt, holdReason, holdDetail,
 * reason?, lastAttempt?, mayHaveRun?, sending?, reportKind? }.
 * - reason: 'unconfirmed-send', or absent (= held by the usage hold).
 * - mayHaveRun: true from just before a send until its result proves that it did not run.
 *   Absent in entries from defer() and older versions; see mayHaveRun().
 * - lastAttempt { requestId?, at }: drain skips the entry for LAST_ATTEMPT_GRACE_MS after it.
 * - sending: true while a first send has no result yet; summary() does not count it then.
 *
 * What a result does (applyResult):
 * - accepted, or a refusal that can never succeed (isFinalRefusal): the entry is removed.
 * - any other refusal: did not run. The attempt time stays, because each refused try can
 *   show the user an error toast.
 * - 'held' by the usage hold, or 'no-window': did not run, and no wait is needed.
 * - 'unconfirmed' with a requestId (the renderer ack timed out): it may have run. A late
 *   ack (chatRunner → confirmLateDelivery(requestId)) removes it; no ack → resent.
 * - anything else: it may have run; the entry stays as it was marked before the send.
 * "Did not run" speaks of this attempt only: a mark left by an earlier one is restored.
 *
 * Every store change is a synchronous read-modify-write.
 * Must NOT require chatRunner.cjs or scheduler.cjs — both require this module.
 * No audit writes here: callers audit drain()'s return value.
 */

const crypto = require('node:crypto');
const { createGuardedEntriesStore } = require('../util/guardedEntriesStore.cjs');
const { heldSchedulerTurnsPath } = require('./schedulerPaths.cjs');

const KINDS = Object.freeze(['settle-digest', 'job-notice', 'auto-start-follow-up', 'scheduler-notice']);
// 'held': the hold returned between the drain check and the send. The batch is not
// re-deferred (heldBatch), so the originals must stay or they are lost.
const NOT_ACCEPTED = new Set(['refused', 'unconfirmed', 'held']);
const FINISH_ACCEPTED = new Set(['sent', 'queued', 'handed-off']);
const REPORT_KINDS = new Set(['settled', 'reviewed']);
const UNCONFIRMED_SEND = 'unconfirmed-send';
const LAST_ATTEMPT_GRACE_MS = 10 * 60 * 1000;

/** @type {null | (() => any)} */
let holdProvider = null;
/** @type {null | Promise<Array<{ tabId: string, delivered: number, dropped: number }>>} */
let draining = null;
/**
 * Entry id → its marks before the send now in flight. Memory only: after an app stop
 * the entry stays marked as one that may have run.
 * @type {Map<string, { mayHaveRun: boolean, lastAttempt: any }>}
 */
const marksBefore = new Map();

function setHoldProvider(fn) {
  holdProvider = typeof fn === 'function' ? fn : null;
}

/** The current usage hold object, or null (no provider, provider throws, or no hold). */
function currentHold() {
  if (!holdProvider) return null;
  try {
    const hold = holdProvider();
    return hold && typeof hold === 'object' ? hold : null;
  } catch {
    return null;
  }
}

function isEntry(e) {
  return !!e && typeof e === 'object' && typeof e.id === 'string'
    && typeof e.tabId === 'string' && typeof e.prompt === 'string';
}

const { readEntries, writeEntries } = createGuardedEntriesStore({
  name: 'heldSchedulerTurns', filePath: heldSchedulerTurnsPath, isEntry,
});

/** True when an attempt before now may have run the message. */
function mayHaveRun(e) {
  return typeof e.mayHaveRun === 'boolean' ? e.mayHaveRun : e.reason === UNCONFIRMED_SEND;
}

/** Remember an entry's marks, then mark it as one whose send may run from now on. */
function markAttempt(e) {
  marksBefore.set(e.id, { mayHaveRun: mayHaveRun(e), lastAttempt: e.lastAttempt });
  e.mayHaveRun = true;
  e.lastAttempt = { at: new Date().toISOString() };
}

function logStoreError(what, err) {
  console.error(`[heldSchedulerTurns] ${what}:`, err instanceof Error ? err.message : err);
}

const textOrNull = (v) => (typeof v === 'string' && v ? v : null);

function requireMessage(fn, tabId, prompt) {
  if (typeof tabId !== 'string' || !tabId) throw new TypeError(`${fn}: tabId required`);
  if (typeof prompt !== 'string' || !prompt) throw new TypeError(`${fn}: prompt required`);
}

function storedKind(kind) {
  return KINDS.includes(kind) ? kind : 'scheduler-notice';
}

function findSame(entries, tabId, kind, prompt) {
  return entries.find((e) => e.tabId === tabId && e.kind === kind && e.prompt === prompt);
}

function newEntry({ tabId, kind, prompt, sessionId, cwd, hold }) {
  return {
    id: crypto.randomUUID(),
    tabId,
    kind,
    prompt,
    sessionId: textOrNull(sessionId),
    cwd: textOrNull(cwd),
    heldAt: new Date().toISOString(),
    holdReason: hold && typeof hold.reason === 'string' ? hold.reason : null,
    holdDetail: hold && typeof hold.detail === 'string' ? hold.detail : null,
  };
}

/**
 * Store a message just before its first send; pass the send's result to finish(id, …).
 * The same tabId+kind+prompt already stored is marked instead (created: false).
 * Throws when the message could not be stored.
 * @returns {{ id: string, created: boolean }}
 */
function begin({ tabId, prompt, kind, sessionId, cwd, reportKind } = /** @type {any} */ ({})) {
  requireMessage('begin', tabId, prompt);
  const k = storedKind(kind);
  const entries = readEntries();
  const existing = findSame(entries, tabId, k, prompt);
  const entry = existing ?? newEntry({ tabId, kind: k, prompt, sessionId, cwd, hold: null });
  if (!existing) entries.push(entry);
  // The refusal rule (isFinalRefusal) needs the target this send carries.
  entry.sessionId = entry.sessionId ?? textOrNull(sessionId);
  entry.cwd = entry.cwd ?? textOrNull(cwd);
  if (REPORT_KINDS.has(reportKind)) entry.reportKind = reportKind;
  markAttempt(entry);
  entry.reason = UNCONFIRMED_SEND;
  entry.sending = true;
  try {
    writeEntries(entries);
  } catch (err) {
    marksBefore.delete(entry.id);
    throw err;
  }
  return { id: entry.id, created: !existing };
}

/**
 * Apply the result of the send that begin(id) announced. Never throws; an entry that
 * a late answer already removed is left alone.
 * @param {string} id
 * @param {{ disposition?: string, reason?: string, requestId?: string } | null | undefined} result
 */
function finish(id, result) {
  const accepted = FINISH_ACCEPTED.has(result?.disposition);
  applyResult(new Set([id]), result, accepted, (e) => {
    if (!isUsageHold(result)) return;
    delete e.reason;
    e.holdReason = textOrNull(result.reason);
    e.holdDetail = textOrNull(currentHold()?.detail);
  });
}

/** Remove an entry that begin stored but that was not sent. Returns true when it was there. */
function cancel(id) {
  marksBefore.delete(id);
  const entries = readEntries();
  const left = entries.filter((e) => e.id !== id);
  if (left.length === entries.length) return false;
  writeEntries(left);
  return true;
}

/**
 * Remove an entry that someone else now holds. False, and nothing changes, when it is gone
 * or may have run: a direct send can have marked it since the caller read it.
 */
function take(id) {
  const entry = readEntries().find((e) => e.id === id);
  if (!entry || mayHaveRun(entry)) return false;
  return cancel(id);
}

/** Put a taken entry back as it was, unless the same message is stored again by now. */
function restore(entry) {
  const entries = readEntries();
  if (findSame(entries, entry.tabId, entry.kind, entry.prompt)) return;
  entries.push(entry);
  writeEntries(entries);
}

/**
 * Keep one scheduler message for later. The same tabId+kind+prompt already held
 * is not stored twice (the existing entry is returned, updated with a new attempt).
 * For a first send that got no answer pass reason 'unconfirmed-send', plus
 * attempt { requestId } when a late ack may still arrive.
 */
function defer({ tabId, prompt, kind, sessionId, cwd, hold, attempt, reason } = /** @type {any} */ ({})) {
  requireMessage('defer', tabId, prompt);
  const k = storedKind(kind);
  const requestId = attempt && typeof attempt.requestId === 'string' ? attempt.requestId : '';
  const marks = {
    ...(reason === UNCONFIRMED_SEND ? { reason } : {}),
    ...(requestId ? { lastAttempt: { requestId, at: new Date().toISOString() } } : {}),
  };
  const entries = readEntries();
  const existing = findSame(entries, tabId, k, prompt);
  if (existing) {
    if (Object.keys(marks).length > 0) {
      // This send may have run, whatever an earlier refusal said.
      if (marks.reason && existing.mayHaveRun === false) existing.mayHaveRun = true;
      Object.assign(existing, marks);
      writeEntries(entries);
    }
    return existing;
  }
  const entry = { ...newEntry({ tabId, kind: k, prompt, sessionId, cwd, hold }), ...marks };
  entries.push(entry);
  writeEntries(entries);
  return entry;
}

/** Every stored entry of one tab, also one whose send is in flight. Read-only copies. */
function entriesFor(tabId) {
  return readEntries().filter((e) => e.tabId === tabId);
}

const SUMMARY_TAB_LIMIT = 20;

/**
 * { count, tabs }: tabs = unique tab ids, oldest-held first, at most SUMMARY_TAB_LIMIT.
 * A first send still in flight is not waiting, so it is left out until its grace ends.
 */
function summary() {
  const now = Date.now();
  const entries = readEntries().filter((e) => !(e.sending === true && inAttemptGrace(e, now)));
  const tabs = [...new Set([...entries].sort(byHeldAt).map((e) => e.tabId))].slice(0, SUMMARY_TAB_LIMIT);
  return { count: entries.length, tabs };
}

function byHeldAt(a, b) {
  const ta = Date.parse(a.heldAt) || 0;
  const tb = Date.parse(b.heldAt) || 0;
  return ta - tb;
}

/** Pass the entries as they were before this attempt marked them. */
function buildCoalescedPrompt(entries) {
  const list = [...entries].sort(byHeldAt);
  const n = list.length;
  const repeats = list.filter(mayHaveRun).length;
  let header;
  if (repeats === n) {
    header = `${n} scheduler message(s) for this session could not be confirmed as delivered earlier and may be repeats. They are delivered now, oldest first.`;
  } else if (repeats > 0) {
    header = `${n} scheduler message(s) for this session are delivered now, oldest first. ${repeats} of them could not be confirmed as delivered earlier and may be repeats; each is marked.`;
  } else if (list.some((e) => e.reason === UNCONFIRMED_SEND)) {
    header = `${n} scheduler message(s) for this session could not be delivered earlier. They are delivered now, oldest first.`;
  } else {
    header = `The usage hold kept ${n} scheduler message(s) for this session while automatic work was paused. They are delivered now, oldest first.`;
  }
  const parts = [header];
  list.forEach((e, i) => {
    const mark = mayHaveRun(e) ? `[Message ${i + 1} of ${n} may be a repeat]\n` : '';
    parts.push(`${mark}--- ${i + 1} of ${n} ---\n${e.prompt}`);
  });
  return parts.join('\n\n');
}

/** True while an entry's last attempt may still be acked late, or was refused too recently to retry. */
function inAttemptGrace(e, now) {
  const a = e.lastAttempt;
  if (!a || typeof a !== 'object') return false;
  const at = Date.parse(a.at);
  return Number.isFinite(at) && now - at < LAST_ATTEMPT_GRACE_MS;
}

/** True when resending can never work. `extra` is what the refused send carried. */
function isFinalRefusal(reason, extra) {
  if (reason === 'completed') return true;
  return reason === 'unknown-target' && !!extra.sessionId && !!extra.cwd;
}

/** True for 'held' by the usage hold, not by a wrapper that kept an unanswered send. */
function isUsageHold(result) {
  return result?.disposition === 'held' && result.reason !== UNCONFIRMED_SEND;
}

/** Put back the marks an entry had before an attempt that did not run. */
function restoreMarks(e, before, keepAttemptTime) {
  if (!before) return; // not marked by this process: the marks on the entry stand
  e.mayHaveRun = before.mayHaveRun;
  if (keepAttemptTime) return;
  if (before.lastAttempt) e.lastAttempt = before.lastAttempt;
  else delete e.lastAttempt;
}

/**
 * Apply one send's result to its entries, in one write. A failed write is logged and
 * leaves the entries marked, so they are resent with the repeat warning.
 * @param {Set<string>} ids
 * @param {any} result
 * @param {boolean} remove - the entries are done with
 * @param {(e: any) => void} [change] - extra change to each entry that stays
 */
function applyResult(ids, result, remove, change) {
  const requestId = textOrNull(result?.requestId);
  try {
    const left = [];
    let found = false;
    for (const e of readEntries()) {
      if (!ids.has(e.id)) { left.push(e); continue; }
      found = true;
      if (remove || (result?.disposition === 'refused' && isFinalRefusal(result.reason, e))) continue;
      const before = marksBefore.get(e.id);
      delete e.sending;
      if (result?.disposition === 'refused') {
        restoreMarks(e, before, true);
      } else if (isUsageHold(result)) {
        restoreMarks(e, before, false);
      } else if (result?.disposition === 'unconfirmed' && requestId) {
        e.lastAttempt = { requestId, at: new Date().toISOString() };
      } else if (result?.disposition === 'unconfirmed' && result.reason === 'no-window') {
        restoreMarks(e, before, false);
      }
      change?.(e);
      left.push(e);
    }
    if (found) writeEntries(left);
  } catch (err) {
    logStoreError('a send result was not stored; the message will be sent again', err);
  } finally {
    for (const id of ids) marksBefore.delete(id);
  }
}

/**
 * The renderer acked a timed-out send late (a run was produced): remove exactly
 * the entries stamped with that requestId, in one atomic write. Returns the count.
 */
function confirmLateDelivery(requestId) {
  if (typeof requestId !== 'string' || !requestId) return 0;
  const entries = readEntries();
  // A resend in flight has replaced lastAttempt; the earlier request still counts.
  const left = entries.filter((e) => e.lastAttempt?.requestId !== requestId
    && marksBefore.get(e.id)?.lastAttempt?.requestId !== requestId);
  const removed = entries.length - left.length;
  if (removed > 0) writeEntries(left);
  return removed;
}

/**
 * Just before a tab's send, in one write: remove its dropped entries and mark the ones to
 * send. Re-reads the store, so an entry that was removed, or is being sent by someone
 * else, since the drain began is left out. Returns the entries to send as they were
 * before the marks, or null when the write failed.
 */
function markForSend(sendIds, dropIds) {
  const now = Date.now();
  const batch = [];
  try {
    const entries = readEntries().filter((e) => !dropIds.has(e.id));
    for (const e of entries) {
      if (!sendIds.has(e.id) || inAttemptGrace(e, now)) continue;
      batch.push({ ...e });
      markAttempt(e);
      delete e.sending;
    }
    if (batch.length > 0 || dropIds.size > 0) writeEntries(entries);
    return batch.sort(byHeldAt);
  } catch (err) {
    for (const e of batch) marksBefore.delete(e.id);
    logStoreError('messages could not be marked, so they were not sent', err);
    return null;
  }
}

/** Send one tab's marked entries and apply the result. */
async function sendBatch(tabId, batch, send) {
  const extra = {
    origin: 'scheduler',
    heldBatch: true,
    sessionId: batch.find((e) => e.sessionId)?.sessionId ?? undefined,
    cwd: batch.find((e) => e.cwd)?.cwd ?? undefined,
  };
  let res = null;
  try { res = await send(tabId, buildCoalescedPrompt(batch), extra); } catch { /* no answer: it may have run */ }
  const disposition = typeof res?.disposition === 'string' ? res.disposition : 'unconfirmed';
  const accepted = !NOT_ACCEPTED.has(disposition);
  const final = disposition === 'refused' && isFinalRefusal(res.reason, extra);
  // No await before this: a late ack must find its entries stamped.
  applyResult(new Set(batch.map((e) => e.id)), res, accepted || final);
  return { delivered: accepted ? batch.length : 0, dropped: final ? batch.length : 0 };
}

/** What a drain would send now: tab id → its entries, oldest first. Read-only copies. */
function due() {
  const now = Date.now();
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const e of readEntries().filter((x) => !inAttemptGrace(x, now)).sort(byHeldAt)) {
    if (!groups.has(e.tabId)) groups.set(e.tabId, []);
    groups.get(e.tabId).push(e);
  }
  return groups;
}

async function drainOnce({ send, isStillNeeded }) {
  const groups = due();
  const results = [];
  for (const [tabId, group] of groups) {
    const sendIds = new Set();
    const dropIds = new Set();
    for (const e of group) {
      let needed = true;
      if (typeof isStillNeeded === 'function') {
        try { needed = (await isStillNeeded(e)) !== false; } catch { needed = true; }
      }
      (needed ? sendIds : dropIds).add(e.id);
    }
    const batch = markForSend(sendIds, dropIds);
    const sent = batch?.length ? await sendBatch(tabId, batch, send) : { delivered: 0, dropped: 0 };
    results.push({ tabId, delivered: sent.delivered, dropped: sent.dropped + (batch ? dropIds.size : 0) });
  }
  return results;
}

/**
 * Deliver every tab's held messages once. Single-flight: a call while a drain
 * runs returns that drain's promise.
 * @param {{ send: (tabId: string, prompt: string, extra: object) => Promise<{ disposition: string, reason?: string, requestId?: string }>, isStillNeeded?: (entry: any) => boolean | Promise<boolean> }} opts
 */
function drain(opts) {
  if (draining) return draining;
  if (!opts || typeof opts.send !== 'function') return Promise.resolve([]);
  draining = drainOnce(opts).finally(() => { draining = null; });
  return draining;
}

module.exports = {
  KINDS,
  setHoldProvider,
  currentHold,
  begin,
  finish,
  cancel,
  take,
  restore,
  mayHaveRun,
  due,
  defer,
  entriesFor,
  summary,
  buildCoalescedPrompt,
  drain,
  confirmLateDelivery,
  LAST_ATTEMPT_GRACE_MS,
};
