'use strict';

/**
 * autoCloseDecision.cjs — pure rule: may this session close because only
 * outside waits are left?
 *
 * The caller works out every input (outsideWaits.cjs, epicOutsideState.cjs with
 * the waiting rows left out of `jobs`, chat and worktree state). Anything
 * missing, malformed or unknown refuses: a session left open costs little, a
 * wrongly closed one hides work.
 *
 * A refuted PRD or unchecked work may stay behind only when a waiting validator
 * covers it, because that check reopens the session on a bad verdict. Here a
 * repair is a finished PRD whose `fixes` names the refuted PRD itself. The
 * wider targets of epicRepairs.cjs need finish times this input does not have,
 * so those cases refuse.
 *
 * No fs, no clock, no mutation.
 */

const { bareSlug } = require('../prd/depSlugResolve.cjs');

const isObj = (v) => v != null && typeof v === 'object';
const isBool = (v) => typeof v === 'boolean';
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isMs = (v) => Number.isFinite(v);
const isMsOrNull = (v) => v === null || isMs(v);
const isSlug = (v) => typeof v === 'string' && v !== '';
const isSlugList = (v) => Array.isArray(v) && v.every(isSlug);
const isPrdList = (v) => Array.isArray(v) && v.every((p) => isObj(p) && isSlug(p.slug));
const isLink = (l) => isObj(l) && isSlug(l.slug) && isSlugList(l.fixes) && isSlugList(l.dependsOn);

const isRecord = (r) =>
  isObj(r) &&
  isSlug(r.state) &&
  isPrdList(r.refuted) &&
  isSlugList(r.unvalidated) &&
  (r.state !== 'blocked' || (isObj(r.blocked) && isSlug(r.blocked.kind) &&
    (r.blocked.kind !== 'refuted' || (isPrdList(r.blocked.prds) && r.blocked.prds.length > 0))));

/** @type {Record<string, (v: any) => boolean>} */
const INPUT_CHECKS = {
  status: isSlug,
  onlyOutsideWaits: isBool,
  record: isRecord,
  links: (v) => Array.isArray(v) && v.every(isLink),
  finished: isSlugList,
  waitingValidators: isSlugList,
  needsInput: isBool,
  openNotes: isCount,
  waitingScripts: isCount,
  chatBusy: isBool,
  reportsInFlight: isCount,
  resultsDelivered: isBool,
  lastActivityAt: isMsOrNull,
  lastReopenedAt: isMsOrNull,
  lastTurnAt: isMsOrNull,
  lastDigestAt: isMsOrNull,
  worktreeClean: isBool,
  now: isMs,
  idleMs: (v) => isMs(v) && v >= 0,
};

/** Bare slugs a waiting validator depends on, directly or through other PRDs. */
function coveredSlugs(links, waitingValidators) {
  const depsOf = new Map();
  for (const l of links) {
    const slug = bareSlug(l.slug);
    depsOf.set(slug, [...(depsOf.get(slug) ?? []), ...l.dependsOn.map(bareSlug)]);
  }
  const covered = new Set();
  const queue = waitingValidators.flatMap((v) => depsOf.get(bareSlug(v)) ?? []);
  while (queue.length > 0) {
    const slug = queue.pop();
    if (covered.has(slug)) continue;
    covered.add(slug);
    queue.push(...(depsOf.get(slug) ?? []));
  }
  return covered;
}

/** Why the session's work record forbids closing, or null. */
function workRefusal({ record, links, finished, waitingValidators }) {
  const { state, blocked } = record;
  if (state === 'blocked' && blocked.kind !== 'refuted') return `the session is blocked: ${blocked.kind}`;
  if (!['verified', 'open', 'in_review', 'blocked'].includes(state)) return `the session state is ${state}`;

  // `blocked` names only the refuted PRDs even when another one stopped, so
  // read the counts too when the caller passes the whole record.
  const counts = isObj(record.prds) ? record.prds : {};
  if (state === 'blocked' && (counts.failed > 0 || counts.needsReview > 0 || counts.quarantined > 0)) {
    return 'a stopped PRD is not repaired';
  }

  const covered = coveredSlugs(links, waitingValidators);
  const done = new Set(finished.map(bareSlug));
  const unrepaired = new Set(
    [
      ...record.refuted.filter((p) => !(Array.isArray(p.repairedBy) && p.repairedBy.length > 0)),
      ...(state === 'blocked' ? blocked.prds : []),
    ].map((p) => bareSlug(p.slug)),
  );
  for (const slug of unrepaired) {
    const repairs = links
      .filter((l) => l.fixes.some((f) => bareSlug(f) === slug))
      .map((l) => bareSlug(l.slug))
      .filter((s) => s !== slug && done.has(s));
    if (repairs.length === 0) return `${slug} failed its check and is not repaired`;
    const open = repairs.find((s) => !covered.has(s));
    if (open) return `${slug} failed its check and no waiting check covers its repair ${open}`;
  }

  const unchecked = record.unvalidated.map(bareSlug).find((s) => !covered.has(s));
  if (unchecked) return `${unchecked} is finished but has not been checked`;
  return null;
}

/** Was the last reopen followed by something that dealt with it? */
function reopenHandled({ lastReopenedAt, lastReopenedBy, lastTurnAt, lastDigestAt }) {
  if (lastReopenedAt === null) return true;
  if (lastTurnAt !== null && lastTurnAt > lastReopenedAt) return true;
  // A fresh job may have handled the digest without a chat turn.
  return lastReopenedBy === 'scheduler' && lastDigestAt !== null && lastDigestAt > lastReopenedAt;
}

function refusal(input) {
  if (!isObj(input)) return 'the input is missing';
  const bad = Object.keys(INPUT_CHECKS).find((key) => !INPUT_CHECKS[key](input[key]));
  if (bad) return `the input "${bad}" is missing or malformed`;

  if (input.status !== 'active') return 'the session is not active';
  if (!input.onlyOutsideWaits) return 'other work is left';
  if (input.needsInput) return 'a question is open';
  if (input.openNotes > 0) return 'a Needs you note is open';
  if (input.waitingScripts > 0) return 'a video script waits for approval';
  if (input.chatBusy) return 'the chat is busy';
  if (input.reportsInFlight > 0) return 'a report or scheduler turn is still on its way';
  if (!input.resultsDelivered) return 'the newest results were not given to the chat yet';
  const work = workRefusal(input);
  if (work) return work;
  if (!reopenHandled(input)) return 'the session was reopened and nothing has happened since';
  if (input.lastActivityAt === null) return 'the last chat activity is unknown';
  if (input.now - input.lastActivityAt < input.idleMs) return 'the chat was active recently';
  if (!input.worktreeClean) return 'the worktree has uncommitted edits';
  return null;
}

/**
 * All slugs may be bare or carry their `NN-` prefix; times are in ms. An
 * unknown `lastReopenedBy` counts as 'user'.
 *
 * @param {{
 *   status: string,
 *   onlyOutsideWaits: boolean,
 *   record: { state: string, blocked: null | { kind: string, prds: { slug: string }[] }, refuted: { slug: string, repairedBy?: string[] }[], unvalidated: string[], prds?: { failed?: number, needsReview?: number, quarantined?: number } },
 *   links: { slug: string, fixes: string[], dependsOn: string[] }[],
 *   finished: string[],
 *   waitingValidators: string[],
 *   needsInput: boolean,
 *   openNotes: number,
 *   waitingScripts: number,
 *   chatBusy: boolean,
 *   reportsInFlight: number,
 *   resultsDelivered: boolean,
 *   lastActivityAt: number|null,
 *   lastReopenedAt: number|null,
 *   lastReopenedBy?: 'user'|'scheduler'|null,
 *   lastTurnAt: number|null,
 *   lastDigestAt: number|null,
 *   worktreeClean: boolean,
 *   now: number,
 *   idleMs: number,
 * }} input
 * @returns {{ close: boolean, reason: string }}
 */
function decideAutoClose(input) {
  const reason = refusal(input);
  return reason ? { close: false, reason } : { close: true, reason: 'only outside waits are left' };
}

module.exports = { decideAutoClose };
