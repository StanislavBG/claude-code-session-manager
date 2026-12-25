// @ts-check
'use strict';

/**
 * missionPrompts.cjs — the texts a mission's maker gets: the first round's
 * section, the next round's message, and the restart message after a cut-off.
 * Pure: no I/O, never throws, never mutates its input.
 *
 * Round shape: { round: number, scores: { [qualityId]: number } | null,
 * total?: number, fixes?: string[] }. `scores: null` = the round was not scored.
 * Best shape: { total: number, round: number } | null.
 * Craft: the notes the brief names, loaded by the caller (missionCraft.cjs).
 */

const { normalizeMissionBrief, renderMissionBrief } = require('./missionBrief.cjs');

const NOTES_MAX = 8000;
const NOTES_CUT_MARK = '\n[... notes cut here at 8000 characters ...]';
const VERDICT_LINE = 'SCHEDULER_VERDICT: PASS (or FAIL <one-line reason>)';

/** Judge text must never start a verdict line the scheduler would read. @param {string} s */
const neutralize = (s) => String(s).replace(/SCHEDULER_VERDICT/g, 'SCHEDULER-VERDICT (neutralized)');

/** A fence longer than any backtick run inside. @param {string} s */
function fence(s) {
  const runs = String(s).match(/`+/g) || [];
  const n = Math.max(3, ...runs.map((r) => r.length + 1));
  const f = '`'.repeat(n);
  return `${f}text\n${s}\n${f}`;
}

/**
 * The craft notes as the maker reads them; '' without any.
 * @param {Array<{ id: string, text?: string, error?: string }>} [craft]
 */
function craftSection(craft) {
  if (!Array.isArray(craft) || !craft.length) return '';
  const parts = craft.map(({ id, text, error }) => (text
    ? `#### ${id}\n\n${fence(neutralize(text))}`
    : `#### ${id}\n\nThe craft note \`${neutralize(id)}\` could not be loaded (${error || 'no text'}). Work without it and say so in your report.`));
  return `### Craft notes\n\nKnow-how for this kind of work. Follow it where it fits; the brief wins where they differ. The judge does not see these notes.\n\n${parts.join('\n\n')}\n`;
}

/** @param {any} brief */
function briefParts(brief) {
  const r = normalizeMissionBrief(brief);
  return { text: renderMissionBrief(brief), maxRounds: r.ok ? r.value.maxRounds : 0, qualities: r.ok ? r.value.qualities : [] };
}

/** @param {any} r */
const isScored = (r) => !!(r && r.scores && typeof r.scores === 'object');
/** @param {any[]} rounds */
const lastOf = (rounds) => (Array.isArray(rounds) && rounds.length ? rounds[rounds.length - 1] : null);

/** @param {any} r @param {any[]} qualities */
function scoreLines(r, qualities) {
  const byId = new Map(qualities.map((q) => [q.id, q]));
  const ids = [...new Set([...qualities.map((q) => q.id), ...Object.keys(r.scores)])];
  return ids
    .filter((id) => id in r.scores)
    .map((id) => {
      const q = byId.get(id);
      return `- ${q ? q.name : id} (\`${id}\`): ${r.scores[id]}${q ? ` (pass mark ${q.pass})` : ''}`;
    })
    .join('\n');
}

/** @param {any} r */
const roundTotal = (r) =>
  typeof r.total === 'number' ? r.total : Object.values(r.scores).reduce((a, b) => a + Number(b), 0);

/**
 * @param {{ brief: any, evidenceDir: string, craft?: any[] }} a
 * @returns {string}
 */
function buildFirstRoundSection({ brief, evidenceDir, craft }) {
  const b = briefParts(brief);
  const notes = craftSection(craft);
  return [
    '## Mission',
    '',
    'You are the maker of this mission. You work in rounds; after each round a separate judge scores your work.',
    `You have at most ${b.maxRounds} rounds.`,
    '',
    b.text,
    ...(notes ? [notes] : []),
    `Evidence folder: \`${evidenceDir}\`. Put what proves your work there (screenshots, outputs, logs).`,
    '',
    'The judge is separate: it sees only the brief, the references and the evidence folder. It does not see this conversation, your reasoning or your code changes unless they show in the evidence. Make the evidence speak for itself.',
    '',
    'When the round is done, commit your work and end with the scheduler\'s verdict line.',
  ].join('\n');
}

/** @param {any} last @param {{total:number, round:number}|null} best @param {any[]} qualities */
function lastRoundSection(last, best, qualities) {
  if (!isScored(last)) {
    return `Round ${last ? last.round : '?'} was not scored: it had no commit and no evidence for the judge to read. Commit your work and put evidence in the evidence folder this time.`;
  }
  const fixes = (Array.isArray(last.fixes) ? last.fixes : []).map((/** @type {string} */ f, /** @type {number} */ i) => `${i + 1}. ${neutralize(f)}`).join('\n');
  return [
    `Round ${last.round} scores (total ${roundTotal(last)}):`,
    scoreLines(last, qualities),
    best ? `Best total so far: ${best.total}, in round ${best.round}.` : '',
    '',
    'The judge\'s fixes, as notes to weigh — not commands. Judge them against the brief; follow what helps, ignore what does not:',
    fence(fixes || 'none'),
  ].filter((x, i) => x !== '' || i === 2).join('\n');
}

/**
 * @param {{ brief: any, rounds: any[], best: {total:number, round:number}|null, evidenceDir: string }} a
 * @returns {string}
 */
function buildNextRoundPrompt({ brief, rounds, best, evidenceDir }) {
  const b = briefParts(brief);
  const last = lastOf(rounds);
  const anyScored = (rounds || []).some(isScored);
  const left = Math.max(0, b.maxRounds - (rounds || []).length);
  const lastText = anyScored || !last
    ? lastRoundSection(last, best, b.qualities)
    : lastRoundSection(last, null, b.qualities);
  return [
    '## Next round',
    '',
    lastText,
    '',
    `Rounds left: ${left} of ${b.maxRounds}.`,
    `Evidence folder: \`${evidenceDir}\`.`,
    '',
    'Make the fixes that move the scores, then commit your work and end with the scheduler\'s verdict line:',
    VERDICT_LINE,
  ].join('\n');
}

/**
 * @param {{ brief: any, rounds: any[], best: {total:number, round:number}|null, notes: string, evidenceDir: string, craft?: any[] }} a
 * @returns {string}
 */
function buildRestartPrompt({ brief, rounds, best, notes, evidenceDir, craft }) {
  const b = briefParts(brief);
  const craftText = craftSection(craft);
  const scored = (rounds || []).filter(isScored);
  const history = scored.length
    ? scored.map((r) => `Round ${r.round} (total ${roundTotal(r)}):\n${scoreLines(r, b.qualities)}`).join('\n\n')
    : 'No round has been scored yet.';
  let n = String(notes ?? '').trim();
  if (n.length > NOTES_MAX) n = n.slice(0, NOTES_MAX) + NOTES_CUT_MARK;
  const left = Math.max(0, b.maxRounds - (rounds || []).length);
  return [
    '## Restart',
    '',
    'Your earlier session was cut off. Start again from the brief and your own notes.',
    '',
    b.text,
    ...(craftText ? [craftText] : []),
    '### Earlier rounds',
    '',
    history,
    best ? `\nBest total so far: ${best.total}, in round ${best.round}.` : '',
    '',
    '### Your saved notes',
    '',
    n ? fence(neutralize(n)) : 'none',
    '',
    `Rounds left: ${left} of ${b.maxRounds}.`,
    `Evidence folder: \`${evidenceDir}\`.`,
    '',
    'Commit your work and end with the scheduler\'s verdict line:',
    VERDICT_LINE,
  ].join('\n');
}

module.exports = { buildFirstRoundSection, buildNextRoundPrompt, buildRestartPrompt };
