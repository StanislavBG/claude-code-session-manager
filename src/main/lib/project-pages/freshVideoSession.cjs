'use strict';

/**
 * freshVideoSession.cjs — finds or opens the replacement session for a video
 * entry whose own session is closed. One in-flight guard (`launching`) and one
 * externalRef marker (`rebuild:<entryId>`) serve every caller, so two paths can
 * never open two sessions for one entry.
 */

const path = require('node:path');

/** A rebuild session still proposed after this long was never approved. */
const PROPOSED_MS = 15 * 60 * 1000;

/** abs cwd + entryId with a session launch still unanswered (its late result clears it). */
const launching = new Set();

const keyOf = (cwd, entryId) => `${path.resolve(cwd)}\0${entryId}`;

/** The index sessions marked as rebuilds of `entryId`. */
function rebuildSessionsOf(cwd, entryId, readActiveIndex) {
  const entries = Object.entries(readActiveIndex(cwd)?.sessions || {})
    .filter(([, s]) => s?.source?.externalRef === `rebuild:${entryId}`);
  const active = entries.find(([, s]) => s.status === 'active');
  return {
    activeEpicId: active ? active[0] : null,
    proposed: entries.filter(([, s]) => s.status === 'proposed').map(([epicId, s]) => ({ epicId, createdAt: s.createdAt })),
  };
}

const isLaunching = (cwd, entryId) => launching.has(keyOf(cwd, entryId));

/**
 * -> { epicId } | { waiting: 'launch-unanswered'|'no-window'|'timeout' } | { error }.
 * deps: { startExternalNewSession?, onLateResult? (called after the key is cleared) }.
 */
async function openFreshVideoSession(cwd, { entryId, macro, extraInstructions, startedBy }, deps = {}) {
  const key = keyOf(cwd, entryId);
  if (launching.has(key)) return { waiting: 'launch-unanswered' };
  const { replaceEntryInstructions } = require('./videoReviewIpc.cjs');
  const payload = {
    cwd,
    agentName: macro.agentName,
    tag: macro.tag,
    title: macro.label,
    prompt: `${macro.prompt}\n\nAdditional instructions: ${replaceEntryInstructions(extraInstructions, entryId)}`,
    macroId: macro.id,
    via: startedBy ? 'script' : 'person',
    mintOnly: true,
    ...(startedBy ? { startedBy } : {}),
    externalRef: `rebuild:${entryId}`,
  };
  const launch = deps.startExternalNewSession || ((p, o) => require('../../chatRunner.cjs').startExternalNewSession(p, o));
  const onLateResult = async (late) => {
    launching.delete(key);
    if (deps.onLateResult) await deps.onLateResult(late);
  };
  launching.add(key);
  let result;
  try {
    result = await launch(payload, { onLateResult });
  } catch (e) {
    result = { ok: false, error: e?.message };
  }
  if (result?.reason !== 'timeout') launching.delete(key);
  if (result?.ok && result.epicId) return { epicId: result.epicId };
  if (result?.reason === 'no-window' || result?.reason === 'timeout') return { waiting: result.reason };
  return { error: String(result?.error || 'the session could not be opened') };
}

module.exports = { PROPOSED_MS, rebuildSessionsOf, openFreshVideoSession, isLaunching, _resetForTests: () => launching.clear() };
