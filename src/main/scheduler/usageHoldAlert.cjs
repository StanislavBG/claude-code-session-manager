// @ts-check
/**
 * scheduler/usageHoldAlert.cjs — pure memory of which script jobs (Tasks,
 * macros) a usage hold refused, and when to tell the owner: once when a hold
 * starts and once when it has lasted 24 h. On Nov 29-Dec 3 a 4.7-day hold
 * stopped 40 Burrow runs and nobody was told. No IO, no timers; now() injected.
 *
 * Hold identity: holdKey = `reason|window|resetISO` (utilizationHold.holdIdentityKey).
 * State is kept per reason+window group (max 8) so alternating windows neither
 * clear jobs nor resend a stage; a new reset more than 60 s away is a new hold.
 */
'use strict';

const path = require('path');

const DAY_MS = 24 * 3600_000;
const RESET_JITTER_MS = 60_000;
const MAX_ENTRIES = 200;
const MAX_GROUPS = 8;
const MAX_LISTED = 10;
const STAGES = /** @type {const} */ (['started', 'over-24h']);

/** @typedef {{ cwd: string, kind: 'task'|'macro', name: string, count: number, firstAt: number, lastAt: number }} HeldJob */
/** @typedef {{ holdKey: string, resetMs: number, entries: Map<string, HeldJob>, stagesSent: Set<string> }} Group */

/**
 * @param {unknown} holdKey
 * @returns {{ group: string, window: string, reset: string, resetMs: number } | null}
 */
function parseKey(holdKey) {
  if (typeof holdKey !== 'string' || !holdKey) return null;
  const parts = holdKey.split('|');
  if (parts.length < 3) return null;
  const reset = parts.slice(2).join('|');
  return { group: `${parts[0]}|${parts[1]}`, window: parts[1], reset, resetMs: Date.parse(reset) };
}

/**
 * Same hold: reason and window match, resets within 60 s (or equal raw when unparseable).
 * @param {string} a @param {string} b
 */
function sameHold(a, b) {
  const pa = parseKey(a);
  const pb = parseKey(b);
  if (!pa || !pb || pa.group !== pb.group) return false;
  if (Number.isFinite(pa.resetMs) && Number.isFinite(pb.resetMs)) return Math.abs(pa.resetMs - pb.resetMs) <= RESET_JITTER_MS;
  return pa.reset === pb.reset;
}

/** @param {unknown} v @returns {number} */
function toMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string') return Date.parse(v);
  return NaN;
}

/** @param {{ now?: () => number }} [opts] */
function createUsageHoldAlert(opts = {}) {
  const now = opts.now ?? Date.now;
  /** @type {Map<string, Group>} */
  const groups = new Map();
  /** @type {string | null} */
  let lastGroup = null;

  function prune() {
    const t = now();
    for (const [k, g] of groups) {
      if (Number.isFinite(g.resetMs) && g.resetMs < t) groups.delete(k);
    }
    if (lastGroup && !groups.has(lastGroup)) lastGroup = null;
  }

  /** @param {string} holdKey @param {boolean} create @returns {Group | null} */
  function groupFor(holdKey, create) {
    prune();
    const p = parseKey(holdKey);
    if (!p) return null;
    const g = groups.get(p.group);
    if (g && sameHold(g.holdKey, holdKey)) {
      groups.delete(p.group);
      groups.set(p.group, g); // refresh recency
      return g;
    }
    if (!create) return null;
    if (Number.isFinite(p.resetMs) && p.resetMs < now()) return null;
    /** @type {Group} */
    const fresh = { holdKey, resetMs: p.resetMs, entries: new Map(), stagesSent: new Set() };
    groups.delete(p.group);
    groups.set(p.group, fresh);
    while (groups.size > MAX_GROUPS) {
      const oldest = groups.keys().next().value;
      if (oldest === undefined) break;
      groups.delete(oldest);
    }
    return fresh;
  }

  /** @param {Group} g @returns {HeldJob[]} */
  function sorted(g) {
    return [...g.entries.values()].map((e) => ({ ...e })).sort((a, b) => b.count - a.count || b.lastAt - a.lastAt);
  }

  /** @param {{ cwd?: string, kind?: 'task'|'macro', name?: string, holdKey?: string }} input */
  function noteHeld(input) {
    if (!input || typeof input !== 'object') return;
    const { cwd, name, holdKey } = input;
    if (typeof cwd !== 'string' || !cwd || typeof name !== 'string' || !name || typeof holdKey !== 'string') return;
    const kind = input.kind === 'macro' ? 'macro' : 'task';
    const g = groupFor(holdKey, true);
    if (!g) return;
    const id = `${cwd}\u0000${kind}\u0000${name}`;
    const t = now();
    const e = g.entries.get(id);
    if (e) {
      g.entries.delete(id);
      g.entries.set(id, { ...e, count: e.count + 1, lastAt: t });
    } else {
      g.entries.set(id, { cwd, kind, name, count: 1, firstAt: t, lastAt: t });
      while (g.entries.size > MAX_ENTRIES) {
        const oldest = g.entries.keys().next().value;
        if (oldest === undefined) break;
        g.entries.delete(oldest);
      }
    }
  }

  /** @param {string} holdKey @returns {HeldJob[]} */
  function heldJobs(holdKey) {
    const g = groupFor(holdKey, false);
    return g ? sorted(g) : [];
  }

  /**
   * @param {string} window @param {number} heldMs @param {HeldJob[]} jobs @param {number} pending
   * @returns {string}
   */
  function message(window, heldMs, jobs, pending) {
    const hours = Math.max(0, Math.floor(heldMs / 3600_000));
    const head = `Usage hold on the ${window || 'binding'} window for ${hours} h.`;
    let body;
    if (jobs.length === 0) body = 'Held script jobs: none, no script job has been refused yet.';
    else {
      const list = jobs.slice(0, MAX_LISTED).map((j) => `${path.basename(j.cwd)}: ${j.name} (x${j.count})`);
      if (jobs.length > MAX_LISTED) list.push(`+${jobs.length - MAX_LISTED} more`);
      body = `Held script jobs: ${list.join(', ')}.`;
    }
    return `${head} ${body} ${pending} pending PRDs.`;
  }

  /**
   * @param {{ holdKey?: string, window?: string | null, startedAt?: string | number, pendingSlugs?: string[] }} input
   * @returns {{ stage: 'started'|'over-24h', message: string, heldJobs: HeldJob[] } | null}
   */
  function due(input) {
    if (!input || typeof input !== 'object' || typeof input.holdKey !== 'string' || !input.holdKey) return null;
    const started = toMs(input.startedAt);
    if (!Number.isFinite(started)) return null;
    const g = groupFor(input.holdKey, true);
    const p = parseKey(input.holdKey);
    if (!g || !p) return null;
    lastGroup = p.group;
    const heldMs = now() - started;
    /** @type {'started'|'over-24h' | null} */
    let stage = null;
    if (heldMs >= DAY_MS) {
      if (!g.stagesSent.has('over-24h')) stage = 'over-24h';
      g.stagesSent.add('started');
    } else if (!g.stagesSent.has('started')) stage = 'started';
    if (!stage) return null;
    g.stagesSent.add(stage);
    const jobs = sorted(g);
    const pending = Array.isArray(input.pendingSlugs) ? input.pendingSlugs.length : 0;
    return { stage, message: message(input.window || p.window, heldMs, jobs, pending), heldJobs: jobs };
  }

  /** @returns {{ holdKey: string, stagesSent: string[] } | null} */
  function snapshot() {
    prune();
    const g = lastGroup ? groups.get(lastGroup) : undefined;
    if (!g) return null;
    return { holdKey: g.holdKey, stagesSent: STAGES.filter((s) => g.stagesSent.has(s)) };
  }

  /** @param {unknown} snap */
  function restore(snap) {
    if (!snap || typeof snap !== 'object') return;
    const s = /** @type {{ holdKey?: unknown, stagesSent?: unknown }} */ (snap);
    if (typeof s.holdKey !== 'string' || !Array.isArray(s.stagesSent)) return;
    const p = parseKey(s.holdKey);
    if (!p) return;
    const g = groupFor(s.holdKey, true);
    if (!g) return;
    for (const st of s.stagesSent) if (typeof st === 'string' && /** @type {readonly string[]} */ (STAGES).includes(st)) g.stagesSent.add(st);
    lastGroup = p.group;
  }

  function reset() {
    groups.clear();
    lastGroup = null;
  }

  return { noteHeld, heldJobs, due, snapshot, restore, reset };
}

module.exports = { createUsageHoldAlert, sameHold, MAX_ENTRIES, MAX_GROUPS, DAY_MS };
