'use strict';

/**
 * epicAgentRefresh.cjs — the two paths by which an agent change reaches an existing Epic.
 *
 * An Epic minted with an agentType pins its persona as an AgentSnapshot (epicMint.cjs's
 * AGENT SNAPSHOT PIN); every later turn builds from that snapshot, so an edit to the persona
 * file reaches only NEW Epics. The exceptions:
 *  1. refreshEpicAgentSnapshot — the explicit action that re-snapshots the persona (same
 *     agentType + packs) and re-stamps the Epic's agentSnapshotId. An unchanged persona (same
 *     content id) is a no-op that writes nothing.
 *  2. renameRetiredAgents — for WAITING ('proposed') Epics only: one that names the retired
 *     `architect` moves to `sm`, so approving it does not start an agent that is gone.
 * Both write one audit record { kind: 'epic_agent_snapshot_updated', epicId, from, to } per change.
 *
 * Electron-free at load; electron/config/ipcSchemas are required lazily in the register fn.
 */

const { activeIndexPath, readActiveIndex, writeActiveIndex, withPathLock, personaFileExists } = require('./epicMint.cjs');
const { mirrorEpicStatus } = require('./epicStatusMirror.cjs');
const { appendAuditEvent } = require('../telemetry/auditLog.cjs');

const AUDIT_KIND = 'epic_agent_snapshot_updated';

// Only `architect`: every other retired agent has a mission of the same name, which still resolves.
const RETIRED_AGENT = 'architect';
const REPLACEMENT_AGENT = 'sm';

const fail = (code, message) => ({ ok: false, code, message });

function readRow(cwd, epicId) {
  const index = readActiveIndex(cwd);
  return Object.prototype.hasOwnProperty.call(index.sessions, epicId) ? index.sessions[epicId] : null;
}

/**
 * @param {{ cwd: string, epicId: string, deps?: object }} opts
 * @returns {Promise<
 *   | { ok: true, changed: boolean, from: string|null, to: string, session: object }
 *   | { ok: false, code: string, message: string }>}
 */
async function refreshEpicAgentSnapshot({ cwd, epicId, deps = {} } = {}) {
  if (typeof cwd !== 'string' || !cwd || typeof epicId !== 'string' || !epicId) {
    return fail('invalid_args', 'cwd and epicId are required.');
  }
  const row = readRow(cwd, epicId);
  if (!row) return fail('not_found', `No open Epic ${epicId} in ${cwd}.`);
  if (!row.agentType) return fail('no_agent_type', `Epic ${epicId} has no agentType to snapshot.`);
  if (row.agentCli) return fail('not_pinnable', `Epic ${epicId} runs a non-Claude agent CLI; it loads no agent file.`);

  const agentSnapshot = require('../claude/agentSnapshot.cjs');
  const build = deps.buildAgentSnapshot || agentSnapshot.buildAgentSnapshot;
  const built = await build({
    cwd,
    agentType: row.agentType,
    packs: Array.isArray(row.packs) ? row.packs : [],
    deps: deps.snapshotDeps || {},
  });
  if (built.refusal) return fail(built.refusal.code, built.refusal.detail);

  const from = typeof row.agentSnapshotId === 'string' ? row.agentSnapshotId : null;
  if (built.id === from) return { ok: true, changed: false, from, to: built.id, session: row };

  // Write-once + content-addressed: an id another Epic already pinned is a no-op write.
  const write = deps.writeAgentSnapshot || agentSnapshot.writeAgentSnapshot;
  await write(cwd, built.snapshot);

  let result;
  try {
    result = await withPathLock(activeIndexPath(cwd), async () => {
      const index = readActiveIndex(cwd);
      const current = Object.prototype.hasOwnProperty.call(index.sessions, epicId) ? index.sessions[epicId] : null;
      if (!current) return fail('not_found', `Epic ${epicId} disappeared before it could be re-stamped.`);
      const prior = typeof current.agentSnapshotId === 'string' ? current.agentSnapshotId : null;
      if (prior === built.id) return { ok: true, changed: false, from: prior, to: built.id, session: current };
      const session = { ...current, agentSnapshotId: built.id };
      index.sessions[epicId] = session;
      writeActiveIndex(cwd, index);
      mirrorEpicStatus(cwd, epicId, { session });
      return { ok: true, changed: true, from: prior, to: built.id, session };
    });
  } catch (err) {
    return fail('write_failed', `Could not re-stamp Epic ${epicId}: ${err && err.message ? err.message : err}`);
  }
  if (result.ok && result.changed) {
    appendAuditEvent(AUDIT_KIND, { cwd, epicId, from: result.from, to: result.to }, deps.auditOpts || {});
  }
  return result;
}

/** True for a session row renameRetiredAgents would move: waiting, Claude Code, on the retired agent. */
function isWaitingOnRetiredAgent(row) {
  return !!row && row.status === 'proposed' && !row.agentCli && row.agentType === RETIRED_AGENT;
}

const packsOf = (row) => (Array.isArray(row.packs) ? row.packs : []);
const waitingRows = (index) => Object.entries(index.sessions).filter(([, row]) => isWaitingOnRetiredAgent(row));

/**
 * Move every waiting session of `cwd` that names the retired agent to its replacement, pinned to
 * a snapshot of the replacement with the session's own packs. Never throws. Writes nothing when
 * the retired name still resolves, or when a snapshot cannot be built.
 * @param {string} cwd
 * @param {object} [deps]
 * @returns {Promise<{ ok: true, changed: number } | { ok: false, code: string, message: string }>}
 */
async function renameRetiredAgents(cwd, deps = {}) {
  let changes;
  try {
    const waiting = waitingRows(readActiveIndex(cwd));
    if (!waiting.length) return { ok: true, changed: 0 };
    const snapshotDeps = deps.snapshotDeps || {};
    if (personaFileExists(cwd, RETIRED_AGENT, snapshotDeps)) return { ok: true, changed: 0 };

    const agentSnapshot = require('../claude/agentSnapshot.cjs');
    const build = deps.buildAgentSnapshot || agentSnapshot.buildAgentSnapshot;
    const write = deps.writeAgentSnapshot || agentSnapshot.writeAgentSnapshot;
    // One snapshot per distinct pack list. All are built before any is written.
    const builtByPacks = new Map();
    for (const [, row] of waiting) {
      const packs = packsOf(row);
      const key = JSON.stringify(packs);
      if (builtByPacks.has(key)) continue;
      const built = await build({ cwd, agentType: REPLACEMENT_AGENT, packs, deps: snapshotDeps });
      if (built.refusal) return fail(built.refusal.code, built.refusal.detail);
      builtByPacks.set(key, built);
    }
    for (const built of builtByPacks.values()) await write(cwd, built.snapshot);

    changes = await withPathLock(activeIndexPath(cwd), async () => {
      const index = readActiveIndex(cwd);
      const done = [];
      for (const [epicId, row] of waitingRows(index)) {
        const built = builtByPacks.get(JSON.stringify(packsOf(row)));
        if (!built) continue; // appeared since the first read; the next load moves it
        const session = { ...row, agentType: REPLACEMENT_AGENT, agentSnapshotId: built.id };
        index.sessions[epicId] = session;
        done.push({ epicId, from: typeof row.agentSnapshotId === 'string' ? row.agentSnapshotId : null, to: built.id, session });
      }
      if (!done.length) return done;
      writeActiveIndex(cwd, index);
      for (const { epicId, session } of done) {
        // The list is already written: one bad mirror must not hide the other changes.
        try {
          mirrorEpicStatus(cwd, epicId, { session });
        } catch (err) {
          console.warn(`[epicAgentRefresh] could not mirror ${epicId}:`, err && err.message);
        }
      }
      return done;
    });
  } catch (err) {
    return fail('rename_failed', `Could not move waiting sessions to ${REPLACEMENT_AGENT}: ${err && err.message ? err.message : err}`);
  }
  for (const { epicId, from, to } of changes) {
    appendAuditEvent(AUDIT_KIND, { cwd, epicId, from, to, fromAgent: RETIRED_AGENT, toAgent: REPLACEMENT_AGENT }, deps.auditOpts || {});
  }
  return { ok: true, changed: changes.length };
}

function registerEpicAgentRefreshHandlers() {
  const { ipcMain } = require('electron');
  const { validatePath } = require('../../config.cjs');
  const { schemas: s, validated: v } = require('../../ipcSchemas.cjs');
  ipcMain.handle(
    'epic:refresh-agent-snapshot',
    v(s.epicRefreshAgentSnapshot, ({ cwd, epicId }) => {
      validatePath(cwd);
      return refreshEpicAgentSnapshot({ cwd, epicId });
    }),
  );
}

module.exports = {
  refreshEpicAgentSnapshot,
  renameRetiredAgents,
  isWaitingOnRetiredAgent,
  registerEpicAgentRefreshHandlers,
  AUDIT_KIND,
};
