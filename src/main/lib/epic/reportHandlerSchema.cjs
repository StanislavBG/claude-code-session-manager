'use strict';

/**
 * reportHandlerSchema.cjs — the JSON Schema the report-handler mission returns
 * through `claude -p --json-schema`, and a strict parser for it. Same split as
 * scheduler/planReviewSchema.cjs: the CLI enforces the simple schema (enums +
 * required + known keys); parseReportResult adds the cross-field rules. Every
 * PRD and update goes through the PRD API's own input schemas and validators,
 * so a malformed one is refused here, before any part of the result is applied.
 * Rules that need the project's state (does a slug exist, is a PRD still
 * queued) stay with the API.
 *
 * Pure: no I/O, never throws, never mutates its input.
 */

const { validateCriteria, CHECK_KINDS } = require('../prd/prdCriteria.cjs');
const { validateGate, validateFiles } = require('../prd/prdGateFiles.cjs');
const { validateFixesShape, normalizeRiskTools, normalizePreflightField, PRD_BATCH_MAX } = require('../prd/prdCreate.cjs');
const { PRD_WORK_TYPES } = require('../prd/workTypeLibrary.cjs');
const { schemas } = require('../../ipcSchemas.cjs');
const { isFixPlanSlug } = require('../scheduler/fixPlanSlug.cjs');
const { MISS_KINDS } = require('../scheduler/validatorVerdictSchema.cjs');
const { normalizeMissionBrief, MISSION_LIMITS } = require('../scheduler/missionBrief.cjs');

/** @typedef {{ statement: string, id?: string, check?: { kind: string, spec?: unknown } }} CriterionObject */
/** @typedef {string | CriterionObject} Criterion */
/** @typedef {{ prd: string, missKind: string, reason: string }} Fix */
/**
 * @typedef {{
 *   title: string, slug: string, goal: string, acceptanceCriteria: Criterion[], implementationNotes: string,
 *   gate: string[], files: string[], dependsOn?: string[], fixes?: Fix[], agentType?: string, tag?: string,
 *   outOfScope?: string[], disposition?: 'append'|'new-head', preflight?: string, riskTools?: string[],
 *   mission?: Record<string, unknown>,
 * }} ReportPrd
 */
/**
 * @typedef {{
 *   prd: string, gate?: string[], files?: string[], acceptanceCriteria?: Criterion[], dependsOn?: string[],
 *   bodyEdits?: { old: string, new: string }[],
 * }} ReportUpdate
 */
/** @typedef {{ validateSlug: string, accepted: number, rejected: { finding: string, reason: string }[] }} ReportRelease */
/**
 * @typedef {{
 *   outcome: 'handled'|'needs-chat', reason: string, summary: string,
 *   prds: ReportPrd[], updates: ReportUpdate[], release: ReportRelease|null,
 * }} ReportResult
 */
/** @typedef {{ ok: true, value: ReportResult } | { ok: false, error: string }} ParseResult */

const OUTCOMES = ['handled', 'needs-chat'];
const DISPOSITIONS = ['append', 'new-head'];
const TOP_KEYS = ['outcome', 'reason', 'summary', 'prds', 'updates', 'release'];
const PRD_REQUIRED = ['title', 'slug', 'goal', 'acceptanceCriteria', 'implementationNotes', 'gate', 'files'];
const PRD_KEYS = [...PRD_REQUIRED, 'dependsOn', 'fixes', 'agentType', 'tag', 'outOfScope', 'disposition', 'preflight', 'riskTools', 'mission'];
const UPDATE_CHANGES = ['gate', 'files', 'acceptanceCriteria', 'dependsOn', 'bodyEdits'];
/** An update rewrites these sections whole, so they cannot be mixed with text edits of the same body. */
const SECTION_FIELDS = ['gate', 'files', 'acceptanceCriteria'];

const STRING = { type: 'string' };
const STRINGS = { type: 'array', items: STRING };
const CRITERIA_SCHEMA = {
  type: 'array',
  items: {
    anyOf: [
      STRING,
      {
        type: 'object',
        required: ['statement'],
        additionalProperties: false,
        properties: {
          id: STRING,
          statement: STRING,
          check: {
            type: 'object',
            required: ['kind'],
            additionalProperties: false,
            properties: {
              kind: { type: 'string', enum: CHECK_KINDS },
              spec: { description: 'As in the scheduler_create_prd acceptanceCriteria check spec.' },
            },
          },
        },
      },
    ],
  },
};

/** The shape only; missionBrief.cjs owns the rules and parseReportResult applies them. */
const MISSION_SCHEMA = {
  type: 'object',
  description: 'Only for a mission loop: its brief, as in scheduler_create_prd. '
    + `At most ${MISSION_LIMITS.qualitiesMax} qualities (kebab-case id, pass ${MISSION_LIMITS.passMin}-${MISSION_LIMITS.passMax}) `
    + `and ${MISSION_LIMITS.roundsMax} rounds; references are committed, repo-relative files.`,
  required: ['outcome', 'qualities'],
  additionalProperties: false,
  properties: {
    outcome: STRING,
    references: STRINGS,
    limits: STRINGS,
    tools: STRINGS,
    craft: STRINGS,
    qualities: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name', 'guide', 'pass'],
        additionalProperties: false,
        properties: { id: STRING, name: STRING, guide: STRING, pass: { type: 'integer' } },
      },
    },
    maxRounds: { type: 'integer' },
    noGainRounds: { type: 'integer' },
  },
};

const REPORT_HANDLER_SCHEMA = {
  type: 'object',
  required: TOP_KEYS,
  additionalProperties: false,
  properties: {
    outcome: { type: 'string', enum: OUTCOMES },
    reason: { type: 'string', description: 'Why the chat is needed; required (non-empty) for needs-chat.' },
    summary: { type: 'string', description: 'Plain words for the chat timeline: what was decided for every finding, with a one-line reason for each one closed.' },
    prds: {
      type: 'array',
      description: 'New PRDs, each a scheduler_create_prd input.',
      items: {
        type: 'object',
        required: PRD_REQUIRED,
        additionalProperties: false,
        properties: {
          title: STRING,
          slug: STRING,
          goal: STRING,
          acceptanceCriteria: CRITERIA_SCHEMA,
          implementationNotes: STRING,
          gate: STRINGS,
          files: STRINGS,
          dependsOn: STRINGS,
          fixes: {
            type: 'array',
            items: {
              type: 'object',
              required: ['prd', 'missKind', 'reason'],
              additionalProperties: false,
              properties: { prd: STRING, missKind: { type: 'string', enum: [...MISS_KINDS] }, reason: STRING },
            },
          },
          agentType: STRING,
          tag: {
            type: 'string',
            enum: [...PRD_WORK_TYPES],
            description: 'Leave it out when none of these fits, for example for documentation.',
          },
          outOfScope: STRINGS,
          disposition: { type: 'string', enum: DISPOSITIONS },
          preflight: STRING,
          riskTools: STRINGS,
          mission: MISSION_SCHEMA,
        },
      },
    },
    updates: {
      type: 'array',
      description: 'Edits to queued PRDs. Each needs at least one change; bodyEdits cannot be combined with gate, files or acceptanceCriteria.',
      items: {
        type: 'object',
        required: ['prd'],
        additionalProperties: false,
        properties: {
          prd: STRING,
          gate: STRINGS,
          files: STRINGS,
          acceptanceCriteria: CRITERIA_SCHEMA,
          dependsOn: STRINGS,
          bodyEdits: {
            type: 'array',
            items: {
              type: 'object',
              required: ['old', 'new'],
              additionalProperties: false,
              properties: { old: STRING, new: STRING },
            },
          },
        },
      },
    },
    release: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          required: ['validateSlug', 'accepted', 'rejected'],
          additionalProperties: false,
          properties: {
            validateSlug: STRING,
            accepted: { type: 'integer', minimum: 0 },
            rejected: {
              type: 'array',
              items: {
                type: 'object',
                required: ['finding', 'reason'],
                additionalProperties: false,
                properties: { finding: STRING, reason: STRING },
              },
            },
          },
        },
      ],
    },
  },
};

/** @param {string} message @returns {never} */
function fail(message) {
  throw new Error(message);
}

/**
 * @param {unknown} v
 * @param {string[]} required
 * @param {string[]} allowed
 * @param {string} where
 * @returns {Record<string, unknown>}
 */
function objectOf(v, required, allowed, where) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail(`${where}: not an object`);
  const obj = /** @type {Record<string, unknown>} */ (v);
  for (const k of required) if (!Object.hasOwn(obj, k)) fail(`${where}: missing ${k}`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) fail(`${where}: unexpected key ${k}`);
  return obj;
}

/** @param {unknown} v @param {string} where @returns {unknown[]} */
function arrayOf(v, where) {
  return Array.isArray(v) ? v : fail(`${where}: not an array`);
}

/** @param {unknown} v @param {string} where */
function checkText(v, where) {
  if (typeof v !== 'string' || !v.trim()) fail(`${where}: not a non-empty string`);
}

/** @param {unknown} v @param {string} where */
function checkTexts(v, where) {
  arrayOf(v, where).forEach((s, i) => checkText(s, `${where}[${i}]`));
}

/**
 * Lengths, slug shapes and enums, by the zod schema of the matching PRD API call.
 * @param {{ safeParse: (v: unknown) => any }} schema
 * @param {unknown} input
 * @param {string} where
 */
function checkApiShape(schema, input, where) {
  const r = schema.safeParse(input);
  if (r.success) return;
  const issue = r.error.issues[0];
  fail(`${[where, ...issue.path].join('.')}: ${issue.message}`);
}

/**
 * An update's criteria. The API gives an entry without an id the id its
 * statement already has in the PRD, which is not known here, so entries are
 * checked one by one and only explicit ids are compared with each other.
 * @param {unknown} v
 * @param {string} where
 */
function checkUpdateCriteria(v, where) {
  const seen = new Set();
  arrayOf(v, where).forEach((entry, i) => {
    const r = validateCriteria([entry]);
    if (!r.ok) fail(`${where}[${i}]: ${r.error}`);
    const id = typeof entry === 'object' && entry !== null ? /** @type {{ id?: string }} */ (entry).id : undefined;
    if (id === undefined) return;
    if (seen.has(id)) fail(`${where}[${i}]: duplicate id "${id}"`);
    seen.add(id);
  });
}

/**
 * gate and files, by the PRD API's own rules.
 * @param {Record<string, unknown>} obj
 * @param {string} where
 */
function checkSections(obj, where) {
  if (obj.gate !== undefined) {
    const r = validateGate(obj.gate);
    if (!r.ok) fail(`${where}.gate: ${r.error}`);
  }
  if (obj.files !== undefined) {
    const r = validateFiles(obj.files);
    if (!r.ok) fail(`${where}.files: ${r.error}`);
  }
}

/** @param {unknown} v @param {string} where */
function checkPrd(v, where) {
  const p = objectOf(v, PRD_REQUIRED, PRD_KEYS, where);
  for (const k of ['title', 'slug', 'goal', 'implementationNotes']) checkText(p[k], `${where}.${k}`);
  for (const k of ['agentType', 'preflight']) if (p[k] !== undefined) checkText(p[k], `${where}.${k}`);
  for (const k of ['dependsOn', 'outOfScope', 'riskTools']) if (p[k] !== undefined) checkTexts(p[k], `${where}.${k}`);
  if (p.tag !== undefined && !PRD_WORK_TYPES.some((t) => t === p.tag)) {
    fail(`${where}.tag: not one of ${PRD_WORK_TYPES.join(', ')}`);
  }
  if (p.disposition !== undefined && !DISPOSITIONS.includes(/** @type {string} */ (p.disposition))) {
    fail(`${where}.disposition: not one of ${DISPOSITIONS.join(', ')}`);
  }
  if (p.fixes !== undefined) {
    arrayOf(p.fixes, `${where}.fixes`).forEach((entry, i) => {
      const at = `${where}.fixes[${i}]`;
      const f = objectOf(entry, ['prd', 'missKind', 'reason'], ['prd', 'missKind', 'reason'], at);
      checkText(f.prd, `${at}.prd`);
      checkText(f.reason, `${at}.reason`);
      if (!MISS_KINDS.some((k) => k === f.missKind)) fail(`${at}.missKind: not one of ${MISS_KINDS.join(', ')}`);
    });
  }
  // gate, files and acceptanceCriteria are required here: undefined must not skip their check.
  for (const k of SECTION_FIELDS) arrayOf(p[k], `${where}.${k}`);
  checkSections(p, where);
  const criteria = validateCriteria(p.acceptanceCriteria);
  if (!criteria.ok) fail(`${where}.acceptanceCriteria: ${criteria.error}`);
  if (/^\d+-/.test(String(p.slug))) fail(`${where}.slug: must not start with a number`);
  // The API adds the number, then refuses `<n>-fix-…`: that shape is the scheduler's own fix plans.
  if (isFixPlanSlug(`0-${p.slug}`)) fail(`${where}.slug: must not start with "fix-"`);
  if (p.fixes !== undefined) {
    const errors = validateFixesShape(p.fixes, p.slug);
    if (errors.length) fail(`${where}.${errors[0]}`);
  }
  if (p.riskTools !== undefined) {
    const r = normalizeRiskTools(p.riskTools);
    if (!r.ok) fail(`${where}.riskTools: ${r.error}`);
  }
  if (p.preflight !== undefined) {
    const r = normalizePreflightField(p.preflight);
    if (!r.ok) fail(`${where}.preflight: ${r.error}`);
  }
  if (p.mission !== undefined) {
    const r = normalizeMissionBrief(p.mission);
    if (!r.ok) fail(`${where}.mission: ${r.error}`);
  }
  checkApiShape(schemas.schedulerCreatePrd, p, where);
}

/**
 * The batch create refuses a dependsOn cycle, a PRD naming itself included.
 * @param {ReportPrd[]} prds slugs already unique
 */
function checkNoCycle(prds) {
  const left = new Map(prds.map((p) => [p.slug, p.dependsOn ?? []]));
  for (let removed = true; removed;) {
    removed = false;
    for (const [slug, deps] of left) {
      if (deps.some((d) => left.has(d))) continue;
      left.delete(slug);
      removed = true;
    }
  }
  if (left.size) fail(`prds: dependsOn cycle among ${[...left.keys()].join(', ')}`);
}

/** @param {unknown} v @param {string} where */
function checkUpdate(v, where) {
  const u = objectOf(v, ['prd'], ['prd', ...UPDATE_CHANGES], where);
  checkText(u.prd, `${where}.prd`);
  if (UPDATE_CHANGES.every((k) => u[k] === undefined)) fail(`${where}: none of ${UPDATE_CHANGES.join(', ')}`);
  if (u.dependsOn !== undefined) checkTexts(u.dependsOn, `${where}.dependsOn`);
  if (u.bodyEdits !== undefined) {
    const mixed = SECTION_FIELDS.find((k) => u[k] !== undefined);
    if (mixed) fail(`${where}: bodyEdits cannot be combined with ${mixed}`);
    const edits = arrayOf(u.bodyEdits, `${where}.bodyEdits`);
    if (!edits.length) fail(`${where}.bodyEdits: empty`);
    edits.forEach((entry, i) => {
      const at = `${where}.bodyEdits[${i}]`;
      const e = objectOf(entry, ['old', 'new'], ['old', 'new'], at);
      if (typeof e.old !== 'string' || e.old === '') fail(`${at}.old: not a non-empty string`);
      if (typeof e.new !== 'string') fail(`${at}.new: not a string`);
    });
  }
  checkSections(u, where);
  if (u.acceptanceCriteria !== undefined) checkUpdateCriteria(u.acceptanceCriteria, `${where}.acceptanceCriteria`);
  const { prd, dependsOn, bodyEdits, ...sections } = u;
  // bodyEdits has no API field: the caller turns it into a full body, so only its slug is checked here.
  checkApiShape(schemas.adminUpdatePrd, {
    slug: prd,
    ...sections,
    ...(dependsOn === undefined ? {} : { frontmatter: { dependsOn } }),
    ...(bodyEdits === undefined ? {} : { body: '' }),
  }, where);
}

/** @param {unknown} v */
function checkRelease(v) {
  const keys = ['validateSlug', 'accepted', 'rejected'];
  const r = objectOf(v, keys, keys, 'release');
  checkText(r.validateSlug, 'release.validateSlug');
  if (!Number.isInteger(r.accepted) || Number(r.accepted) < 0) fail('release.accepted: not a whole number of 0 or more');
  arrayOf(r.rejected, 'release.rejected').forEach((entry, i) => {
    const at = `release.rejected[${i}]`;
    const e = objectOf(entry, ['finding', 'reason'], ['finding', 'reason'], at);
    checkText(e.finding, `${at}.finding`);
    checkText(e.reason, `${at}.reason`);
  });
}

/**
 * Checks one report-handler result. `value` is returned as given (no copy, no
 * normalizing); the first broken rule is named in `error`.
 * @param {unknown} value
 * @returns {ParseResult}
 */
function parseReportResult(value) {
  try {
    const r = objectOf(value, TOP_KEYS, TOP_KEYS, 'result');
    if (!OUTCOMES.includes(/** @type {string} */ (r.outcome))) fail(`outcome: not one of ${OUTCOMES.join(', ')}`);
    if (typeof r.reason !== 'string') fail('reason: not a string');
    checkText(r.summary, 'summary');
    const prds = arrayOf(r.prds, 'prds');
    const updates = arrayOf(r.updates, 'updates');
    if (r.outcome === 'needs-chat') {
      checkText(r.reason, 'reason');
      if (prds.length || updates.length || r.release !== null) fail('needs-chat: prds, updates and release must be empty');
    }
    if (prds.length > PRD_BATCH_MAX) fail(`prds: at most ${PRD_BATCH_MAX} entries`);
    const slugs = new Set();
    prds.forEach((p, i) => {
      checkPrd(p, `prds[${i}]`);
      const { slug } = /** @type {ReportPrd} */ (p);
      if (slugs.has(slug)) fail(`prds[${i}].slug: duplicate slug "${slug}"`);
      slugs.add(slug);
    });
    checkNoCycle(/** @type {ReportPrd[]} */ (prds));
    updates.forEach((u, i) => checkUpdate(u, `updates[${i}]`));
    if (r.release !== null) checkRelease(r.release);
    return { ok: true, value: /** @type {ReportResult} */ (/** @type {unknown} */ (r)) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

module.exports = { REPORT_HANDLER_SCHEMA, parseReportResult };
