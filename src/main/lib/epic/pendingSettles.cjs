'use strict';

/**
 * pendingSettles.cjs — the sessions that still have to be judged after a job
 * finished. The judging itself waits on an in-memory timer; this store lets it
 * run after an app stop too.
 *
 * Store: schedulerPaths.pendingSettlesPath() — { version: 1, entries: [] }, one entry per
 * cwd and epicId: { cwd, epicId, token, addedAt, dueAt, attempts, undelivered? }.
 * - addedAt, dueAt: epoch milliseconds. An entry is dropped 30 days after its last add.
 * - token: new on every add. done and retryLater ignore any other token, so a run that
 *   ends after a newer add leaves the newer entry alone.
 * - undelivered { prompt, needsChat, digestKey?, onlyPassedChecks? }: a message the session
 *   still has to get. digestKey is there while no digest event records that message yet.
 *   onlyPassedChecks (true or absent) marks a digest that need not reopen a closed session.
 *
 * Every read-modify-write is synchronous. A failed write is logged, never thrown: the
 * in-memory timer still judges the session while the app runs.
 */

const crypto = require('node:crypto');
const { createGuardedEntriesStore } = require('../util/guardedEntriesStore.cjs');
const { pendingSettlesPath } = require('../scheduler/schedulerPaths.cjs');

const MAX_ATTEMPTS = 5;
const RETRY_MS = 60 * 60 * 1000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function isEntry(e) {
  return !!e && typeof e === 'object'
    && ['cwd', 'epicId', 'token'].every((k) => typeof e[k] === 'string' && e[k])
    && ['addedAt', 'dueAt', 'attempts'].every((k) => Number.isFinite(e[k]));
}

const { readEntries, writeEntries } = createGuardedEntriesStore({
  name: 'pendingSettles', filePath: pendingSettlesPath, isEntry,
});

/** The entries that are not too old; the next write drops the others from the file. */
function readLive(now) {
  return readEntries().filter((e) => now - e.addedAt <= RETENTION_MS);
}

function save(entries) {
  try {
    writeEntries(entries);
  } catch (err) {
    console.error('[pendingSettles] could not write the store:', err instanceof Error ? err.message : err);
  }
}

function storedMessage({ prompt, needsChat, digestKey, onlyPassedChecks }) {
  return {
    prompt, needsChat,
    ...(digestKey ? { digestKey } : {}),
    ...(onlyPassedChecks === true ? { onlyPassedChecks } : {}),
  };
}

const isSame = (e, { cwd, epicId }) => e.cwd === cwd && e.epicId === epicId;

/** Remember that a session has to be judged, due at once. Returns the entry's token. */
function add({ cwd, epicId }) {
  if (typeof cwd !== 'string' || !cwd) throw new TypeError('pendingSettles.add: cwd required');
  if (typeof epicId !== 'string' || !epicId) throw new TypeError('pendingSettles.add: epicId required');
  const now = Date.now();
  const entries = readLive(now);
  const undelivered = entries.find((e) => isSame(e, { cwd, epicId }))?.undelivered;
  const token = crypto.randomUUID();
  const entry = { cwd, epicId, token, addedAt: now, dueAt: now, attempts: 0 };
  if (undelivered) entry.undelivered = undelivered;
  save([...entries.filter((e) => !isSame(e, entry)), entry]);
  return token;
}

/** The session was judged: forget it. */
function done({ cwd, epicId, token }) {
  const entries = readLive(Date.now());
  const entry = entries.find((e) => isSame(e, { cwd, epicId }) && e.token === token);
  if (entry) save(entries.filter((e) => e !== entry));
}

/** Judging failed: try again in an hour, or give up when this was the last attempt. */
function retryLater({ cwd, epicId, token, undelivered }) {
  const now = Date.now();
  const entries = readLive(now);
  const entry = entries.find((e) => isSame(e, { cwd, epicId }) && e.token === token);
  if (!entry) return { gaveUp: false };
  entry.attempts += 1;
  if (entry.attempts >= MAX_ATTEMPTS) {
    save(entries.filter((e) => e !== entry));
    return { gaveUp: true };
  }
  entry.dueAt = now + RETRY_MS;
  if (undelivered) entry.undelivered = storedMessage(undelivered);
  save(entries);
  return { gaveUp: false };
}

/**
 * Set the message a session still has to get, or drop it with null once it was delivered.
 * Takes no token: a message belongs to the session, so an entry added meanwhile gets it too.
 */
function setUndelivered({ cwd, epicId, undelivered }) {
  const entries = readLive(Date.now());
  const entry = entries.find((e) => isSame(e, { cwd, epicId }));
  if (!entry || (!undelivered && !entry.undelivered)) return;
  if (undelivered) entry.undelivered = storedMessage(undelivered);
  else delete entry.undelivered;
  save(entries);
}

/** The message a session still has to get, or null. */
function undeliveredFor({ cwd, epicId }) {
  return readLive(Date.now()).find((e) => isSame(e, { cwd, epicId }))?.undelivered ?? null;
}

/** True while a session still has to be judged. */
function has({ cwd, epicId }) {
  return readLive(Date.now()).some((e) => isSame(e, { cwd, epicId }));
}

/** The sessions to judge at `now` (epoch milliseconds); undelivered is null when there is none. */
function due(now) {
  return readLive(now)
    .filter((e) => e.dueAt <= now)
    .map(({ cwd, epicId, token, attempts, undelivered }) => ({
      cwd, epicId, token, attempts, undelivered: undelivered ?? null,
    }));
}

module.exports = { MAX_ATTEMPTS, add, done, retryLater, setUndelivered, undeliveredFor, has, due };
