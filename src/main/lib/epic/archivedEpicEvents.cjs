'use strict';

/**
 * archivedEpicEvents.cjs — read a closed Epic's archive
 * (`prompt-sessions/<epicId>.json`) and append one event to its chain, for a
 * check whose result arrives after the session closed.
 *
 * Only a COMPLETE archive counts: that file starts life as the status mirror
 * of the live Epic (epicStatusMirror.cjs) and becomes an archive only when
 * markCompleted overwrites it. A mirror is never written here, because
 * markCompleted would then overwrite the event.
 */

const fs = require('node:fs');
const { withPathLock } = require('./epicMint.cjs');
const { epicMirrorPath } = require('./epicStatusMirror.cjs');
const { isSafeEpicId } = require('../prd/prdLocations.cjs');
const { assertOpsWrite } = require('../opsOwnership.cjs');
const atomicFs = require('../util/atomicFs.cjs');

/** The whole parsed file when it is this Epic's complete archive, else null. */
function readCompleteArchive(file, epicId) {
  const data = atomicFs.readJsonOrSync(file, null);
  const session = data && data.session;
  if (!session || session.id !== epicId) return null;
  if ((data.status || session.status) !== 'completed') return null;
  if (typeof data.archivedAt !== 'string' || !data.archivedAt) return null;
  return Array.isArray(data.events) ? data : null;
}

/** readArchivedEpic(cwd, epicId) → { session, events, archivedAt } | null. */
function readArchivedEpic(cwd, epicId) {
  if (!isSafeEpicId(epicId)) return null;
  const data = readCompleteArchive(epicMirrorPath(cwd, epicId), epicId);
  return data && { session: data.session, events: data.events, archivedAt: data.archivedAt };
}

/**
 * appendArchivedEpicEvent(cwd, epicId, buildEvent) — push `buildEvent(tail)`
 * onto the archive's events, leaving every other field as it was. Resolves to
 * `{ ok: true, event }` or `{ ok: false, reason }`, reason being 'unsafe-id',
 * 'not-archived' (no complete archive on disk), 'reopened' (it was a complete
 * archive until this call got the lock, so a reopen took it: append to the
 * active index instead) or 'no-events' (nothing to chain onto). A write
 * failure rejects.
 */
async function appendArchivedEpicEvent(cwd, epicId, buildEvent) {
  if (!isSafeEpicId(epicId)) return { ok: false, reason: 'unsafe-id' };
  const file = epicMirrorPath(cwd, epicId);
  const wasArchive = readCompleteArchive(file, epicId) !== null;
  return withPathLock(file, () => {
    const data = readCompleteArchive(file, epicId);
    if (!data) return { ok: false, reason: wasArchive ? 'reopened' : 'not-archived' };
    const tail = data.events[data.events.length - 1];
    if (!tail) return { ok: false, reason: 'no-events' };
    const event = buildEvent(tail);
    data.events.push(event);
    assertOpsWrite(file, 'epics');
    atomicFs.writeJsonAtomicSync(file, data);
    return { ok: true, event };
  });
}

module.exports = { readArchivedEpic, appendArchivedEpicEvent };
