// @ts-check
'use strict';

/**
 * missionBrief.cjs — owns the shape of the mission brief: its limits, its
 * validation and its markdown form. Everything else reads a brief through here.
 *
 * A mission is a PRD whose work is judged in rounds: one maker session keeps
 * working on one outcome and a fresh judge scores each round. The brief says
 * what to reach and how it is scored. `tools` are hints in words; they grant
 * nothing. `craft` names notes for the maker only, so the markdown form, which
 * the judge reads too, leaves it out (missionCraft.cjs loads the notes).
 *
 * Pure: no I/O, never throws, never mutates its input.
 */

const { z } = require('zod');

/** @typedef {{ id: string, name: string, guide: string, pass: number }} MissionQuality */
/** @typedef {{ outcome: string, references: string[], limits: string[], tools: string[], craft: string[], qualities: MissionQuality[], maxRounds: number, noGainRounds: number }} MissionBrief */
/** @typedef {{ ok: true, value: MissionBrief } | { ok: false, error: string }} MissionBriefResult */

const MISSION_LIMITS = Object.freeze({
  outcomeMax: 2000,
  referencesMax: 10,
  limitsMax: 10,
  limitMax: 300,
  toolsMax: 10,
  craftMax: 3,
  craftIdMax: 60,
  qualitiesMin: 1,
  qualitiesMax: 6,
  qualityIdMax: 40,
  qualityNameMax: 80,
  qualityGuideMax: 600,
  passMin: 1,
  passMax: 10,
  roundsMin: 1,
  roundsMax: 8,
  maxRoundsDefault: 4,
  noGainRoundsDefault: 2,
});

const L = MISSION_LIMITS;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A craft note's id; it becomes a file name, so nothing else may pass. */
const CRAFT_ID_RE = /^[a-z][a-z0-9-]*$/;
const CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;

/** @param {string} s */
const isOneLine = (s) => !CONTROL_RE.test(s);
/** @param {string} s */
const isMultiLine = (s) => !CONTROL_RE.test(s.replace(/\n/g, ''));
/** Absolute on any OS, or home-relative. @param {string} p */
const isRelative = (p) => !/^(?:[/\\~]|[a-z]:)/i.test(p);
/** @param {string} p */
const staysInside = (p) => !p.split(/[/\\]/).includes('..');

const text = (max = Infinity) => z.string().trim().min(1, 'must not be empty')
  .refine((s) => s.length <= max, `must be at most ${max} characters`);
const line = (max = Infinity) => text(max).refine(isOneLine, 'must be one line without control characters');
const prose = (max = Infinity) => text(max).refine(isMultiLine, 'must not hold control characters other than newline');
const rounds = () => z.number().int().min(L.roundsMin).max(L.roundsMax);

const qualitySchema = z.object({
  id: line(L.qualityIdMax).refine((s) => KEBAB_RE.test(s), 'must be kebab-case'),
  name: line(L.qualityNameMax),
  guide: prose(L.qualityGuideMax),
  pass: z.number().int().min(L.passMin).max(L.passMax),
}).strict();

const referenceSchema = line()
  .refine(isRelative, 'must be a repo-relative path, not an absolute one')
  .refine(staysInside, "must not hold a '..' segment");

const briefSchema = z.object({
  outcome: prose(L.outcomeMax),
  references: z.array(referenceSchema).max(L.referencesMax).optional(),
  limits: z.array(line(L.limitMax)).max(L.limitsMax).optional(),
  tools: z.array(line()).max(L.toolsMax).optional(),
  craft: z.array(line(L.craftIdMax).refine((s) => CRAFT_ID_RE.test(s), 'must be kebab-case')).max(L.craftMax).optional(),
  qualities: z.array(qualitySchema).min(L.qualitiesMin).max(L.qualitiesMax),
  maxRounds: rounds().optional(),
  noGainRounds: rounds().optional(),
}).strict();

/** ['qualities', 0, 'id'] -> 'qualities[0].id'. @param {ReadonlyArray<PropertyKey>} path */
function fieldName(path) {
  return path.map((k) => (typeof k === 'number' ? `[${k}]` : `.${String(k)}`)).join('').replace(/^\./, '') || 'brief';
}

/**
 * Validate a raw brief and fill in its defaults.
 * @param {unknown} input
 * @returns {MissionBriefResult} the error names the field at fault
 */
function normalizeMissionBrief(input) {
  try {
    const parsed = briefSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, error: `${fieldName(issue.path)}: ${issue.message}` };
    }
    const b = parsed.data;
    const ids = b.qualities.map((q) => q.id);
    const dup = ids.findIndex((id, i) => ids.indexOf(id) !== i);
    if (dup !== -1) return { ok: false, error: `qualities[${dup}].id: duplicate id "${ids[dup]}"` };
    const craft = b.craft ?? [];
    const dupCraft = craft.findIndex((id, i) => craft.indexOf(id) !== i);
    if (dupCraft !== -1) return { ok: false, error: `craft[${dupCraft}]: duplicate id "${craft[dupCraft]}"` };
    const maxRounds = b.maxRounds ?? L.maxRoundsDefault;
    const noGainRounds = b.noGainRounds ?? Math.min(L.noGainRoundsDefault, maxRounds);
    if (noGainRounds > maxRounds) {
      return { ok: false, error: `noGainRounds: must not be above maxRounds (${noGainRounds} > ${maxRounds})` };
    }
    return {
      ok: true,
      value: {
        outcome: b.outcome,
        references: b.references ?? [],
        limits: b.limits ?? [],
        tools: b.tools ?? [],
        craft,
        qualities: b.qualities,
        maxRounds,
        noGainRounds,
      },
    };
  } catch {
    return { ok: false, error: 'brief: could not be read' };
  }
}

/** @param {string[]} items */
const bullets = (items) => (items.length ? items.map((s) => `- ${s}`).join('\n') : 'none');

/** @param {MissionQuality} q */
const qualityLine = (q) =>
  `**${q.name}** (\`${q.id}\`, pass mark ${q.pass}/${L.passMax}): ${q.guide.replace(/\s*\n\s*/g, ' ')}`;

/**
 * The brief as markdown; same input, same text.
 * @param {unknown} brief
 * @returns {string} '' when the brief is not valid
 */
function renderMissionBrief(brief) {
  const r = normalizeMissionBrief(brief);
  if (!r.ok) return '';
  const b = r.value;
  return [
    `## Outcome\n\n${b.outcome}`,
    `## References\n\n${bullets(b.references)}`,
    `## Limits\n\n${bullets(b.limits)}`,
    `## Tools\n\n${bullets(b.tools)}`,
    `## Qualities\n\n${bullets(b.qualities.map(qualityLine))}`,
    `## Rounds\n\nAt most ${b.maxRounds}; stop after ${b.noGainRounds} without a gain.`,
  ].join('\n\n') + '\n';
}

module.exports = { normalizeMissionBrief, renderMissionBrief, MISSION_LIMITS, CRAFT_ID_RE };
