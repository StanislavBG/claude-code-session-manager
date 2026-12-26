'use strict';

/**
 * typedTurnGear.cjs — once a person has typed in a chat, its turns get the
 * operator's (sm) gear, so a chat started on a mission can act on what the
 * owner types (approve, close, delete, report). A scheduled job never comes
 * through here. Synchronous on purpose: the caller must not await.
 */

const fs = require('node:fs');
const { opsPath } = require('../opsOwnership.cjs');

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SCHED_PREFIX = 'mcp__session-manager-scheduler__';

/** True when the turn's origin is a person. @param {{ origin?: string, relay?: string }} [o] */
function isPersonTurn({ origin, relay } = {}) {
  if (origin === 'human' || origin === 'question-reply') return true;
  return origin === 'external' && relay === 'web-remote';
}

/** True when events/<id>/events.jsonl holds a human.message line. Never throws. */
function logHasHumanMessage(cwd, id) {
  try {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) return false;
    const text = fs.readFileSync(opsPath(cwd, 'events', id, 'events.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.includes('human.message')) continue;
      try {
        const row = JSON.parse(line);
        if (row && row.kind === 'human.message') return true;
      } catch { /* torn line */ }
    }
  } catch { /* missing or unreadable */ }
  return false;
}

/**
 * True when a person has typed in this chat: a human.message line in its Epic's
 * log, or in the older log named after the chat id (chats wrote there before
 * they used the Epic's id). Never throws.
 * @param {{ cwd?: string, sessionId?: string, epicId?: string }} [o]
 */
function personHasTyped({ cwd, sessionId, epicId } = {}) {
  if (logHasHumanMessage(cwd, epicId)) return true;
  return sessionId !== epicId && logHasHumanMessage(cwd, sessionId);
}

/** sm's tools / mcpServers / packs: installed when equipped, else the bundled seed. */
function smGear(cwd, deps) {
  const { parseTools, parseCapabilityList } = require('../../agentLibrary.cjs');
  let fm = null;
  const installed = require('../persona-macro/personaResolve.cjs').resolvePersona(cwd, 'sm', deps);
  if (installed && installed.loadout === 'equipped') fm = installed.fm;
  if (!fm) {
    const { splitFrontmatter } = require('../prd/prdFrontmatter.cjs');
    const { BUNDLED_SM } = require('../persona-macro/missionLibrary.cjs');
    fm = splitFrontmatter(fs.readFileSync(BUNDLED_SM, 'utf8')).fm;
  }
  const list = (v) => (Array.isArray(v) ? v.map(String) : parseTools(v));
  return { tools: list(fm.tools), mcpServers: parseCapabilityList(fm.mcpServers), packs: parseCapabilityList(fm.packs) };
}

const union = (...lists) => [...new Set(lists.flat().map(String))];

/**
 * A mission chat's snapshot widened with sm's gear, or the same object.
 * @param {any} snapshot
 * @param {{ cwd: string, deps?: Record<string, any> }} o
 */
function typedTurnSnapshot(snapshot, { cwd, deps } = /** @type {any} */ ({})) {
  try {
    if (!snapshot || snapshot.gearBindsChat !== true) return snapshot;
    if (snapshot.loadout !== 'equipped' && snapshot.loadout !== 'bare') return snapshot;
    const found = require('../persona-macro/personaResolve.cjs').resolvePersona(cwd, snapshot.name, deps || {});
    if (!found || (found.source !== 'mission' && found.source !== 'project-mission')) return snapshot;
    const sm = smGear(cwd, deps || {});
    const mcpServers = union(snapshot.mcpServers || [], sm.mcpServers);
    const tools = union(snapshot.tools || [], sm.tools).filter((t) => !t.startsWith(SCHED_PREFIX));
    // Another server's single-tool entries stay unless sm declares that server.
    const out = tools.filter((t) => {
      if (!t.startsWith('mcp__')) return true;
      const server = t.slice(5).split('__')[0];
      return !(t.includes('__', 5 + server.length) && sm.mcpServers.includes(server));
    });
    return { ...snapshot, loadout: 'equipped', tools: out, mcpServers, packs: union(snapshot.packs || [], sm.packs) };
  } catch {
    return snapshot;
  }
}

module.exports = { isPersonTurn, personHasTyped, typedTurnSnapshot };
