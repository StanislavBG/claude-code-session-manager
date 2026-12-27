/**
 * prdCreate.cjs — PRD-body builder + create-prd admin HTTP route (PRD 549,
 * gh-issue-6; route consolidated here from the former standalone admin HTTP
 * server module by PRD 689). buildPrdBody/deriveSlugFromTitle/readStandards are pure
 * functions: no filesystem writes, no NN allocation, no HTTP. registerAdminRoute
 * owns orchestration (auth is the injected transport's job, cwd validation
 * via config.cjs's validatePath, NN allocation via the injected remote,
 * writing via remote.writePrd -> config.cjs's writeTextAtomic).
 *
 * Neither this route nor the /develop skill embeds standards.md's contents
 * anymore — both just point the headless executor at STANDARDS_PATH with an
 * instruction to read it before starting. There's nothing to go stale: the
 * executor always reads the live file at run time, same one-concept-one-
 * implementation reasoning that keeps the two PRD-creation paths (admin
 * HTTP route, chat:create-prd IPC) in sync.
 */
'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { schemas, PRD_CREATE_SLUG_RE } = require('../../ipcSchemas.cjs');
const { kebabCase } = require('../util/kebabCase.cjs');
const config = require('../../config.cjs');
const { isProjectRoot } = require('../projectRootBound.cjs');
const { expandHome } = require('../util/expandHome.cjs');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');
const { readActiveIndex, withPathLock } = require('../epic/epicMint.cjs');
const { appendAuditEvent } = require('../telemetry/auditLog.cjs');
const { resolveProjectContext } = require('../projectRootResolve.cjs');
const { fixChainDepthOf, baseSlugOf } = require('../scheduler/fixChainDepth.cjs');
const { DEFAULT_PRD_AGENT_TYPE, assertAgentTypeWritable, resolvePersonaDefaultEstimate } = require('./prdAgentType.cjs');
const { bareSlug, resolveDepSlug, findNearMatches, epicOf } = require('./depSlugResolve.cjs');
const { resolveEpicPrdWriteDir } = require('./prdLocations.cjs');
const { isFixPlanSlug } = require('../scheduler/fixPlanSlug.cjs');
const { isIncomplete, resolveChainTerminals, isValidPlanId, mintPlanId, resolveInheritedPlanId } = require('./prdDisposition.cjs');
const { splitFrontmatter, parsePrdFile, PRD_EFFORT_LEVELS, formatQuotedInlineList, formatMission, isValidMissionParent } = require('./prdFrontmatter.cjs');
const { parseRule: parseToolRiskRule } = require('../claude/toolRiskMarks.cjs');
const { normalizePreflight } = require('../scheduler/preflightCheck.cjs');
const { normalizeWaitFields } = require('../scheduler/waitLimit.cjs');
const { normalizeMissionBrief } = require('../scheduler/missionBrief.cjs');
const { loadCraftNotes, listCraftNotes } = require('../scheduler/missionCraft.cjs');
const { missionLoopReady, MISSION_LOOP_NOT_READY_ERROR } = require('../scheduler/missionLoopSwitch.cjs');
const gitExec = require('../git/gitExec.cjs');
const { worktreeRefusal } = require('../git/gitWorktree.cjs');
const { parseDeclaredPath } = require('../scheduler/planRecordHarvest.cjs');
const { qualifiesForReview, planReviewEnabled } = require('../../scheduler/planReviewHold.cjs');
const budget = require('../../scheduler/budget.cjs');

// Cap on riskTools entries — mirrors ipcSchemas.cjs RiskToolsSchema.
const RISK_TOOLS_MAX = 20;

/**
 * Validate + normalize a `preflight` value — wraps preflightCheck's
 * normalizePreflight (which throws) into the { ok, value | error } shape the
 * other field checks return, so createPrd and the update path share one check.
 * value is null when the input is empty/absent (no frontmatter key).
 */
function normalizePreflightField(value) {
  try {
    return { ok: true, value: normalizePreflight(value) };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

const MISSION_DEFAULT_AGENT_TYPE = 'maker';
// These judge or check work; a mission needs an agent that makes something.
const MISSION_REFUSED_AGENT_TYPES = new Set(['validator', 'plan-reviewer', 'judge', 'report-handler']);

/**
 * The references a checkout of HEAD would not hold. One that goes through a symlink
 * needs both the link and what it points to. Throws when git gives no answer.
 * @param {string[]} references existing paths, relative to `cwd`
 * @returns {Promise<string[]>}
 */
async function referencesNotInHead(references, cwd) {
  const root = await fsp.realpath(cwd);
  // ls-tree exits 0 with no output for a path HEAD lacks, so an error is never read as "not there".
  const inHead = async (rel) => (await gitExec.execGit(root, ['ls-tree', 'HEAD', '--', rel.split(path.sep).join('/')], {
    timeout: 10_000, env: { GIT_LITERAL_PATHSPECS: '1' },
  })) !== '';
  const out = [];
  for (const ref of references) {
    const real = path.relative(root, await fsp.realpath(path.join(root, ref)));
    const needed = [real];
    let at = '';
    for (const part of path.normalize(ref).split(path.sep).filter(Boolean)) {
      at = path.join(at, part);
      if ((await fsp.lstat(path.join(root, at))).isSymbolicLink()) { needed.push(at); break; }
    }
    const outside = real === '..' || real.startsWith(`..${path.sep}`) || path.isAbsolute(real);
    let held = !outside;
    for (const rel of needed) held = held && await inHead(rel || '.');
    if (!held) out.push(ref);
  }
  return out;
}

/**
 * Check a PRD's `mission` brief against the project at `cwd`, and normalize it.
 * `agentType` in the answer is the one the PRD runs on.
 * @returns {Promise<{ ok: true, value: object, agentType: string } | { ok: false, error: string }>}
 */
async function checkMission({ mission, agentType, deliverable }, cwd) {
  if (!missionLoopReady()) return { ok: false, error: MISSION_LOOP_NOT_READY_ERROR };
  const brief = normalizeMissionBrief(mission);
  if (!brief.ok) return { ok: false, error: `mission: ${brief.error}` };
  if (MISSION_REFUSED_AGENT_TYPES.has(agentType)) {
    return { ok: false, error: `a mission loop cannot run on agentType "${agentType}": it judges work instead of making it — omit agentType to use "${MISSION_DEFAULT_AGENT_TYPE}"` };
  }
  if (deliverable === 'artifact') {
    return { ok: false, error: 'a mission loop cannot be combined with deliverable "artifact" (also set when every files entry is a plan record): its rounds are judged on committed work' };
  }
  const missing = [];
  for (const ref of brief.value.references) {
    try { await fsp.stat(path.join(cwd, ref)); } catch { missing.push(ref); }
  }
  if (missing.length) {
    return { ok: false, error: `mission: references not found in the project folder: ${missing.join(', ')}` };
  }
  const badCraft = loadCraftNotes(brief.value.craft, { cwd }).filter((n) => n.error);
  if (badCraft.length) {
    const known = listCraftNotes({ cwd });
    return {
      ok: false,
      error: `mission: craft: no usable note ${badCraft.map((n) => `"${n.id}" (${n.error})`).join(', ')}; known notes: ${known.join(', ') || 'none'}. `
        + "A project note is a file .claude/craft/<id>.md in the project folder",
    };
  }
  const { reason } = await worktreeRefusal({ kind: 'job', cwd });
  if (reason) return { ok: false, error: `a mission loop needs its own job worktree, and this project cannot get one: ${reason}` };
  let uncommitted;
  try { uncommitted = await referencesNotInHead(brief.value.references, cwd); } catch (e) {
    const why = e?.killed ? 'git timed out' : String(e?.stderrText || e?.message || e).trim().split('\n')[0];
    return { ok: false, error: `mission: git could not say whether the references are in HEAD: ${why}` };
  }
  if (uncommitted.length) {
    return { ok: false, error: `mission: references not committed (not in HEAD), so the mission loop's worktree would not hold them: ${uncommitted.join(', ')}` };
  }
  return { ok: true, value: brief.value, agentType: agentType || MISSION_DEFAULT_AGENT_TYPE };
}

/** A validated mission must reach the file; a PRD without it would run as a plain one. */
const missionLost = (input, body) => Boolean(input.mission) && !/^mission: /m.test(body);
const MISSION_LOST_ERROR = 'mission was not written to the PRD frontmatter';

/** Sizing rules are for one-pass PRDs; a mission works in rounds. */
const sizingWarningsFor = (input) => (input.mission ? [] : sizingWarnings(input));

/**
 * A mission loop without an estimate gets the default time limit in every round.
 * Resolved as the job spawn does it (scheduler.cjs executeJob), so the number is
 * the one the watchdog will use.
 * @returns {string[]} empty, or one warning
 */
function missionEstimateWarnings(input) {
  if (!input.mission || input.estimateMinutes > 0) return [];
  const minutes = (ms) => Math.round(ms / 60_000);
  const limitMs = budget.computeJobBudgetMs(budget.resolveBudgetEstimate({
    personaEstimate: resolvePersonaDefaultEstimate(input.cwd, input.agentType || DEFAULT_PRD_AGENT_TYPE),
  }));
  return [`mission loop without estimateMinutes: each round is stopped after ${minutes(limitMs)} minutes. `
    + 'If a round needs longer (long renders or builds), set estimateMinutes; the limit is '
    + `${budget.JOB_BUDGET_FACTOR} times the estimate, at most ${minutes(budget.JOB_BUDGET_CEILING_MS)} minutes.`];
}

/**
 * Validate + normalize a `riskTools` value — the ONE check shared by
 * createPrd and scheduler.cjs's updatePrd so create and update can never
 * disagree. Each entry must parse under toolRiskMarks.parseRule; entries are
 * de-duplicated in order and capped at RISK_TOOLS_MAX.
 * @returns {{ ok: true, value: string[] } | { ok: false, error: string }}
 */
function normalizeRiskTools(value) {
  if (!Array.isArray(value)) {
    return { ok: false, error: 'riskTools must be an array of tool-risk rule strings when given' };
  }
  const seen = [];
  for (const rule of value) {
    if (parseToolRiskRule(rule) === null) {
      return { ok: false, error: `riskTools entry ${JSON.stringify(rule)} is not a valid tool-risk rule — use mcp__<server>__<tool>, mcp__<server>__*, Bash(<cmd>) or Bash(<cmd>:*)` };
    }
    if (!seen.includes(rule)) seen.push(rule);
  }
  if (seen.length > RISK_TOOLS_MAX) {
    return { ok: false, error: `riskTools has ${seen.length} entries; the maximum is ${RISK_TOOLS_MAX}` };
  }
  return { ok: true, value: seen };
}
const { sizingWarnings } = require('./prdSizing.cjs');
const { sandboxWarnings } = require('./prdSandboxWarnings.cjs');
const { mcpReachWarnings } = require('./prdMcpReachWarnings.cjs');

/** Real deps for mcpReachWarnings: persona servers resolved the way the scheduler snapshot does. Never throws.
 *  readPersonaServers: null = persona missing/unreadable (no warning); [] = readable persona with no servers. */
const mcpReachDeps = {
  resolve: (o) => require('../claude/headlessMcpServers.cjs').resolveHeadlessMcpServers(o),
  readPersonaServers: (input) => {
    try {
      const { readPersona, DEFAULT_PRD_AGENT_TYPE: dflt } = require('../claude/agentModelResolve.cjs');
      const { parseTools, parseCapabilityList } = require('../../agentLibrary.cjs');
      const { resolvedMcpServerNames } = require('../claude/personaToolScope.cjs');
      const fm = (readPersona(input.agentType || dflt, { cwd: input.cwd }) || {}).fm;
      if (!fm) return null;
      const tools = parseTools(typeof fm.tools === 'string' ? fm.tools : '');
      return resolvedMcpServerNames(tools, parseCapabilityList(fm.mcpServers));
    } catch { return null; }
  },
};
const telemetryCounters = require('../telemetry/telemetryCounters.cjs');
const { execGit } = require('../git/gitExec.cjs');
const { extractRepoPathCandidates, worktreeReachWarnings } = require('./prdWorktreeReach.cjs');
const { isSweepValidatorSlug } = require('../epic/epicSweepValidator.cjs');
const { NONE_GATE_WARNING, validateGate, validateFiles, renderFilesSection, renderGateSection, parseFilesSection } = require('./prdGateFiles.cjs');
const { normalizeCriteria, validateCriteria, serializeCriteria, renderCriteriaLines } = require('./prdCriteria.cjs');
const { filesOverlap } = require('../scheduler/schedulerBatch.cjs');
const { resolveGate, parseChain, isNoneGate } = require('../scheduler/definitionOfDone.cjs');
const { MISS_KINDS } = require('../scheduler/validatorVerdictSchema.cjs');

// A caller-supplied slug that already starts with its own `NN-` (e.g.
// "254-perf-x") used to silently become the double-prefixed row
// "254-254-perf-x" once allocateParallelGroup() prepended the REAL
// allocated NN — PRD_CREATE_SLUG_RE only enforces kebab-case shape, so it
// never caught this. Refused outright rather than auto-stripped: silently
// rewriting the caller's slug would hide the same mistake the old behavior
// hid, just one layer further down.
const SLUG_HAS_NN_PREFIX_RE = /^(\d+)-/;

// Fix-chain depth cap (PRD 1113): a fix-of-a-fix (depth >= 2) is refused at
// this shared write path rather than caught later — scheduler.cjs's
// MAX_INVESTIGATION_DEPTH=1 caps the auto-fix loop's OWN recursion the same
// way, so the two limits must stay numerically consistent (depth 1 allowed,
// depth 2 refused). This guard exists because that auto-fix cap only ever
// sees PRDs `spawnInvestigation` itself authors; a human or planner session
// authoring a `*-fix-fix-*` slug through this API bypasses it entirely —
// which is exactly what happened on starry-night-ships (see PRD 1113's Goal).
const FIX_CHAIN_DEPTH_CAP = 1;

const STANDARDS_PATH = path.join(
  __dirname, '..', '..', '..', '..',
  'plugins', 'session-manager-dev', 'skills', 'develop', 'standards.md',
);

async function readStandards() {
  return fsp.readFile(STANDARDS_PATH, 'utf8');
}

/** Lowercase, kebab-case, strip anything outside [a-z0-9-], cap at 60 chars. */
function deriveSlugFromTitle(title) {
  return kebabCase(String(title), { maxLen: 60 });
}

/**
 * Build the full PRD markdown body (frontmatter + required sections + a
 * pointer at the engineering standards file), matching the body shape
 * PRD_AUTHORING.md §13 documents: frontmatter, then Goal / Acceptance
 * criteria / Files / Implementation notes / Out of scope / Gate /
 * Engineering standards, in order.
 */
const MACRO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Voice-library id pattern: the one owner is voiceLibrary.cjs.
const { VOICE_ID_RE } = require('../demo-video-kit/voiceLibrary.cjs');
function isValidMacroId(id) {
  return typeof id === 'string' && MACRO_ID_RE.test(id);
}

function buildPrdBody(input) {
  const {
    title, cwd, estimateMinutes, goal, acceptanceCriteria,
    implementationNotes, outOfScope, sourcePromptId, sourceTabId, tag, agentType, dependsOn, quietMachine, disposition, deliverable, artifactPaths, planId, macroId, effort, voiceId, riskTools, preflight, waitsFor, waitUntil, planReview,
    gate, files, budgetExempt, fixes, mission, missionParent,
  } = input;
  // Structured criteria (prdCriteria.cjs): createPrd() normalizes once and
  // passes `criteria`; a direct caller with only string criteria gets the
  // same normalization here, so every PRD carries ids.
  const criteria = Array.isArray(input.criteria) ? input.criteria : normalizeCriteria(acceptanceCriteria);

  // No `parallelGroup` frontmatter key (PRD_AUTHORING.md §5) — the NN-
  // filename prefix is the single source of truth for grouping; adding a
  // second one here would let the two drift out of sync.
  const fmLines = ['---', `title: ${title}`, `cwd: ${cwd}`];
  // Optional: only a finite positive integer is written; absent => budget's 45-min floor.
  if (Number.isInteger(estimateMinutes) && estimateMinutes > 0) fmLines.push(`estimateMinutes: ${estimateMinutes}`);
  // Provenance stamp (PRD-authoring lockdown): every PRD written through this
  // function — the sole in-process implementation behind both the admin
  // HTTP create-prd route and the renderer's chat:create-prd IPC handler —
  // carries proof it was authored via the API, not a bare Write/Edit tool
  // call. scheduler.cjs's reconcile() refuses to run a discovered PRD with no
  // `createdVia` (quarantines it instead); this line is why every
  // API-created PRD is exempt. Stamped here, not left to a caller, so the
  // guarantee can't be forgotten by a future route.
  fmLines.push('createdVia: scheduler-api', `issuedAt: ${new Date().toISOString()}`);
  // Optional, additive: traces this PRD back to the PromptTicket (PRD 748)
  // that was classified 'develop' and spawned it (PRD 749).
  if (sourcePromptId) fmLines.push(`sourcePromptId: ${sourcePromptId}`);
  // Optional, additive: the tab that queued this PRD, read back by
  // scheduler.cjs at job completion (PRD 761) to route a status prompt.
  if (sourceTabId) fmLines.push(`sourceTabId: ${sourceTabId}`);
  // Optional, additive: the user-selected Feature/Bug tag (PRD 774) carried
  // through from the originating PromptTicket — deterministic, never LLM-classified.
  if (tag) fmLines.push(`tag: ${tag}`);
  // WHO executes this PRD — distinct from `tag` (the WORK TYPE, above).
  // Always emitted (unlike tag): a PRD with no agentType is ambiguous about
  // who runs it, so createPrd() fills in DEFAULT_PRD_AGENT_TYPE ('dev-lead')
  // before calling this function when the caller omitted one. Validated at
  // write time by createPrd() via prdAgentType.cjs's assertAgentTypeWritable
  // — this function only serializes, it never validates.
  fmLines.push(`agentType: ${agentType || DEFAULT_PRD_AGENT_TYPE}`);
  // Explicit ordering (PRD 832): replaces the retired shared-NN convention.
  if (dependsOn && dependsOn.length) fmLines.push(`dependsOn: [${dependsOn.join(', ')}]`);
  // Earlier PRDs this one repairs (validator-miss / escape link) — one-line JSON
  // array, already validated and resolved to NN slugs by createPrd(); see
  // prdFrontmatter.cjs's applyKey for the matching parse.
  if (Array.isArray(fixes) && fixes.length) fmLines.push(`fixes: ${serializeFixes(fixes)}`);
  // Wave-authoring decision (scheduler wave-disposition PRD) — only ever set
  // when createPrd() actually had a disposition to record (see the call
  // site above); a first-ever PRD in an Epic, or one with its own explicit
  // dependsOn, has nothing to decide against and omits this key.
  if (disposition) fmLines.push(`disposition: ${disposition}`);
  // Durable wave identity — owned by createPrd() (never a caller input), so
  // buildPlans groups by it instead of re-deriving from the live dependsOn graph.
  if (isValidPlanId(planId)) fmLines.push(`planId: ${planId}`);
  // Artifact-only declaration — validated by createPrd() before this runs.
  if (deliverable) fmLines.push(`deliverable: ${deliverable}`);
  if (artifactPaths && artifactPaths.length) fmLines.push(`artifactPaths: [${artifactPaths.join(', ')}]`);
  // Opt-in exclusive-lease flag (PRD 1107): serializes this job against
  // every other job machine-wide for its run, for a PRD whose acceptance
  // criteria are wall-clock/timing measurements that CPU contention from
  // sibling jobs would otherwise invalidate. Only emitted when true — see
  // prdFrontmatter.cjs's applyKey for the matching "only true opts in" parse.
  if (isValidMacroId(macroId)) fmLines.push(`macroId: ${macroId}`);
  if (PRD_EFFORT_LEVELS.includes(effort)) fmLines.push(`effort: ${effort}`);
  if (typeof voiceId === 'string' && VOICE_ID_RE.test(voiceId)) fmLines.push(`voiceId: ${voiceId}`);
  // Risky tools this PRD is cleared to call — validated + de-duplicated by createPrd().
  if (Array.isArray(riskTools) && riskTools.length) fmLines.push(`riskTools: ${formatQuotedInlineList(riskTools)}`);
  // Precondition command — validated by createPrd() via normalizePreflightField.
  // JSON-string form, matching prdFrontmatter.cjs's serializer.
  if (typeof preflight === 'string' && preflight) fmLines.push(`preflight: ${JSON.stringify(preflight)}`);
  // What that preflight waits for, and until when — validated by createPrd() via normalizeWaitFields.
  if (typeof waitsFor === 'string' && waitsFor) fmLines.push(`waitsFor: ${JSON.stringify(waitsFor)}`);
  if (typeof waitUntil === 'string' && waitUntil) fmLines.push(`waitUntil: ${waitUntil}`);
  if (planReview === 'required') fmLines.push('planReview: required');
  if (quietMachine === true) fmLines.push('quietMachine: true');
  // Budget exemption is for a sweep validator that cannot be split further;
  // every other caller's budgetExempt is ignored.
  if (budgetExempt === true && agentType === 'validator' && isSweepValidatorSlug(input.slug)) fmLines.push('budgetExempt: true');
  // Normalized criteria as one-line JSON — [{ id, statement, check: { kind, spec? } }].
  fmLines.push(`criteria: ${serializeCriteria(criteria)}`);
  // Normalized brief as one-line JSON — validated by createPrd() via checkMission.
  if (mission) fmLines.push(`mission: ${formatMission(mission)}`);
  // The mission that split this PRD off — from createPrdBatch's opts, never a caller input.
  if (isValidMissionParent(missionParent)) fmLines.push(`missionParent: ${missionParent}`);
  fmLines.push('---', '');

  const acLines = renderCriteriaLines(criteria).join('\n');
  const oosSource = outOfScope && outOfScope.length ? outOfScope : ['(none)'];
  const oosLines = oosSource.map((line) => `- ${line}`).join('\n');

  const standardsPointer = [
    'Your system prompt carries the ordered run contract.',
    `\`${STANDARDS_PATH}\` holds the reasoning behind each contract line (Performance, Debugging,`,
    'API reuse, TDD, Execution discipline) — read the section a line points at when it is unclear;',
    'do not re-read the whole file every run.',
  ].join('\n');

  // `# Files` sits right after Acceptance criteria; `# Gate` sits after Out
  // of scope, before Engineering standards (gate-and-files-in-PRD-body unit).
  // Each section appears only when its field is given. Only the MCP tool
  // refuses a call without them; createPrd() (so the HTTP route and the IPC
  // handler too) just warns when either is absent.
  const bodyLines = [
    '# Goal', '', goal, '',
    '# Acceptance criteria', '', acLines, '',
  ];
  if (files && files.length) bodyLines.push(...renderFilesSection(files));
  bodyLines.push(
    '# Implementation notes', '', implementationNotes, '',
    '# Out of scope', '', oosLines, '',
  );
  if (gate && gate.length) bodyLines.push(...renderGateSection(gate));
  bodyLines.push('## Engineering standards', '', standardsPointer, '');

  return `${fmLines.join('\n')}${bodyLines.join('\n')}`;
}

/**
 * Best-effort fallback for a PRD queued via the scheduler_create_prd MCP tool
 * from inside an Epic's own headless chat session, when the model's tool
 * call omitted `sourcePromptId` — the exact gap that let PRDs 866/867 mint
 * two unrelated sibling Epics instead of joining the Epic that was actually
 * driving the conversation (2026-08-01). `claudeSessionId` is this process's
 * `originClaudeSessionId` input (chatRunner.cjs's SM_CHAT_SESSION_ID env var,
 * inherited down to the MCP server child); looked up against `cwd`'s
 * active-index.json for the Epic whose own claudeSessionId matches (domain
 * model: Epic:claude-session is 1:1). Returns null for a non-Epic tab (plain
 * SessionTab chat) or when the id is stale/unknown — never throws, since this
 * is strictly a convenience default and a miss must fall back to minting a
 * normal Epic exactly like today.
 */
function resolveSourcePromptIdFromClaudeSession(cwd, claudeSessionId) {
  if (!claudeSessionId) return null;
  const { sessions } = readActiveIndex(cwd);
  for (const session of Object.values(sessions)) {
    if (session && session.claudeSessionId === claudeSessionId) return session.id;
  }
  return null;
}


/**
 * Advisory: which relative paths the PRD names are gitignored in `cwd` (so absent from the job
 * worktree). execGit has no stdin, so candidates go as argv after `--` (still one call). Exit 1 =
 * nothing ignored; any other failure (not a repo, timeout) is swallowed — never blocks the write.
 */
const PLAN_RECORDS_PREFIX = 'session-manager-operations/plan-records/';

/** True when `files` is a non-empty list whose every entry is under plan-records/. */
function isPlanRecordOnlyFiles(files) {
  return Array.isArray(files) && files.length > 0
    && files.every((f) => typeof f === 'string' && f.startsWith(PLAN_RECORDS_PREFIX) && f.length > PLAN_RECORDS_PREFIX.length);
}

async function worktreeReachAdvisory(input, cwd) {
  try {
    const text = [input.goal, ...(Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : []),
      input.implementationNotes].filter((s) => typeof s === 'string').join('\n');
    // Plan records are gitignored on purpose: the job writes them in its
    // worktree and the scheduler harvests them to the main checkout, so
    // naming one is not a worktree-reach mistake.
    const candidates = extractRepoPathCandidates(text).filter((p) => !p.startsWith(PLAN_RECORDS_PREFIX));
    if (candidates.length === 0) return [];
    const out = await execGit(cwd, ['check-ignore', '--', ...candidates], { timeout: 10000 });
    const ignored = out.split('\n').map((l) => l.trim()).filter(Boolean);
    return worktreeReachWarnings(input, ignored);
  } catch {
    return [];
  }
}

/**
 * Core create-PRD orchestration: cwd validation, slug derivation, NN
 * allocation, existing-file collision check, body build, write. Shared by
 * both the admin HTTP route (registerAdminRoute, used by the MCP tool) and
 * the renderer-facing IPC handler (chat:create-prd, index.cjs) so the
 * validation/write logic lives in exactly one place (API-reuse standard).
 * `input` must already be schema-validated by the caller (schemas.schedulerCreatePrd).
 * `remote` is scheduler.cjs's remote object (allocateParallelGroup/readPrd/writePrd/listPrds).
 *
 * Returns `{ ok: true, nn, filename }` on success, or `{ ok: false, status, error }`
 * on failure — `status` is the HTTP status code the caller should map errors to
 * (400/409/500), left to the caller since only the HTTP route needs it.
 */
const inFlightCreates = new Set();

const nnOf = (slug) => {
  const m = /^(\d+)-/.exec(slug);
  return m ? Number(m[1]) : -1;
};

/**
 * Map each `dependsOn` entry to the full NN slug it names, in priority order: a
 * batch sibling's bare slug (kept bare; the batch path rewrites it after NN
 * allocation), an exact existing slug, then bare-name matches in the new PRD's own
 * Epic, then bare-name matches anywhere. Within the chosen tier the highest NN (the
 * most recent same-name PRD) wins. A bare match spanning more than one Epic yields a
 * warning naming every candidate and the one chosen. Entries that resolve to nothing
 * are kept verbatim (the FK check above already refused those when it could read).
 */
function resolveDependsOnToFullSlugs(dependsOn, rows, { epicId = null, siblingSlugs = [] } = {}) {
  const slugs = rows.map((r) => r.slug);
  const epicBySlug = new Map(rows.map((r) => [r.slug, epicOf(r)]));
  const siblings = new Set(siblingSlugs);
  const out = [];
  const siblingDeps = [];
  const warnings = [];
  for (const dep of dependsOn) {
    if (siblings.has(dep)) { out.push(dep); siblingDeps.push(dep); continue; }
    const matches = resolveDepSlug(dep, slugs);
    if (matches.length === 0) { out.push(dep); continue; }
    if (matches.length === 1 && matches[0] === dep) { out.push(dep); continue; }
    const sameEpic = epicId != null ? matches.filter((m) => epicBySlug.get(m) === epicId) : [];
    const tier = sameEpic.length ? sameEpic : matches;
    const chosen = [...tier].sort((a, b) => nnOf(b) - nnOf(a) || b.localeCompare(a))[0];
    const epics = new Set(matches.map((m) => epicBySlug.get(m) ?? null));
    if (epics.size > 1) {
      const list = matches.map((m) => `${m} (Epic ${epicBySlug.get(m) ?? 'none'})`).join(', ');
      warnings.push(`dependsOn "${dep}" matches PRDs in more than one Epic: ${list}. Stored as "${chosen}". ` +
        'Pass the exact NN-prefixed slug if you meant another one.');
    }
    out.push(chosen);
  }
  return { dependsOn: Array.from(new Set(out)), siblingDeps, warnings };
}

const FIXES_MAX = 20;
const FIX_REASON_MAX = 200;

/** Serialize resolved fixes as the one-line JSON array prdFrontmatter.cjs parses. */
function serializeFixes(fixes) {
  return JSON.stringify(fixes.map((f) => ({ prd: f.prd, missKind: f.missKind, reason: f.reason })));
}

/**
 * Shape check for the optional `fixes` input: 1-FIXES_MAX entries of
 * { prd, missKind (one of MISS_KINDS), reason (one line, 1-200 chars) }, none
 * naming the PRD being created. Returns one error string per bad entry, each
 * naming its index.
 */
function validateFixesShape(fixes, selfSlug) {
  if (!Array.isArray(fixes)) return ['fixes must be an array of { prd, missKind, reason }'];
  if (fixes.length < 1 || fixes.length > FIXES_MAX) return [`fixes must have 1-${FIXES_MAX} entries (got ${fixes.length})`];
  const errors = [];
  fixes.forEach((f, i) => {
    const at = `fixes[${i}]`;
    if (f == null || typeof f !== 'object' || Array.isArray(f)) { errors.push(`${at}: must be an object { prd, missKind, reason }`); return; }
    if (typeof f.prd !== 'string' || !/^\S+$/.test(f.prd)) {
      errors.push(`${at}.prd: must be the NN-slug or bare slug of an existing PRD`);
    } else if (f.prd === selfSlug) {
      errors.push(`${at}.prd: "${f.prd}" names this PRD itself`);
    }
    if (!MISS_KINDS.includes(f.missKind)) errors.push(`${at}.missKind: must be one of ${MISS_KINDS.join(', ')}`);
    if (typeof f.reason !== 'string' || f.reason.trim() === '') errors.push(`${at}.reason: must be a non-empty string`);
    else if (/[\r\n]/.test(f.reason)) errors.push(`${at}.reason: must be one line`);
    else if (f.reason.length > FIX_REASON_MAX) errors.push(`${at}.reason: must be at most ${FIX_REASON_MAX} chars (got ${f.reason.length})`);
  });
  return errors;
}

/**
 * Resolve each fixes[].prd to the full NN slug of an existing PRD in this project,
 * with the same rule dependsOn uses (resolveDepSlug + resolveDependsOnToFullSlugs:
 * exact slug, else bare name preferring the same Epic, highest NN).
 */
function resolveFixes(fixes, rows, { epicId = null } = {}) {
  const slugs = rows.map((r) => r.slug);
  const errors = [];
  const warnings = [];
  const out = [];
  fixes.forEach((f, i) => {
    if (resolveDepSlug(f.prd, slugs).length === 0) {
      const near = findNearMatches(f.prd, slugs);
      errors.push(`fixes[${i}].prd: "${f.prd}" does not resolve to any existing PRD in this project.` +
        (near.length ? ` Closest existing slug(s): ${near.join(', ')}.` : ''));
      return;
    }
    const r = resolveDependsOnToFullSlugs([f.prd], rows, { epicId });
    warnings.push(...r.warnings.map((w) => w.replace(/^dependsOn /, `fixes[${i}].prd `)));
    out.push({ prd: r.dependsOn[0], missKind: f.missKind, reason: f.reason });
  });
  return { fixes: out, errors, warnings };
}

/**
 * Cross-Epic duplicate guard (2026-11-22 Self stall: 1047-sm-contract-client and
 * 1056-sm-contract-client queued ~2 minutes apart from two Epics). Pure: returns
 * every listing row whose bare slug equals `newBareSlug` and whose `epicId` is set
 * and differs from `epicId`. Rows with no epicId (retired flat layout) are ignored;
 * live and archived rows of any status count.
 */
function findCrossEpicDuplicates(newBareSlug, epicId, rows) {
  if (!newBareSlug || !Array.isArray(rows)) return [];
  const target = bareSlug(newBareSlug);
  return rows.filter((r) => r && typeof r.slug === 'string'
    && r.epicId != null && r.epicId !== ''
    && r.epicId !== (epicId ?? null)
    && bareSlug(r.slug) === target);
}

function crossEpicDuplicateError(slug, dups) {
  const list = dups.map((r) => `${r.slug} (Epic ${r.epicId}, status ${r.status ?? 'unknown'})`).join('; ');
  const slugs = dups.map((r) => r.slug);
  return `A PRD with slug "${slug}" already exists in another Epic: ${list}. ` +
    `Add ${slugs.length === 1 ? 'it' : 'them'} to dependsOn instead of queueing the same work twice, ` +
    `or pass allowDuplicateOf: [${slugs.join(', ')}] to create a deliberate duplicate.`;
}

/**
 * Cross-Epic files-overlap advisory (2026-11-22 Self stall: 1047 and 1056 also
 * declared the same files). Dispatch already serializes overlapping files, so
 * this only WARNS — never refuses. Candidates: listing rows of another Epic
 * whose status is pending/running/investigating, plus live (not archived) rows
 * whose status is null — a PRD file written moments ago has no queue row until
 * the next reconcile pass, so the listing gives it status null (2026-11-24
 * Bilko: 2005 named the same files as 2001, unreconciled, and got no warning).
 * Archived, completed and cancelled rows never warn. A row's `files` is used when
 * present, else its `# Files` section is read via remote.readPrd + the shared
 * parseFilesSection. Overlap uses the scheduler's own filesOverlap rule.
 */
const OVERLAP_ACTIVE_STATUSES = new Set(['pending', 'running', 'investigating']);
const isOverlapCandidate = (r) => OVERLAP_ACTIVE_STATUSES.has(r.status)
  || (r.status == null && r.archived !== true);
async function crossEpicFilesOverlapWarnings(newFiles, epicId, rows, remote, cwd) {
  if (!Array.isArray(newFiles) || !newFiles.length || !Array.isArray(rows)) return [];
  const warnings = [];
  for (const r of rows) {
    if (!r || typeof r.slug !== 'string' || !isOverlapCandidate(r)) continue;
    if (r.epicId == null || r.epicId === '' || r.epicId === (epicId ?? null)) continue;
    let otherFiles = Array.isArray(r.files) ? r.files : null;
    if (!otherFiles) {
      try {
        const read = typeof remote?.readPrd === 'function' ? await remote.readPrd(r.slug, cwd) : null;
        otherFiles = read?.ok ? parseFilesSection(read.text) : [];
      } catch { otherFiles = []; }
    }
    if (!filesOverlap(newFiles, otherFiles)) continue;
    const pairs = [];
    for (const a of newFiles) {
      for (const b of otherFiles) {
        if (filesOverlap([a], [b])) pairs.push(a === b ? a : `${a} ~ ${b}`);
      }
    }
    warnings.push(`Files overlap with ${r.slug} (Epic ${r.epicId}, status ${r.status}): ${pairs.join(', ')}. ` +
      'Dispatch will serialize the two; add it to dependsOn if this PRD needs its changes first.');
  }
  return warnings;
}

/**
 * createPrd(input, remote, opts?) — opts.internalMint: true marks a scheduler-
 * internal mint (defaultScheduleSettle's validate-sweep validators), which skips
 * the cross-Epic duplicate guard.
 */
async function createPrd(input, remote, opts = {}) {
  const ctl = { key: null };
  try {
    return await createPrdInner(input, remote, ctl, { internalMint: opts?.internalMint === true });
  } finally {
    if (ctl.key) inFlightCreates.delete(ctl.key);
  }
}

async function createPrdInner(input, remote, ctl, opts = {}) {
  // opts.dryRun: run every check, allocate/write nothing, return the prepared
  // entry (createPrdBatch's validate phase). opts.extraDepSlugs: bare slugs of
  // sibling batch entries, accepted as dependsOn targets.
  // cwd is untrusted AND, since this PRD, optional — a caller inside an
  // Epic's git worktree naturally passes its worktree pwd (or omits cwd
  // entirely and relies on originClaudeSessionId/sourcePromptId). Resolve the
  // real project + owning Epic server-side BEFORE any validation: a worktree
  // cwd currently PASSES config.validatePath and then reads the WRONG
  // active-index.json (a git-tracked snapshot frozen at branch time), which
  // is why "the Epic got lost" reports keep recurring even though the Epic
  // never left main's index. See projectRootResolve.cjs's header.
  const rawCwd = input.cwd ? expandHome(input.cwd) : null;
  const originProjectRoot = input.originProjectRoot ? expandHome(input.originProjectRoot) : null;
  const resolved = resolveProjectContext({
    cwd: rawCwd,
    originClaudeSessionId: input.originClaudeSessionId,
    // Only ask the resolver to hunt for the project BY Epic id when no cwd
    // (nor a trusted SM_PROJECT_ROOT hint) was supplied at all — an explicit
    // cwd that merely needs worktree/ops-path normalization is already fixed
    // by projectRootOf above, so the common already-correct-cwd call (cwd +
    // sourcePromptId both supplied) never pays for a cross-project scan.
    epicId: (rawCwd || originProjectRoot) ? undefined : input.sourcePromptId,
    originProjectRoot,
  });

  if (!resolved.cwd) {
    return {
      ok: false, applied: false,
      status: 400,
      error: 'cwd is required — pass cwd explicitly, or originClaudeSessionId/sourcePromptId that resolves '
        + 'to an existing, already-approved Epic (create/approve an Epic first)',
    };
  }

  // A resolved Epic's own project cwd always wins over the supplied/hinted
  // one — see resolveProjectContext's header. `cwd` below is that final,
  // already-normalized (worktree -> main tree) value.
  const cwd = resolved.cwd;
  let realCwd;
  try {
    realCwd = config.validatePath(cwd);
  } catch (e) {
    return { ok: false, applied: false, status: 400, error: `cwd rejected: ${e?.message ?? 'outside allowed roots'}` };
  }
  // Register this project's cwd as a write-allowed root (config.cjs's
  // validateWrite gate). Chat-only Epics (headless claude -p, no Terminal
  // PTY ever spawned for this cwd) reach this code path without pty.cjs's
  // addAllowedRoot call ever having run — without this, every PRD write for
  // such a project fails with "Write outside allowed write boundaries" even
  // though validatePath (the read boundary) just passed above.
  const bound = isProjectRoot(realCwd);
  if (!bound.ok || !bound.realPath) {
    return { ok: false, applied: false, status: 400, error: `cwd rejected: not a project root (${bound.reason ?? 'unresolvable'})` };
  }
  config.addAllowedRoot(bound.realPath);
  input = { ...input, cwd };

  if (resolved.epicId) {
    input = { ...input, sourcePromptId: resolved.epicId };
  } else if (!input.sourcePromptId && input.originClaudeSessionId) {
    // Fallback kept for the narrow case a caller passes originClaudeSessionId
    // but resolveProjectContext (which also scans cross-project) somehow
    // missed it — resolveSourcePromptIdFromClaudeSession is the single-cwd
    // primitive resolveProjectContext itself is built from, so this can only
    // ever be a no-op in practice; kept for defense-in-depth, not duplicated logic.
    const fallback = resolveSourcePromptIdFromClaudeSession(cwd, input.originClaudeSessionId);
    if (fallback) input = { ...input, sourcePromptId: fallback };
  }

  // Develop-loop-off Epics never receive PRDs (so no check-ins, digests or
  // validation sweeps either). Safety refusal — deliberately no bypass.
  if (input.sourcePromptId) {
    const { sessions } = readActiveIndex(cwd);
    const row = Object.prototype.hasOwnProperty.call(sessions, input.sourcePromptId)
      ? sessions[input.sourcePromptId] : null;
    if (row && row.developLoop === false) {
      return {
        ok: false, applied: false, status: 409,
        error: `Epic ${input.sourcePromptId} was started as a just Claude session (develop loop off), so it cannot queue PRDs. `
          + "Start a new session with 'just Claude' turned off to queue this work.",
      };
    }
  }

  // Wave-disposition decision point (scheduler wave-disposition PRD): only
  // matters for a PRD that would become a ROOT of its own wave — one the
  // caller didn't already give an explicit dependsOn (that already fixes
  // its position in some chain) — joining an Epic whose sourcePromptId this
  // PRD shares. See prdDisposition.cjs's header for the full contract.
  // Slugs this pre-lock read saw: the in-lock same-Epic re-check refuses only rows
  // written since (null = no pre-lock read, every same-Epic row counts as new).
  let seenBeforeLock = null;
  if (input.sourcePromptId && (!input.dependsOn || input.dependsOn.length === 0)) {
    let epicRows = [];
    try {
      const listing = await remote.listPrds({ cwd: input.cwd, fields: 'full', limit: Number.MAX_SAFE_INTEGER });
      seenBeforeLock = new Set((listing?.prds ?? []).map((r) => r?.slug));
      epicRows = (listing?.prds ?? []).filter((p) => p.sourcePromptId === input.sourcePromptId);
    } catch (e) {
      console.warn(`[prdCreate] disposition resolution skipped (listPrds failed): ${e?.message ?? e}`);
    }
    if (epicRows.some((p) => isIncomplete(p.status))) {
      let disposition = input.disposition ?? null;
      if (!disposition) {
        // A headless PRD executor's own job has SM_SCHEDULER_JOB_SLUG set on
        // its env (scheduler.cjs stamps every spawned job's child env with
        // it) — no human is present to ask, so the conservative default
        // ('append') applies and is logged as a default, never as a silent
        // choice. Anything else (a live interactive Epic chat session, or a
        // direct admin-route call) is refused instead of guessed — see this
        // PRD's AC2.
        const nonInteractive = Boolean(process.env.SM_SCHEDULER_JOB_SLUG);
        if (!nonInteractive) {
          return {
            ok: false, applied: false,
            status: 400,
            error: `Epic ${input.sourcePromptId} already has incomplete PRDs — pass disposition: "append" ` +
              '(extend the existing chain behind its current tail) or "new-head" (an independent root, ' +
              'eligible to run in parallel) to record this wave\'s relationship to the existing plan.',
          };
        }
        disposition = 'append';
        console.warn(`[prdCreate] disposition defaulted to "append" for a non-interactive caller (epic ${input.sourcePromptId})`);
        appendAuditEvent('prd_disposition_defaulted', { cwd: input.cwd, epicId: input.sourcePromptId, disposition });
      }
      if (disposition === 'append') {
        // Only the Epic's still-incomplete rows count as "the active plan" to
        // append behind — a completed, undepended-upon row would otherwise
        // also read as a terminal, silently attaching this wave to already-
        // finished work instead of purely the current chain's live tail(s).
        const terminals = resolveChainTerminals(epicRows.filter((p) => isIncomplete(p.status)));
        if (terminals.length) input = { ...input, dependsOn: terminals };
      }
      input = { ...input, disposition };
    }
  }

  if (input.slug) {
    const nnMatch = SLUG_HAS_NN_PREFIX_RE.exec(input.slug);
    if (nnMatch) {
      return {
        ok: false, applied: false,
        status: 400,
        error: `slug "${input.slug}" already starts with a numeric prefix "${nnMatch[1]}-" — the allocator ` +
          `owns the NN- prefix, not the caller. Pass the bare name instead (e.g. "${input.slug.slice(nnMatch[0].length)}").`,
      };
    }
  }

  const slug = input.slug || deriveSlugFromTitle(input.title);
  if (!slug || !PRD_CREATE_SLUG_RE.test(slug)) {
    return { ok: false, applied: false, status: 400, error: 'could not derive a valid kebab-case slug from title; supply "slug" explicitly' };
  }

  // NN allocation is delegated to allocateParallelGroup() (PRD 548) via the
  // injected remote — never re-derived here. `parallelGroup` input is
  // DEPRECATED (PRD 832, user decision 2026-07-31): numbers are strictly
  // unique per project; ordering is expressed via `dependsOn` frontmatter,
  // never by sharing a number. An explicit parallelGroup is ignored.
  if (input.parallelGroup != null) {
    console.warn(`[prdCreate] parallelGroup input is deprecated and ignored (got ${input.parallelGroup}) — numbers are unique per project; use dependsOn for ordering`);
  }
  // Plan-record auto-declaration: a PRD whose every files entry is a plan
  // record (gitignored runtime namespace, harvested by the scheduler) can
  // never commit its output, so it is artifact-only by construction. Derived
  // here, before the declaration checks below, so the same checks run on it.
  // An explicit declaration, or a files list mixing in any other path, is
  // left as the caller gave it.
  if (input.deliverable == null && input.artifactPaths == null && isPlanRecordOnlyFiles(input.files)) {
    input = { ...input, deliverable: 'artifact', artifactPaths: [...input.files] };
  }
  // Artifact-only declaration (deliverable + artifactPaths): fail-closed,
  // checked BEFORE the NN allocation so a refusal burns no number.
  const hasArtifactPaths = Array.isArray(input.artifactPaths) && input.artifactPaths.length > 0;
  if (input.deliverable != null && input.deliverable !== 'artifact') {
    return { ok: false, applied: false, status: 400, error: 'deliverable must be exactly "artifact" when given' };
  }
  if (input.deliverable === 'artifact' && !hasArtifactPaths) {
    return { ok: false, applied: false, status: 400, error: 'deliverable: "artifact" requires a non-empty artifactPaths — name every git-excluded file this PRD produces' };
  }
  if (input.artifactPaths != null && input.deliverable !== 'artifact') {
    return { ok: false, applied: false, status: 400, error: 'artifactPaths requires deliverable: "artifact" — artifactPaths given without it' };
  }
  if (hasArtifactPaths) {
    for (const ap of input.artifactPaths) {
      if (typeof ap !== 'string' || !ap.trim() || /[\r\n,\[\]]/.test(ap)) {
        return { ok: false, applied: false, status: 400, error: `artifactPaths entry ${JSON.stringify(ap)} must be a non-empty single-line path without commas or brackets` };
      }
      if (ap.includes('..')) {
        return { ok: false, applied: false, status: 400, error: `artifactPaths entry "${ap}" must not contain ".."` };
      }
      // A plan record the post-run harvest would refuse is silently dropped
      // (the run then parks silent_no_op), so apply the harvester's own
      // shape rules here, before any NN is allocated.
      const apPosix = path.posix.normalize(ap.replace(/\\/g, '/'));
      if (apPosix.startsWith(PLAN_RECORDS_PREFIX)) {
        const parsed = parseDeclaredPath(apPosix);
        if (!('folder' in parsed)) {
          // Lowercase only the epic-folder segment: names may keep capitals.
          const segs = apPosix.slice(PLAN_RECORDS_PREFIX.length).split('/');
          const lower = segs.length === 2 ? `${PLAN_RECORDS_PREFIX}${segs[0].toLowerCase()}/${segs[1]}` : apPosix.toLowerCase();
          const hint = 'folder' in parseDeclaredPath(lower) ? ` (did you mean "${lower}"?)` : '';
          return { ok: false, applied: false, status: 400, error: `artifactPaths entry "${ap}" would never be harvested: ${parsed.reason} — plan records must be session-manager-operations/plan-records/<epic-id>/<name>.md with a lowercase epic id${hint}` };
        }
      }
    }
  }

  // macroId (in-process callers only): refused before NN allocation.
  if (input.macroId != null && !isValidMacroId(input.macroId)) {
    return { ok: false, applied: false, status: 400, error: 'macroId must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ when given' };
  }
  // effort (in-process callers only: macroJobDispatch.cjs)
  if (input.effort != null && !PRD_EFFORT_LEVELS.includes(input.effort)) {
    return { ok: false, applied: false, status: 400, error: 'effort must be one of low, medium, high, xhigh, max when given' };
  }
  // voiceId (in-process callers only, like effort — the schedulerCreatePrd
  // schema has no voiceId, so the HTTP/MCP path strips a caller-supplied one).
  if (input.voiceId != null && !(typeof input.voiceId === 'string' && VOICE_ID_RE.test(input.voiceId))) {
    return { ok: false, applied: false, status: 400, error: `voiceId must match /${VOICE_ID_RE.source}/ when given` };
  }
  // riskTools: tool-risk rule strings (toolRiskMarks.parseRule grammar) this PRD
  // is cleared to call. Refused before NN allocation; de-duplicated in order.
  if (input.riskTools != null) {
    const rt = normalizeRiskTools(input.riskTools);
    if (!rt.ok) return { ok: false, applied: false, status: 400, error: rt.error };
    input = { ...input, riskTools: rt.value };
  }
  // preflight: one-line precondition command (preflightCheck.normalizePreflight).
  // Refused before NN allocation; an empty value writes no key.
  if (input.preflight !== undefined) {
    const pf = normalizePreflightField(input.preflight);
    if (!pf.ok) return { ok: false, applied: false, status: 400, error: pf.error };
    input = { ...input, preflight: pf.value || undefined };
  }
  // waitsFor / waitUntil go with the preflight (waitLimit.cjs). Refused before NN allocation.
  if (input.waitsFor !== undefined || input.waitUntil !== undefined) {
    const wf = normalizeWaitFields(input);
    if (!wf.ok) return { ok: false, applied: false, status: 400, error: wf.error };
    input = { ...input, waitsFor: wf.waitsFor || undefined, waitUntil: wf.waitUntil || undefined };
  }
  // mission: before the gate check and NN allocation, since it settles agentType.
  if (input.mission !== undefined) {
    const m = await checkMission(input, cwd);
    if (!m.ok) return { ok: false, applied: false, status: 400, error: m.error };
    input = { ...input, mission: m.value, agentType: m.agentType };
  }

  // Structured criteria (prdCriteria.cjs): strings become manual ac-<n>
  // criteria; objects are checked per kind. Refused before NN allocation.
  // acceptanceCriteria is rewritten to the plain statements so every
  // string-only consumer below (heading guard, sizing, worktree reach) works.
  {
    const cv = validateCriteria(input.acceptanceCriteria);
    if (!cv.ok) return { ok: false, applied: false, status: 400, error: `acceptance ${cv.error}` };
    input = { ...input, criteria: cv.criteria, acceptanceCriteria: cv.criteria.map((c) => c.statement) };
  }

  // Fake-heading guard (gate-and-files-in-PRD-body unit): a caller-supplied
  // free-text field that itself contains a "# Gate" or "# Files" heading line
  // would, after buildPrdBody splices in the real section below, read as TWO
  // Gate/Files sections — readExplicitGate takes the FIRST fence/heading it
  // finds, so the fake one would silently win and the executor would see the
  // wrong gate. Checked before NN allocation so a refusal burns no number.
  const HEADING_LINE_RE = /^ {0,3}#{1,6}[ \t]+(gate|files)[ \t]*#*[ \t]*$/i;
  function headingGuardError(fieldLabel, text) {
    if (typeof text !== 'string') return null;
    for (const line of text.split(/\r\n|\r|\n/)) {
      if (HEADING_LINE_RE.test(line)) {
        return `The ${fieldLabel} text has a "# Gate" or "# Files" heading. The API writes those sections ` +
          'from the gate and files fields. Remove the heading and call again.';
      }
    }
    return null;
  }
  for (const [fieldLabel, text] of [['goal', input.goal], ['implementation notes', input.implementationNotes]]) {
    const headingError = headingGuardError(fieldLabel, text);
    if (headingError) return { ok: false, applied: false, status: 400, error: headingError };
  }
  if (Array.isArray(input.acceptanceCriteria)) {
    for (const entry of input.acceptanceCriteria) {
      const headingError = headingGuardError('acceptance criteria', entry);
      if (headingError) return { ok: false, applied: false, status: 400, error: headingError };
    }
  }
  if (Array.isArray(input.outOfScope)) {
    for (const entry of input.outOfScope) {
      const headingError = headingGuardError('out of scope', entry);
      if (headingError) return { ok: false, applied: false, status: 400, error: headingError };
    }
  }

  // Gate + files validation (gate-and-files-in-PRD-body unit): fail-closed,
  // checked BEFORE NN allocation so a refusal burns no number — same posture
  // as the artifactPaths checks above. The actual shape rules live in
  // prdGateFiles.cjs (pure, no I/O); this is just the accumulate-and-return glue.
  const extraWarnings = [];
  let gateCommands;
  if (input.gate !== undefined) {
    const gateValidation = validateGate(input.gate, { agentType: input.agentType });
    if (!gateValidation.ok) {
      return { ok: false, applied: false, status: 400, error: gateValidation.error };
    }
    gateCommands = gateValidation.commands;
    // A validator PRD's gate is always none (it re-runs the plan's gates itself),
    // so the none-gate warning is expected noise for it — drop only that one.
    extraWarnings.push(...gateValidation.warnings.filter(
      (w) => !(input.agentType === 'validator' && w === NONE_GATE_WARNING),
    ));
  } else {
    extraWarnings.push('No gate: the scheduler cannot re-check this PRD.');
  }
  let filesList;
  if (input.files !== undefined) {
    const filesValidation = validateFiles(input.files);
    if (!filesValidation.ok) {
      return { ok: false, applied: false, status: 400, error: filesValidation.error };
    }
    filesList = filesValidation.files;
  } else {
    extraWarnings.push('No files list: the executor is not told which files it may change.');
  }
  extraWarnings.push(...await worktreeReachAdvisory(input, cwd));

  // Duplicate-slug guard (2110/2111 phone-drop-summary-state: duplicate re-issue after archive).
  // Finished rows leave queue.json, so an author can re-issue a landed PRD under a fresh NN.
  // Refused before NN allocation so it burns no number. Fix plans are exempt.
  if (input.sourcePromptId && !isFixPlanSlug(`0-${slug}`)) {
    const inFlightKey = `${input.sourcePromptId}\u0000${slug}`;
    if (!opts.dryRun && inFlightCreates.has(inFlightKey)) {
      return {
        ok: false, applied: false,
        status: 409,
        error: `A create for slug "${slug}" in this Epic is still in progress — wait for it to finish, then retry the same call`,
      };
    }
    if (!opts.dryRun) {
      inFlightCreates.add(inFlightKey);
      ctl.key = inFlightKey;
    }
    let epicDirs = [];
    try {
      const prdsDir = resolveEpicPrdWriteDir(cwd, input.sourcePromptId);
      epicDirs = [prdsDir, path.join(path.dirname(prdsDir), 'prds-archived')];
    } catch { /* unsafe epic id — no dirs to scan */ }
    for (const dir of epicDirs) {
      let names = [];
      try { names = await fsp.readdir(dir); } catch { /* missing dir counts as empty */ }
      const dup = names.find((n) => n.endsWith('.md') && n.slice(0, -3).replace(/^\d+-/, '') === slug);
      if (dup) {
        let existingTitle = null;
        let existing = {};
        try {
          const text = await fsp.readFile(path.join(dir, dup), 'utf8');
          existing = parsePrdFile(text).frontmatter;
          existingTitle = splitFrontmatter(text).fm.title ?? null;
        } catch { /* unreadable — treat as different */ }
        if (existingTitle !== null && String(existingTitle).trim() === String(input.title ?? '').trim()) {
          const existingSlug = dup.slice(0, -3);
          let enqueuedExisting = false;
          try {
            if (typeof remote.getJob === 'function') enqueuedExisting = Boolean(await remote.getJob(existingSlug));
          } catch { /* non-fatal */ }
          return {
            ok: true,
            applied: true,
            alreadyExisted: true,
            nn: Number((/^(\d+)-/.exec(dup) || [])[1]),
            filename: dup,
            prdPath: path.join(dir, dup),
            epicId: input.sourcePromptId,
            enqueued: enqueuedExisting,
            note: 'PRD was not written again: this Epic already has that file with the same title, which usually means an earlier call\'s response was lost, so treat it as created.',
            // What the file on disk holds, not what this call sent; fileEcho tells the MCP server so.
            fileEcho: true,
            mission: Boolean(existing.mission),
            preflight: existing.preflight ?? null,
            waitsFor: existing.waitsFor ?? null,
            waitUntil: existing.waitUntil ?? null,
            warnings: [],
          };
        }
        return {
          ok: false, applied: false,
          status: 409,
          error: `A PRD with slug "${slug}" already exists in this Epic as "${dup}". Its work may already have landed. ` +
            'Use scheduler_update_prd / scheduler_reset_job on it, or pick a distinct slug.',
        };
      }
    }
  }

  // Everything from the listing read through remote.writePrd runs as one phase.
  // A real create runs it inside the per-project create lock on a FRESH listing
  // (2026-11-24 Bilko 2001/2005: a create read its listing, awaited NN
  // allocation, and wrote while another Epic's create wrote the same bare slug).
  // A dry run (createPrdBatch's validate pass) takes no lock; the batch re-checks
  // inside the lock itself. The phase returns an early-refusal / dry-run result,
  // or null once the file is written (writeResult, nn, filenameSlug,
  // duplicateAllowed and input are set on the closure).
  let duplicateAllowed = null;
  let nn;
  let filenameSlug;
  let writeResult;
  const createPhase = async () => {
    // One full listing (slug/epicId/status per live + archived PRD) serves both the
    // cross-Epic duplicate guard below and the dependsOn FK check after NN allocation.
    // A read failure is skipped-with-a-warning, never a write outage.
    const needCrossEpicGuard = opts.internalMint !== true;
    let listing = null;
    const hasFixes = input.fixes !== undefined && input.fixes !== null;
    // A real create always reads: the in-lock same-Epic re-check must not depend
    // on which optional fields (fixes/dependsOn/files) the caller sends.
    if (!opts.dryRun || needCrossEpicGuard || hasFixes || (input.dependsOn && input.dependsOn.length) || (filesList && filesList.length)) {
      try {
        const q = { cwd: input.cwd, fields: 'full', limit: Number.MAX_SAFE_INTEGER };
        if (!opts.dryRun) listing = await remote.listPrds({ ...q, fresh: true });
        else if (opts.listingCache) listing = await (opts.listingCache.promise ??= remote.listPrds(q));
        else listing = await remote.listPrds(q);
      } catch (e) {
        console.warn(`[prdCreate] listPrds failed (cross-Epic duplicate + dependsOn checks skipped): ${e?.message ?? e}`);
        listing = null;
      }
    }

    // Same-Epic re-check on the fresh listing, inside the lock: a same-Epic create
    // that wrote this bare slug since the pre-lock reads is refused here,
    // before NN allocation, with the directory scan's own wording.
    if (!opts.dryRun && listing && input.sourcePromptId && !isFixPlanSlug(`0-${slug}`)) {
      const target = bareSlug(slug);
      const same = (listing.prds ?? []).find((r) => r && typeof r.slug === 'string'
        && r.epicId === input.sourcePromptId && !(seenBeforeLock && seenBeforeLock.has(r.slug))
        && bareSlug(r.slug) === target);
      if (same) {
        return {
          ok: false, applied: false,
          status: 409,
          error: `A PRD with slug "${slug}" already exists in this Epic as "${same.slug}.md". Its work may already have landed. ` +
            'Use scheduler_update_prd / scheduler_reset_job on it, or pick a distinct slug.',
        };
      }
    }

    // Cross-Epic duplicate guard: refused before NN allocation so it burns no number.
    if (needCrossEpicGuard && listing) {
      const dups = findCrossEpicDuplicates(slug, input.sourcePromptId ?? null, listing.prds ?? []);
      if (dups.length) {
        const allowed = new Set(Array.isArray(input.allowDuplicateOf) ? input.allowDuplicateOf : []);
        if (!dups.every((r) => allowed.has(r.slug))) {
          return { ok: false, applied: false, status: 409, error: crossEpicDuplicateError(slug, dups) };
        }
        duplicateAllowed = dups.map((r) => ({ slug: r.slug, epicId: r.epicId, status: r.status ?? null }));
      }
    }

    // Cross-Epic files-overlap advisory: a warning, never a refusal.
    // Skipped on a dry run: createPrdBatch re-runs it on a fresh listing inside the
    // create lock, so the batch never reports a warning twice.
    if (!opts.dryRun && listing && filesList && filesList.length) {
      extraWarnings.push(...await crossEpicFilesOverlapWarnings(filesList, input.sourcePromptId ?? null, listing.prds ?? [], remote, input.cwd));
    }

    // fixes: shape-checked and resolved to full NN slugs before NN allocation, so a
    // refusal burns no number. Fail-closed when the listing could not be read — an
    // unresolved fixes link would miscount escapes.
    if (hasFixes) {
      const shapeErrors = validateFixesShape(input.fixes, slug);
      if (shapeErrors.length) {
        return { ok: false, applied: false, status: 400, error: shapeErrors.join('; ') };
      }
      if (!listing) {
        return { ok: false, applied: false, status: 503, error: 'fixes could not be checked: the PRD listing for this project could not be read — retry' };
      }
      const r = resolveFixes(input.fixes, listing.prds ?? [], { epicId: input.sourcePromptId ?? null });
      if (r.errors.length) return { ok: false, applied: false, status: 400, error: r.errors.join('; ') };
      extraWarnings.push(...r.warnings);
      input = { ...input, fixes: r.fixes };
    }

    // Dry run burns no number: a placeholder keeps the filename-shaped guards below meaningful.
    nn = opts.dryRun ? 9999999 : await remote.allocateParallelGroup(input.cwd);
    filenameSlug = `${nn}-${slug}`;

    // Fix-chain depth guard (PRD 1113): refuse a fix-of-a-fix before it's ever
    // written. depth >= 2 means the base job has already failed to close via
    // at least one prior fix attempt for reasons a repeat attempt won't
    // resolve — checked first so this distinct, human-escalation error still
    // wins over the more general fix-plan-slug guard below for that shape.
    const chainDepth = fixChainDepthOf(filenameSlug);
    if (chainDepth > FIX_CHAIN_DEPTH_CAP) {
      const base = baseSlugOf(filenameSlug);
      return {
        ok: false, applied: false,
        status: 409,
        error: `Fix-chain depth cap exceeded: "${base}" has already failed to close ${chainDepth} time(s) for ` +
          `infrastructure reasons (refusing to write "${filenameSlug}.md" at depth ${chainDepth}). Authoring a ` +
          'deeper fix PRD is not the correct response — stop and surface this to a human instead of retrying again.',
      };
    }

    // Fix-plan-slug collision guard (PRD 1131): a caller-supplied or
    // title-derived slug that happens to start with "fix-" collides with the
    // scheduler's own NN-fix-... naming convention for fix plans it authors
    // itself (spawnInvestigation) — and that shape carries real special-case
    // semantics (depth-capped auto-investigation eligibility,
    // commitGuardVerdict's zero-edit exemption) that a PRD authored through
    // this API never asked for. Refused outright, not silently renamed, same
    // fail-closed posture as the SLUG_HAS_NN_PREFIX_RE check above (PRD 1126:
    // "126-fix-plan-death-reopens-parent" was wrongly stamped
    // investigationDepth before it ever ran and had to be withdrawn). This
    // subsumes the depth-1 case the chain-depth guard above deliberately let
    // through (MAX_INVESTIGATION_DEPTH=1 means a first fix-plan is legitimate
    // — but only when spawnInvestigation authors it, never through this API).
    if (isFixPlanSlug(filenameSlug)) {
      return {
        ok: false, applied: false,
        status: 400,
        error: `slug "${filenameSlug}" collides with the reserved NN-fix-... fix-plan naming convention ` +
          '(reserved for PRDs the scheduler\'s own investigation loop authors itself). Reword the title/slug ' +
          'so it does not start with "fix-" — e.g. "resolve-x" or "repair-x" instead of "fix-x".',
      };
    }

    // An explicit `parallelGroup` bypasses allocateParallelGroup()'s
    // collision-proof reservation, so re-check for an existing file at
    // this exact destination before writing — remote.writePrd itself has
    // no existence guard (by design, it doubles as the edit-in-place
    // path for Scheduler UI PRD edits), so "create" must not silently
    // clobber an existing job's PRD.
    const existing = opts.dryRun ? null : await remote.readPrd(filenameSlug, input.cwd);
    if (existing?.ok) {
      return { ok: false, applied: false, status: 409, error: `PRD already exists: ${filenameSlug}.md` };
    }

    // Write-time FK check (throw on write, report on read — see
    // prdAgentType.cjs's header): a caller-supplied agentType that doesn't
    // resolve to a readable persona file is rejected before anything is
    // written, naming the available personas. A no-op when agentType is
    // omitted — buildPrdBody fills in DEFAULT_PRD_AGENT_TYPE for that case,
    // and the default persona is trusted without a lookup.
    if (input.agentType) {
      try {
        await assertAgentTypeWritable(input.cwd, input.agentType);
      } catch (e) {
        return { ok: false, applied: false, status: 400, error: e?.message ?? 'invalid agentType' };
      }
    }

    // Write-time FK check for dependsOn (report on read / throw on write — see
    // prdAgentType.cjs's header): every entry must resolve to a PRD that
    // actually exists in this project, using the SAME resolution rule
    // schedulerBatch.cjs's findBlockingDep applies at run time (exact slug,
    // else bare-name after stripping one leading `NN-`) — a dep that
    // validates here is guaranteed to be a dep findBlockingDep can actually
    // see later. A listPrds() read failure is skipped-with-a-warning, never a
    // write outage: an I/O hiccup on the read side must not block every PRD
    // write in the project.
    let depRows = null;
    if (input.dependsOn && input.dependsOn.length) {
      if (listing) {
        depRows = listing.prds ?? [];
        const candidateSlugs = [...depRows.map((p) => p.slug), ...(opts.extraDepSlugs ?? [])];
        for (const dep of input.dependsOn) {
          if (resolveDepSlug(dep, candidateSlugs).length > 0) continue;
          const near = findNearMatches(dep, candidateSlugs);
          const suggestion = near.length ? ` Closest existing slug(s): ${near.join(', ')}.` : '';
          return {
            ok: false, applied: false,
            status: 400,
            error: `dependsOn entry "${dep}" does not resolve to any existing PRD in this project.${suggestion} ` +
              'Pass the bare name (preferred) or the exact NN-prefixed slug of an existing PRD.',
          };
        }
      }
    }

    // Store every dependsOn entry as the full NN slug it resolved to (queue rows keep
    // dependsOn verbatim, so a bare name would silently re-point at a later same-name
    // PRD). Batch siblings stay bare here — createPrdBatch rewrites them to the
    // sibling's allocated slug once NNs exist — and are excluded from planId
    // inheritance (they share the batch's planId).
    const batchSiblingDeps = new Set();
    if (input.dependsOn && input.dependsOn.length && depRows) {
      const resolvedDeps = resolveDependsOnToFullSlugs(input.dependsOn, depRows, {
        epicId: input.sourcePromptId ?? null,
        siblingSlugs: opts.extraDepSlugs ?? [],
      });
      for (const d of resolvedDeps.siblingDeps) batchSiblingDeps.add(d);
      extraWarnings.push(...resolvedDeps.warnings);
      input = { ...input, dependsOn: resolvedDeps.dependsOn };
    }

    // planId is API-owned: any caller-supplied value is discarded. Inherited from the
    // resolved dependencies (append terminals or explicit dependsOn) using the FK-check
    // listing above; otherwise (first-ever / new-head / legacy deps) freshly minted.
    let planId = null;
    if (input.dependsOn && input.dependsOn.length && depRows) {
      const inherited = resolveInheritedPlanId(
        input.dependsOn.filter((d) => !batchSiblingDeps.has(d)),
        depRows,
        // Scoped only when this PRD has an Epic: an Epic-less PRD has no plan boundary to protect.
        input.sourcePromptId ? { epicId: input.sourcePromptId } : {},
      );
      planId = inherited.planId;
      if (inherited.diverged) {
        console.warn(`[prdCreate] dependsOn spans plans ${inherited.diverged.join(', ')} — inheriting ${planId} (lowest-numbered dependency)`);
      }
    }
    const inheritedPlanId = planId;
    if (!planId) planId = mintPlanId();

    const body = buildPrdBody({ ...input, planId, missionParent: undefined, gate: gateCommands, files: filesList });

    // Read-back check (gate-and-files-in-PRD-body unit): the whole point of a
    // declared gate is that the scheduler's own reader (resolveGate/parseChain
    // in definitionOfDone.cjs) gets back exactly what was declared. A stray
    // ```gate fence elsewhere in the body (goal/notes/criteria/out-of-scope)
    // would otherwise win — readExplicitGate takes the FIRST fence in the
    // text — and the scheduler would silently re-run the wrong gate. Caught
    // here, before the write, rather than discovered later from a job log.
    if (gateCommands) {
      const expectedSource = gateCommands.length === 1 && isNoneGate(gateCommands[0]) ? 'none' : 'explicit';
      const expectedSequence = expectedSource === 'none' ? [] : gateCommands.flatMap(parseChain);
      const resolved = resolveGate(body);
      const matches = resolved.source === expectedSource
        && JSON.stringify(resolved.sequence) === JSON.stringify(expectedSequence);
      if (!matches) {
        return {
          ok: false, applied: false,
          status: 400,
          error: 'The PRD text already holds a gate fence (three backticks + gate), so the scheduler would read '
            + 'the wrong gate. Remove it from the goal, implementation notes, acceptance criteria, out of scope '
            + 'or files, and call again.',
        };
      }
    }

    if (opts.dryRun) {
      return {
        ok: true, dryRun: true, slug, input, gateCommands, filesList,
        inheritedPlanId, duplicateAllowed, warnings: [...extraWarnings, ...sizingWarningsFor(input), ...missionEstimateWarnings(input), ...sandboxWarnings(input), ...mcpReachWarnings(input, mcpReachDeps)],
      };
    }

    if (missionLost(input, body)) return { ok: false, applied: false, status: 500, error: MISSION_LOST_ERROR };
    writeResult = await remote.writePrd(filenameSlug, body, input.cwd);
    if (!writeResult?.ok) {
      return { ok: false, applied: false, status: 500, error: writeResult?.error ?? 'write failed' };
    }
    return null;
  };
  const early = opts.dryRun ? await createPhase() : await withProjectCreateLock(cwd, createPhase);
  if (early) return early;

  // Trace-back point for "who/what created this PRD" (auditLog.cjs) — every
  // PRD write, whether from the admin/MCP route or the renderer's chat:create-prd
  // IPC handler, lands one record here regardless of outcome path above.
  appendAuditEvent('prd_create', {
    cwd: input.cwd,
    slug: filenameSlug,
    title: input.title,
    sourcePromptId: input.sourcePromptId ?? null,
    sourceTabId: input.sourceTabId ?? null,
  });
  if (duplicateAllowed) {
    appendAuditEvent('prd_create_duplicate_allowed', {
      cwd: input.cwd, slug: filenameSlug, sourcePromptId: input.sourcePromptId ?? null, duplicates: duplicateAllowed,
    });
  }
  // Anonymous counter: enum-mapped agentType only (telemetryCounters.cjs).
  telemetryCounters.trackPrdCreate({ agentType: input.agentType || DEFAULT_PRD_AGENT_TYPE });

  // PRD 1446: writePrd() succeeding used to just promise "the next scheduler
  // reconcile pass (~1 minute)" adopts this file — but nothing reliably ran
  // that pass (the 60s pollLoop only reaches reconcile() via
  // maybeLaunchWhenAvailable, which returns early while zero rows are
  // pending; the 10-minute rescheduleTimer could itself stall behind a slow
  // billing fetch). Trigger one reconcile immediately through the EXISTING
  // broadcast-coalescer seam (remote.requestReconcile(), same one resetJob
  // already uses) instead of waiting on either. Best-effort: a reconcile
  // failure here must not fail a write that already landed on disk — the
  // PRD file is real regardless, and the next scheduled pass still adopts
  // it if this one didn't stick.
  let enqueued = false;
  if (typeof remote.requestReconcile === 'function') {
    try {
      let timer;
      const reconcile = Promise.resolve().then(() => remote.requestReconcile());
      // Late rejection (after the race is lost) must never be unhandled.
      reconcile.catch((e) => console.warn(`[prdCreate] requestReconcile failed for ${filenameSlug} (non-fatal): ${e?.message ?? e}`));
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, 2000); });
      try { await Promise.race([reconcile, bound]); } finally { clearTimeout(timer); }
      if (typeof remote.getJob === 'function') {
        enqueued = Boolean(await remote.getJob(filenameSlug));
      }
    } catch (e) {
      console.warn(`[prdCreate] immediate requestReconcile failed (non-fatal, next scheduled pass will adopt it): ${e?.message ?? e}`);
    }
  }

  // No `status` field here, and never one named 'queued' — that string was
  // handed straight to callers as if it were a real ScheduleJob status, and
  // is exactly how the 1021/1022 incident's invalid `"status": "queued"`
  // rows got onto disk (this route's own response was the most likely
  // source). A PRD is a queue row's SOURCE, not the row itself: writePrd
  // only ever joins an Epic and writes the .md file — the queue row above
  // is created separately, by reconcile(). `enqueued` reflects whether that
  // reconcile pass (triggered synchronously above) actually produced the
  // row before this function returned — it is not a fabricated status.
  return {
    ok: true,
    applied: true,
    nn,
    filename: `${filenameSlug}.md`,
    prdPath: writeResult.path ?? null,
    epicId: writeResult.epicId ?? null,
    enqueued,
    note: enqueued
      ? 'PRD file written and adopted into the queue as a pending row'
      : 'PRD file written; the queue row is derived by the next scheduler reconcile pass, not created here',
    // gate-and-files-in-PRD-body unit: honest echo of what was actually
    // validated and rendered, same spirit as `note` above — never a fabricated status.
    gate: {
      source: gateCommands ? (gateCommands.length === 1 && isNoneGate(gateCommands[0]) ? 'none' : 'explicit') : 'absent',
      commands: gateCommands || [],
    },
    files: filesList || [],
    // The preflight actually written (null = no key) — the MCP server checks
    // it against what the caller sent, so a dropped key is never silent.
    preflight: input.preflight || null,
    waitsFor: input.waitsFor || null,
    waitUntil: input.waitUntil || null,
    mission: Boolean(input.mission),
    // Advisory only (PRD 1403 sizing warnings + gate-and-files-in-PRD-body
    // absent/none-gate warnings) — never blocks the write. See prdSizing.cjs
    // and prdGateFiles.cjs.
    warnings: [...extraWarnings, ...sizingWarningsFor(input), ...missionEstimateWarnings(input), ...sandboxWarnings(input), ...mcpReachWarnings(input, mcpReachDeps)],
  };
}

const PRD_BATCH_MAX = 40;

/**
 * Per-project PRD-create lock (2026-11-24 Bilko 2001/2005: two Epics' batches
 * validated against listings read before either wrote, then both wrote the same
 * bare slug). Every PRD create runs in the app's main process (admin routes,
 * chat:create-prd IPC, in-process mints), so an in-process lock serializes them
 * all. Keyed by the resolved project cwd (p.input.cwd, already normalized from a
 * worktree path to the main checkout). Never activeIndexPath(cwd): remote.writePrd
 * -> ensureEpic takes that lock, so sharing it would deadlock.
 */
function withProjectCreateLock(cwd, task) {
  return withPathLock(`${cwd}\u0000prd-create`, task);
}

/**
 * Create several PRDs all-or-nothing. Every entry goes through createPrd's own
 * validation (dry run: no NN, no file); `dependsOn` may also name other entries
 * of the batch by bare slug, earlier or later. Only when every entry validates
 * and the intra-batch graph is acyclic are NNs allocated and files written; a
 * write failure unlinks what this call already wrote. Allocated NNs are never
 * reissued (the allocator's high-water only moves up), so a rollback leaves a
 * gap, not an inconsistency.
 *
 * opts.planId and opts.missionParent are for the scheduler's own caller
 * (lib/scheduler/missionChildren.cjs): the batch joins that plan and names the
 * mission that split it off. The same keys on an entry are discarded, and the
 * admin route's schema drops them from its envelope.
 */
async function createPrdBatch(inputs, remote, opts = {}) {
  // status: 409 when every refusal is a conflict (e.g. cross-Epic duplicate), else 400.
  const fail = (errors) => ({
    ok: false, applied: false, errors: errors.map(({ status: _s, ...e }) => e),
    status: errors.length && errors.every((e) => e.status === 409) ? 409 : 400,
  });
  if (!Array.isArray(inputs) || inputs.length === 0) return fail([{ index: -1, slug: null, error: 'batch needs at least one entry' }]);
  if (inputs.length > PRD_BATCH_MAX) return fail([{ index: -1, slug: null, error: `batch has ${inputs.length} entries; the maximum is ${PRD_BATCH_MAX}` }]);

  if (opts.planId != null && !isValidPlanId(opts.planId)) return fail([{ index: -1, slug: null, error: 'opts.planId is not a valid plan id' }]);
  if (opts.missionParent != null && !isValidMissionParent(opts.missionParent)) return fail([{ index: -1, slug: null, error: 'opts.missionParent is not a valid PRD slug' }]);

  const envelope = {};
  for (const k of ['cwd', 'originClaudeSessionId', 'originProjectRoot', 'sourcePromptId']) {
    if (opts[k] != null) envelope[k] = opts[k];
  }
  const entries = inputs.map((e) => ({ ...envelope, ...e }));

  // Pass 1: slugs (cheap, so duplicates / cycles are reported before any I/O).
  const slugs = entries.map((e) => e.slug || deriveSlugFromTitle(e.title));
  const errors = [];
  const firstIndex = new Map();
  slugs.forEach((s, i) => {
    if (!s) return;
    if (firstIndex.has(s)) errors.push({ index: i, slug: s, error: `duplicate slug "${s}" in batch (also entry ${firstIndex.get(s)})` });
    else firstIndex.set(s, i);
  });
  if (errors.length) return fail(errors);
  const batchSlugs = slugs.filter(Boolean);

  // Pass 2: per-entry validation through createPrd's own checks.
  // Every entry is checked (all-or-nothing); one shared listing serves them all.
  const prepared = [];
  const listingCache = {};
  for (let i = 0; i < entries.length; i++) {
    const r = await createPrdInner(entries[i], remote, { key: null }, {
      dryRun: true, extraDepSlugs: batchSlugs, internalMint: opts.internalMint === true, listingCache,
    });
    if (!r.ok) { errors.push({ index: i, slug: slugs[i] ?? null, error: r.error, status: r.status }); continue; }
    if (r.alreadyExisted) { errors.push({ index: i, slug: slugs[i], error: `slug "${slugs[i]}" already exists in this Epic as "${r.filename}"` }); continue; }
    prepared.push(r);
  }
  if (errors.length) return fail(errors);
  const sameTarget = prepared.every((p) => p.input.cwd === prepared[0].input.cwd && (p.input.sourcePromptId ?? null) === (prepared[0].input.sourcePromptId ?? null));
  if (!sameTarget) return fail([{ index: -1, slug: null, error: 'all batch entries must resolve to the same project and Epic' }]);

  // Cycle detection: DFS over intra-batch dependsOn edges (bare-slug match).
  const edges = prepared.map((p) => (p.input.dependsOn ?? []).filter((d) => firstIndex.has(d)).map((d) => firstIndex.get(d)));
  const state = new Array(prepared.length).fill(0);
  let cycle = null;
  const visit = (n, trail) => {
    if (cycle) return;
    state[n] = 1;
    for (const m of edges[n]) {
      if (state[m] === 1) { cycle = [...trail.slice(trail.indexOf(m)), n, m].map((x) => slugs[x]); return; }
      if (state[m] === 0) visit(m, [...trail, n]);
      if (cycle) return;
    }
    state[n] = 2;
  };
  for (let i = 0; i < prepared.length && !cycle; i++) if (state[i] === 0) visit(i, []);
  if (cycle) {
    const at = firstIndex.get(cycle[0]);
    return fail([{ index: at, slug: cycle[0], error: `dependsOn cycle inside batch: ${cycle.join(' -> ')}` }]);
  }

  // Plan review: stamp planReview: required on each validator whose in-batch
  // dependsOn closure qualifies (planReviewHold.qualifiesForReview). Batch-only.
  const stampReview = new Set();
  if (planReviewEnabled()) {
    prepared.forEach((p, i) => {
      if (p.input.agentType !== 'validator') return;
      const seen = new Set();
      const stack = [...edges[i]];
      while (stack.length) {
        const n = stack.pop();
        if (seen.has(n)) continue;
        seen.add(n);
        stack.push(...edges[n]);
      }
      const members = [...seen].filter((n) => prepared[n].input.agentType !== 'validator')
        .map((n) => ({ slug: slugs[n], dependsOn: edges[n].map((m) => slugs[m]) }));
      if (qualifiesForReview(members)) stampReview.add(i);
    });
  }

  // One planId for the whole batch: the internal caller's, else one an entry
  // inherits from existing deps, else a new one.
  const planId = opts.planId ?? (prepared.map((p) => p.inheritedPlanId).find(Boolean) || mintPlanId());

  // Write phase: allocate + write in input order; unlink on any failure.
  const written = [];
  const results = [];
  const rollback = async () => {
    for (const w of written) {
      try {
        if (w.path) await fsp.unlink(w.path);
        else if (typeof remote.deletePrd === 'function') await remote.deletePrd(w.filenameSlug, w.cwd);
      } catch (e) { console.warn(`[prdCreate] batch rollback could not remove ${w.filenameSlug}: ${e?.message ?? e}`); }
    }
  };
  const projectCwd = prepared[0].input.cwd;
  const committed = await withProjectCreateLock(projectCwd, async () => {
    // Commit-time re-check on a FRESH listing, inside the lock: the validation pass
    // read its listing 15-25 s ago on a busy machine, and another Epic's create may
    // have written the same bare slug since. A read failure skips the re-check
    // (never a write outage).
    let freshListing = null;
    try {
      freshListing = await remote.listPrds({ cwd: projectCwd, fields: 'full', limit: Number.MAX_SAFE_INTEGER, fresh: true });
    } catch (e) {
      console.warn(`[prdCreate] batch fresh listPrds failed (commit-time duplicate + files-overlap re-checks skipped): ${e?.message ?? e}`);
      freshListing = null;
    }
    const overlapWarnings = prepared.map(() => []);
    if (freshListing) {
      const freshRows = freshListing.prds ?? [];
      // Same-Epic rows already in the validation snapshot were judged by the
      // validation pass's own-Epic directory scan; only rows written since then
      // (a concurrent create in this Epic) are refused here.
      let seenAtValidation = new Set();
      try {
        const v = listingCache.promise ? await listingCache.promise : null;
        seenAtValidation = new Set((v?.prds ?? []).map((r) => r?.slug));
      } catch { /* validation read failed — every same-Epic row counts as new */ }
      const refused = [];
      for (let i = 0; i < prepared.length; i++) {
        const p = prepared[i];
        const epicId = p.input.sourcePromptId ?? null;
        if (opts.internalMint !== true) {
          const dups = findCrossEpicDuplicates(p.slug, epicId, freshRows);
          if (dups.length) {
            const allowed = new Set(Array.isArray(p.input.allowDuplicateOf) ? p.input.allowDuplicateOf : []);
            if (!dups.every((r) => allowed.has(r.slug))) {
              refused.push({ index: i, slug: p.slug, error: crossEpicDuplicateError(p.slug, dups), status: 409 });
              continue;
            }
            p.duplicateAllowed = dups.map((r) => ({ slug: r.slug, epicId: r.epicId, status: r.status ?? null }));
          } else {
            p.duplicateAllowed = null;
          }
        }
        if (epicId != null && !isFixPlanSlug(`0-${p.slug}`)) {
          const target = bareSlug(p.slug);
          const same = freshRows.find((r) => r && typeof r.slug === 'string' && r.epicId === epicId
            && !seenAtValidation.has(r.slug) && bareSlug(r.slug) === target);
          if (same) {
            refused.push({ index: i, slug: p.slug, error: `slug "${p.slug}" already exists in this Epic as "${same.slug}"`, status: 409 });
            continue;
          }
        }
        if (p.filesList && p.filesList.length) {
          overlapWarnings[i] = await crossEpicFilesOverlapWarnings(p.filesList, epicId, freshRows, remote, projectCwd);
        }
      }
      if (refused.length) return { failed: fail(refused) };
    }
    // Allocate every NN before writing anything, so a dep on a LATER sibling can be
    // rewritten to that sibling's full `${nn}-${slug}` too. Burned numbers on an
    // allocation failure leave a gap, never an inconsistency.
    const nns = [];
    try {
      for (const p of prepared) nns.push(await remote.allocateParallelGroup(p.input.cwd));
    } catch (e) {
      return { failed: fail([{ index: nns.length, slug: prepared[nns.length]?.slug ?? null, error: `NN allocation failed: ${e?.message ?? e}` }]) };
    }
    const fullDeps = (deps) => (deps && deps.length
      ? Array.from(new Set(deps.map((d) => (firstIndex.has(d) ? `${nns[firstIndex.get(d)]}-${d}` : d))))
      : deps);
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i];
      let nn; let filenameSlug;
      try {
        nn = nns[i];
        filenameSlug = `${nn}-${p.slug}`;
        const body = buildPrdBody({ ...p.input, dependsOn: fullDeps(p.input.dependsOn), planId, missionParent: opts.missionParent, planReview: stampReview.has(i) ? 'required' : undefined, gate: p.gateCommands, files: p.filesList });
        // A validated preflight must reach the file (PRD 3805 ran unheld when one
        // was lost); a body without the line rolls the whole batch back.
        if (p.input.preflight && !/^preflight: /m.test(body)) throw new Error('preflight was not written to the PRD frontmatter');
        if (missionLost(p.input, body)) throw new Error(MISSION_LOST_ERROR);
        const w = await remote.writePrd(filenameSlug, body, p.input.cwd);
        if (!w?.ok) throw new Error(w?.error ?? 'write failed');
        written.push({ filenameSlug, path: w.path ?? null, cwd: p.input.cwd });
        results.push({ slug: p.slug, nn, filename: `${filenameSlug}.md`, preflight: p.input.preflight || null,
          waitsFor: p.input.waitsFor || null, waitUntil: p.input.waitUntil || null, mission: Boolean(p.input.mission),
          ...(stampReview.has(i) ? { planReview: 'required' } : {}),
          warnings: [...p.warnings, ...overlapWarnings[i], ...(stampReview.has(i) ? ['plan held for plan review before dispatch'] : [])] });
      } catch (e) {
        await rollback();
        return { failed: fail([{ index: i, slug: p.slug, error: `write failed (batch rolled back): ${e?.message ?? e}` }]) };
      }
    }
    return { failed: null };
  });
  // Audit rows, telemetry and the bounded reconcile wait run after the lock is
  // released, so a 2 s reconcile never holds other creates.
  if (committed.failed) return committed.failed;

  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    appendAuditEvent('prd_create', {
      cwd: p.input.cwd, slug: `${results[i].nn}-${p.slug}`, title: p.input.title,
      sourcePromptId: p.input.sourcePromptId ?? null, sourceTabId: p.input.sourceTabId ?? null, batch: true,
    });
    if (p.duplicateAllowed) {
      appendAuditEvent('prd_create_duplicate_allowed', {
        cwd: p.input.cwd, slug: `${results[i].nn}-${p.slug}`, sourcePromptId: p.input.sourcePromptId ?? null,
        duplicates: p.duplicateAllowed, batch: true,
      });
    }
    telemetryCounters.trackPrdCreate({ agentType: p.input.agentType || DEFAULT_PRD_AGENT_TYPE });
  }

  // One bounded reconcile after the last write (best-effort, as in createPrd).
  if (typeof remote.requestReconcile === 'function') {
    let timer;
    try {
      const reconcile = Promise.resolve().then(() => remote.requestReconcile());
      reconcile.catch((e) => console.warn(`[prdCreate] batch requestReconcile failed (non-fatal): ${e?.message ?? e}`));
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, 2000); });
      await Promise.race([reconcile, bound]);
    } catch (e) {
      console.warn(`[prdCreate] batch requestReconcile failed (non-fatal): ${e?.message ?? e}`);
    } finally { clearTimeout(timer); }
  }

  return { ok: true, applied: true, prds: results };
}

/**
 * Registers the create-prd admin HTTP route (PRD 689 — moved verbatim out of
 * the former standalone admin HTTP server module's handleRequest, no behavior
 * change) against an injected localAdminHttp.cjs transport. `remote` is
 * scheduler.cjs's remote object, passed explicitly (not required directly) so
 * this stays testable without booting Electron, matching that former
 * module's original dependency-injection pattern.
 */
function registerAdminRoute(adminHttp, remote) {
  adminHttp.registerRoute('POST', '/admin/scheduler/create-prd', async (req, res) => {
    const raw = await readBody(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }

    let input;
    try {
      input = schemas.schedulerCreatePrd.parse(parsed);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'invalid PRD payload', details: e?.issues ?? e?.message });
      return;
    }

    const result = await createPrd(input, remote);
    if (!result.ok) {
      sendJson(res, result.status, { ok: false, error: result.error });
      return;
    }

    // Mirror createPrd()'s own honest shape verbatim — never re-add a
    // 'status' field here. See createPrd's return above for why.
    sendJson(res, 200, {
      ...(result.alreadyExisted ? { alreadyExisted: true, fileEcho: result.fileEcho === true } : {}),
      nn: result.nn,
      filename: result.filename,
      prdPath: result.prdPath ?? null,
      epicId: result.epicId ?? null,
      enqueued: result.enqueued,
      note: result.note,
      gate: result.gate,
      files: result.files,
      preflight: result.preflight ?? null,
      waitsFor: result.waitsFor ?? null,
      waitUntil: result.waitUntil ?? null,
      mission: result.mission === true,
      warnings: result.warnings,
    });
  });

  adminHttp.registerRoute('POST', '/admin/scheduler/create-prds', async (req, res) => {
    const raw = await readBody(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { ok: false, applied: false, error: 'invalid JSON body' });
      return;
    }
    let input;
    try {
      input = schemas.adminCreatePrds.parse(parsed);
    } catch (e) {
      sendJson(res, 400, { ok: false, applied: false, error: 'invalid PRD batch payload', details: e?.issues ?? e?.message });
      return;
    }
    const { prds, ...envelope } = input;
    const result = await createPrdBatch(prds, remote, envelope);
    if (!result.ok) {
      sendJson(res, result.status ?? 400, { ok: false, applied: false, errors: result.errors });
      return;
    }
    sendJson(res, 200, { ok: true, applied: true, prds: result.prds });
  });
}

module.exports = {
  mcpReachDeps,
  crossEpicFilesOverlapWarnings,
  PRD_CREATE_SLUG_RE,
  STANDARDS_PATH,
  readStandards,
  deriveSlugFromTitle,
  buildPrdBody,
  resolveSourcePromptIdFromClaudeSession,
  createPrd,
  createPrdBatch,
  normalizeRiskTools,
  normalizePreflightField,
  RISK_TOOLS_MAX,
  findCrossEpicDuplicates,
  validateFixesShape,
  FIXES_MAX,
  PRD_BATCH_MAX,
  registerAdminRoute,
};
