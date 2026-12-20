'use strict';

/**
 * crossProjectFeedback.cjs — THE PROJECT-TO-PROJECT CONDUIT.
 *
 * Problem this solves. `/process-feedback`, `/my-feedback` and the
 * `session-manager-operations/feedback/` intake folder were retired
 * (2026-08-02), and the scheduler was correctly locked down so a PRD can only
 * ever JOIN an Epic that a human already approved. Both changes were right on
 * their own, and together they removed the last channel an agent working in
 * Project-A had for handing a finding to Project-B. The finding either died in
 * a transcript or the human relayed it by hand.
 *
 * What this restores, and what it deliberately does NOT restore. Session
 * Manager's main process is the ONE process that legitimately holds several
 * projects' operations roots open at once, so it — and only it — can perform
 * the cross-folder write. A session in Project-A calls `feedback_open_session`
 * (MCP) → this module mints a `proposed` Epic in **Project-B's own**
 * `session-manager-operations/prompt-sessions/active-index.json`, carrying the
 * report as its opening prompt and stamped with where it came from. It appears
 * in Project-B's Sessions queue exactly like a hand-filed proposal.
 *
 * It does NOT re-open the agent-facing proposal channel that was removed. That
 * channel let an agent file work into the project it was ALREADY running in,
 * which is what "run /develop inside the Epic you're already in" replaced and
 * which stays refused — `sameProject` below rejects toCwd === fromCwd outright
 * and names /develop in the error. The only new power is depositing a proposal
 * into a DIFFERENT project's inbox.
 *
 * Why that is safe. The part of the SINGLE-CREATOR LAW that actually guards
 * spend is not "a human typed it" — it's "every Epic is born 'proposed' and
 * nothing runs until a human presses Approve & start". A cross-project
 * feedback Epic is born 'proposed' like every other Epic (epicMint.cjs's
 * BORN-PROPOSED check applies to this mint authority verbatim), so the human
 * in the RECEIVING project is still the one who decides whether a single token
 * gets spent. An agent can ask; it cannot start on its own say-so.
 *
 * The one exception is a VERIFIED HUMAN REQUEST. When the human themselves
 * asked, in chat, for work in another project, making them re-confirm in the
 * receiving project is pure friction. So `autoStart: true` plus a
 * `humanRequestQuote` is honored only when main can check the quote against
 * humanPromptLedger (prompts chat:run recorded with human origin) for the
 * originating chat session — `input.originClaudeSessionId`, taken from the MCP
 * server's env, set only for interactive chat runs, never for scheduler jobs —
 * AND that human prompt names the target project. Even then the Epic is still
 * minted 'proposed'; it is only stamped `source.autoApprove` and the renderer
 * is told to approve-and-start it through its normal approveProposed path.
 * Anything unverifiable degrades to the ordinary proposal.
 *
 * A SECOND GROUND — the MACRO. A session a human launched from a saved macro
 * (its Epic is source.producer 'new-epic-ui' with a source.macroId) may
 * auto-start bug/feature work in a target the macro's autoStartTargets names:
 * the human pressed that macro and listed the target, so no quote or autoStart
 * flag is needed. The sender Epic is resolved ONLY from originClaudeSessionId
 * (never from the agent-supplied fromEpicId), is capped at MAX_MACRO_AUTO_STARTS
 * grants, and anything denied stays an ordinary proposal.
 *
 * Guards, all fail-closed:
 *   - both cwds go through config.cjs's validatePath (allowedRoots = home)
 *   - both must be real, existing directories
 *   - toCwd !== fromCwd (see above)
 *   - toCwd must ALREADY be a Session Manager project — its
 *     `session-manager-operations/` must exist. This module never conjures an
 *     operations root in an arbitrary directory, so it can't be used to
 *     scatter app state across the filesystem.
 *   - title/body length caps, so one call can't write an unbounded blob into
 *     another project's active-index.json.
 *
 * Single-writer law: the actual write is `ensureEpic`'s, which already
 * declares writer 'scheduler' against prompt-sessions/'s narrow
 * active-index.json delegation (opsOwnership.cjs). No new namespace, no new
 * writer, no new delegation.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const { sendIfAlive } = require('../sendToRenderer.cjs');
const path = require('node:path');

const config = require('../../config.cjs');
const { readBody, sendJson } = require('./localAdminHttp.cjs');
const {
  ensureEpic,
  readActiveIndex,
  MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK,
} = require('../epic/epicMint.cjs');
const { appendAuditEvent } = require('../telemetry/auditLog.cjs');
const { buildServiceStartedBy } = require('../epic/scriptStartedBy.cjs');
const { normalizeExternalRef } = require('../epic/externalRef.cjs');
const { recordExternalRef, findEpicByExternalRef, withExternalRefLock } = require('../epic/externalRefIndex.cjs');
const { OPS_ROOT_DIR, opsPath } = require('../opsOwnership.cjs');
const { readJsonOrSync } = require('../util/atomicFs.cjs');
const { resolveProjectContext } = require('../projectRootResolve.cjs');
const { isEphemeralCwd } = require('../ephemeralCwd.cjs');

/** Only these three Epic tags make sense for an inbound report — they are
 *  exactly the tags that route through /develop (tagLibrary.ts). 'build' and
 *  'project-home-builder' name dedicated local pipelines and are meaningless
 *  as a request from another project. */
const FEEDBACK_TAGS = Object.freeze(['bug', 'feature', 'discussion']);
const DEFAULT_FEEDBACK_TAG = 'discussion';

/** Default persona for the receiving session. 'sm' (the lead Actor) owns scope
 *  clarification and decomposition, which is precisely what a receiving human
 *  wants pointed at an incoming report. A receiving project with no sm persona
 *  file is covered by epicMint's first-use install (6062); the persona_missing
 *  refusal remains only when that seeder is disabled or fails. */
const DEFAULT_FEEDBACK_AGENT = 'sm';

const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 20000;
const MAX_REFERENCES = 20;
const MAX_MOTIVATION_CHARS = 400;
/** Slice cap for lists carried over into the reply fallback session. */
const MAX_LIST_ITEMS = 20;
const MAX_ASK_CHARS = 140;
const MAX_WHERE_ITEMS = 10;
const MAX_WHERE_ITEM_CHARS = 300;
const MAX_OWNER_QUOTE_CHARS = 1000;
/** Per-list item caps: a proposal stays short enough to read at a glance. */
const MAX_LIST_ITEMS_BY_FIELD = Object.freeze({ plan: 10, acceptanceCriteria: 5, outOfScope: 5 });
const MAX_LIST_ITEM_CHARS = 500;
const MAX_SERIES_KEY_CHARS = 60;
const MAX_SERIES_TITLE_CHARS = 120;
const MAX_SERIES_TOTAL = 50;
const MAX_ORIGIN_ASK_CHARS = 300;
const MAX_HUMAN_QUOTE_CHARS = 2000;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Page size for listFeedbackTargets. The scan itself is NEVER capped — every
 *  `~/.claude/projects/` folder is resolved (see the folder memo below) — so a
 *  quiet project can't fall off the list; only the returned page is bounded.
 *  The old 300-most-recent-folders scan cap silently dropped real projects
 *  (2026-11-27: /home/bilko/Projects/3PMahjong missing, 14k folders on disk). */
const TARGET_PAGE_DEFAULT = 200;
const TARGET_PAGE_MAX = 1000;
/** How many transcript folders are resolved concurrently on a cold scan. */
const TARGET_SCAN_CONCURRENCY = 32;
/** full folder path -> { mtimeMs, cwd }: the resolved main-checkout cwd (or
 *  null) for a transcript folder at that folder mtime. A folder's mtime bumps
 *  when a transcript file is added, which is the only thing that can change
 *  which file's head names its cwd, so an unchanged mtime means an unchanged
 *  answer. Makes every scan after the first a stat pass (14k folders cold
 *  ~20 s, warm well under 1 s). Bounded by the folder count on disk; entries
 *  for vanished folders are pruned per scan of their root. */
const targetFolderMemo = new Map();

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

/**
 * Where listFeedbackTargets scans for transcript folders. Injectable rather
 * than hardcoded to `os.homedir()` for a reason that bit immediately: the
 * transcripts tests seed and then delete folders under the REAL
 * `~/.claude/projects/` in their own afterEach, so a test that scanned the
 * live directory raced their teardown and failed intermittently under the
 * full suite while passing in isolation. A module whose only I/O root is
 * baked into a constant can't be tested without touching the developer's
 * actual home directory — so the root is a parameter, defaulted.
 */
function resolveProjectsDir(override) {
  return override || process.env.SM_PROJECTS_DIR || PROJECTS_DIR;
}

function singleLine(s) {
  return String(s ?? '').replace(/\r?\n/g, ' ').trim();
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** True when `cwd` is a Session Manager project — i.e. it already has an
 *  operations root. Deliberately the ONLY definition of "can receive
 *  feedback": it needs no registry, can't go stale, and refuses to create the
 *  folder it is checking for. */
function isSessionManagerProject(cwd) {
  return isDirectory(path.join(cwd, OPS_ROOT_DIR));
}

/**
 * resolveOriginAsk(fromCwd, fromEpicId) → string | null
 *
 * The sending Epic's own human goal (single line, ≤ 300 chars), read from the
 * sender project's active-index.json. Never throws: a missing Epic or an
 * unreadable file is just "no origin known".
 */
function resolveOriginAsk(fromCwd, fromEpicId) {
  if (!fromCwd || !fromEpicId) return null;
  try {
    const sessions = readActiveIndex(fromCwd).sessions;
    if (!Object.prototype.hasOwnProperty.call(sessions, fromEpicId)) return null;
    const goal = singleLine(sessions[fromEpicId] && sessions[fromEpicId].goalText);
    return goal ? goal.slice(0, MAX_ORIGIN_ASK_CHARS) : null;
  } catch {
    return null;
  }
}

/**
 * resolveReplyTo(fromCwd, fromEpicId) → { cwd, epicId, claudeSessionId } | null
 *
 * The thread back to the sending Epic, stamped on the receiving Epic as
 * source.replyTo. Null when the sender is unresolved (e.g. a scheduler job
 * with no chat session id) or its Epic carries no claudeSessionId — a reply
 * needs a live session to land in. Never throws.
 */
function resolveReplyTo(fromCwd, fromEpicId) {
  if (typeof fromCwd !== 'string' || !fromCwd || typeof fromEpicId !== 'string' || !fromEpicId) return null;
  let claudeSessionId = null;
  try {
    const epic = readActiveIndex(fromCwd).sessions[fromEpicId];
    claudeSessionId = epic && typeof epic.claudeSessionId === 'string' ? epic.claudeSessionId : null;
  } catch {
    claudeSessionId = null;
  }
  if (!claudeSessionId) return null;
  return { cwd: fromCwd, epicId: fromEpicId, claudeSessionId };
}

/** How the asking side wants a reply delivered: 'prompt' (default) wakes the
 *  asking chat; 'event' records it as data for a caller that keeps its own
 *  records (an outside app with no chat). */
const REPLY_MODES = Object.freeze(['prompt', 'event']);
const DEFAULT_REPLY_MODE = 'prompt';

/** The replyTo to stamp for a given mode. 'prompt' is exactly the resolved
 *  thread (or null). 'event' always stamps one — cwd-only when the sender has
 *  no resolvable Epic/Claude session — carrying mode: 'event'. */
function replyToForMode(resolved, fromCwd, replyMode) {
  if (replyMode !== 'event') return resolved;
  return resolved
    ? { ...resolved, mode: 'event' }
    : { cwd: fromCwd, epicId: null, claudeSessionId: null, mode: 'event' };
}

function replyNote(replyTo) {
  if (replyTo && replyTo.mode === 'event') {
    return 'The receiving session can answer with feedback_reply; the answer will arrive as an event in the '
      + 'audit log, not as a chat prompt.';
  }
  return replyTo
    ? `The receiving session can answer into this session (${replyTo.epicId}) with feedback_reply.`
    : 'No reply path exists because the sending session could not be identified, so the receiving session '
      + 'cannot answer back. If you need an answer, ask the human to follow up.';
}

function seriesLine(series) {
  return series ? `Part ${series.index} of ${series.total} — ${singleLine(series.title)}` : '';
}

/**
 * composeFeedbackIntake({ fromCwd, fromEpicId, title, body, referencePaths })
 *   → { goalText, openingPrompt, sections }
 *
 * Pure. Mirrors the renderer's `composeEpicIntake` (lib/epicIntake.ts) —
 * same `EpicIntakeSection` shape: kind = AIM slot (actor | input | mission)
 * plus `part`. It cannot import that module (TS, renderer-side), so it emits
 * only the parts whose text it OWNS, in AIM order:
 *
 *   actor   / persona   — the persona line, same sentence template
 *   input   / grounding — "an external report from Project-A", this module's fact
 *   input   / reference — attached paths (before the report)
 *   mission / goal      — the report itself
 *
 * There is NO job-type part, on purpose. Its text is the tag's
 * `initialPromptTemplate`, which lives in renderer-only agentTagDefs.ts;
 * re-typing it here would be a second, drifting copy of a tag's meaning, and
 * the auto-start path recomposes the full prompt through composeEpicIntake.
 * The Epic still carries its `tag` field.
 *
 * Complexity: O(n) in the number of references.
 */
function composeFeedbackIntake({
  fromCwd,
  fromEpicId = null,
  title,
  body,
  agentName = DEFAULT_FEEDBACK_AGENT,
  agentDescription = null,
  referencePaths = [],
  originAsk = null,
  ask = '',
  where = [],
  ownerQuote = '',
  motivation = '',
  plan = [],
  acceptanceCriteria = [],
  outOfScope = [],
  series = null,
  replyTo = null,
} = {}) {
  const trimmedTitle = singleLine(title);
  const trimmedBody = String(body ?? '').trim();
  const sections = [];

  if (agentName && agentDescription) {
    sections.push({
      kind: 'actor',
      part: 'persona',
      label: 'Actor',
      text: `You are acting as the "${singleLine(agentName)}" agent: ${singleLine(agentDescription)}`,
      source: agentName,
    });
  }

  const fromPath = singleLine(fromCwd);
  const fromName = path.basename(fromPath) || fromPath;
  const origin = fromEpicId
    ? `${fromName} (${fromPath}, session ${singleLine(fromEpicId)})`
    : `${fromName} (${fromPath})`;
  const askClause = originAsk ? ` It was raised while working on: ${singleLine(originAsk)}.` : '';
  sections.push({
    kind: 'input',
    part: 'grounding',
    label: 'Grounding',
    text:
      `This session is INBOUND FEEDBACK from another project: ${origin}.${askClause} `
      + 'Nobody in this project wrote the report below — an agent working in that project did, and it '
      + 'may be wrong about this codebase. Verify the claim against the code here before acting on it, '
      + 'and if it does not hold, say so and close the session rather than building against it.'
      + (replyTo && replyTo.mode === 'event'
        ? ' When the work is done, blocked, or needs an answer, call feedback_reply from this session '
          + '(not from a PRD, and never a new feedback_open_session); the answer is recorded as an event for '
          + `the asking project ${path.basename(singleLine(replyTo.cwd)) || singleLine(replyTo.cwd)}, not sent as a chat prompt.`
        : replyTo
        ? ' When the work is done, blocked, or needs an answer, call feedback_reply from this session '
          + '(not from a PRD, and never a new feedback_open_session); the answer lands in the asking session '
          + `${singleLine(replyTo.epicId)} in ${path.basename(singleLine(replyTo.cwd)) || singleLine(replyTo.cwd)}.`
        : ''),
    source: fromCwd,
  });

  const trimmedMotivation = String(motivation ?? '').trim();
  const blocks = [];
  const trimmedAsk = singleLine(ask);
  if (trimmedAsk) blocks.push(`## Ask\n${trimmedAsk}`);
  if (where && where.length) blocks.push(`## Where\n${where.map((x) => `- ${singleLine(x)}`).join('\n')}`);
  const trimmedQuote = String(ownerQuote ?? '').trim();
  if (trimmedQuote) blocks.push(`## Owner's words\n${trimmedQuote}`);
  if (series) blocks.push(seriesLine(series));
  if (trimmedMotivation) blocks.push(`## Why\n${trimmedMotivation}`);
  if (plan.length) blocks.push(`## Proposed plan\n${plan.map((x, i) => `${i + 1}. ${singleLine(x)}`).join('\n')}`);
  if (acceptanceCriteria.length) {
    blocks.push(`## Acceptance criteria\n${acceptanceCriteria.map((x) => `- [ ] ${singleLine(x)}`).join('\n')}`);
  }
  if (outOfScope.length) blocks.push(`## Out of scope\n${outOfScope.map((x) => `- ${singleLine(x)}`).join('\n')}`);
  blocks.push(`## Details\n${trimmedBody}`);
  const structured = blocks.join('\n\n');

  for (const p of referencePaths) {
    sections.push({ kind: 'input', part: 'reference', label: 'Reference', text: `Reference: ${singleLine(p)}`, source: p });
  }

  const goalBody = trimmedTitle ? `Goal: ${trimmedTitle}\n\n${structured}` : structured;
  sections.push({ kind: 'mission', part: 'goal', label: 'Goal', text: goalBody });

  // Part names are string literals: keep in step with AimPart in src/renderer/lib/epicIntake.ts.
  // Same join rule as epicIntake.ts's joinSections: '\n\n' everywhere except
  // between two consecutive reference lines, which stay one visual block.
  const openingPrompt = sections.reduce((out, s, i) => {
    if (i === 0) return s.text;
    const sep = s.part === 'reference' && sections[i - 1].part === 'reference' ? '\n' : '\n\n';
    return out + sep + s.text;
  }, '');

  const bodyText = trimmedTitle ? `${trimmedTitle}\n\n${structured}` : structured;
  const refLines = referencePaths.map((p) => `Reference: ${singleLine(p)}`);
  const goalText = refLines.length ? `${bodyText}\n\n${refLines.join('\n')}` : bodyText;

  return { goalText, openingPrompt, sections };
}

/**
 * validateFeedbackInput(input) → { ok: true, value } | { ok: false, status, error }
 *
 * Pure apart from filesystem existence checks. Split out from
 * openFeedbackSession so every refusal is unit-testable without minting
 * anything.
 */
function validateFeedbackInput(input = {}) {
  const bad = (status, error) => ({ ok: false, status, error });

  const title = singleLine(input.title);
  if (!title) return bad(400, 'title is required');
  if (title.length > MAX_TITLE_CHARS) {
    return bad(400, `title is ${title.length} chars; cap is ${MAX_TITLE_CHARS}`);
  }

  const body = String(input.body ?? '').trim();
  if (!body) return bad(400, 'body is required — the feedback report itself');
  if (body.length > MAX_BODY_CHARS) {
    return bad(400, `body is ${body.length} chars; cap is ${MAX_BODY_CHARS}. Summarize, and attach detail as a reference path.`);
  }

  const tag = input.tag ?? DEFAULT_FEEDBACK_TAG;
  if (!FEEDBACK_TAGS.includes(tag)) {
    return bad(400, `tag must be one of ${FEEDBACK_TAGS.join(' | ')} (got ${JSON.stringify(tag)})`);
  }

  if (input.ask !== undefined && input.ask !== null && typeof input.ask !== 'string') {
    return bad(400, 'ask must be a string — one sentence (<=140 chars) saying exactly what you want the receiving project to change');
  }
  const ask = typeof input.ask === 'string' ? input.ask.trim() : '';
  if (!ask) {
    return bad(400, `ask is required — one sentence (<=${MAX_ASK_CHARS} chars) saying exactly what you want the receiving project to change`);
  }
  if (/[\r\n]/.test(ask)) {
    return bad(400, `ask must be one line with no newline — one sentence (<=${MAX_ASK_CHARS} chars) saying exactly what you want changed`);
  }
  if (ask.length > MAX_ASK_CHARS) {
    return bad(400, `ask is ${ask.length} chars; cap is ${MAX_ASK_CHARS} — one sentence saying exactly what you want the receiving project to change`);
  }

  const wherePurpose = 'the paths or areas in the RECEIVING repo the change touches';
  if (!Array.isArray(input.where)) {
    return bad(400, `where is required — an array of 1-${MAX_WHERE_ITEMS} strings naming ${wherePurpose}`);
  }
  if (input.where.length === 0) {
    return bad(400, `where must have at least one item (cap is ${MAX_WHERE_ITEMS}) — ${wherePurpose}`);
  }
  if (input.where.length > MAX_WHERE_ITEMS) {
    return bad(400, `where has ${input.where.length} items; cap is ${MAX_WHERE_ITEMS} (${wherePurpose})`);
  }
  const where = [];
  for (const item of input.where) {
    const t = typeof item === 'string' ? item.trim() : '';
    if (!t) return bad(400, `where items must be non-blank strings (${wherePurpose})`);
    if (t.length > MAX_WHERE_ITEM_CHARS) {
      return bad(400, `a where item is ${t.length} chars; cap is ${MAX_WHERE_ITEM_CHARS} (${wherePurpose})`);
    }
    where.push(t);
  }

  let ownerQuote = '';
  if (input.ownerQuote !== undefined && input.ownerQuote !== null) {
    if (typeof input.ownerQuote !== 'string') {
      return bad(400, 'ownerQuote must be a string — the sending owner\'s verbatim words');
    }
    ownerQuote = input.ownerQuote.trim();
    if (ownerQuote.length > MAX_OWNER_QUOTE_CHARS) {
      return bad(400, `ownerQuote is ${ownerQuote.length} chars; cap is ${MAX_OWNER_QUOTE_CHARS} (the sending owner's verbatim words)`);
    }
  }

  const motivation = typeof input.motivation === 'string' ? input.motivation.trim() : '';
  if (!motivation) {
    return bad(400, 'motivation is required — WHY this is needed, in the sending human\'s terms, so the receiving human can judge it');
  }
  if (motivation.length > MAX_MOTIVATION_CHARS) {
    return bad(400, `motivation is ${motivation.length} chars; cap is ${MAX_MOTIVATION_CHARS}`);
  }

  const listPurpose = {
    plan: 'the ordered steps you propose the receiving project take',
    acceptanceCriteria: 'the checkable conditions that mean this is done',
    outOfScope: 'what this proposal deliberately does not cover',
  };
  const lists = {};
  for (const field of ['plan', 'acceptanceCriteria', 'outOfScope']) {
    const raw = input[field];
    if (raw === undefined || raw === null) { lists[field] = []; continue; }
    if (!Array.isArray(raw)) return bad(400, `${field} must be an array of strings (${listPurpose[field]})`);
    const cap = MAX_LIST_ITEMS_BY_FIELD[field];
    if (raw.length > cap) {
      return bad(400, `${field} has ${raw.length} items; cap is ${cap} (${listPurpose[field]})`);
    }
    const items = [];
    for (const item of raw) {
      const t = typeof item === 'string' ? item.trim() : '';
      if (!t) return bad(400, `${field} items must be non-blank strings (${listPurpose[field]})`);
      if (t.length > MAX_LIST_ITEM_CHARS) {
        return bad(400, `a ${field} item is ${t.length} chars; cap is ${MAX_LIST_ITEM_CHARS}`);
      }
      items.push(t);
    }
    lists[field] = items;
  }
  if (lists.acceptanceCriteria.length === 0) {
    return bad(400, `acceptanceCriteria is required: give 1 to ${MAX_LIST_ITEMS_BY_FIELD.acceptanceCriteria} items — ${listPurpose.acceptanceCriteria}`);
  }
  if (tag === 'feature' && lists.plan.length === 0) {
    return bad(400, `plan is required with at least one item when tag is 'feature' — ${listPurpose.plan}`);
  }

  let series = null;
  if (input.series !== undefined && input.series !== null) {
    const sr = input.series;
    const sbad = (why) => bad(400, `series ${why} (series groups one request split across several proposals: { key, title, index, total })`);
    if (typeof sr !== 'object' || Array.isArray(sr)) return sbad('must be an object');
    const key = typeof sr.key === 'string' ? sr.key : '';
    if (!key || key.length > MAX_SERIES_KEY_CHARS || !KEBAB_RE.test(key)) {
      return sbad(`key must be kebab-case, ≤ ${MAX_SERIES_KEY_CHARS} chars`);
    }
    const stitle = typeof sr.title === 'string' ? sr.title.trim() : '';
    if (!stitle || stitle.length > MAX_SERIES_TITLE_CHARS) {
      return sbad(`title must be non-blank, ≤ ${MAX_SERIES_TITLE_CHARS} chars`);
    }
    if (!Number.isInteger(sr.index) || sr.index < 1) return sbad('index must be an integer ≥ 1');
    if (!Number.isInteger(sr.total) || sr.total < 2 || sr.total > MAX_SERIES_TOTAL) {
      return sbad(`total must be an integer 2..${MAX_SERIES_TOTAL}`);
    }
    if (sr.index > sr.total) return sbad('index must be ≤ total');
    series = { key, title: stitle, index: sr.index, total: sr.total };
  }

  if (input.autoStart !== undefined && input.autoStart !== null && typeof input.autoStart !== 'boolean') {
    return bad(400, 'autoStart must be a boolean');
  }
  let humanRequestQuote = '';
  if (input.humanRequestQuote !== undefined && input.humanRequestQuote !== null) {
    if (typeof input.humanRequestQuote !== 'string') return bad(400, 'humanRequestQuote must be a string');
    humanRequestQuote = input.humanRequestQuote.trim();
    if (humanRequestQuote.length > MAX_HUMAN_QUOTE_CHARS) {
      return bad(400, `humanRequestQuote is ${humanRequestQuote.length} chars; cap is ${MAX_HUMAN_QUOTE_CHARS}`);
    }
  }

  const referencePaths = Array.isArray(input.referencePaths) ? input.referencePaths : [];
  if (referencePaths.length > MAX_REFERENCES) {
    return bad(400, `too many referencePaths (${referencePaths.length}); cap is ${MAX_REFERENCES}`);
  }

  if (!input.toCwd || typeof input.toCwd !== 'string') return bad(400, 'toCwd is required');
  if (!input.fromCwd || typeof input.fromCwd !== 'string') return bad(400, 'fromCwd is required');

  let toCwd;
  let fromCwd;
  try {
    toCwd = config.validatePath(path.resolve(input.toCwd));
  } catch (e) {
    return bad(400, `toCwd rejected: ${e.message}`);
  }
  // Normalize fromCwd (worktree -> main tree, ops-internal path -> project
  // root) BEFORE validatePath/the same-project check below — an agent
  // sending feedback from inside its own Epic's worktree pwd must be
  // compared/chained against its REAL project, not the ephemeral checkout.
  // See projectRootResolve.cjs's header.
  const normalizedFromCwd = resolveProjectContext({ cwd: input.fromCwd }).cwd || input.fromCwd;
  try {
    fromCwd = config.validatePath(path.resolve(normalizedFromCwd));
  } catch (e) {
    return bad(400, `fromCwd rejected: ${e.message}`);
  }

  if (!isDirectory(toCwd)) return bad(400, `toCwd is not an existing directory: ${toCwd}`);
  if (!isDirectory(fromCwd)) return bad(400, `fromCwd is not an existing directory: ${fromCwd}`);

  if (toCwd === fromCwd) {
    return bad(
      400,
      'toCwd and fromCwd are the same project — this tool is only for handing a finding to a DIFFERENT '
      + 'project. Work you want done in the project you are already in goes through /develop inside the '
      + 'Epic you are already in, which is what replaced the retired feedback folder.',
    );
  }

  if (!isSessionManagerProject(toCwd)) {
    return bad(
      400,
      `${toCwd} is not a Session Manager project — it has no ${OPS_ROOT_DIR}/ directory, so it has no `
      + 'Sessions queue to deliver a proposal into. Open it as a project in Session Manager once (which '
      + 'creates that directory), then send the feedback again.',
    );
  }

  const ref = normalizeExternalRef(input.externalRef);
  if (!ref.ok) return bad(400, ref.error);

  let replyMode = DEFAULT_REPLY_MODE;
  if (input.replyMode !== undefined && input.replyMode !== null) {
    if (!REPLY_MODES.includes(input.replyMode)) {
      return bad(400, `replyMode must be one of ${REPLY_MODES.join(' | ')} (got ${JSON.stringify(input.replyMode)})`);
    }
    replyMode = input.replyMode;
  }

  return {
    ok: true,
    value: {
      toCwd,
      fromCwd,
      externalRef: ref.value,
      replyMode,
      title,
      body,
      tag,
      ask,
      where,
      ownerQuote,
      motivation,
      plan: lists.plan,
      acceptanceCriteria: lists.acceptanceCriteria,
      outOfScope: lists.outOfScope,
      series,
      autoStart: input.autoStart === true,
      humanRequestQuote,
      referencePaths: referencePaths.map((p) => String(p)),
      fromEpicId: input.fromEpicId ? String(input.fromEpicId) : null,
      agentType: input.agentType ? String(input.agentType) : DEFAULT_FEEDBACK_AGENT,
      agentDescription: input.agentDescription ? String(input.agentDescription) : null,
    },
  };
}

/** Tell every renderer window to approve-and-start a granted auto-start Epic.
 *  Electron is required lazily so unit tests never need it. */
function defaultNotifyRenderer(payload) {
  try {
    const { BrowserWindow } = require('electron');
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        sendIfAlive(win, 'promptSessions:inbound-auto-approve', payload);
      } catch { /* window going away */ }
    }
  } catch { /* not running under Electron */ }
}

/**
 * quoteNamesTarget(quote, toCwd) → boolean. The quote itself (not the wider
 * prompt) must name the receiving project: folder name on non-alphanumeric
 * boundaries ('-'/'_' read as spaces, case-insensitive), or the full path.
 */
function quoteNamesTarget(quote, toCwd) {
  const norm = (x) => String(x || '').toLowerCase().replace(/[-_]/g, ' ');
  const q = norm(quote);
  const base = norm(path.basename(String(toCwd || '')));
  if (base.trim()) {
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`).test(q)) return true;
  }
  const full = norm(toCwd);
  return full.trim() !== '' && q.includes(full);
}

/**
 * verifyAutoStart(v, originClaudeSessionId) → { granted: true, quote } | { granted: false, reason }
 *
 * Every check is fail-closed. The session identity is ONLY the caller-supplied
 * originClaudeSessionId (MCP env), never a field an agent can pick freely.
 */
function verifyAutoStart(v, originClaudeSessionId) {
  if (!v.autoStart) return { granted: false, reason: 'autoStart was not requested' };
  if (!v.humanRequestQuote) return { granted: false, reason: 'no humanRequestQuote was given' };
  if (!originClaudeSessionId) {
    return { granted: false, reason: 'no originClaudeSessionId — only interactive chat sessions can auto-start' };
  }
  const { findHumanPromptContaining } = require('./humanPromptLedger.cjs');
  const found = findHumanPromptContaining(originClaudeSessionId, v.humanRequestQuote);
  if (!found) {
    return { granted: false, reason: 'humanRequestQuote was not found in a prompt the human typed in this chat session' };
  }
  if (!quoteNamesTarget(v.humanRequestQuote, v.toCwd)) {
    return { granted: false, reason: `the human's quote does not name the receiving project (${path.basename(v.toCwd)})` };
  }
  return { granted: true, quote: v.humanRequestQuote };
}

const MAX_MACRO_AUTO_STARTS = 5;
/** Request-object key the in-process invoke() sets for a paired service call. */
const TRUSTED_SERVICE = Symbol.for('sm.trustedService');
const AUTO_START_TAGS = Object.freeze(['bug', 'feature']);

/**
 * verifyServiceAutoStart(v, service) → { granted: true, ground:'service', serviceId, serviceName }
 *   | { granted: false, reason }
 * `service` is the paired-service record RE-READ from the store at decision time
 * (null when revoked). Its identity never comes from the request body.
 */
function verifyServiceAutoStart(v, service) {
  if (!service) return { granted: false, reason: 'the paired service is no longer paired' };
  const { startWorkAllows } = require('./servicePairings.cjs');
  if (!v.autoStart) return { granted: false, reason: 'autoStart was not requested' };
  if (!service.startWork || !service.startWork.targets || service.startWork.targets.length === 0) {
    return { granted: false, reason: `the ${service.name} service has no start-work grant` };
  }
  if (!startWorkAllows(service, v.toCwd)) {
    return { granted: false, reason: `the ${service.name} service's start-work grant does not cover ${path.basename(v.toCwd)}` };
  }
  if (!AUTO_START_TAGS.includes(v.tag)) {
    return { granted: false, reason: `service auto-start covers bug and feature work only (tag was ${v.tag})` };
  }
  return { granted: true, ground: 'service', serviceId: service.serviceId, serviceName: service.name };
}

// Grants per sender Epic id. In memory, so a restart resets it — accepted
// because each press of a macro is a human act.
const macroGrantCounts = new Map();

/**
 * verifyMacroAutoStart(v, originClaudeSessionId, deps) →
 *   null (sender Epic has no macro: fall through to verifyAutoStart)
 *   | { granted: true, ground:'macro', macroId, macroLabel, senderEpicId }
 *   | { granted: false, reason }
 *
 * Does NOT reserve the count; the caller does that via reserveMacroGrant so a
 * failed mint can release it.
 */
async function verifyMacroAutoStart(v, originClaudeSessionId, deps = {}) {
  if (!originClaudeSessionId) return null;
  let senderEpicId = null;
  let source = null;
  try {
    const { resolveSourcePromptIdFromClaudeSession } = require('../prd/prdCreate.cjs');
    senderEpicId = resolveSourcePromptIdFromClaudeSession(v.fromCwd, originClaudeSessionId) || null;
    if (senderEpicId) {
      const epic = readActiveIndex(v.fromCwd).sessions[senderEpicId];
      source = (epic && epic.source) || null;
    }
  } catch { return null; }
  if (!senderEpicId || !source || source.producer !== 'new-epic-ui' || !source.macroId) return null;

  let macro = null;
  try {
    const listMacros = deps.listMacros || require('../persona-macro/macroLibrary.cjs').listMacros;
    macro = ((await listMacros()) || []).find((m) => m && m.id === source.macroId) || null;
  } catch { /* unreadable library → denied below */ }
  if (!macro) return { granted: false, reason: `macro ${source.macroId} no longer exists` };
  const { macroAllowsAutoStart } = require('../persona-macro/macroLibrary.cjs');
  if (!macroAllowsAutoStart(macro, v.toCwd)) {
    return { granted: false, reason: `macro ${macro.id} does not allow auto-start in ${path.basename(v.toCwd)}` };
  }
  if (!AUTO_START_TAGS.includes(v.tag)) {
    return { granted: false, reason: `macro auto-start covers bug and feature work only (tag was ${v.tag})` };
  }
  if ((macroGrantCounts.get(senderEpicId) || 0) >= MAX_MACRO_AUTO_STARTS) {
    return { granted: false, reason: `macro auto-start limit of ${MAX_MACRO_AUTO_STARTS} reached for this session` };
  }
  return {
    granted: true,
    ground: 'macro',
    macroId: macro.id,
    macroLabel: macro.label || macro.id,
    senderEpicId,
  };
}

/**
 * openFeedbackSession(input, deps?) → { ok, status?, error?, epicId, toCwd, ... }
 *
 * Mints the `proposed` Epic in the RECEIVING project and, when the sending
 * Epic is known and still active, chains a receipt onto its event chain so the
 * sender's own transcript records where the finding went. The receipt is
 * best-effort: a failure there never invalidates a delivered proposal, it just
 * reports `receiptOnOriginEpic: false`.
 *
 * `deps` exists so tests can inject the side-effecting collaborators
 * (ensureEpic, appendResponseEventIfKnown, notifyRenderer) without an Electron/main-process boot.
 */
async function openFeedbackSession(input, deps = {}) {
  const mint = deps.ensureEpic || ensureEpic;
  const appendReceipt =
    deps.appendResponseEventIfKnown
    // Required lazily: promptSessionEvents.cjs pulls in config.cjs's watcher
    // machinery, and this module is also required from unit tests that never
    // boot the main process.
    || ((...args) => require('../../promptSessionEvents.cjs').appendResponseEventIfKnown(...args));

  const notify = deps.notifyRenderer || defaultNotifyRenderer;

  const checked = validateFeedbackInput(input);
  if (!checked.ok) return checked;
  const v = checked.value;
  const collaborators = { mint, appendReceipt, notify, audit: deps.appendAudit || appendAuditEvent };

  if (!v.externalRef) return mintFeedbackSession(v, input, deps, collaborators);

  // Lookup + mint under one per-(toCwd, ref) lock, so concurrent repeats of
  // one handoff produce one Epic. A repeat mints nothing, spends no macro
  // auto-start grant, and writes no receipt or audit row.
  const externalRef = v.externalRef;
  return withExternalRefLock({ cwd: v.toCwd, externalRef }, async () => {
    const found = await findEpicByExternalRef({ cwd: v.toCwd, externalRef });
    if (found) {
      if (found.producer !== FEEDBACK_PRODUCER || found.fromCwd !== v.fromCwd) {
        return {
          ok: false,
          status: 409,
          error: `externalRef ${JSON.stringify(externalRef)} already names Epic ${found.epicId} in ${v.toCwd}, `
            + 'opened by a different sender. Use a different externalRef.',
        };
      }
      return {
        ok: true,
        epicId: found.epicId,
        status: 'existing',
        existing: true,
        externalRef,
        toCwd: v.toCwd,
        fromCwd: v.fromCwd,
        note: `This externalRef was already handed off: Epic ${found.epicId} in the receiving project`
          + `${found.open ? ' is still open' : ' is no longer open (completed)'}. No new session was opened.`,
      };
    }
    const result = await mintFeedbackSession(v, input, deps, collaborators);
    if (result.ok) {
      const recorded = await recordExternalRefWithRetry(
        deps.recordExternalRef || recordExternalRef,
        { cwd: v.toCwd, externalRef, epicId: result.epicId, producer: FEEDBACK_PRODUCER, fromCwd: v.fromCwd },
        '[crossProjectFeedback]',
      );
      // The Epic exists either way; say plainly that a repeat may not find it.
      if (!recorded) return { ...result, externalRefRecorded: false };
    }
    return result;
  });
}

/**
 * recordExternalRefWithRetry(record, args, logTag) → Promise<boolean>
 *
 * Runs after a successful mint, so a failure must never fail the call: try
 * once, retry once, then warn and report false so the caller can add
 * `externalRefRecorded: false` to its success answer.
 */
async function recordExternalRefWithRetry(record, args, logTag) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await record(args);
      return true;
    } catch (e) {
      lastErr = e;
    }
  }
  console.warn(`${logTag} recordExternalRef failed twice for ${JSON.stringify(args.externalRef)} → ${args.epicId}:`,
    lastErr?.message ?? lastErr);
  return false;
}

const FEEDBACK_PRODUCER = 'cross-project-feedback';

/** The validated half of openFeedbackSession: auto-start accounting, mint,
 *  audit, notify, receipt. */
// In-process locks keyed (toCwd, fromCwd): owner check + review + mint run as
// one unit, so two concurrent identical sends mint one Epic.
const ownerCheckLocks = new Map();
async function withOwnerCheckLock(key, fn) {
  const prev = ownerCheckLocks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const chained = prev.then(() => mine);
  ownerCheckLocks.set(key, chained);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (ownerCheckLocks.get(key) === chained) ownerCheckLocks.delete(key);
  }
}

/**
 * defaultReviewer(env) → the reviewer openFeedbackSession uses when
 * deps.reviewOwnership is not set. Under vitest a no-spawn stub.
 */
function defaultReviewer(env) {
  if (env && env.VITEST) return async () => ({ verdict: 'send', reason: '', skipped: 'test' });
  return require('./ownerReview.cjs').reviewOwnership;
}

/** The sending agent's next step for a refusal verdict. */
function ownerCheckNextStep(r) {
  switch (r.verdict) {
    case 'reroute': {
      const target = r.suggestedCwd || r.suggestedProject;
      return target ? `re-send with toCwd=${target}` : 'find the owning project with feedback_list_projects';
    }
    case 'fix-at-home': return 'run /develop in your own session';
    case 'duplicate': return `proposal ${r.existingEpicId} already waits in the target; do not re-send; tell the human`;
    case 'too-vague': return 'say what to change and list where in their repo, then re-send';
    default: return 'fix the proposal and re-send';
  }
}

async function mintFeedbackSession(v, input, deps, collaborators) {
  return withOwnerCheckLock(JSON.stringify([v.toCwd, v.fromCwd]), () => mintFeedbackSessionLocked(v, input, deps, collaborators));
}

async function mintFeedbackSessionLocked(v, input, deps, { mint, appendReceipt, notify, audit }) {
  const originClaudeSessionId =
    typeof input.originClaudeSessionId === 'string' && input.originClaudeSessionId
      ? input.originClaudeSessionId
      : null;
  // A call from a paired service (identity set only by the in-process invoke
  // channel, never the body) is judged on the service ground alone: a service
  // has no chat to quote and no macro.
  const trustedServiceId = typeof deps.trustedServiceId === 'string' && deps.trustedServiceId ? deps.trustedServiceId : null;
  let serviceAuto = null;
  let macroAuto = null;
  let auto;
  if (trustedServiceId) {
    let service = null;
    try { service = deps.findService ? deps.findService(trustedServiceId) : null; } catch { service = null; }
    serviceAuto = verifyServiceAutoStart(v, service);
    auto = serviceAuto;
  } else {
    macroAuto = await verifyMacroAutoStart(v, originClaudeSessionId, deps);
    auto = macroAuto && macroAuto.granted ? macroAuto : verifyAutoStart(v, originClaudeSessionId);
    // A macro denial is the more specific reason when verifyAutoStart (no
    // autoStart flag) would only say "not requested".
    if (!auto.granted && macroAuto && !macroAuto.granted) auto = macroAuto;
  }
  // Owner check: deterministic first, then the reviewer — before any macro
  // grant is reserved, so a refusal spends nothing.
  const check = deps.checkOwnership || require('./ownerCheck.cjs').checkOwnership;
  const review = deps.reviewOwnership || defaultReviewer(process.env);
  const ownerInput = { toCwd: v.toCwd, fromCwd: v.fromCwd, where: v.where, title: v.title, ask: v.ask };
  let ownerCheck;
  let refusal = null;
  const det = await check(ownerInput, deps.ownerCheckDeps || {});
  if (det && det.ok === false) {
    refusal = det;
  } else {
    let rv;
    try {
      rv = await review({ ...ownerInput, body: v.body, motivation: v.motivation, acceptanceCriteria: v.acceptanceCriteria, facts: det && det.facts },
        { timeoutMs: trustedServiceId ? 20_000 : 90_000 });
    } catch { rv = null; }
    if (!rv) rv = { verdict: 'send', reason: '', skipped: 'error' };
    if (rv.verdict === 'send') {
      ownerCheck = { verdict: 'send', reason: String(rv.reason || ''), ...(rv.skipped ? { skipped: rv.skipped } : {}) };
    } else if (auto.granted) {
      // A verified human request outranks the reviewer; keep its verdict as a warning.
      ownerCheck = { verdict: 'send', reason: String(rv.reason || ''), warning: { verdict: rv.verdict, reason: String(rv.reason || '') } };
    } else {
      refusal = rv;
    }
  }
  if (refusal) {
    const error = `Owner check: ${refusal.verdict}. Reason: ${refusal.reason || 'none given'} Next step: ${ownerCheckNextStep(refusal)}.`;
    audit('cross_project_feedback_refused', {
      cwd: v.toCwd, fromCwd: v.fromCwd, title: v.title, verdict: refusal.verdict, reason: refusal.reason || '',
    });
    return { ok: false, status: 409, error };
  }

  const isMacro = auto.granted && auto.ground === 'macro';
  // Reserve at grant time (re-checked after the verify's await so concurrent
  // sends cannot overshoot the cap); released below if the mint throws.
  if (isMacro) {
    const used = macroGrantCounts.get(auto.senderEpicId) || 0;
    if (used >= MAX_MACRO_AUTO_STARTS) {
      auto = { granted: false, reason: `macro auto-start limit of ${MAX_MACRO_AUTO_STARTS} reached for this session` };
    } else {
      macroGrantCounts.set(auto.senderEpicId, used + 1);
    }
  }
  const macroGranted = auto.granted && auto.ground === 'macro';
  const serviceGranted = auto.granted && auto.ground === 'service';
  const verifiedAt = new Date().toISOString();

  // The MCP client can't know its own Epic id — it only inherits the claude
  // session id chatRunner.cjs stamps on the `claude -p` child. Resolve it
  // through prdCreate.cjs's existing resolver rather than a second copy of
  // the same lookup (required lazily: prdCreate pulls in ipcSchemas/config).
  if (!v.fromEpicId && input.originClaudeSessionId) {
    try {
      const { resolveSourcePromptIdFromClaudeSession } = require('../prd/prdCreate.cjs');
      v.fromEpicId = resolveSourcePromptIdFromClaudeSession(v.fromCwd, String(input.originClaudeSessionId)) || null;
    } catch { /* unresolvable — the proposal still delivers, just without a receipt */ }
  }

  const originAsk = resolveOriginAsk(v.fromCwd, v.fromEpicId);
  const replyTo = replyToForMode(resolveReplyTo(v.fromCwd, v.fromEpicId), v.fromCwd, v.replyMode);

  const { goalText, openingPrompt, sections } = composeFeedbackIntake({
    fromCwd: v.fromCwd,
    fromEpicId: v.fromEpicId,
    title: v.title,
    body: v.body,
    agentName: v.agentType,
    agentDescription: v.agentDescription,
    referencePaths: v.referencePaths,
    originAsk,
    ask: v.ask,
    where: v.where,
    ownerQuote: v.ownerQuote,
    motivation: v.motivation,
    plan: v.plan,
    acceptanceCriteria: v.acceptanceCriteria,
    outOfScope: v.outOfScope,
    series: v.series,
    replyTo,
  });

  // The Epic's stored identity is the one-line title, not the whole report —
  // that's what the receiving queue row shows. The report travels in
  // openingPrompt, which is what Approve & start sends.
  let minted;
  try {
    minted = await mint(v.toCwd, {
      goalText: v.title,
      tag: v.tag,
      agentType: v.agentType,
      status: 'proposed',
      openingPrompt,
      sections,
      source: {
        producer: FEEDBACK_PRODUCER,
        fromCwd: v.fromCwd,
        ...(v.externalRef ? { externalRef: v.externalRef } : {}),
        ...(v.fromEpicId ? { fromEpicId: v.fromEpicId } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(auto.granted
          ? {
              autoApprove: serviceGranted
                ? {
                    requestedBy: 'service',
                    serviceId: auto.serviceId,
                    serviceName: auto.serviceName,
                    verifiedAt,
                    fromClaudeSessionId: null,
                  }
                : macroGranted
                ? {
                    requestedBy: 'macro',
                    macroId: auto.macroId,
                    macroLabel: auto.macroLabel,
                    verifiedAt,
                    fromClaudeSessionId: originClaudeSessionId,
                  }
                : {
                    requestedBy: 'human',
                    quote: auto.quote,
                    verifiedAt,
                    fromClaudeSessionId: originClaudeSessionId,
                  },
            }
          : {}),
        ...(serviceGranted ? { startedBy: buildServiceStartedBy({ serviceId: auto.serviceId, name: auto.serviceName }) } : {}),
        proposal: {
          ask: v.ask,
          where: v.where,
          ownerQuote: v.ownerQuote,
          motivation: v.motivation,
          originAsk,
          plan: v.plan,
          acceptanceCriteria: v.acceptanceCriteria,
          outOfScope: v.outOfScope,
          series: v.series,
          ownerCheck,
        },
      },
      mintAuthority: MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK,
    });
  } catch (e) {
    if (macroGranted) {
      const n = (macroGrantCounts.get(auto.senderEpicId) || 1) - 1;
      if (n > 0) macroGrantCounts.set(auto.senderEpicId, n); else macroGrantCounts.delete(auto.senderEpicId);
    }
    return { ok: false, status: 500, error: `could not open the feedback session: ${e.message}` };
  }

  audit('epic_cross_project_feedback', {
    cwd: v.toCwd,
    epicId: minted.epicId,
    fromCwd: v.fromCwd,
    fromEpicId: v.fromEpicId,
    tag: v.tag,
    title: v.title,
    series: v.series,
    autoStartGranted: auto.granted,
    autoStartReason: auto.granted
      ? (serviceGranted ? `service grant ${auto.serviceId}` : macroGranted ? `macro grant ${auto.macroId}` : 'verified human request')
      : auto.reason,
    ...(serviceGranted ? { serviceId: auto.serviceId, serviceName: auto.serviceName } : {}),
  });

  if (auto.granted) {
    try {
      notify({ cwd: v.toCwd, epicId: minted.epicId });
    } catch { /* the Epic is delivered either way; a human can still approve it */ }
  }

  let receiptOnOriginEpic = false;
  if (v.fromEpicId) {
    try {
      receiptOnOriginEpic = await appendReceipt(
        v.fromCwd,
        v.fromEpicId,
        `Feedback delivered to ${v.toCwd} as a proposed session (${minted.epicId}): "${v.title}"`
        + (v.series ? ` [${seriesLine(v.series)}]` : '')
        + '. '
        + (auto.granted
          ? (serviceGranted
            ? `It was auto-approved by the ${auto.serviceName} service grant and is starting in that project.`
            : macroGranted
            ? `It was auto-approved by the "${auto.macroLabel}" macro (${auto.macroId}) and is starting in that project.`
            : 'It was auto-approved at the human\'s explicit request and is starting in that project.')
          : 'It will not run until a human in that project approves it.'),
      );
    } catch {
      receiptOnOriginEpic = false;
    }
  }

  return {
    ok: true,
    epicId: minted.epicId,
    toCwd: v.toCwd,
    fromCwd: v.fromCwd,
    tag: v.tag,
    ...(v.externalRef ? { externalRef: v.externalRef } : {}),
    status: auto.granted ? 'auto-approved' : 'proposed',
    ...(v.autoStart || macroAuto || serviceAuto ? { autoStart: auto.granted ? { granted: true } : { granted: false, reason: auto.reason } } : {}),
    receiptOnOriginEpic,
    // True only when source.replyTo was stamped — the MCP note keys its
    // feedback_reply promise off this, never off the delivery alone.
    replyThread: Boolean(replyTo),
    // Always echoed so every caller can confirm the mode it got.
    replyMode: v.replyMode,
    // Say plainly what did NOT happen, same posture as create-prd's
    // `enqueued: false` — never let a caller report this as "work started".
    note: (serviceGranted
      ? `Delivered auto-approved by the ${auto.serviceName} service grant (set by the owner for this project): `
        + 'the session is starting in the receiving project. '
      : serviceAuto && !auto.granted
      ? `Delivered as a PROPOSED session (not auto-approved: ${auto.reason}). The session does not run `
        + 'until a human in that project presses Approve & start; only the pre-send owner check ran. '
      : macroGranted
      ? `Auto-approved by the "${auto.macroLabel}" macro (${auto.macroId}), which the human launched this session `
        + 'from and which allows auto-start in this project: the session is starting in the receiving project. '
      : auto.granted
      ? 'Auto-approved at the human\'s explicit request (verified against their chat prompt): the session '
        + 'is starting in the receiving project. '
      : 'Delivered as a PROPOSED session in the receiving project\'s Sessions queue. The session does not run '
        + 'until a human in that project presses Approve & start; only the pre-send owner check ran. ')
      + replyNote(replyTo),
    goalText,
  };
}

/**
 * readEpicGoal(cwd, epicId) → string | null
 *
 * An Epic's goalText from the active index, or — for an archived Epic no
 * longer in the index — from its `prompt-sessions/<epicId>.json` file
 * (archived shape `.session.goalText`; flat mirror shape `.goalText`).
 * Read-only; never throws.
 */
function readEpicGoal(cwd, epicId) {
  if (typeof cwd !== 'string' || !cwd || typeof epicId !== 'string' || !epicId) return null;
  try {
    const row = readActiveIndex(cwd).sessions[epicId];
    const goal = row && typeof row.goalText === 'string' ? singleLine(row.goalText) : '';
    if (goal) return goal;
  } catch { /* fall through to the per-Epic file */ }
  let file;
  try {
    file = opsPath(cwd, 'prompt-sessions', `${epicId}.json`);
  } catch {
    return null;
  }
  const doc = readJsonOrSync(file, null);
  if (!doc || typeof doc !== 'object') return null;
  const raw = doc.session && typeof doc.session === 'object' && typeof doc.session.goalText === 'string'
    ? doc.session.goalText
    : (typeof doc.goalText === 'string' ? doc.goalText : '');
  return singleLine(raw) || null;
}

function fallbackReasonText(reason) {
  const r = String(reason || 'unknown');
  if (r === 'missing') return 'missing: the asking session is no longer in its project\'s active Sessions (archived or removed)';
  if (r === 'not-active') return 'not-active: the asking session is not active (completed or not yet started)';
  if (r === 'session-mismatch') return 'session-mismatch: the asking session now runs a different Claude session';
  if (r.startsWith('send-refused')) return `${r}: the app refused to send the reply into the asking session`;
  return r;
}

/**
 * findOpenReplyFallback(toCwd, { toEpicId, fromCwd, fromEpicId }) → { epicId, status } | null
 *
 * The OPEN (proposed/active) reply-fallback Epic already minted in toCwd for
 * this thread — the (asking Epic toEpicId, replier fromCwd/fromEpicId) pair —
 * or null. Completed or archived (removed from the active index) Epics never
 * match. Tolerates rows with missing/partial `source`. Never throws.
 */
function findOpenReplyFallback(toCwd, { toEpicId, fromCwd, fromEpicId } = {}) {
  const sameCwd = (x, y) => typeof x === 'string' && typeof y === 'string' && x && y
    && path.resolve(x) === path.resolve(y);
  let sessions;
  try {
    sessions = readActiveIndex(toCwd).sessions;
  } catch {
    return null;
  }
  const wantFromEpicId = fromEpicId || null;
  for (const [id, row] of Object.entries(sessions || {})) {
    if (!row || typeof row !== 'object') continue;
    if (row.status !== 'proposed' && row.status !== 'active') continue;
    const src = row.source && typeof row.source === 'object' ? row.source : null;
    if (!src || src.producer !== 'cross-project-feedback') continue;
    const replyOf = src.replyOf && typeof src.replyOf === 'object' ? src.replyOf : null;
    if (!replyOf || replyOf.epicId !== toEpicId || !sameCwd(replyOf.cwd, toCwd)) continue;
    if (!sameCwd(src.fromCwd, fromCwd)) continue;
    if ((src.fromEpicId || null) !== wantFromEpicId) continue;
    return { epicId: row.id || id, status: row.status };
  }
  return null;
}

/**
 * openReplyFallbackSession(input, deps?) → { ok, epicId, toCwd, ... } | { ok: false, status, error }
 *
 * The fallback leg of feedback_reply (crossProjectReply.cjs): when the asking
 * Epic X in project A cannot take the reply, this mints a NEW `proposed`
 * Epic in A that links X (source.replyOf) and carries X's goal, the original
 * request and both sets of reference paths. It is minted here — through this
 * module's MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK — because the SINGLE-CREATOR
 * LAW allows no third mint authority. Never auto-approved.
 *
 * input: { reason, toCwd, toEpicId, fromCwd, fromEpicId, message, outcome,
 *          referencePaths, original: { title, proposal, referencePaths } }
 * deps:  { ensureEpic, appendAudit }
 */
async function openReplyFallbackSession(input = {}, deps = {}) {
  const mint = deps.ensureEpic || ensureEpic;
  const audit = deps.appendAudit || appendAuditEvent;
  const bad = (status, error) => ({ ok: false, status, error });

  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return bad(400, 'message is required');
  const toEpicId = typeof input.toEpicId === 'string' ? input.toEpicId : '';
  if (!toEpicId) return bad(400, 'toEpicId (the asking Epic) is required');
  const fromEpicId = typeof input.fromEpicId === 'string' && input.fromEpicId ? input.fromEpicId : null;
  let toCwd;
  let fromCwd;
  try {
    toCwd = config.validatePath(path.resolve(String(input.toCwd || '')));
    fromCwd = config.validatePath(path.resolve(String(input.fromCwd || '')));
  } catch (e) {
    return bad(400, `cwd rejected: ${e.message}`);
  }
  if (!isSessionManagerProject(toCwd)) return bad(400, `${toCwd} is not a Session Manager project`);
  if (toCwd === fromCwd) return bad(400, 'the reply fallback must land in a DIFFERENT project');

  // Idempotent per thread: at most one OPEN fallback Epic per (asking Epic,
  // replier Epic). A second reply on the same thread joins the open one
  // instead of minting a duplicate (2026-11-21: two Epics, plan queued twice).
  const replyOf = { cwd: toCwd, epicId: toEpicId };
  const existing = findOpenReplyFallback(toCwd, { toEpicId, fromCwd, fromEpicId });
  if (existing) {
    const outcome = singleLine(input.outcome) || 'unknown';
    const reason = singleLine(input.reason) || 'unknown';
    try {
      audit('epic_cross_project_reply_fallback_reused', {
        cwd: toCwd,
        epicId: existing.epicId,
        replyOf,
        fromCwd,
        fromEpicId,
        outcome,
        reason,
      });
    } catch { /* audit is best-effort */ }
    return { ok: true, epicId: existing.epicId, reused: true, status: existing.status, toCwd, fromCwd, replyOf, reason };
  }

  const original = input.original && typeof input.original === 'object' ? input.original : {};
  const proposal = original.proposal && typeof original.proposal === 'object' ? original.proposal : {};
  const originalTitle = singleLine(original.title) || '(untitled request)';
  const motivation = typeof proposal.motivation === 'string' ? proposal.motivation.trim() : '';
  const strList = (xs) => (Array.isArray(xs) ? xs.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
  const acceptanceCriteria = strList(proposal.acceptanceCriteria).slice(0, MAX_LIST_ITEMS);
  const referencePaths = [...new Set([...strList(original.referencePaths), ...strList(input.referencePaths)])]
    .slice(0, MAX_REFERENCES);
  const outcome = singleLine(input.outcome) || 'unknown';
  const reason = singleLine(input.reason) || 'unknown';
  const xGoal = readEpicGoal(toCwd, toEpicId);
  const replierName = path.basename(fromCwd) || fromCwd;

  const title = `Reply from ${replierName}: ${originalTitle}`.slice(0, MAX_TITLE_CHARS);
  const body = [
    `This reply could not be delivered into the asking session ${toEpicId}, so it opened as a new proposed `
      + `session instead. Why it fell back: ${fallbackReasonText(reason)}.`,
    `Asking session: ${toEpicId}${xGoal ? ` — goal: "${xGoal.slice(0, MAX_ORIGIN_ASK_CHARS)}"` : ' — goal unknown'}.`,
    `Original request (sent from this project to ${replierName}): ${originalTitle}`,
    `## Reply (outcome: ${outcome})\n${message}`,
  ].join('\n\n');

  const originAsk = xGoal ? xGoal.slice(0, MAX_ORIGIN_ASK_CHARS) : null;
  const { openingPrompt, sections } = composeFeedbackIntake({
    fromCwd,
    fromEpicId,
    title,
    body,
    agentName: DEFAULT_FEEDBACK_AGENT,
    referencePaths,
    originAsk,
    motivation,
    acceptanceCriteria,
  });

  let minted;
  try {
    minted = await mint(toCwd, {
      goalText: title,
      tag: DEFAULT_FEEDBACK_TAG,
      agentType: DEFAULT_FEEDBACK_AGENT,
      status: 'proposed',
      openingPrompt,
      sections,
      source: {
        producer: 'cross-project-feedback',
        fromCwd,
        ...(fromEpicId ? { fromEpicId } : {}),
        replyOf,
        proposal: {
          motivation,
          originAsk,
          plan: strList(proposal.plan).slice(0, MAX_LIST_ITEMS),
          acceptanceCriteria,
          outOfScope: strList(proposal.outOfScope).slice(0, MAX_LIST_ITEMS),
          series: null,
        },
      },
      mintAuthority: MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK,
    });
  } catch (e) {
    return bad(500, `could not open the reply fallback session: ${e.message}`);
  }

  try {
    audit('epic_cross_project_reply_fallback', {
      cwd: toCwd,
      epicId: minted.epicId,
      replyOf,
      fromCwd,
      fromEpicId,
      outcome,
      reason,
      title,
    });
  } catch { /* audit is best-effort */ }

  return { ok: true, epicId: minted.epicId, toCwd, fromCwd, replyOf, reason, title, status: 'proposed' };
}

/**
 * listFeedbackTargets({ limit?, offset?, cwd? }) →
 *   { projects: [{ cwd, lastActivity }], total, offset, limit, hasMore, scanned }
 *   or, with `cwd`: { lookup: { cwd, canReceive, reason } }
 *
 * Which projects can receive feedback. Resolved the same way CLAUDE.md
 * requires everywhere else: a PROJECT IS A CWD, resolved from transcript
 * CONTENT, never by naively decoding a `~/.claude/projects/` folder name back
 * into a path. A folder whose cwd cannot be resolved is DROPPED, not guessed.
 *
 * Two sources:
 *   1. EVERY transcript folder under `~/.claude/projects/` (no recency cap —
 *      `scanned` is how many folders were read; resolution is memoized per
 *      folder mtime in targetFolderMemo);
 *   2. the created-projects ledger (`createdProjects.cjs`, injectable as
 *      `createdProjects`, default `getCreatedProjects()`), so a folder made by
 *      project_create is a target before anyone has worked in it. Ledger cwds
 *      are recorded main checkouts, so they skip resolveProjectContext; their
 *      lastActivity is the later of transcript activity and createdAt, and a
 *      cwd in both sources is listed once.
 * Results are then filtered to directories that still exist AND already carry
 * an operations root — exactly `openFeedbackSession`'s own precondition, so
 * this list can't offer a target that would then be refused. Sorted newest
 * activity first, then paged by `offset`/`limit` (default 200, max 1000);
 * `total` counts every target and `hasMore` says another page exists.
 *
 * `cwd` is the authoritative yes/no for one path, independent of transcripts:
 * it runs openFeedbackSession's own toCwd checks (validatePath, existing
 * directory, operations root), so a project that was never chatted in — or
 * whose transcripts were deleted — still answers yes when it can receive.
 */
async function listFeedbackTargets({ limit = TARGET_PAGE_DEFAULT, offset = 0, cwd, projectsDir, createdProjects } = {}) {
  if (cwd !== undefined) return { lookup: lookupFeedbackTarget(cwd) };

  const root = resolveProjectsDir(projectsDir);
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const dirs = entries.filter((e) => e.isDirectory()).map((d) => path.join(root, d.name));

  const resolved = [];
  for (let i = 0; i < dirs.length; i += TARGET_SCAN_CONCURRENCY) {
    const batch = await Promise.all(dirs.slice(i, i + TARGET_SCAN_CONCURRENCY).map(resolveTargetFolder));
    for (const r of batch) if (r) resolved.push(r);
  }
  // Prune memo entries for folders under this root that no longer exist.
  const live = new Set(dirs);
  for (const key of targetFolderMemo.keys()) {
    if (path.dirname(key) === root && !live.has(key)) targetFolderMemo.delete(key);
  }

  const byCwd = new Map();
  for (const { cwd: c, mtimeMs } of resolved) {
    if (!c) continue;
    const prior = byCwd.get(c);
    if (!prior || prior.lastActivity < mtimeMs) byCwd.set(c, { cwd: c, lastActivity: mtimeMs });
  }

  // Second source: the created-projects ledger. A broken ledger never hides
  // the transcript-derived list.
  let ledgerEntries = [];
  try {
    const store = createdProjects || require('./createdProjects.cjs').getCreatedProjects();
    ledgerEntries = store.list();
  } catch { ledgerEntries = []; }
  for (const e of ledgerEntries) {
    if (!e || typeof e.cwd !== 'string' || typeof e.createdAt !== 'number') continue;
    const prior = byCwd.get(e.cwd);
    if (!prior || prior.lastActivity < e.createdAt) byCwd.set(e.cwd, { cwd: e.cwd, lastActivity: e.createdAt });
  }

  const all = [...byCwd.values()]
    .filter((p) => isDirectory(p.cwd) && isSessionManagerProject(p.cwd))
    .sort((a, b) => b.lastActivity - a.lastActivity);

  const pageLimit = clampInt(limit, 1, TARGET_PAGE_MAX, TARGET_PAGE_DEFAULT);
  const pageOffset = clampInt(offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const projects = all
    .slice(pageOffset, pageOffset + pageLimit)
    .map((p) => ({ cwd: p.cwd, lastActivity: new Date(p.lastActivity).toISOString() }));

  return {
    projects,
    total: all.length,
    offset: pageOffset,
    limit: pageLimit,
    hasMore: pageOffset + projects.length < all.length,
    scanned: dirs.length,
  };
}

function clampInt(v, min, max, fallback) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** One transcript folder → { cwd, mtimeMs } (cwd null when unresolvable or a
 *  worktree/ephemeral path), or null when the folder raced away. Memoized by
 *  folder mtime. */
async function resolveTargetFolder(full) {
  let mtimeMs;
  try {
    mtimeMs = (await fsp.stat(full)).mtimeMs;
  } catch {
    targetFolderMemo.delete(full);
    return null;
  }
  const hit = targetFolderMemo.get(full);
  if (hit && hit.mtimeMs === mtimeMs) return hit;
  const rawCwd = await resolveCwdFromTranscriptDir(full);
  let cwd = null;
  if (rawCwd) {
    // Job/Epic worktrees carry a tracked operations root too, so each would
    // list as a project. Collapse to the main checkout (same resolver the
    // admin routes use); a worktree whose main checkout can't be proven
    // stays ephemeral/worktree-shaped and is dropped, never listed.
    const c = resolveProjectContext({ cwd: rawCwd }).cwd;
    if (c && !isEphemeralCwd(c)) cwd = c;
  }
  const rec = { mtimeMs, cwd };
  targetFolderMemo.set(full, rec);
  return rec;
}

/**
 * lookupFeedbackTarget(cwd) → { cwd, canReceive, reason }
 *
 * The exact toCwd checks openFeedbackSession runs, minus the same-project
 * check (no fromCwd here). `reason` is null on yes, else one of
 * 'invalid' | 'rejected' | 'not-a-directory' | 'no-operations-root'.
 */
function lookupFeedbackTarget(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return { cwd: null, canReceive: false, reason: 'invalid' };
  let resolved;
  try {
    resolved = config.validatePath(path.resolve(cwd));
  } catch {
    return { cwd: path.resolve(cwd), canReceive: false, reason: 'rejected' };
  }
  if (!isDirectory(resolved)) return { cwd: resolved, canReceive: false, reason: 'not-a-directory' };
  if (!isSessionManagerProject(resolved)) return { cwd: resolved, canReceive: false, reason: 'no-operations-root' };
  return { cwd: resolved, canReceive: true, reason: null };
}

/** Test isolation: forget every memoized folder resolution. */
function __resetFeedbackTargetMemoForTests() {
  targetFolderMemo.clear();
}

/** Read the `cwd` field off the first JSON line of the newest .jsonl in a
 *  `~/.claude/projects/<encoded>/` folder. Returns null when the folder holds
 *  no transcript or no line carries a cwd — the caller drops it rather than
 *  falling back to decoding the folder name. */
async function resolveCwdFromTranscriptDir(dir) {
  let files;
  try {
    files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return null;
  }
  if (!files.length) return null;
  const stamped = [];
  for (const f of files) {
    try {
      stamped.push({ f, mtimeMs: (await fsp.stat(path.join(dir, f))).mtimeMs });
    } catch { /* raced away */ }
  }
  stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { f } of stamped.slice(0, 3)) {
    try {
      // Transcripts can be large; only the head is needed — the cwd is
      // stamped on the very first records.
      const handle = await fsp.open(path.join(dir, f), 'r');
      try {
        const buf = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString('utf8');
        for (const line of head.split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed.cwd === 'string' && parsed.cwd) return path.resolve(parsed.cwd);
          } catch { /* partial trailing line */ }
        }
      } finally {
        await handle.close();
      }
    } catch { /* unreadable */ }
  }
  return null;
}

/** Registers both routes on the injected loopback admin transport. Mirrors
 *  prdCreate.cjs's registerAdminRoute — auth is the transport's job. */
function registerAdminRoute(adminHttp, { getServiceStore, warmTargetsAfterMs = null } = {}) {
  // Optional deferred warm-up of the target-folder memo, so the first
  // feedback_list_projects after boot doesn't pay the cold scan (seconds over
  // ~14k transcript folders). Opt-in: tests register routes without it.
  if (Number.isFinite(warmTargetsAfterMs)) {
    const t = setTimeout(() => { listFeedbackTargets({}).catch(() => {}); }, warmTargetsAfterMs);
    if (typeof t.unref === 'function') t.unref();
  }
  adminHttp.registerRoute('POST', '/admin/feedback/open-session', async (req, res) => {
    const raw = await readBody(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    // Service identity: only the in-process invoke() sets this symbol on the
    // request; an HTTP request cannot, and the body is never consulted.
    const trusted = req[TRUSTED_SERVICE];
    const trustedServiceId = trusted && typeof trusted.serviceId === 'string' ? trusted.serviceId : null;
    const lookup = getServiceStore || (() => require('../../webRemote.cjs').getServiceStore());
    const result = await openFeedbackSession(
      parsed,
      trustedServiceId
        ? { trustedServiceId, findService: (id) => lookup().list().find((x) => x.serviceId === id) || null }
        : {},
    );
    if (!result.ok) {
      sendJson(res, result.status ?? 400, { ok: false, error: result.error });
      return;
    }
    sendJson(res, 200, result);
  });

  adminHttp.registerRoute('GET', '/admin/feedback/targets', async (req, res, query) => {
    // `projectsDir` is a test seam only — production callers never pass it,
    // and it can only narrow WHICH transcript folders are scanned, never
    // where a feedback session may be written (that stays governed by
    // openFeedbackSession's own validatePath + ops-root checks).
    const projectsDir = query?.get('projectsDir') || undefined;
    const cwd = query?.get('cwd') ?? undefined;
    const limit = query?.get('limit') ?? undefined;
    const offset = query?.get('offset') ?? undefined;
    const result = await listFeedbackTargets({ projectsDir, cwd, limit, offset });
    sendJson(res, 200, { ok: true, ...result });
  });
}

module.exports = {
  MAX_LIST_ITEMS_BY_FIELD,
  defaultReviewer,
  FEEDBACK_TAGS,
  DEFAULT_FEEDBACK_TAG,
  DEFAULT_FEEDBACK_AGENT,
  MAX_TITLE_CHARS,
  MAX_BODY_CHARS,
  MAX_REFERENCES,
  MAX_MACRO_AUTO_STARTS,
  verifyAutoStart,
  verifyMacroAutoStart,
  verifyServiceAutoStart,
  TRUSTED_SERVICE,
  quoteNamesTarget,
  PROJECTS_DIR,
  resolveProjectsDir,
  isSessionManagerProject,
  composeFeedbackIntake,
  resolveOriginAsk,
  resolveReplyTo,
  REPLY_MODES,
  DEFAULT_REPLY_MODE,
  validateFeedbackInput,
  openFeedbackSession,
  recordExternalRefWithRetry,
  readEpicGoal,
  findOpenReplyFallback,
  openReplyFallbackSession,
  listFeedbackTargets,
  lookupFeedbackTarget,
  __resetFeedbackTargetMemoForTests,
  registerAdminRoute,
};
