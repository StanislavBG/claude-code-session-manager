'use strict';

/**
 * chatReportStore.cjs — automatic reports that were given to a fresh
 * report-handler job instead of the Epic chat. Keeps the original report, so it
 * can still be sent to the chat if the job fails, and keeps the outcome as a
 * note the chat reads on its next turn.
 *
 * Store: schedulerPaths.chatReportsPath() — { version: 1, entries: [] }, oldest first.
 * Each entry: { id, cwd, epicId, sessionId, kind, prompt, handlerSlug, state, at,
 *   claimedAt?, settledAt?, summary?, ackedAt? }.
 *
 * States: handling → applying (claim) → sent | noted; handling → sent | noted.
 * reportRouter opens a report before its job exists, under the slug the builder
 * made, and binds it to the queue slug once the job is created.
 * 'sent' and 'noted' are final, so a report is settled exactly once. Every
 * read-modify-write here is synchronous: no other caller in the process can
 * interleave.
 * removeForSession deletes all of one session's entries, for a purge.
 */

const crypto = require('node:crypto');
const { createGuardedEntriesStore } = require('../util/guardedEntriesStore.cjs');
const { chatReportsPath } = require('../scheduler/schedulerPaths.cjs');

const HANDLING_ORPHAN_MS = 10 * 60 * 1000;
const APPLYING_ORPHAN_MS = 30 * 60 * 1000;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const SUMMARY_LIMIT = 2000;
const REQUIRED = Object.freeze(['cwd', 'epicId', 'sessionId', 'kind', 'prompt', 'handlerSlug']);

function isEntry(e) {
  return !!e && typeof e === 'object' && typeof e.id === 'string' && typeof e.state === 'string'
    && REQUIRED.every((k) => typeof e[k] === 'string');
}

function isOpen(e) {
  return e.state === 'handling' || e.state === 'applying';
}

const { readEntries, writeEntries, removeEntries } = createGuardedEntriesStore({
  name: 'chatReportStore', filePath: chatReportsPath, isEntry,
});

/** Patch the handler's entry when `allowed(entry)`; false (no write) otherwise. */
function transition(handlerSlug, allowed, patch) {
  const entries = readEntries();
  const entry = entries.find((e) => e.handlerSlug === handlerSlug);
  if (!entry || !allowed(entry)) return false;
  Object.assign(entry, patch);
  writeEntries(entries);
  return true;
}

/** A new 'handling' entry; throws on a report that could not be sent back later. */
function newEntry(report) {
  for (const k of REQUIRED) {
    if (typeof report[k] !== 'string' || !report[k]) throw new TypeError(`chat report: ${k} required`);
  }
  const { cwd, epicId, sessionId, kind, prompt, handlerSlug } = report;
  return {
    id: crypto.randomUUID(),
    cwd,
    epicId,
    sessionId,
    kind,
    prompt,
    handlerSlug,
    state: 'handling',
    at: new Date().toISOString(),
  };
}

/** Keep one report handed to `handlerSlug`. The same handlerSlug returns the first entry. */
function open(report = /** @type {any} */ ({})) {
  const entry = newEntry(report);
  const entries = readEntries();
  const existing = entries.find((e) => e.handlerSlug === entry.handlerSlug);
  if (existing) return existing;
  entries.push(entry);
  writeEntries(entries);
  return entry;
}

/**
 * Keep a report that needs no handling, already 'noted', in one write. False
 * (no write) when its handlerSlug has an entry; throws when the write fails.
 */
function openNoted(report = /** @type {any} */ ({}), summary = '') {
  const entry = newEntry(report);
  const entries = readEntries();
  if (entries.some((e) => e.handlerSlug === entry.handlerSlug)) return false;
  entries.push({ ...entry, ...notedPatch(summary) });
  writeEntries(entries);
  return true;
}

/** Rename the handler of a 'handling' entry; false when `toSlug` is blank or taken. */
function bind(fromSlug, toSlug) {
  if (typeof toSlug !== 'string' || !toSlug || findByHandler(toSlug)) return false;
  return transition(fromSlug, (e) => e.state === 'handling', { handlerSlug: toSlug });
}

/** Remove an open entry, as its report goes to the chat directly. True when removed. */
function discard(handlerSlug) {
  const entries = readEntries();
  const left = entries.filter((e) => !(e.handlerSlug === handlerSlug && isOpen(e)));
  if (left.length === entries.length) return false;
  writeEntries(left);
  return true;
}

function findByHandler(handlerSlug) {
  return readEntries().find((e) => e.handlerSlug === handlerSlug) ?? null;
}

/** The session's newest unsettled entry (entries are appended, so the last match), or null. */
function findOpenForSession(sessionId) {
  return readEntries().filter((e) => e.sessionId === sessionId && isOpen(e)).pop() ?? null;
}

/** True when `text`, a message to the Epic's chat, carries a report that a job already gave back. */
function wasReturned(epicId, text) {
  return readEntries().some((e) => e.state === 'sent' && e.epicId === epicId && text.includes(e.prompt));
}

/** 'handling' → 'applying', before the handler's actions are applied. */
function claim(handlerSlug) {
  return transition(handlerSlug, (e) => e.state === 'handling', {
    state: 'applying', claimedAt: new Date().toISOString(),
  });
}

/** The original report went to the chat after all. */
function markSent(handlerSlug) {
  return transition(handlerSlug, isOpen, { state: 'sent', settledAt: new Date().toISOString() });
}

function notedPatch(summary) {
  return {
    state: 'noted',
    settledAt: new Date().toISOString(),
    summary: typeof summary === 'string' ? summary : '',
  };
}

/** The handler finished; `summary` (string) is the note for the chat's next turn. */
function markNoted(handlerSlug, summary) {
  return transition(handlerSlug, isOpen, notedPatch(summary));
}

/**
 * What the chat must know on its next turn. Pass the returned ids to ackNotes
 * once the turn started. `prompt` is that turn's text: an open report it already
 * carries is left out, or the chat would be told to ignore its own message.
 * @param {string} sessionId
 * @param {{ prompt?: string }} [opts]
 * @returns {{ ids: string[], text: string }}
 */
function notesFor(sessionId, { prompt } = {}) {
  const carried = typeof prompt === 'string' ? prompt : '';
  const mine = readEntries().filter((e) => e.sessionId === sessionId);
  const noted = mine.filter((e) => e.state === 'noted' && !e.ackedAt);
  const pending = mine.filter((e) => isOpen(e) && !carried.includes(e.prompt));
  const parts = [
    ...noted.map((e) => {
      const summary = typeof e.summary === 'string' ? e.summary.slice(0, SUMMARY_LIMIT) : '';
      return `Automatic report (${e.kind}) was handled by job ${e.handlerSlug}. Outcome: ${summary || 'no summary was given.'}`;
    }),
    ...pending.map((e) => `Automatic report (${e.kind}) is still being handled by job ${e.handlerSlug}. Do not act on that report.`),
  ];
  return { ids: noted.map((e) => e.id), text: parts.join('\n\n') };
}

/** The chat has read these notes; notesFor stops returning them. */
function ackNotes(ids) {
  const wanted = new Set(ids);
  const ackedAt = new Date().toISOString();
  const entries = readEntries();
  let changed = false;
  for (const e of entries) {
    if (wanted.has(e.id) && e.state === 'noted' && !e.ackedAt) { e.ackedAt = ackedAt; changed = true; }
  }
  if (changed) writeEntries(entries);
}

/** Ms since an ISO stamp; an unreadable stamp counts as old, so no entry is stuck forever. */
function ageMs(iso, now) {
  return now - (Date.parse(iso) || 0);
}

/**
 * Open entries whose handler is gone. actionsMayBeApplied is true for a claimed
 * entry: its handler may have acted before it stopped.
 * @param {{ liveSlugs?: Iterable<string>, now?: number }} [opts]
 */
function orphans({ liveSlugs = [], now = Date.now() } = {}) {
  const live = new Set(liveSlugs);
  return readEntries()
    .filter((e) => (e.state === 'handling' && !live.has(e.handlerSlug) && ageMs(e.at, now) > HANDLING_ORPHAN_MS)
      || (e.state === 'applying' && ageMs(e.claimedAt, now) > APPLYING_ORPHAN_MS))
    .map((e) => ({ ...e, actionsMayBeApplied: e.state === 'applying' }));
}

/** Drop settled entries 14 days after settledAt, read or not. Returns the count. */
function prune({ now = Date.now() } = {}) {
  const entries = readEntries();
  const left = entries.filter((e) => !(
    (e.state === 'sent' || e.state === 'noted') && ageMs(e.settledAt, now) > RETENTION_MS
  ));
  const removed = entries.length - left.length;
  if (removed > 0) writeEntries(left);
  return removed;
}

/**
 * Delete every entry, in any state, whose epicId or sessionId is in `ids`.
 * Throws, and changes nothing, when the store file is unusable.
 * @param {{ ids: Iterable<string>, dryRun?: boolean }} opts
 * @returns {{ removed: number, file: string }}
 */
function removeForSession({ ids, dryRun }) {
  const wanted = new Set(ids);
  return removeEntries((e) => wanted.has(e.epicId) || wanted.has(e.sessionId), { dryRun });
}

module.exports = {
  open,
  openNoted,
  bind,
  discard,
  findByHandler,
  findOpenForSession,
  wasReturned,
  claim,
  markSent,
  markNoted,
  notesFor,
  ackNotes,
  orphans,
  prune,
  removeForSession,
};
