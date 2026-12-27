'use strict';

/**
 * heldSchedulerTurns.cjs — the one place that decides whether a scheduler-started
 * chat turn (origin 'scheduler': PLAN SETTLED digests, job notices, auto-start
 * follow-ups) may start under the usage hold, and that keeps every message durably
 * until its claude process is spawned. A message answered 'sent' or 'queued' first waits in
 * the window's page, then in this process (chatRunner.run() → acceptRun: for a session slot
 * or a worktree). Only memory holds it there, so it leaves the store at the spawn, or when
 * its run ends without one (removeRun).
 *
 * Order: store, send, apply the result. So an app stop at any point leaves the message
 * in the store, marked as one that may have run; it is resent with a repeat warning.
 * - A first send: begin() stores the message, the caller sends it, finish() applies the
 *   result (cancel() when the caller did not send it).
 * - A resend: drain() does the same for each tab in turn, with the tab's waiting messages
 *   as one coalesced prompt, oldest first; what does not fit waits for the next drain.
 * - Before a drain the caller may give entries of due() to someone else: take() removes
 *   one, restore() puts it back.
 * - defer() only stores: a message the usage hold stopped, or one whose first send, made
 *   without begin, got no answer (reason 'unconfirmed-send').
 * - removeForSession() deletes all of one session's entries, for a purge.
 *
 * Store: schedulerPaths.heldSchedulerTurnsPath() — { version: 1, entries: [] }.
 * Each entry: { id, tabId, kind, prompt, sessionId, cwd, heldAt, holdReason, holdDetail,
 * reason?, lastAttempt?, mayHaveRun?, sending?, reportKind?, sends? (addSend), queuedIn? (isWaiting) }.
 * - reason: 'unconfirmed-send', or absent (= held by the usage hold).
 * - mayHaveRun: true from just before a send until its result proves that it did not run.
 *   Absent in entries from defer() and older versions; see mayHaveRun().
 * - lastAttempt { requestId?, at }: drain skips the entry for LAST_ATTEMPT_GRACE_MS after it.
 * - sending: true while a first send has no result yet; summary() does not count it then.
 *
 * What a result does (applyResult):
 * - 'sent' or 'queued': did not run yet; the entry is stamped as waiting (queuedIn).
 * - any other accepted answer, or a refusal that can never succeed (isFinalRefusal): the
 *   entry is removed.
 * - any other refusal: did not run. The attempt time stays, because each refused try can
 *   show the user an error toast.
 * - 'held' by the usage hold, or 'no-window': did not run, and no wait is needed.
 * - 'unconfirmed' with a requestId (the renderer ack timed out): it may have run. A late
 *   ack (chatRunner → confirmLateDelivery) does what an ack in time does; no ack → resent.
 * - anything else: it may have run; the entry stays as it was marked before the send.
 * "Did not run" speaks of this attempt only: a mark left by an earlier one is restored.
 *
 * Every store change is a synchronous read-modify-write.
 * Must NOT require chatRunner.cjs or scheduler.cjs — both require this module.
 * No audit writes here: callers audit drain()'s return value.
 */

const crypto = require('node:crypto');
const { CHAT_PROMPT_MAX_BYTES } = require('../../ipcSchemas.cjs');
const { createGuardedEntriesStore } = require('../util/guardedEntriesStore.cjs');
const { heldSchedulerTurnsPath } = require('./schedulerPaths.cjs');

const KINDS = Object.freeze(['settle-digest', 'job-notice', 'auto-start-follow-up', 'scheduler-notice']);
// 'held': the hold returned between the drain check and the send. The batch is not
// re-deferred (heldBatch), so the originals must stay or they are lost.
const NOT_ACCEPTED = new Set(['refused', 'unconfirmed', 'held']);
/** Accepted, but only memory holds the turn until its process is spawned. */
const WAITS = new Set(['sent', 'queued']);
const REPORT_KINDS = new Set(['settled', 'reviewed']);
const UNCONFIRMED_SEND = 'unconfirmed-send';
const LAST_ATTEMPT_GRACE_MS = 10 * 60 * 1000;
const MAX_SENDS = 10;

/** @type {null | (() => any)} */
let holdProvider = null;
/** @type {null | Promise<Array<{ tabId: string, delivered: number, dropped: number }>>} */
let draining = null;
/**
 * Entry id → its marks before the send now in flight. Memory only: after an app stop
 * the entry stays marked as one that may have run.
 * @type {Map<string, { mayHaveRun: boolean, lastAttempt: any, sends: any }>}
 */
const marksBefore = new Map();
/** Id of the current window page: a chat queue stamped with another id is gone. */
let queueLifetime = crypto.randomUUID();
/** Id of this app process, never renewed: stamped on a message whose run chatRunner holds. */
const processLifetime = crypto.randomUUID();

/** The window was replaced, or its page reloaded or crashed: every chat queue is empty now. */
function renewQueueLifetime() {
  queueLifetime = crypto.randomUUID();
}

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

const { readEntries, writeEntries, removeEntries } = createGuardedEntriesStore({
  name: 'heldSchedulerTurns', filePath: heldSchedulerTurnsPath, isEntry,
});

/** True when an attempt before now may have run the message. */
function mayHaveRun(e) {
  return typeof e.mayHaveRun === 'boolean' ? e.mayHaveRun : e.reason === UNCONFIRMED_SEND;
}

/** True once chatRunner.run() holds the message's run: the window no longer matters. */
function isAccepted(e) {
  return e.queuedIn === processLifetime;
}

/** True while the message waits for its spawn in a page or process that still exists. */
function isWaiting(e) {
  return isAccepted(e) || e.queuedIn === queueLifetime;
}

/** The chat took the message. An answer that comes after run() must not undo its stamp. */
function stampWaiting(e) {
  if (!isAccepted(e)) e.queuedIn = queueLifetime;
}

/** True when the page or process the message waited in is gone: it can be sent at once. */
function lostItsQueue(e) {
  return typeof e.queuedIn === 'string' && !isWaiting(e);
}

const sendsOf = (e) => (Array.isArray(e.sends) ? e.sends : []);

/** The renderer trims a prompt, so a turn starts with the trimmed text. */
function textHash(text) {
  return crypto.createHash('sha256').update(text.trim()).digest('hex');
}

/** One send of this exact text; the entries of a batch share it. */
function newSend(text) {
  return { id: crypto.randomUUID(), hash: textHash(text) };
}

/**
 * Record a send on an entry: { id, hash, ranBefore }, where ranBefore says that an earlier
 * attempt may have run. Earlier sends stay only when their turn may still start.
 */
function addSend(e, send) {
  const ranBefore = mayHaveRun(e);
  const earlier = ranBefore || isWaiting(e) ? sendsOf(e) : [];
  e.sends = [...earlier, { ...send, ranBefore }].slice(-MAX_SENDS);
}

/** Remember an entry's marks, then mark it as one whose send may run from now on. */
function markAttempt(e, send) {
  marksBefore.set(e.id, { mayHaveRun: mayHaveRun(e), lastAttempt: e.lastAttempt, sends: e.sends });
  addSend(e, send);
  if (!isWaiting(e)) delete e.queuedIn;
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
  markAttempt(entry, newSend(prompt));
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
  applyResult(new Set([id]), result, result?.disposition === 'handed-off', (e) => {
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
 * may have run or waits for its spawn: a direct send can have marked it meanwhile.
 */
function take(id) {
  const entry = readEntries().find((e) => e.id === id);
  if (!entry || mayHaveRun(entry) || isWaiting(entry)) return false;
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
 * Delete every entry whose tabId or sessionId is in `ids`, also one whose send is in
 * flight: its finish() then finds nothing to change. Throws, and changes nothing, when the
 * store file is unusable. Known limit: an entry that scheduler.cjs holds between take()
 * and restore() is not in the store, so it is not removed and restore() can put it back.
 * @param {{ ids: Iterable<string>, dryRun?: boolean }} opts
 * @returns {{ removed: number, file: string }}
 */
function removeForSession({ ids, dryRun }) {
  // An entry without a session has sessionId null, which must never match.
  const wanted = new Set([...ids].filter(textOrNull));
  const matched = [];
  const result = removeEntries((e) => {
    const isMatch = wanted.has(e.tabId) || wanted.has(e.sessionId);
    if (isMatch) matched.push(e.id);
    return isMatch;
  }, { dryRun });
  if (dryRun !== true) for (const id of matched) marksBefore.delete(id);
  return result;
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
  const isSent = Object.keys(marks).length > 0;
  if (existing) {
    if (isSent) {
      addSend(existing, newSend(prompt));
      // This send may have run, whatever an earlier refusal said.
      if (marks.reason && existing.mayHaveRun === false) existing.mayHaveRun = true;
      Object.assign(existing, marks);
      writeEntries(entries);
    }
    return existing;
  }
  const entry = newEntry({ tabId, kind: k, prompt, sessionId, cwd, hold });
  if (isSent) addSend(entry, newSend(prompt));
  Object.assign(entry, marks);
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
 * A first send still in flight is left out until its grace ends, and so is a message that
 * waits for its spawn.
 */
function summary() {
  const now = Date.now();
  const entries = readEntries().filter((e) => !isWaiting(e) && !(e.sending === true && notDue(e, now)));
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

/** True when a drain must leave the entry alone for now. */
function notDue(e, now) {
  return isWaiting(e) || (!lostItsQueue(e) && inAttemptGrace(e, now));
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
  if (before.sends) e.sends = before.sends;
  else delete e.sends;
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
      } else if (WAITS.has(result?.disposition)) {
        const { sends } = e; // its turn is still to come
        restoreMarks(e, before, false);
        if (sends) e.sends = sends;
        stampWaiting(e);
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

/** A timed-out send reached the chat after all; its turn is still to come. */
function markQueuedLate(e, requestId) {
  stampWaiting(e);
  const resent = e.lastAttempt?.requestId !== requestId;
  const marks = resent ? marksBefore.get(e.id) : e;
  const ranBefore = sendsOf(marks).at(-1)?.ranBefore;
  if (typeof ranBefore === 'boolean') marks.mayHaveRun = ranBefore;
  delete marks.lastAttempt;
}

/**
 * The renderer acked a timed-out send late: apply it to exactly the entries stamped with
 * that requestId, in one atomic write. 'sent' and 'queued' leave them waiting for their
 * spawn; any other answer removes them. Returns the count.
 */
function confirmLateDelivery(requestId, disposition = 'sent') {
  if (typeof requestId !== 'string' || !requestId) return 0;
  const entries = readEntries();
  // A resend in flight has replaced lastAttempt; the earlier request still counts.
  const found = new Set(entries.filter((e) => e.lastAttempt?.requestId === requestId
    || marksBefore.get(e.id)?.lastAttempt?.requestId === requestId));
  if (found.size === 0) return 0;
  if (WAITS.has(disposition)) {
    for (const e of found) markQueuedLate(e, requestId);
    writeEntries(entries);
  } else {
    writeEntries(entries.filter((e) => !found.has(e)));
  }
  return found.size;
}

/**
 * The id of the send that carried exactly this text to the tab, or null. Of two such sends,
 * the one whose run chatRunner does not hold yet.
 */
function findSendId(entries, tabId, text) {
  const ofTab = entries.filter((e) => e.tabId === tabId && sendsOf(e).length > 0);
  if (ofTab.length === 0) return null;
  const hash = textHash(text);
  const ordered = [...ofTab.filter((e) => !isAccepted(e)), ...ofTab.filter(isAccepted)];
  return ordered.flatMap(sendsOf).find((s) => s?.hash === hash)?.id ?? null;
}

const carries = (e, sendId) => sendsOf(e).some((s) => s?.id === sendId);

/**
 * chatRunner.run() took a turn with this text: its entries wait in this process from now on,
 * so a new or reloaded page no longer makes them due. Never throws.
 * @returns {string | null} what removeRun() needs, or null when the store has no such send
 */
function acceptRun(tabId, text) {
  let sendId = null;
  try {
    const entries = readEntries();
    sendId = findSendId(entries, tabId, text);
    if (sendId === null) return null;
    for (const e of entries) {
      if (!carries(e, sendId)) continue;
      e.queuedIn = processLifetime;
      // This attempt has not run yet. After a later one the marks must stand.
      for (const marks of [e, marksBefore.get(e.id)]) {
        const last = marks && sendsOf(marks).at(-1);
        if (last?.id === sendId && typeof last.ranBefore === 'boolean') marks.mayHaveRun = last.ranBefore;
      }
    }
    writeEntries(entries);
  } catch (err) {
    logStoreError('an accepted message was not marked as waiting; it may be sent again', err);
  }
  return sendId;
}

/** Remove the entries of one send; `find` gets the stored entries and names it. Never throws. */
function removeSend(find) {
  try {
    const entries = readEntries();
    const sendId = find(entries);
    if (sendId === null) return 0;
    const left = entries.filter((e) => !carries(e, sendId));
    if (left.length < entries.length) writeEntries(left);
    return entries.length - left.length;
  } catch (err) {
    logStoreError('a started or removed message was not taken out; it may be sent again', err);
    return 0;
  }
}

/** The run that acceptRun() named was spawned, or ended without a spawn. Returns the count. */
function removeRun(sendId) {
  return removeSend(() => sendId);
}

/** The message with this text left the chat before run() took it. Returns the count. */
function removeSent(tabId, text) {
  return removeSend((entries) => findSendId(entries, tabId, text));
}

/**
 * The oldest messages that fit in one chat prompt, at least one; the others stay stored for
 * the next drain. Pass them oldest first. A message that only fits without the header goes
 * without it: chat:run would refuse the longer prompt.
 */
function fitOnePrompt(entries) {
  const fits = (text) => Buffer.byteLength(text) <= CHAT_PROMPT_MAX_BYTES;
  let prompt = buildCoalescedPrompt(entries.slice(0, 1));
  if (!fits(prompt)) return { batch: entries.slice(0, 1), prompt: entries[0].prompt };
  for (let n = 2; n <= entries.length; n += 1) {
    const longer = buildCoalescedPrompt(entries.slice(0, n));
    if (!fits(longer)) return { batch: entries.slice(0, n - 1), prompt };
    prompt = longer;
  }
  return { batch: entries, prompt };
}

/**
 * Just before a tab's send, in one write: remove its dropped entries and mark the ones to
 * send. Re-reads the store, so an entry that was removed, or is being sent by someone
 * else, since the drain began is left out. Returns the entries to send as they were
 * before the marks and their coalesced prompt, or null when the write failed.
 */
function markForSend(sendIds, dropIds) {
  const now = Date.now();
  let batch = [];
  try {
    const entries = readEntries().filter((e) => !dropIds.has(e.id));
    for (const e of entries) {
      if (sendIds.has(e.id) && !notDue(e, now)) batch.push({ ...e });
    }
    batch.sort(byHeldAt);
    let prompt = '';
    if (batch.length > 0) ({ batch, prompt } = fitOnePrompt(batch));
    const send = newSend(prompt);
    const ids = new Set(batch.map((e) => e.id));
    for (const e of entries) {
      if (!ids.has(e.id)) continue;
      markAttempt(e, send);
      delete e.sending;
    }
    if (batch.length > 0 || dropIds.size > 0) writeEntries(entries);
    return { batch, prompt };
  } catch (err) {
    for (const e of batch) marksBefore.delete(e.id);
    logStoreError('messages could not be marked, so they were not sent', err);
    return null;
  }
}

/** Send one tab's marked entries and apply the result. */
async function sendBatch(tabId, { batch, prompt }, send) {
  const extra = {
    origin: 'scheduler',
    heldBatch: true,
    sessionId: batch.find((e) => e.sessionId)?.sessionId ?? undefined,
    cwd: batch.find((e) => e.cwd)?.cwd ?? undefined,
  };
  let res = null;
  try { res = await send(tabId, prompt, extra); } catch { /* no answer: it may have run */ }
  const disposition = typeof res?.disposition === 'string' ? res.disposition : 'unconfirmed';
  const accepted = !NOT_ACCEPTED.has(disposition);
  const final = disposition === 'refused' && isFinalRefusal(res.reason, extra);
  // No await before this: a late ack must find its entries stamped.
  applyResult(new Set(batch.map((e) => e.id)), res, (accepted && !WAITS.has(disposition)) || final);
  return { delivered: accepted ? batch.length : 0, dropped: final ? batch.length : 0 };
}

/** What a drain would send now: tab id → its entries, oldest first. Read-only copies. */
function due() {
  const now = Date.now();
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const e of readEntries().filter((x) => !notDue(x, now)).sort(byHeldAt)) {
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
    const marked = markForSend(sendIds, dropIds);
    const sent = marked?.batch.length ? await sendBatch(tabId, marked, send) : { delivered: 0, dropped: 0 };
    results.push({ tabId, delivered: sent.delivered, dropped: sent.dropped + (marked ? dropIds.size : 0) });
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
  removeForSession,
  mayHaveRun,
  due,
  defer,
  entriesFor,
  summary,
  buildCoalescedPrompt,
  drain,
  confirmLateDelivery,
  isWaiting,
  acceptRun,
  removeRun,
  removeSent,
  renewQueueLifetime,
  LAST_ATTEMPT_GRACE_MS,
};
