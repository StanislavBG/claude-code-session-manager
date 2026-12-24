/**
 * missionRounds.cjs — the pure rules of a mission loop: turn a judge's answer
 * into a scored round, pick the best round, and say whether to go on or stop.
 * The scheduler, not an agent, applies them, so a mission always ends.
 *
 * brief = { qualities: [{ id, pass }], maxRounds, noGainRounds } (normalized)
 * round = { n, status: 'scored'|'judge-failed'|'no-evidence',
 *           scores?, total?, passed?, fixes?, beatsBest? }
 */

'use strict';

/** No brief can ask for more rounds than this. */
const HARD_MAX_ROUNDS = 8;
const MAX_FIXES = 3;

function isValidScore(score) {
  return typeof score === 'number' && score >= 1 && score <= 10 && Number.isInteger(score * 2);
}

/** Returns { scores, total, passed, fixes }, or { error } for an unusable answer. */
function scoreRound(brief, judgeOutput) {
  if (!Array.isArray(judgeOutput?.scores)) return { error: 'judge answer has no scores list' };

  const known = new Set(brief.qualities.map((q) => q.id));
  const byId = new Map();
  for (const entry of judgeOutput.scores) {
    const id = entry?.quality;
    if (!known.has(id)) return { error: `unknown quality: ${id}` };
    if (byId.has(id)) return { error: `quality listed twice: ${id}` };
    if (!isValidScore(entry.score)) {
      return { error: `score for ${id} must be a whole or half point from 1 to 10` };
    }
    byId.set(id, entry.score);
  }
  const missing = brief.qualities.find((q) => !byId.has(q.id));
  if (missing) return { error: `missing quality: ${missing.id}` };

  const fixes = Array.isArray(judgeOutput.fixes) ? judgeOutput.fixes : [];
  return {
    scores: Object.fromEntries(byId),
    total: [...byId.values()].reduce((sum, score) => sum + score, 0),
    passed: brief.qualities.every((q) => byId.get(q.id) >= q.pass),
    fixes: fixes.filter((fix) => typeof fix === 'string' && fix.trim()).slice(0, MAX_FIXES),
  };
}

const scoredRounds = (rounds) => rounds.filter((round) => round.status === 'scored');

function isTie(a, b) {
  return Boolean(a.passed) === Boolean(b.passed) && a.total === b.total;
}

function replacesBest(round, best) {
  if (!best) return true;
  if (Boolean(round.passed) !== Boolean(best.passed)) return Boolean(round.passed);
  return round.total > best.total || (isTie(round, best) && round.beatsBest === true);
}

/** Every round that was the best when it was scored, oldest first. The last one is the best now. */
function bestHistory(rounds) {
  const history = [];
  for (const round of scoredRounds(rounds)) {
    if (replacesBest(round, history.at(-1))) history.push(round);
  }
  return history;
}

function bestRound(rounds) {
  return bestHistory(rounds).at(-1) ?? null;
}

/**
 * True when the newest scored round ties the best round before it. The caller
 * has the two compared and stores `beatsBest` on the newest round.
 */
function needsComparison(_brief, rounds) {
  const scored = scoredRounds(rounds);
  const newest = scored.at(-1);
  const bestBefore = bestRound(scored.slice(0, -1));
  return bestBefore !== null && isTie(newest, bestBefore);
}

/** Returns { action: 'continue' } or { action: 'stop', reason: 'passed'|'max-rounds'|'no-gain' }. */
function nextStep(brief, rounds) {
  const history = bestHistory(rounds);
  if (history.at(-1)?.passed) return { action: 'stop', reason: 'passed' };

  // Two checks, not Math.min: a missing maxRounds must still hit the hard stop.
  if (rounds.length >= HARD_MAX_ROUNDS || rounds.length >= brief.maxRounds) {
    return { action: 'stop', reason: 'max-rounds' };
  }

  // The first scored round always becomes the best, so a stop needs more than noGainRounds of them.
  const recent = scoredRounds(rounds).slice(-brief.noGainRounds);
  if (recent.length > 0 && !recent.some((round) => history.includes(round))) {
    return { action: 'stop', reason: 'no-gain' };
  }
  return { action: 'continue' };
}

module.exports = { scoreRound, bestRound, nextStep, needsComparison };
