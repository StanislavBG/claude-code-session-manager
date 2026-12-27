// @ts-check
/**
 * Zod schemas for all IPC handler payloads. Applied at the boundary between
 * renderer and main — rejects malformed data before it reaches any business
 * logic. Throws ZodError on violation (caught by Electron's IPC harness and
 * surfaced as a rejected promise to the renderer).
 */

const { z } = require('zod');
const os = require('node:os');
const path = require('node:path');
const { PromptSessionSchema, EpicTagSchema, EpicSourceSchema, EpicIntakeSectionSchema } = require('./lib/promptSessionSchema.cjs');
const { PrdWorkTypeSchema } = require('./lib/prd/workTypeLibrary.cjs');
const { PERSONA_NAME_RE } = require('./agentLibrary.cjs');
const { AgentPersonaSaveSchema, PersonaNameSchema } = require('./lib/persona-macro/agentPersonaSchema.cjs');
const { MacroSaveSchema, MacroDeleteSchema, MacroSetProjectSchema, MacroRemoveFromProjectSchema, MacroInputSchema } = require('./lib/persona-macro/macroLibrary.cjs');
const { MAX_SLOTS } = require('./lib/scheduler/sessionSlots.cjs');
const { PRD_EFFORT_LEVELS } = require('./lib/prd/prdFrontmatter.cjs');
const { MISS_KINDS } = require('./lib/scheduler/validatorVerdictSchema.cjs');
// Aliased: this file already has a looser, exchanges-only SESSION_ID_RE (Exchanges section).
const { SESSION_ID_RE: RESTORABLE_SESSION_ID_RE } = require('./lib/epic/restorableSessions.cjs');
const { VOICE_ID_RE } = require('./lib/demo-video-kit/voiceLibrary.cjs');

// ──────────────────────────────────────────── PTY
const ptySpawn = z.object({
  tabId: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096),
  cols: z.number().int().min(10).max(1000).optional(),
  rows: z.number().int().min(3).max(1000).optional(),
  startupCommand: z.string().max(8192).optional().nullable(),
});

const ptyTabId = z.object({ tabId: z.string().min(1).max(128) });

// PRD 833 C1: Epics-workspace reconcile — which of these session keys still
// have a live PTY? Bounded so the renderer can't ask about unbounded lists.
const ptyAlive = z.object({ tabIds: z.array(z.string().min(1).max(128)).max(500) });

// v2 mobile: subscribe to a session's live state + summary. cwd is needed to
// locate the transcript JSONL (transcriptPath); validated against home-dir boundary
// in webRemote before any fs access.
const sessionSubscribe = z.object({
  // tabId becomes a transcript FILENAME (`<tabId>.jsonl`) — restrict to a
  // session-id charset (no '/', no '.', so it can't traverse out of the project
  // transcript dir). sessionId is a UUID, which satisfies this.
  tabId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
  cwd: z.string().min(1).max(4096),
});

// 64 KiB cap per pty:write — typewriter input is bounded; a renderer firing
// megabytes per call is either a bug or an attack. Block it at the boundary.
const PTY_WRITE_MAX_BYTES = 64 * 1024;
const ptyWrite = z.object({
  tabId: z.string().min(1).max(128),
  data: z.string().max(PTY_WRITE_MAX_BYTES),
});

const ptyResize = z.object({
  tabId: z.string().min(1).max(128),
  cols: z.number().int().min(10).max(1000),
  rows: z.number().int().min(3).max(1000),
});

// Recorder export (PRD 412): write arbitrary recorded-flow text to the OS
// clipboard.
const clipboardWriteText = z.object({
  text: z.string().max(1_000_000),
});

// ──────────────────────────────────────────── Transcripts
const SESSION_UUID_RE = /^[a-zA-Z0-9-]{1,64}$/;

const transcriptSubscribe = z.object({
  tabId: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096),
  sessionUuid: z.string().regex(SESSION_UUID_RE),
});

const transcriptTabId = z.object({ tabId: z.string().min(1).max(128) });

const transcriptPath = z.object({
  cwd: z.string().min(1).max(4096),
  sessionUuid: z.string().regex(SESSION_UUID_RE),
});

// Batched token-usage lookup for the Epics workspace (one call per visible
// set of Epics rather than a per-row IPC round trip). Bounded array size —
// mirrors ptyAlive's cap for the same reason (renderer can't ask unbounded).
const transcriptUsageFor = z.object({
  cwd: z.string().min(1).max(4096),
  sessionIds: z.array(z.string().regex(SESSION_UUID_RE)).max(500),
});

// Paged read over a subscribed transcript's line-offset index. Bounded line
// numbers — a page is a scroll window, never an unbounded range request.
const transcriptPage = z.object({
  tabId: z.string().min(1).max(128),
  startLine: z.number().int().min(0),
  endLine: z.number().int().min(0),
});

// Single-line full-payload read via a classifier byte reference (expand-to-
// full path, PRD chat-typed-event-renderers). byteLength bound mirrors
// transcripts.cjs's MAX_REF_BYTES — one JSONL line, never a whole-file read.
const transcriptReadRef = z.object({
  filePath: z.string().min(1).max(4096),
  byteOffset: z.number().int().min(0),
  byteLength: z.number().int().min(1).max(64 * 1024 * 1024),
});

// ──────────────────────────────────────────── Config
const configPath = z.object({ path: z.string().min(1).max(4096) });

// maxBytes: optional bounded prefix-read length in bytes. Capped at 8 MiB —
// generous for any legitimate "peek at the start of a file" caller while
// still blocking a renderer from asking for an effectively-unbounded read.
const configReadText = z.object({
  path: z.string().min(1).max(4096),
  maxBytes: z.number().int().min(1).max(8 * 1024 * 1024).optional(),
});

// `writer` carries the renderer's declared owner id for the single-writer law
// (lib/opsOwnership.cjs). Optional on the wire because most writes target
// ~/.claude, not a project ops root; writes INSIDE the ops root are refused
// when it is absent or wrong.
const configWriteJson = z.object({
  path: z.string().min(1).max(4096),
  data: z.unknown(),
  writer: z.string().min(1).max(64).optional(),
});

// `importedBy`: a CLAUDE.md / CLAUDE.local.md whose @-import closure main
// checks to allow writing an imported instruction file (config.cjs
// checkInstructionWrite). Main proves the import; the renderer only names it.
const configWriteText = z.object({
  path: z.string().min(1).max(4096),
  text: z.string(),
  writer: z.string().min(1).max(64).optional(),
  importedBy: z.string().min(1).max(4096).optional(),
});

const configCanWrite = z.object({
  path: z.string().min(1).max(4096),
  importedBy: z.string().min(1).max(4096).optional(),
});

const configListDir = z.object({
  path: z.string().min(1).max(4096),
  opts: z.object({
    filesOnly: z.boolean().optional(),
    dirsOnly: z.boolean().optional(),
    includeHidden: z.boolean().optional(),
  }).optional(),
});

const configWatch = z.array(z.string().min(1).max(4096));
const configWatchOpts = z.object({ depth: z.number().int().min(0).max(2) }).strict().optional();

const configParseImports = z.object({ path: z.string().min(1).max(4096) });

// ──────────────────────────────────────────── PromptSessions (Epics) active-index merge
// lib/epic/activeIndexMerge.cjs's read-merge-write, invoked over IPC by the
// renderer's persistActiveIndex (state/promptSessions.ts) instead of that
// module doing its own config:read-json/config:write-json round trip. Payload
// carries only the CALLING renderer's in-memory contribution for this cwd —
// disk is main's truth, merged inside the same withPathLock epicMint.cjs uses.
//
// Epic ids are keys here (Electron's structured-clone IPC transport, unlike
// JSON.parse, can produce an own-enumerable "__proto__" key on a cloned
// object) — the regex excludes the prototype-pollution trio so a malformed/
// hostile payload fails validation before it ever reaches activeIndexMerge.cjs
// (which additionally uses null-prototype merge targets as defense in depth).
// Real epic ids are `${slugify(goalText)}-${uuid8}` (epicMint.cjs) — max 64
// mirrors slugify's 48-char cap plus the "-" + 8 hex chars suffix, rounded up.
const PROMPT_SESSION_ID_RE = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]{1,64}$/;

// Per-ROW validation, not per-BATCH. persistActiveIndex (state/promptSessions.ts)
// sends every open Epic for a cwd in ONE call, so validating the map with a
// single parse meant one malformed/legacy row rejected the whole payload —
// every other legitimate Epic for that cwd silently stopped persisting (the
// renderer only logs the failure). Dropping just the offending row matches how
// the rest of this pipeline already fails: per-id (activeIndexMerge.cjs's
// tombstone/resurrection handling), never per-batch.
/** @param {unknown} raw */
const dropInvalidSessions = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const rec = /** @type {Record<string, unknown>} */ (raw);
  const kept = Object.create(null);
  for (const id of Object.keys(rec)) {
    if (!PROMPT_SESSION_ID_RE.test(id)) {
      console.warn(`[ipc] merge-active-index: dropping session with invalid id ${JSON.stringify(id)}`);
      continue;
    }
    const parsed = PromptSessionSchema.safeParse(rec[id]);
    if (!parsed.success) {
      console.warn(`[ipc] merge-active-index: dropping malformed session ${id} — ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      continue;
    }
    kept[id] = rec[id];
  }
  return kept;
};

const promptSessionsMergeActiveIndex = z.object({
  cwd: z.string().min(1).max(4096),
  sessions: z.preprocess(dropInvalidSessions, z.record(z.string().regex(PROMPT_SESSION_ID_RE), PromptSessionSchema)).refine(
    (v) => Object.keys(v).length <= 2000,
    { message: 'too many sessions in one merge payload' },
  ),
  events: z.record(z.string().regex(PROMPT_SESSION_ID_RE), z.array(z.unknown()).max(5000)).refine(
    (v) => Object.keys(v).length <= 2000,
    { message: 'too many event chains in one merge payload' },
  ),
  removedIds: z.array(z.string().regex(PROMPT_SESSION_ID_RE)).max(500).optional(),
  // Always the literal 'epics' on the wire — the handler ignores this value
  // and hardcodes the writer id itself (single-writer law,
  // lib/opsOwnership.cjs); requiring the literal here just means a
  // forged/malformed payload fails validation before it reaches the merge.
  source: z.literal('epics'),
});

// Renderer entry point for main's ensureEpic() (lib/epic/promptSessionsCreateEpic.cjs)
// — additive step 1 of a two-PRD chain; unused by the app until the next PRD
// routes state/promptSessions.ts's createPromptSession through it. `tag`/
// `source` reuse promptSessionSchema.cjs's own enums rather than retyping
// the value lists a third time.
// Archive write for markCompleted — main resolves the path via opsPath() and
// writes as the 'epics' owner, so the renderer (and a remote browser) never
// hands over a path. `archive` is opaque here; the handler checks its shape.
const promptSessionsWriteArchive = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
  archive: z.record(z.string(), z.unknown()),
}).strict();

const promptSessionsCreateEpic = z.object({
  cwd: z.string().min(1).max(4096),
  goalText: z.string().min(1).max(20000),
  tag: EpicTagSchema.optional(),
  agentType: z.string().min(1).max(256).optional(),
  // Per-Epic runtime overrides (New Session card) — absent = use the persona's own value.
  model: z.string().min(1).max(256).optional(),
  effort: z.string().min(1).max(64).optional(),
  // false = develop loop off for this Epic's whole life; absent = on.
  developLoop: z.boolean().optional(),
  source: EpicSourceSchema.optional(),
  // The full first-prompt body + its labeled sections (epicIntake.ts's
  // composeEpicIntake) — both optional, since not every mint caller (e.g. a
  // future scripted Epic) composes a full opening prompt.
  openingPrompt: z.string().max(200000).optional(),
  sections: z.array(EpicIntakeSectionSchema).max(200).optional(),
  // Restore: adopt this project's existing Claude Code CLI session (a UUID —
  // it becomes a transcript filename) instead of minting a fresh one. Absent =
  // a normal mint; ensureEpic's restore gate decides whether the id may be adopted.
  restoreSessionId: z.string().regex(RESTORABLE_SESSION_ID_RE).optional(),
  // Which agent CLI drives this Epic; absent = Claude Code. ensureEpic enforces
  // the Claude-only rules (non-Claude => develop loop off, no restore).
  agentCli: z.enum(['claude', 'codex', 'gemini', 'antigravity', 'cursor', 'opencode']).optional(),
  // Model passed to a non-Claude CLI; absent = that CLI's own default.
  agentCliModel: z.string().min(1).max(128).optional(),
  // Selected context pack ids (same bounds as PromptSessionSchema.packs); absent = none.
  // ensureEpic dedupes them and drops them for a non-Claude agentCli.
  packs: z.array(z.string().min(1).max(64)).max(16).optional(),
});

// Renderer entry point for the "Restore a session" picker: this project's CLI
// sessions no Epic owns yet (lib/epic/restorableSessions.cjs). The handler runs
// `cwd` through config.cjs's validatePath before any transcript dir is read.
const promptSessionsListRestorable = z.object({ cwd: z.string().min(1).max(4096) }).strict();

// Renderer entry point for the cross-project "continue any session" picker
// (restorableSessions.cjs's listRecentRestorableSessions). No cwd: the project
// list comes from main's own cached allProjectCwds(), never from the renderer.
const promptSessionsListRestorableRecent = z.object({ limit: z.number().int().min(1).max(50).optional() }).strict();

// Renderer entry point for creating an Epic's isolated git worktree
// (lib/epic/epicWorktreeMint.cjs) at the proposed->active transition — PRD 1033.
const promptSessionsCreateWorktree = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
});

// Renderer entry point for reopening a completed Epic in place (lib/epic/epicReopen.cjs).
const promptSessionsCwd = z.object({ cwd: z.string().min(1).max(4096) }).strict();
// Owner comment on a proposal (lib/epic/ownerComment.cjs).
const promptSessionsOwnerComment = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
  comment: z.string().min(1).max(4000),
  mode: z.literal('approve'),
}).strict();
const promptSessionsSendBack = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
  comment: z.string().min(1).max(4000),
}).strict();
const promptSessionsReadArchived = z.object({ cwd: z.string().min(1).max(4096), epicId: z.string().regex(PROMPT_SESSION_ID_RE) }).strict();
const promptSessionsReadSessionTranscript = z.object({ cwd: z.string().min(1).max(4096), sessionId: z.string().min(1).max(128) }).strict();
const promptSessionsReopen = z.object({ cwd: z.string().min(1).max(4096), epicId: z.string().regex(PROMPT_SESSION_ID_RE) }).strict();
// epic:refresh-agent-snapshot (lib/epic/epicAgentRefresh.cjs) — re-pin an Epic's persona snapshot.
const epicRefreshAgentSnapshot = z.object({ cwd: z.string().min(1).max(4096), epicId: z.string().regex(PROMPT_SESSION_ID_RE) }).strict();
// epic:purge (lib/epic/epicPurge.cjs) — the human-only purge of a completed Epic's data.
// Its ONLY caller is the Purge button (typed-id confirm); never exposed to scripts, MCP or admin routes.
// `dryRun: true` = read-only listing of what a purge would remove (the confirm shows its count).
const epicPurge = z.object({ cwd: z.string().min(1).max(4096), epicId: z.string().regex(PROMPT_SESSION_ID_RE), dryRun: z.boolean().optional() }).strict();

// Renderer entry point for folding an Epic's isolated git worktree branch
// back into its owning project's main tree (lib/epic/epicWorktreeMerge.cjs) — PRD
// 1034, the ONLY point where the per-Epic isolation PRD 1033 wires resolves.
// `branch`/`dir` are supplied by the caller (the renderer's own in-memory
// `session.worktree`) rather than re-derived from active-index.json, since
// markCompleted calls this while the Epic's row is about to leave that index
// entirely for its archive.
const promptSessionsMergeToMain = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
  branch: z.string().regex(/^sm-epic\/[A-Za-z0-9_-]{1,64}$/),
  dir: z.string().min(1).max(4096),
  // Base-tree WIP paths carried into this worktree at creation time
  // (gitWorktree.cjs's createWorktree, PRD 1094). integrateEpicBranch ignores
  // them on purpose: an Epic that committed exactly the carried WIP lands that
  // commit, unlike the job path's skip. Absent on a worktree created before this field
  // existed, or one whose base tree was clean at creation.
  // The renderer sends the Epic's full carried diff (`git diff HEAD --name-only`),
  // which is uncapped; 3,306 paths were seen on 2026-10-26. A tight cap rejects
  // every merge for such an Epic.
  carriedPaths: z.array(z.string().min(1).max(4096)).max(100000).optional(),
});

// Epic Changes view read (lib/epic/epicChanges.cjs getEpicChanges). Strict so
// an unknown key is refused; getEpicChanges re-validates cwd (absolute +
// validatePath) and epicId (isSafeEpicId) itself.
const epicChangesGet = z.object({
  cwd: z.string().min(1),
  epicId: z.string().min(1).max(200),
}).strict();

// App preview (lib/app-preview/appPreviewIpc.cjs). Main resolves the dev
// server's dir from the active index — the renderer sends only cwd + epicId,
// never a path to run in. The script regex mirrors appPreviewScripts.cjs's
// SCRIPT_NAME_RE (kept literal here; a test asserts they match): no leading
// '-' (so '--inspect' can't become an npm flag) and no shell metacharacters.
const APP_PREVIEW_SCRIPT_RE = /^[A-Za-z0-9@_][A-Za-z0-9:_.@/-]{0,99}$/;
const appPreviewScripts = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
});
const appPreviewStart = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
  script: z.string().regex(APP_PREVIEW_SCRIPT_RE),
});
const appPreviewStop = z.object({
  epicId: z.string().regex(PROMPT_SESSION_ID_RE),
});

// Renderer entry points for the per-project "disable Epic worktree
// isolation" UI toggle (lib/epic/epicWorktreeProjectConfig.cjs) — PRD 1035.
const promptSessionsGetWorktreeDisabled = z.object({
  cwd: z.string().min(1).max(4096),
});
const promptSessionsSetWorktreeDisabled = z.object({
  cwd: z.string().min(1).max(4096),
  disabled: z.boolean(),
});

// ──────────────────────────────────────────── Sessions
const sessionsPayload = z.object({
  tabs: z.array(z.object({
    id: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    cwd: z.string().min(1).max(4096),
    label: z.string().max(256),
    presetId: z.string().max(128).nullable(),
  })),
  activeTabId: z.string().max(128).nullable(),
});

// ──────────────────────────────────────────── Workbench layout
// layout:save envelope — validated at the shape level only (version + panel
// id list); `dockview` is dockview's own opaque SerializedDockview blob and
// is intentionally z.unknown() so a dockview library upgrade never fails
// validation on a shape this schema doesn't know about. Zero-panel layouts
// are refused here too (defense in depth — the renderer serializer already
// refuses to call save() with an empty panels list).
const layoutEnvelope = z.object({
  version: z.number().int().min(1),
  panels: z.array(z.string().min(1).max(128)).min(1).max(64),
  dockview: z.record(z.string(), z.unknown()),
}).strict();

// ──────────────────────────────────────────── Schedule
const SCHEDULE_SLUG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SCHEDULE_RUN_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const scheduleSlug = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
});

// reset-job: slug + optional cwd — narrows the match to one project's job
// row so two different projects' slugs that happen to collide (slugs carry
// no cwd salt) don't cross-reset. Mirrors remote.resetJob's own cwd filter
// in scheduler.cjs.
const scheduleResetJob = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  cwd: z.string().min(1).max(4096).optional(),
});

const scheduleReadLog = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  runId: z.string().regex(SCHEDULE_RUN_ID_RE),
});

// PRD write: slug + body (≤256 KiB, matches PRD_WRITE_MAX_BYTES in scheduler.cjs).
const PRD_WRITE_MAX_BYTES = 256 * 1024;
const scheduleWritePrd = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  body: z.string().refine(
    (s) => Buffer.byteLength(s, 'utf8') <= PRD_WRITE_MAX_BYTES,
    `body must be ≤ ${PRD_WRITE_MAX_BYTES} bytes`,
  ),
});

// PRD create (admin API — scheduler_create_prd, PRD 549). This slug is
// deliberately STRICTER than SCHEDULE_SLUG_RE: it becomes a brand-new
// filename segment written to disk by the create route, not a lookup key
// for an existing file, so it excludes '.' and '_' too (matches
// pluginInstall.cjs's slug precedent, minus '/' — this slug must never
// introduce a subdirectory).
const PRD_CREATE_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// title/cwd become frontmatter VALUES (`title: ${title}`) in prdCreate.cjs's
// hand-rolled `key: value` serializer, which — unlike a real YAML
// library — has no escaping. A title/cwd containing '\n' could inject a
// bare `\n---\n` that terminates the frontmatter block early (per
// prdFrontmatter.cjs's `indexOf('\n---')` parse) and smuggle extra
// frontmatter-shaped lines into the body. Block newlines at the boundary
// instead of trying to escape them later.
const NO_NEWLINE_RE = /^[^\r\n]*$/;
// WHO executes a PRD — a persona name (agentLibrary.cjs's PERSONA_NAME_RE),
// distinct from `tag` (the WORK TYPE, above). Not a closed enum here: the
// Agent Library is user-editable, so the actual FK check (does this name
// resolve to a readable persona file) happens at write time in
// prdCreate.cjs's createPrd via prdAgentType.cjs's assertAgentTypeWritable —
// this schema only enforces the name SHAPE.
const PrdAgentTypeSchema = z.string().regex(PERSONA_NAME_RE, 'agent name must be lowercase, hyphenated (e.g. "dev-lead")');
// Shared shape for a `dependsOn` slug entry — schedulerCreatePrd and
// adminUpdatePrd (scheduler_update_prd, PRD 1124) must accept the exact same
// slug shape or an update could write a dependsOn value create would have
// rejected. Array-level constraints (`.max(MAX_DEPENDS_ON)`, `.optional()`)
// stay at each call site since update also allows an explicit empty array to
// CLEAR the dependency, which create has no reason to accept.
const DepSlugSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9][\w.-]*$/);
// Array-level cap shared by every dependsOn field below — a validate PRD in a
// large /develop plan depends on every other slug in the plan, so this must
// stay well above the largest plan size the PRD authoring flow allows.
const MAX_DEPENDS_ON = 100;
// Tool-risk rule strings a PRD is cleared to call — shared by schedulerCreatePrd
// and adminPrdFrontmatterPatch so create and update accept the same shape.
// The rule grammar (toolRiskMarks.parseRule), de-dup and cap are re-checked by
// prdCreate.cjs's normalizeRiskTools on both paths.
const RiskToolsSchema = z.array(z.string().min(1).max(200)).max(20);
// A PRD's optional preflight command — shared by schedulerCreatePrd (hence
// every adminCreatePrds entry) and adminPrdFrontmatterPatch. One gate-syntax
// command; its grammar is re-checked by the PRD library, not here.
const PreflightSchema = z.string().max(500);
// What that preflight waits for, and the last date it may wait — same three
// users. Type and length only; lib/scheduler/waitLimit.cjs owns the rules (its
// limits are tighter, so its clearer message is the one a caller sees).
const WaitsForSchema = z.string().max(500);
const WaitUntilSchema = z.string().max(40);
// Wave-authoring decision (scheduler wave-disposition PRD), shared between
// schedulerCreatePrd (authoring time) and adminPrdFrontmatterPatch (the
// after-the-fact change path) so both can never disagree on what a valid
// disposition value is.
const PrdDispositionSchema = z.enum(['append', 'new-head']);
// String, or a structured criterion { id?, statement, check?: { kind, spec } }.
// Per-kind shape rules live in prd/prdCriteria.cjs (createPrd / prdBodyPatch run them).
const AcceptanceCriteriaSchema = z.array(z.union([
  z.string().min(1).max(2000),
  z.object({
    id: z.string().min(1).max(60).optional(),
    statement: z.string().min(1).max(2000),
    check: z.object({
      kind: z.enum(['command', 'file', 'http', 'gh', 'manual']),
      spec: z.unknown().optional(),
    }).strict().optional(),
  }).strict(),
])).min(1).max(100);
const schedulerCreatePrd = z.object({
  title: z.string().min(1).max(200).regex(NO_NEWLINE_RE, 'must not contain newlines'),
  // Optional (PRD: worktree-cwd Epic-lookup hazard) — when omitted, prdCreate.cjs's
  // createPrd resolves the real project cwd server-side via
  // projectRootResolve.cjs's resolveProjectContext, using originClaudeSessionId/
  // sourcePromptId/originProjectRoot. A call with none of those still fails with
  // a clear "cwd is required" error.
  cwd: z.string().min(1).max(4096).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  estimateMinutes: z.number().int().min(1).max(100000).optional(),
  goal: z.string().min(1).max(20000),
  acceptanceCriteria: AcceptanceCriteriaSchema,
  implementationNotes: z.string().min(1).max(20000),
  outOfScope: z.array(z.string().min(1).max(2000)).max(100).optional(),
  slug: z.string().min(1).max(60).regex(PRD_CREATE_SLUG_RE).optional(),
  // DEPRECATED (PRD 832): accepted for wire-compat but ignored — numbers are
  // strictly unique per project; use dependsOn for ordering.
  parallelGroup: z.number().int().min(1).max(999999).optional(),
  // Explicit ordering (PRD 832): slugs that must complete before this PRD
  // becomes eligible. Written to frontmatter as `dependsOn: [a, b]`.
  dependsOn: z.array(DepSlugSchema).max(MAX_DEPENDS_ON).optional(),
  // Deliberate cross-Epic duplicate: exact NN slugs of other Epics' PRDs that
  // share this PRD's bare slug. createPrd refuses such a duplicate (409) unless
  // this lists every one of them (prdCreate.cjs findCrossEpicDuplicates).
  allowDuplicateOf: z.array(z.string().min(1).max(160).regex(/^\d+-[A-Za-z0-9][\w.-]*$/, 'must be an exact NN-prefixed slug')).max(MAX_DEPENDS_ON).optional(),
  // The earlier PRDs this PRD repairs (PRD prd-fixes-field). Bounds mirror
  // prdCreate.cjs FIXES_MAX / FIX_REASON_MAX; createPrd resolves each prd to an
  // existing NN slug and re-checks the shape (validateFixesShape).
  fixes: z.array(z.object({
    prd: z.string().min(1).max(160),
    missKind: z.enum(/** @type {[string, ...string[]]} */ ([...MISS_KINDS])),
    reason: z.string().min(1).max(200),
  })).min(1).max(20).optional(),
  // Explicit wave-authoring decision (scheduler wave-disposition PRD) — only
  // meaningful (and only stamped) when this PRD joins an Epic that already
  // has incomplete PRDs and lands as a wave root (no dependsOn of its own);
  // createPrd() requires it in that situation for an interactive caller and
  // defaults to 'append' (logged as a default) for a non-interactive one.
  disposition: PrdDispositionSchema.optional(),
  // Artifact-only PRD declaration — cross-field rules enforced in prdCreate.cjs.
  deliverable: z.literal('artifact').optional(),
  artifactPaths: z.array(z.string().min(1).max(1024).regex(NO_NEWLINE_RE, 'must not contain newlines')).max(50).optional(),
  // Tool-risk rule strings this PRD is cleared to call (toolRiskMarks.parseRule
  // grammar, re-checked + de-duplicated in prdCreate.cjs; written as `riskTools`).
  riskTools: RiskToolsSchema.optional(),
  // Read-only, shell-free precondition command in gate syntax (PRD
  // preflight-api-schemas). Passed through unchanged; prdCreate.cjs owns the
  // grammar check and writes it as `preflight` frontmatter.
  preflight: PreflightSchema.optional(),
  waitsFor: WaitsForSchema.optional(),
  waitUntil: WaitUntilSchema.optional(),
  // The mission brief: a loose object here; lib/scheduler/missionBrief.cjs owns
  // its rules, applied by prdCreate.cjs. Create only, never patchable.
  mission: z.record(z.string(), z.unknown()).optional(),
  // An EXISTING Epic's promptSessionId (PRD 748) — NOT a PromptTicket.id.
  // ensureEpic() (epicMint.cjs) joins the Epic whose active-index.json
  // sessions key literally equals this value; the renderer only ever sends
  // PromptTicket.promptSessionId here (see state/chat.ts), never
  // PromptTicket.id — those are distinct fields. Same newline-injection
  // guard as title/cwd since it also becomes a frontmatter value.
  sourcePromptId: z.string().min(1).max(128).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  // Originating tab id (PRD 761) — used at job completion to route a status
  // prompt back into the chat tab that queued this PRD, via
  // enqueueExternalPrompt (PRD 753). Same newline-injection guard.
  sourceTabId: z.string().min(1).max(128).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  // The calling MCP process's own claude session id (scheduler-mcp-server.cjs
  // forwards its inherited SM_CHAT_SESSION_ID env var here when the model
  // omitted sourcePromptId) — never written to frontmatter itself; prdCreate.cjs's
  // createPrd() resolves it against active-index.json to fill sourcePromptId
  // when it matches an existing Epic's claudeSessionId, so a PRD queued from
  // within an Epic's own chat session joins that Epic even if the tool call
  // forgot to pass sourcePromptId explicitly.
  originClaudeSessionId: z.string().min(1).max(128).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  // Trusted project-root hint (SM_PROJECT_ROOT env, stamped by chatRunner.cjs/
  // pty.cjs/scheduler.cjs's job spawn onto the child that ultimately calls this
  // route, forwarded by scheduler-mcp-server.cjs as originProjectRoot) — never
  // written to frontmatter; projectRootResolve.cjs's resolveProjectContext
  // treats it as a higher-priority hint than the caller-supplied cwd, but
  // still loses to a resolved Epic's own project cwd.
  originProjectRoot: z.string().min(1).max(4096).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  // User-selected work-type tag (PRD 774; independence from the parent
  // Epic's own tag confirmed PRD 1041) — deterministic, never LLM-classified.
  // Epic tag and PRD tag draw on the same WorkType vocabulary
  // (lib/prd/workTypeLibrary.cjs) but are independent values; 'discussion' and 'portfolio' are
  // excluded here for the same reason adminPrdFrontmatterPatch excludes it
  // below — a discussion- or portfolio-tagged Epic never reaches PRD authoring.
  tag: PrdWorkTypeSchema.optional(),
  // WHO executes this PRD (persona name, `~/.claude/agents/<name>.md`) —
  // independent of `tag` above. Optional: prdCreate.cjs's buildPrdBody fills
  // in DEFAULT_PRD_AGENT_TYPE ('dev-lead') when omitted.
  agentType: PrdAgentTypeSchema.optional(),
  // Opt-in exclusive-lease flag (PRD 1107): the scheduler dispatches this PRD
  // only once zero other jobs are running machine-wide, and holds every other
  // job off the whole session-slot pool while it runs — for a PRD whose
  // acceptance criteria are wall-clock/timing measurements (frame time,
  // performance fences) that CPU contention from sibling jobs would otherwise
  // invalidate. See prdCreate.cjs's buildPrdBody and schedulerBatch.cjs's
  // pickNextBatch.
  quietMachine: z.boolean().optional(),
  // Commands that prove this PRD is done (gate-and-files-in-PRD-body unit) —
  // rendered verbatim as the `# Gate` body section's ```gate fence and read
  // back by definitionOfDone.cjs's resolveGate/parseChain. ['none'] opts out
  // for docs/config PRDs with no runnable check. Shape-validated (length,
  // chars, no-shell, none-is-alone) by prdGateFiles.cjs's validateGate, not
  // here — this schema only bounds array size and element type.
  gate: z.array(z.string()).min(1).max(10).optional(),
  // Repo-relative files/folders this PRD may change — rendered verbatim as
  // the `# Files` body section. Validated (repo-relative, no .., no globs)
  // by prdGateFiles.cjs's validateFiles, not here.
  files: z.array(z.string()).min(1).max(50).optional(),
});

// Renderer-facing counterpart to adminPrdFrontmatterPatch's dependsOn/
// disposition patch (scheduler wave-disposition PRD) — backs the Scheduler
// UI's "change disposition" action. `dependsOn` is the caller's already-
// computed target (from the SAME backlog tree the UI renders — see
// lib/backlogTree.ts); the main-process handler only validates the rewrite
// is safe (prdDisposition.cjs), never re-derives "the" terminal itself.
// Batch create (createPrdBatch): up to 40 entries, each the exact single-create
// shape. Cross-entry rules (cycles, duplicate slugs, dependsOn naming siblings)
// live in prdCreate.cjs; this only bounds the envelope.
const PRD_BATCH_MAX = 40;
const adminCreatePrds = z.object({
  prds: z.array(schedulerCreatePrd).min(1).max(PRD_BATCH_MAX),
  cwd: z.string().min(1).max(4096).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  originClaudeSessionId: z.string().min(1).max(200).optional(),
  originProjectRoot: z.string().min(1).max(4096).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  sourcePromptId: z.string().min(1).max(128).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
});

const scheduleSetPrdDisposition = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  cwd: z.string().min(1).max(4096).optional(),
  disposition: PrdDispositionSchema,
  dependsOn: z.array(DepSlugSchema).max(MAX_DEPENDS_ON).optional(),
});

// Bulk archive: slug list, capped to limit unbounded retag/archive payloads.
// Optional cwd narrows every slug's directory search to one project (same
// role as scheduler_get_prd/scheduler_update_prd's cwd hint) — omitted, the
// search still spans every candidate PRD dir machine-wide.
const scheduleArchivePrd = z.object({
  slugs: z.array(z.string().regex(SCHEDULE_SLUG_RE)).min(1).max(500),
  cwd: z.string().min(1).max(4096).optional(),
});

const scheduleRetagItem = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  parallelGroup: z.number().int().min(0).max(999).optional(),
  estimateMinutes: z.number().int().min(1).max(100000).optional(),
}).refine(
  (it) => it.parallelGroup !== undefined || it.estimateMinutes !== undefined,
  'at least one of parallelGroup or estimateMinutes is required',
);

const scheduleRetagPrd = z.object({
  items: z.array(scheduleRetagItem).min(1).max(500),
});

// ──────────────────────────────────────────── Admin API — PRD lifecycle (PRD 1024)
//
// GET routes parse their input from URLSearchParams (all values arrive as
// strings), so numeric/array fields aren't accepted here — only slug/cwd/
// epicId/status, matching what a query string can actually carry.
const adminListPrdsQuery = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  epicId: z.string().min(1).max(200).optional(),
  status: z.string().min(1).max(40).optional(),
  // Page size — default 100, hard max 500 so an agent can't accidentally
  // re-request the full unbounded list (PRD: the 353KB/120s-timeout
  // incident this pagination exists to fix). Query strings arrive as text,
  // so these coerce before the int/range checks run.
  limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  offset: z.coerce.number().int().min(0).optional().default(0),
  // 'compact' (default) omits the secondary detail fields (parallelGroup,
  // estimateMinutes, sourcePromptId, epicId, archivedStatus) that aren't
  // needed to answer "what PRDs are there"; 'full' restores them.
  fields: z.enum(['compact', 'full']).optional().default('compact'),
});

// GET /admin/events (lib/telemetry/eventsAdminRoutes.cjs) — cursor read over the
// audit log. `after` is checked by readEventsAfter itself (the route maps its
// rejection to the same 400); `kinds` is a comma-separated list, each entry one
// of auditEvents.cjs's OUTSIDE_EVENT_KINDS; `limit` 1..500 (default applied by
// readEventsAfter when absent).
const OUTSIDE_EVENT_KIND_ENUM = z.enum(/** @type {[string, ...string[]]} */ ([...require('./lib/telemetry/auditEvents.cjs').OUTSIDE_EVENT_KINDS]));
const adminListEventsQuery = z.object({
  after: z.string().max(200).optional(),
  kinds: z.string().min(1).max(1000)
    .transform((v) => v.split(',').map((k) => k.trim()))
    .pipe(z.array(OUTSIDE_EVENT_KIND_ENUM).min(1))
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const adminGetPrdQuery = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  cwd: z.string().min(1).max(4096).optional(),
});

// GET /admin/epics + /admin/epic (lib/epic/epicAdminRoutes.cjs) — read-only
// outside-facing Epic records (lib/epic/epicOutsideRead.cjs). Query strings
// arrive as text, so limit/offset coerce before the int/range checks.
const EPIC_OUTSIDE_STATE_ENUM = z.enum(/** @type {[string, ...string[]]} */ ([...require('./lib/epic/epicOutsideState.cjs').EPIC_OUTSIDE_STATES]));
const adminListEpicsQuery = z.object({
  cwd: z.string().min(1).max(4096),
  state: EPIC_OUTSIDE_STATE_ENUM.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

// GET /admin/agents (lib/persona-macro/agentAdminRoutes.cjs) — read-only
// persona roster; an optional cwd adds each persona's effective model/effort.
const adminListAgentsQuery = z.object({
  cwd: z.string().min(1).max(4096).optional(),
});

// cwd is optional only for a lookup by id: Session Manager then finds the
// Epic among its registered projects (epicOutsideRead.findEpicProject).
const adminGetEpicQuery = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  id: z.string().min(1).max(200).optional(),
  externalRef: z.string().max(1000).optional().transform((v, ctx) => {
    if (v === undefined) return undefined;
    const r = require('./lib/epic/externalRef.cjs').normalizeExternalRef(v);
    if (!r.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: r.error });
      return z.NEVER;
    }
    return r.value;
  }),
  // Opt-in cost receipt: only the query values '1' and 'true' turn it on.
  receipt: z.string().max(10).optional().transform((v) => v === '1' || v === 'true'),
}).refine((v) => (v.id === undefined) !== (v.externalRef === undefined), {
  message: 'exactly one of id or externalRef is required',
}).refine((v) => v.externalRef === undefined || v.cwd !== undefined, {
  message: 'externalRef requires cwd',
});

// Partial frontmatter patch for update-prd — same recognized-key set as
// prdFrontmatter.cjs's parsePrdFile/serializePrdFile round-trip pair. Every
// field optional; the route refuses an empty patch+no-body request via the
// top-level .refine below.
const adminPrdFrontmatterPatch = z.object({
  title: z.string().min(1).max(200).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  cwd: z.string().min(1).max(4096).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  estimateMinutes: z.number().int().min(1).max(100000).optional(),
  parallelGroup: z.number().int().min(0).max(999999).optional(),
  sourcePromptId: z.string().min(1).max(128).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  sourceTabId: z.string().min(1).max(128).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  // 'discussion' and 'portfolio' deliberately excluded: matches prdFrontmatter.cjs's
  // parsePrdFile, which never parses that value for a PRD's tag key (a
  // discussion-tagged Epic never reaches PRD authoring) — see
  // workTypeLibrary.cjs's PrdWorkTypeSchema.
  tag: PrdWorkTypeSchema.optional(),
  // WHO executes this PRD — patchable after creation too, same as `tag`.
  agentType: PrdAgentTypeSchema.optional(),
  // Provenance stamp (PRD-authoring lockdown). Free-text rather than an enum
  // — 'scheduler-api' (create-time) and 'legacy-adopted' (migration/manual
  // adopt) are the two values this codebase writes today, but the field
  // itself is descriptive, not a closed set.
  createdVia: z.string().min(1).max(64).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  issuedAt: z.string().min(1).max(64).regex(NO_NEWLINE_RE, 'must not contain newlines').optional(),
  // Opt-in exclusive-lease flag (PRD 1107) — patchable after creation too,
  // same as every other recognized key here.
  quietMachine: z.boolean().optional(),
  // Explicit ordering (PRD 832), promoted to patchable by PRD 1124 — see
  // prdFrontmatter.cjs's header. An explicit `[]` CLEARS the dependency
  // (updatePrd's array-emptiness check skips writing the key at all); a
  // non-empty array is validated write-time against the SAME resolver
  // (depSlugResolve.cjs) scheduler_create_prd uses, so update and create
  // can never disagree about what a dependsOn entry resolves to.
  dependsOn: z.array(DepSlugSchema).max(MAX_DEPENDS_ON).optional(),
  // Patchable after creation too — the Scheduler UI's "change disposition"
  // action (promote a wave to its own head, or attach it behind another
  // chain) rewrites this alongside dependsOn via the same
  // schedule:set-prd-disposition path (see prdDisposition.cjs).
  disposition: PrdDispositionSchema.optional(),
  // Patchable after creation too, with the SAME shape as create. updatePrd
  // re-checks a non-empty list with normalizeRiskTools; an explicit `[]`
  // removes the key from the PRD file.
  riskTools: RiskToolsSchema.optional(),
  // Patchable after creation too, same shape as create (see PreflightSchema).
  preflight: PreflightSchema.optional(),
  waitsFor: WaitsForSchema.optional(),
  waitUntil: WaitUntilSchema.optional(),
});

const adminUpdatePrd = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  cwd: z.string().min(1).max(4096).optional(),
  frontmatter: adminPrdFrontmatterPatch.optional(),
  body: z.string().refine(
    (s) => Buffer.byteLength(s, 'utf8') <= PRD_WRITE_MAX_BYTES,
    `body must be ≤ ${PRD_WRITE_MAX_BYTES} bytes`,
  ).optional(),
  // Structured section patches, applied via prdBodyPatch.cjs (re-validated and
  // re-rendered). Mutually exclusive with `body` (enforced in updatePrd too).
  gate: z.array(z.string().min(1).max(2000)).min(1).max(50).optional(),
  files: z.array(z.string().min(1).max(1000)).min(1).max(200).optional(),
  acceptanceCriteria: AcceptanceCriteriaSchema.optional(),
}).strict().refine(
  (it) => (it.frontmatter && Object.keys(it.frontmatter).length > 0) || it.body !== undefined
    || it.gate !== undefined || it.files !== undefined || it.acceptanceCriteria !== undefined,
  'at least one of frontmatter, body, gate, files or acceptanceCriteria is required',
).refine(
  (it) => it.body === undefined || (it.gate === undefined && it.files === undefined && it.acceptanceCriteria === undefined),
  'body cannot be combined with gate, files or acceptanceCriteria',
);

// `dependents` (PRD 3499): what happens to pending PRDs that depend on the
// cancelled job — required by remote.cancelJob whenever any exist.
const adminCancelJob = z.object({
  slug: z.string().regex(SCHEDULE_SLUG_RE),
  cwd: z.string().min(1).max(4096).optional(),
  dependents: z.object({
    action: z.enum(['cascade', 'repoint', 'clear']),
    to: z.string().min(1).max(200).optional(),
  }).strict().refine((d) => d.action !== 'repoint' || d.to !== undefined, 'dependents.to is required for action "repoint"').optional(),
});

// ──────────────────────────────────────────── Projects
const ENCODED_SLUG_RE = /^[A-Za-z0-9._-]+$/;

// Consolidated shell "open/reveal" API. One channel (shell:open) replaces the
// former app:open-in-editor / open-file-in-editor / open-in-finder /
// open-in-terminal / open-external + files:open-external / show-in-finder.
// Discriminated on `as`; each variant carries only its own fields. Per-variant
// path/URL guards still run inside the handler (checkInsideHome / http(s) only).
const _pathStr = z.string().min(1).max(4096);
const _editorStr = z.string().max(256).nullable().optional();
const shellOpen = z.discriminatedUnion('as', [
  z.object({ as: z.literal('editor'), cwd: _pathStr, editor: _editorStr }),
  z.object({ as: z.literal('fileInEditor'), path: _pathStr, line: z.number().int().positive().optional(), col: z.number().int().positive().optional(), editor: _editorStr }),
  z.object({ as: z.literal('finder'), cwd: _pathStr }),
  z.object({ as: z.literal('terminal'), cwd: _pathStr }),
  z.object({ as: z.literal('external'), url: _pathStr }),
  z.object({ as: z.literal('openPath'), path: _pathStr }),
  z.object({ as: z.literal('revealPath'), path: _pathStr }),
]);

const archiveProject = z.object({
  encoded: z.string().regex(ENCODED_SLUG_RE).min(1).max(4096),
});

const home = os.homedir();
const setConfigSchema = z.object({
  enabled: z.boolean().optional(),
  offsetMinutes: z.number().int().min(0).max(180).optional(),
  defaultCwd: z.string().max(4096).refine(
    (s) => s === home || s.startsWith(home + path.sep),
    'defaultCwd must be inside home directory'
  ).optional(),
  firePolicy: z.enum(['when-available', 'manual']).optional(),
  utilizationThreshold: z.number().min(0).max(200).optional(),
  utilizationProRate: z.boolean().optional(),
  supervisor: z.object({
    enabled: z.boolean().optional(),
    intervalMinutes: z.number().int().min(5).max(60).optional(),
    maxConcurrentProbes: z.number().int().min(1).max(5).optional(),
    probeStaleThresholdMinutes: z.number().int().min(5).max(30).optional(),
  }).optional(),
}).strict();

// Machine-wide claude -p slot pool cap (sessionSlots.cjs) — deliberately its own
// schema/channel rather than folded into setConfigSchema: it governs the shared
// process pool, not any one project's scheduler config, and its range (0-MAX_SLOTS, 0
// pauses new launches) is the single concurrency control.
const setSessionSlotsSchema = z.object({
  cap: z.number().int().min(0).max(MAX_SLOTS),
}).strict();

// ──────────────────────────────────────────── Agent Library
// agents:save-persona — the Agent entity (Agent/WorkType/Epic/PRD/Job ERD)
// had no boundary validation until this schema; Epic and Job each got theirs
// only after a production incident (see scheduleJobSchema.cjs's header).
// Full field-level rules live in lib/persona-macro/agentPersonaSchema.cjs, mirroring
// AgentPersonaSaveInput (src/preload/api.d.ts) field-for-field.
const agentsSavePersona = AgentPersonaSaveSchema;
const agentsTakeBundledPersona = z.object({ name: PersonaNameSchema }).strict();
const agentsDismissPersonaUpgrade = z.object({ name: PersonaNameSchema, bundledVersion: z.number().int().min(1) }).strict();
// agents:delete-persona — a kebab-case name only; `.strict()` also bars deletePersona's injectable `globalDir`.
const agentsDeletePersona = z.object({ name: PersonaNameSchema }).strict();
const agentsRetirePersona = z.object({ name: PersonaNameSchema }).strict();
const agentsDismissPersonaRetire = z.object({ name: PersonaNameSchema }).strict();
// agents:reset-default-config takes no payload; a stray key is refused.
const agentsResetDefaultConfig = z.object({}).strict();
// claudeConfig:read / claudeConfig:patch — mirrors ClaudeConfigReadInput /
// ClaudeConfigPatchInput (src/preload/api.d.ts). fileId comes from the registry in
// lib/claudeConfig.cjs; `value` absent => delete the key.
const CLAUDE_CONFIG_FILE_IDS = /** @type {[string, ...string[]]} */ (Object.keys(require('./lib/claudeConfig.cjs').REGISTRY));
const claudeConfigBase = {
  fileId: z.enum(CLAUDE_CONFIG_FILE_IDS),
  scope: z.enum(['user', 'project', 'local']),
  cwd: z.string().min(1).max(4096).nullish(),
};
const claudeConfigRead = z.object(claudeConfigBase).strict();
const claudeConfigPatch = z.object({
  ...claudeConfigBase,
  keyPath: z.array(z.string().min(1).max(256)).min(1).max(8),
  value: z.unknown().optional(),
}).strict();
// toolRisk:read / toolRisk:write — mirrors ToolRiskReadInput / ToolRiskWriteInput
// (src/preload/api.d.ts). Rule/mark validity is toolRiskMarks.cjs's job (so its
// error text reaches the UI); here only the shape is pinned.
const toolRiskBase = {
  scope: z.enum(['user', 'project']),
  cwd: z.string().min(1).max(4096).nullish(),
};
const toolRiskRead = z.object(toolRiskBase).strict();
const toolRiskWrite = z.object({
  ...toolRiskBase,
  marks: z.record(z.string().max(1024), z.unknown()),
  interactive: z.boolean().optional(),
}).strict();
// mcp:check-server — names WHICH configured server to check, never its config:
// main reads that from disk (lib/mcpToolsProbe.cjs checkConfiguredMcpServer), so
// the renderer can't make main spawn a command of its choosing. A project server
// needs its project's absolute cwd, a plugin server its installed key; neither
// field moves a server of another source.
const PLUGIN_KEY_RE = /^[a-z0-9][a-z0-9._\-]*@[a-z0-9][a-z0-9._\-]*$/i; // name@marketplace, as in installed_plugins.json
const mcpCheckServer = z.object({
  source: z.enum(['user', 'project', 'plugin']),
  name: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096).refine((s) => path.isAbsolute(s), 'cwd must be absolute').optional(),
  pluginKey: z.string().regex(PLUGIN_KEY_RE).max(256).optional(),
}).strict()
  .refine((p) => p.source !== 'project' || p.cwd !== undefined, 'a project server needs its cwd')
  .refine((p) => p.source !== 'plugin' || p.pluginKey !== undefined, 'a plugin server needs its pluginKey');
const macrosSave = MacroSaveSchema;
const macrosDelete = MacroDeleteSchema;
const macrosSetProject = MacroSetProjectSchema;
const macrosRemoveFromProject = MacroRemoveFromProjectSchema;
// A voice library id: the one shared pattern, voiceLibrary.VOICE_ID_RE.
const voiceLibraryId = z.string().regex(VOICE_ID_RE);
// Background macro job (macroJobIpc.cjs): press a built-in macro or project Video tool as a scheduler PRD inside an existing Epic.
const macrosDispatchJob = z.object({
  cwd: z.string().min(1).max(4096),
  macroId: z.string().min(1).max(128),
  epicId: z.string().min(1).max(200),
  extraInstructions: z.string().max(4000).optional(),
  // A project Video tool's input values. No `review` key: an unknown key is
  // stripped, so only the main-side review-decision IPC can pass a decision.
  inputValues: z.record(z.string().max(128), z.string().max(4000))
    .refine((o) => Object.keys(o).length <= 20, 'at most 20 input values')
    .optional(),
  effort: z.enum(/** @type {[string, ...string[]]} */ ([...PRD_EFFORT_LEVELS])).optional(),
  // A Demo Video press asking for the review stage before the final save.
  reviewStage: z.boolean().optional(),
  // A project Video tool press's picked library voice; beats the tool's default voiceId.
  // Omitted = the tool default, else the persona voice, else the kit default.
  voiceId: voiceLibraryId.optional(),
});
const macrosJobStatus = z.object({ cwd: z.string().min(1).max(4096) });
// Dashboard "Needs you" (lib/feedback-remote/needsYouIpc.cjs): list takes no payload; answer
// names one item + the chosen option. needsYouStore.cjs re-validates app/id and the option.
const needsYouList = z.object({}).strict().optional();
const needsYouAnswer = z.object({
  app: z.string().min(1).max(40),
  id: z.string().min(1).max(200),
  answer: z.string().min(1).max(80),
}).strict();
// Tool-risk 'confirm' answer (needsYouIpc.cjs 'scheduler:confirm-tool'): the tool + sha256 args
// digest name the Needs-you item; approved picks Approve / Deny (toolClearance.answerConfirmation).
const schedulerConfirmTool = z.object({
  tool: z.string().min(1).max(300),
  argsDigest: z.string().regex(/^[0-9a-f]{64}$/, 'argsDigest must be a sha256 hex digest'),
  approved: z.boolean(),
}).strict();

// ──────────────────────────────────────────── Memory tool (Bundle C, cycle 3)
// Workspace-scoped markdown store at ~/.claude/projects/<ws>/memory/.
// Slug regex is shared with memoryTool.cjs/memoryAggregate.cjs via lib/memorySlug.cjs;
// workspace regex matches encodeWorkspace() output (alphanumeric + dash) plus 'default'.
const MEMORY_WORKSPACE_RE = /^[a-zA-Z0-9-_]{1,256}$/;
const { MEMORY_SLUG_RE } = require('./lib/memorySlug.cjs');
// 1 MiB hard cap — matches MAX_FILE_BYTES in memoryTool.cjs.
const MEMORY_MAX_BYTES = 1024 * 1024;

// Optional native-dir addressing: `cwd` selects Claude Code's own workspace dir
// (git root + autoMemoryDirectory); `agent` selects native subagent memory.
const MEMORY_CWD = z.string().max(4096).optional();
const MEMORY_AGENT = z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  scope: z.enum(['user', 'project', 'local']),
}).strict().optional();

const memoryList = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict();

const memoryRead = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  name: z.string().regex(MEMORY_SLUG_RE),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict();

const memoryWrite = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  name: z.string().regex(MEMORY_SLUG_RE),
  content: z.string().max(MEMORY_MAX_BYTES),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict();

const memoryDelete = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  name: z.string().regex(MEMORY_SLUG_RE),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict();

const memoryCreate = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  name: z.string().regex(MEMORY_SLUG_RE),
  description: z.string().max(2048).optional(),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict();

// memory:stale — deterministic staleness scorer (PRD 601). `cwd`, when given,
// is only used for the dead-ref existence check and is re-validated via
// config.validatePath in memoryTool.cjs before use.
const memoryStale = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  cwd: z.string().max(4096).optional(),
  agent: MEMORY_AGENT,
}).strict();

// memory:verify/archive/restore/listArchived — Memory Explorer actions (ask/proposeFix wrap memoryNamed below).
const memoryNamed = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  name: z.string().regex(MEMORY_SLUG_RE),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict();
const memoryVerify = memoryNamed;
const memoryArchive = memoryNamed;
const memoryRestore = memoryNamed;
const memoryListArchived = memoryList;

// memory:ask / memory:proposeFix receive the renderer's raw single object
// ({ question|name, target, contextName? }) from BOTH the Electron preload and
// the relay remote (remoteApi.ts forwards positionally). Flatten `target`'s
// truthy addressing keys onto the top level (target wins) and drop a falsy
// contextName, so askMemory/proposeFix see the same flat payload as before.
// A target carrying any other key (or a non-object target) is left in place
// so the inner .strict() schema rejects it.
const MEMORY_TARGET_KEYS = ['workspace', 'cwd', 'agent'];
/** @param {unknown} input */
function flattenMemoryTarget(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const { target, ...rest } = /** @type {Record<string, unknown>} */ (input);
  if (!rest.contextName) delete rest.contextName;
  if (target === undefined || target === null) return rest;
  if (typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).some((k) => !MEMORY_TARGET_KEYS.includes(k))) {
    return { ...rest, target };
  }
  const t = /** @type {Record<string, unknown>} */ (target);
  for (const k of MEMORY_TARGET_KEYS) if (t[k]) rest[k] = t[k];
  return rest;
}
const memoryProposeFix = z.preprocess(flattenMemoryTarget, memoryNamed);
const memoryAsk = z.preprocess(flattenMemoryTarget, z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE).optional(),
  question: z.string().min(1).max(4000),
  contextName: z.string().regex(MEMORY_SLUG_RE).optional(),
  cwd: MEMORY_CWD,
  agent: MEMORY_AGENT,
}).strict());

const memoryAgents = z.object({
  cwd: MEMORY_CWD,
}).strict();

// memory:aggregate — Memory Clusters (PRD 356). `workspace` here is already
// the encoded cwd slug (memoryAggregate.cjs reads directly from
// ~/.claude/projects/<workspace>/memory/), same regex as the other memory:*
// handlers. `refresh: true` is the cost gate that fires the single claude -p
// clustering pass; falsy returns the cached result. `cwd` (PRD 1389,
// optional — same shape as memory:stale's) addresses the per-project cache
// at <cwd>/session-manager-operations/memory-clusters/clusters.json;
// absent/invalid cwd just disables caching for that call.
const memoryAggregate = z.object({
  workspace: z.string().regex(MEMORY_WORKSPACE_RE),
  refresh: z.boolean().optional(),
  cwd: z.string().max(4096).optional(),
}).strict();

// ──────────────────────────────────────────── Project Brief (PRD 837)
// cwd is validated for real via config.cjs's validatePath (allowedRoots =
// home dir) at first fs access in projectBrief.cjs — this schema only bounds
// the wire shape.
const PROJECT_BRIEF_BLOCK = z.enum(['what', 'conventions']);
const projectBriefCwd = z.object({
  cwd: z.string().min(1).max(4096),
}).strict();

// ──────────────────────────────────────────── Delegation readiness
// Shared by app:delegation-readiness, app:install-prd-write-guard,
// app:install-destructive-git-guard and app:install-inline-implementation-guard
// — all four take exactly { cwd }.
const delegationReadinessCwd = z.object({
  cwd: z.string().min(1).max(4096),
}).strict();

// app:create-project-folder — name semantics (separators, '..') are checked in
// lib/projectFolder.cjs, not here.
const appCreateProjectFolder = z.object({
  parentDir: z.string().min(1).max(4096),
  name: z.string().min(1).max(255),
}).strict();

// ──────────────────────────────────────────── Agent persona body (New Epic AIM)
const agentsGetPersonaBody = z.object({
  cwd: z.string().min(1).max(4096),
  name: z.string().min(1).max(200),
}).strict();

// ──────────────────────────────────────────── Effective model info (PRD: what-will-this-run-as)
const agentsResolveModelInfo = z.object({
  cwd: z.string().min(1).max(4096),
  agentType: z.string().min(1).max(200).optional(),
}).strict();

// ──────────────────────────────────────────── Live model/effort catalog (modelCatalog.cjs)
const modelsCatalog = z.object({
  cwd: z.string().optional(),
  force: z.boolean().optional(),
}).strict();

// ──────────────────────────────────────────── Epic launch model (PRD: unify-epic-model-resolution)
// Terminal's (EpicTerminalPane.tsx) call into agentModelResolve.cjs's
// resolveEpicModel — the same launch-model authority chatRunner.cjs's Chat
// path calls in-process, reached here over IPC since the renderer has no fs.
const agentsResolveEpicModel = z.object({
  cwd: z.string().min(1).max(4096),
  claudeSessionId: z.string().min(1).max(200),
}).strict();
const agentsResolveEpicEffort = agentsResolveEpicModel;

// agents:armory — gear read model; cwd optional (global gear only when absent).
const agentsArmory = z.object({
  cwd: z.string().min(1).max(4096).optional(),
}).strict();

// agents:list-missions — cwd optional (shipped missions only when absent).
const agentsListMissions = z.object({
  cwd: z.string().min(1).max(4096).optional(),
}).strict();

// agents:context-start — no agentType = sessions started without an agent.
const agentsContextStart = z.object({
  cwd: z.string().min(1).max(4096),
  agentType: z.string().min(1).max(200).optional(),
}).strict();

// ──────────────────────────────────────────── Project Pages (PRD 932)
// Same validation split as projectBriefCwd above: real path validation is
// config.cjs's validatePath at first fs access in projectPages.cjs.
const projectPagesCwd = z.object({
  cwd: z.string().min(1).max(4096),
}).strict();

// project-pages:md-network — cwd only. History folders come from the tracked
// .session-manager.json mdNetwork.history and the census heuristic; the IPC
// carries no folder overrides (.strict() rejects recordFolders/docFolders).
const projectPagesMdNetwork = z.object({
  cwd: z.string().min(1).max(4096),
}).strict();

// project-pages:md-review — cwd plus optional Epic ids whose plan-records/<id>/
// + legacy reviews/validation/<id>/ folders to list. Ids are joined onto fs; the
// slug regex (same as lib/mdReviewRecord.cjs EPIC_ID_RE) is load-bearing.
const projectPagesMdReview = z.object({
  cwd: z.string().min(1).max(4096),
  epicIds: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/)).max(50).optional(),
}).strict();

// ──────────────────────────────────────────── Project Home admin route
// Real path validation is projectRootResolve.cjs + config.cjs's validatePath;
// html content limits live in projectHomeAdminRoutes.cjs's validateHomeHtml.
const projectHomeAdminWriteBody = z.object({
  cwd: z.string().min(1).max(4096),
  html: z.string(),
}).strict();

// Mirrors projectHomeAdminWriteBody; content limits (network-check rejections,
// size cap, duration meta) live in projectHomeAdminRoutes.cjs's validateDemoVideoHtml.
const projectDemoVideoAdminWriteBody = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  html: z.string(),
}).strict();

// ──────────────────────────────────────────── Project Home library entries
// One id rule for every library entry; '_character' starts with '_' so it can
// never match.
const ENTRY_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const entryId = z.string().regex(ENTRY_ID_RE);
// Project Video review step (project-pages/videoReviewIpc.cjs): renderer IPC only.
const projectVideosReviewList = z.object({ cwd: z.string().min(1).max(4096) }).strict();
// 'Edit script & rebuild' for a finished entry: the owner's video-script/v1 JSON + build-pass picks.
const projectVideosRebuildWithScript = z.object({
  cwd: z.string().min(1).max(4096),
  entryId,
  script: z.string().min(2).max(32000),
  style: z.string().min(1).max(80).optional(),
  voice: z.string().max(80).optional(),
  savedStyle: z.string().regex(ENTRY_ID_RE).optional(),
}).strict();

const projectVideosReviewDecide = z.object({
  cwd: z.string().min(1).max(4096),
  entryId,
  decision: z.enum(['approve', 'changes', 'cancel']),
  note: z.string().max(2000).optional(),
  // Video Studio approve only: the owner's edited video-script/v1 JSON (built verbatim), and the
  // build-pass Look / Voice picks made after the draft.
  script: z.string().min(2).max(32000).optional(),
  style: z.string().min(1).max(80).optional(),
  voice: z.string().max(80).optional(),
  // A saved style id (videoStyles.cjs, ENTRY_ID_RE): the build matches that saved look.
  savedStyle: z.string().regex(ENTRY_ID_RE).optional(),
}).strict();
const projectVideosReviewRetry = z.object({ cwd: z.string().min(1).max(4096), entryId }).strict();
// Saved video styles (project-pages/videoStylesIpc.cjs): renderer IPC only.
const projectVideosStylesList = z.object({ cwd: z.string().min(1).max(4096) }).strict();
const projectVideosStylesSave = z.object({
  cwd: z.string().min(1).max(4096),
  name: z.string().min(1).max(200),
  base: z.string().min(1).max(80),
  referenceEntryId: entryId,
}).strict();
const projectVideosStylesDelete = z.object({ cwd: z.string().min(1).max(4096), id: entryId }).strict();
// 'Scripts may run Demo Video' switch (project-pages/videoScriptSwitchIpc.cjs): renderer IPC only,
// the human-click writer (by.via 'ui').
const videosScriptSwitchGet = z.object({ cwd: z.string().min(1).max(4096) }).strict();
const videosScriptSwitchSet = z.object({ cwd: z.string().min(1).max(4096), enabled: z.boolean() }).strict();
// Voices screen (project-pages/voicesIpc.cjs): renderer IPC only — the sole writer of
// voice approvals and deletions. voiceId follows voiceLibrary.VOICE_ID_RE (voiceLibraryId, declared
// above macrosDispatchJob); text is TEXT_MAX (300).
const voicesList = z.object({ cwd: z.string().min(1).max(4096) }).strict();
const voicesPreview = z.object({
  cwd: z.string().min(1).max(4096),
  voiceId: voiceLibraryId,
  text: z.string().min(1).max(300),
}).strict();
const voicesApprove = z.object({ cwd: z.string().min(1).max(4096), voiceId: voiceLibraryId }).strict();
const voicesUnapprove = z.object({ cwd: z.string().min(1).max(4096), voiceId: voiceLibraryId }).strict();
const voicesDelete = z.object({ cwd: z.string().min(1).max(4096), voiceId: voiceLibraryId }).strict();
const projectVideoReportFields = {
  lufs: z.number().nullable(),
  truePeakDb: z.number().nullable(),
  speechS: z.number().nullable(),
  readingGrade: z.number().nullable(),
  checks: z.array(z.object({
    id: z.string().max(60),
    ok: z.boolean(),
    detail: z.string().max(300),
  }).strict()).max(60),
};
// One list for every saved-video kind, so the meta and the admin write body cannot drift.
const PROJECT_VIDEO_KINDS = /** @type {const} */ (['project-demo', 'blog-post', 'feature', 'episode', 'tiktok', 'marketing', 'real-content']);
const projectVideoKind = z.enum(PROJECT_VIDEO_KINDS);
const projectVideoMeta = z.object({
  id: entryId,
  title: z.string().min(1).max(120),
  kind: projectVideoKind,
  target: z.string().max(300).optional(),
  // From the document's sm-demo-aspect tag; absent on older entries (treat as '16:9').
  aspect: z.enum(['16:9', '9:16']).optional(),
  // TikTok post copy; absent on every other kind and on older entries.
  post: z.object({
    caption: z.string().min(1).max(150),
    audience: z.string().min(1).max(200),
  }).strict().optional(),
  style: z.string().max(40),
  lengthS: z.number().int().min(5).max(300),
  createdAt: z.string().datetime(),
  character: z.string().max(80).nullable(),
  sources: z.array(z.object({
    claim: z.string().max(300),
    source: z.string().max(600),
    ref: z.string().max(300),
  }).strict()).max(40),
  report: z.object({ ...projectVideoReportFields, bytes: z.number().int() }).strict(),
  macroVersion: z.number().int().min(0),
  seedVersion: z.number().int().min(0),
  model: z.string().max(60),
  effort: z.string().max(60),
}).strict();
const projectPagesEntryKind = z.enum(['knowledge', 'video']);
const projectPagesRename = z.object({
  cwd: z.string().min(1).max(4096),
  kind: projectPagesEntryKind,
  id: entryId,
  title: z.string().min(1).max(120),
}).strict();
const projectPagesDelete = z.object({
  cwd: z.string().min(1).max(4096),
  kind: projectPagesEntryKind,
  id: entryId,
}).strict();
const projectPageMeta = z.object({
  id: entryId,
  title: z.string().min(1).max(120),
  topic: z.string().max(120),
  createdAt: z.string().datetime(),
  model: z.string().max(60),
}).strict();
const projectPageAdminWriteBody = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  pageId: entryId,
  title: z.string().min(1).max(120),
  topic: z.string().max(120).optional(),
  html: z.string(),
}).strict();
// Server stamps id, createdAt and report.bytes.
const projectVideoAdminWriteBody = z.object({
  cwd: z.string().min(1).max(4096).optional(),
  videoId: entryId,
  title: z.string().min(1).max(120),
  kind: projectVideoKind,
  lengthS: z.number().int().min(5).max(300),
  html: z.string(),
  meta: projectVideoMeta.omit({ id: true, createdAt: true }).extend({
    report: z.object(projectVideoReportFields).strict(),
  }),
  // Optional MP4 + poster export, base64-encoded; top level, never inside meta.
  exports: z.object({
    mp4Base64: z.string().min(1),
    posterBase64: z.string().min(1),
  }).strict().optional(),
}).strict();

const projectBriefSetPin = z.object({
  cwd: z.string().min(1).max(4096),
  block: PROJECT_BRIEF_BLOCK,
  pinned: z.boolean(),
}).strict();
// Hand-edit patch. Only bounds the wire shape (sizes + which keys exist);
// per-field shape is enforced by projectBriefCore.validateUpdateField so the
// rule lives in one unit-tested place. At least one key is required.
const PROJECT_BRIEF_TEXT = z.string().max(20_000);
const projectBriefUpdate = z.object({
  cwd: z.string().min(1).max(4096),
  patch: z.object({
    purpose: PROJECT_BRIEF_TEXT.optional(),
    what: z.array(PROJECT_BRIEF_TEXT).max(50).optional(),
    conventions: z.array(PROJECT_BRIEF_TEXT).max(100).optional(),
    areas: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    scope: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
  }).strict().refine((p) => Object.keys(p).length > 0, { message: 'patch is empty' }),
}).strict();

// ──────────────────────────────────────────── Prompt session transcript
// (durable full-text turn store, PRD 863). cwd/epicId are only bounded for
// wire shape here — real path safety is config.cjs's validatePath/
// validateWrite inside promptSessionTranscript.cjs.
const PROMPT_SESSION_EPIC_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const PROMPT_SESSION_TRANSCRIPT_ROLE = z.enum(['user', 'assistant']);
const promptSessionTranscriptAppend = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_EPIC_ID_RE),
  role: PROMPT_SESSION_TRANSCRIPT_ROLE,
  text: z.string().max(2_000_000),
  at: z.string().max(64).optional(),
  eventId: z.string().max(128).optional(),
}).strict();
const promptSessionTranscriptRead = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_EPIC_ID_RE),
  limit: z.number().int().positive().max(10_000).optional(),
}).strict();

// ──────────────────────────────────────────── Epic delegation stats
// (derived-at-read-time "PRDs queued vs inline edits" counter surfaced on
// the Epic card). claudeSessionId is optional — a proposed Epic that never
// started chatting has none, and the computation just reports 0 inline
// edits rather than throwing.
const epicDelegationStatsGet = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().regex(PROMPT_SESSION_EPIC_ID_RE),
  claudeSessionId: z.string().max(128).optional().nullable(),
}).strict();

// ──────────────────────────────────────────── Audit log (renderer Epic
// lifecycle trace, PRD 940). Kind allowlist is enforced HERE, main-side — the
// renderer cannot write arbitrary kinds through this channel, only the
// Epic lifecycle transitions it emits from promptSessions.ts.
const AUDIT_LOG_KIND = z.enum([
  'epic_create',
  'epic_approve',
  'epic_complete',
  'epic_delete',
  'epic_resume',
  'epic_duplicate',
  'epic_draft_update',
]);
const auditLogAppend = z.object({
  kind: AUDIT_LOG_KIND,
  cwd: z.string().min(1).max(4096),
  epicId: z.string().min(1).max(256),
  source: z.string().min(1).max(256),
}).strict();

// ──────────────────────────────────────────── Exchanges (PRD 324 read path)
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const exchangesList = z.object({
  cwd: z.string().min(1).max(4096),
  sessionId: z.string().regex(SESSION_ID_RE).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).max(100000).optional(),
}).strict();

// ──────────────────────────────────────────── Files (duplicate)
// files:duplicate — the rest of files:* keeps its schemas local to files.cjs;
// this one lives here per PRD 638 so it's reusable without importing files.cjs.
const filesDuplicate = z.object({ path: z.string().min(1).max(4096) });

// files:save-binary — binary-safe atomic write (formerly browser:save-binary,
// re-homed off the Browser tab). Mirrors the retired browserSaveBinary shape.
const filesSaveBinary = z.object({
  path: z.string().min(1).max(4096),
  base64: z.string().min(1).max(50_000_000),
  // Single-writer law (lib/opsOwnership.cjs) — required for ops-root paths.
  writer: z.string().min(1).max(64).optional(),
});

// ──────────────────────────────────────────── Doc Edit (PRD 638 rewrite runner)
// docedit:run — consumed by docEdit.cjs's registerDocEditHandlers.
const docEditRun = z.object({
  path: z.string().min(1).max(4096),
  before: z.string().min(1).max(8000),
  instruction: z.string().min(1).max(2000),
  // 60000 is the intended document-context budget; the extra headroom
  // accommodates truncateDocumentText's head+tail+marker overhead (~60041
  // chars worst case) so an already-truncated payload never gets rejected.
  documentText: z.string().max(60100).optional(),
}).strict();

// docedit:run-in-session — consumed by docEdit.cjs's docEditViaSession (PRD 680: route a doc
// edit into an already-open, currently-idle chat session instead of an isolated claude -p).
const docEditRunInSession = docEditRun.omit({ path: true }).extend({
  tabId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096),
  requestId: z.string().min(1).max(128),
}).strict();

// ──────────────────────────────────────────── Chat runner (PRD 319)
// Prompt cap: 100 KiB. Matches a generous interactive message budget while
// preventing accidental megabyte pastes from reaching claude -p.
const CHAT_PROMPT_MAX_BYTES = 100 * 1024;

const chatRun = z.object({
  tabId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  // Non-empty; capped so a malformed renderer can't spawn a 100 MB child argv.
  prompt: z.string().min(1).refine(
    (s) => Buffer.byteLength(s, 'utf8') <= CHAT_PROMPT_MAX_BYTES,
    `prompt must be ≤ ${CHAT_PROMPT_MAX_BYTES} bytes`,
  ),
  cwd: z.string().min(1).max(4096),
  resume: z.boolean().optional().default(false),
  // Originating PromptTicket.id (PRD 748) when this run was dequeued from a
  // tab's prompt queue — absent for a fresh manual send with no ticket.
  promptId: z.string().min(1).max(128).optional(),
  // Who authored this send. Only 'human' is auto-approve evidence for
  // crossProjectFeedback; absent or any other value is treated as not-human.
  // 'question-reply' = a Needs-you question-card reply; its structured
  // questionReply keeps agent-written question text apart from the human's answers.
  origin: z.enum(['human', 'external', 'inbound-proposal', 'question-reply']).optional(),
  questionReply: z.object({
    questions: z.array(z.string().min(1).max(4000)).min(1).max(20),
    answers: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('answer'), text: z.string().min(1).max(4000) }).strict(),
      z.object({ kind: z.literal('delegate'), note: z.string().max(4000).optional() }).strict(),
      z.object({ kind: z.literal('approve'), note: z.string().max(4000).optional() }).strict(),
    ])),
  }).strict().optional(),
}).refine(
  (v) => !v.questionReply || v.questionReply.answers.length === v.questionReply.questions.length,
  { message: 'questionReply.answers length must equal questions length', path: ['questionReply'] },
).refine(
  (v) => v.origin !== 'question-reply' || !!v.questionReply,
  { message: "origin 'question-reply' requires questionReply", path: ['questionReply'] },
);

const chatCancel = z.object({
  tabId: z.string().min(1).max(128),
});

const chatClassifyTicket = z.object({
  text: z.string().min(1).refine(
    (s) => Buffer.byteLength(s, 'utf8') <= CHAT_PROMPT_MAX_BYTES,
    `text must be ≤ ${CHAT_PROMPT_MAX_BYTES} bytes`,
  ),
  cwd: z.string().min(1).max(4096).optional(),
});

// External-caller entry point (admin HTTP route + MCP tool + web-remote
// command, PRD 753) — pushes a prompt into an already-open tab's chat queue
// from outside the renderer. tabId only (no sessionId/cwd): those are
// resolved renderer-side from useSessions, same as the AC requires.
const chatExternalSend = z.object({
  tabId: z.string().min(1).max(128),
  prompt: z.string().min(1).refine(
    (s) => Buffer.byteLength(s, 'utf8') <= CHAT_PROMPT_MAX_BYTES,
    `prompt must be ≤ ${CHAT_PROMPT_MAX_BYTES} bytes`,
  ),
});

// Phone remote's cmd:chat:send — chatExternalSend plus up to 6 images (saved
// as Epic attachments by epicAttachments.cjs). Prompt may be empty when at
// least one image is sent. Deep validation (magic bytes, decoded size) is
// saveChatImages' job; this bounds the wire shape.
const remoteChatImage = z.object({
  name: z.string().min(1).max(128),
  mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  data: z.string().min(1).max(4200000),
});

const remoteChatSend = z.object({
  tabId: z.string().min(1).max(128),
  prompt: z.string().refine(
    (s) => Buffer.byteLength(s, 'utf8') <= CHAT_PROMPT_MAX_BYTES,
    `prompt must be ≤ ${CHAT_PROMPT_MAX_BYTES} bytes`,
  ),
  images: z.array(remoteChatImage).max(6).optional(),
}).refine(
  (v) => v.prompt.trim().length > 0 || (Array.isArray(v.images) && v.images.length > 0),
  { message: 'prompt or at least one image is required', path: ['prompt'] },
);

// Renderer's report of what it did with a `chat:external-send` (mirrors
// ChatExternalSendResult in preload/api.d.ts).
const chatNoteQueuedHumanPrompt = z.object({
  sessionId: z.string().min(1).max(128),
  prompt: z.string().min(1).refine(
    (s) => Buffer.byteLength(s, 'utf8') <= CHAT_PROMPT_MAX_BYTES,
    `prompt must be ≤ ${CHAT_PROMPT_MAX_BYTES} bytes`,
  ),
}).strict();

// externalTabId: set only for an external ticket, which has no ledger entry.
const chatNoteQueuedHumanPromptRemoved = chatNoteQueuedHumanPrompt.extend({
  externalTabId: z.string().min(1).max(128).optional(),
}).strict();

const chatExternalSendResult = z.object({
  requestId: z.string().min(1).max(64),
  disposition: z.enum(['sent', 'queued', 'refused']),
  reason: z.enum(['terminal-attached', 'completed', 'unknown-target', 'empty-prompt']).optional(),
});

// Renderer's report of what it did with a chat:external-new-session that
// carried a requestId (POST /admin/macros/run). Mirrors
// ChatExternalNewSessionResult in preload/api.d.ts.
const chatExternalNewSessionResult = z.object({
  requestId: z.string().min(1).max(64),
  ok: z.boolean(),
  epicId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).optional(),
  error: z.string().max(500).optional(),
  // The background build the renderer queued for a scripted job press
  // (Demo Video): its Project Home entry id, slug and stage.
  entryId: entryId.optional(),
  slug: z.string().min(1).max(200).optional(),
  stage: z.enum(['review', 'final']).nullable().optional(),
}).strict();

// Phone drill-down reads. cwd is re-checked against the open tabs in
// webRemote.cjs; sessionKey becomes a transcript filename lookup so it is
// restricted to a session-id charset (no '/', so no traversal).
const remoteProjectSessions = z.object({ cwd: z.string().min(1).max(4096) });
const remoteSessionTranscript = z.object({
  cwd: z.string().min(1).max(4096),
  sessionKey: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  limit: z.number().int().min(1).max(100).optional(),
  before: z.number().int().min(0).max(10000).optional(),
});
// One Epic's PRD list (slug/title/status projection only, never bodies).
const remoteSessionPrds = z.object({
  cwd: z.string().min(1).max(4096),
  epicId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
});

// Phone-initiated new Session. cwd/agentName are re-checked against the open
// tabs / persona list in webRemote.cjs before anything touches the filesystem.
const remoteSessionCreate = z.object({
  cwd: z.string().min(1).max(4096),
  agentName: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  tag: EpicTagSchema,
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).refine(
    (s) => Buffer.byteLength(s, 'utf8') <= CHAT_PROMPT_MAX_BYTES,
    `prompt must be ≤ ${CHAT_PROMPT_MAX_BYTES} bytes`,
  ),
  macroId: MacroDeleteSchema.shape.id.optional(),
  inputs: z.record(MacroInputSchema.shape.name, z.string().max(2000))
    .refine((o) => Object.keys(o).length <= 20, 'too many inputs')
    .optional(),
});

// ──────────────────────────────────────────── Web Remote
// OTP is 8 uppercase alphanumeric chars (case-insensitive entry, normalised to upper in handler).
const WEB_REMOTE_OTP_RE = /^[A-Z0-9]{8}$/i;
const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const webRemotePair = z.object({
  otp: z.string().regex(WEB_REMOTE_OTP_RE),
}).strict();

const webRemoteRevokeDevice = z.object({
  deviceId: z.string().regex(DEVICE_ID_RE),
}).strict();

// Optional payload: omit (undefined) to confirm the single pending client.
const webRemoteConfirmSas = z.object({
  clientKey: z.string().max(64).optional(),
}).strict().optional();

// Paired services (servicePairings.cjs). scope names the service MCP tools the
// store validates against its own SERVICE_TOOL_NAMES; these bounds refuse junk early.
const WEB_REMOTE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const webRemoteServicePairStart = z.object({
  name: z.string().min(1).max(64).regex(/^[^\r\n]+$/),
  homeCwd: z.string().min(1).max(4096),
  scope: z.array(z.string().min(1).max(64)).min(1).max(16),
  projectRoot: z.string().min(1).max(4096).optional(),
}).strict();
const webRemoteServiceConfirmSas = z.object({
  pairingId: z.string().regex(WEB_REMOTE_UUID_RE),
  sas: z.string().regex(/^[0-9]{6}$/),
}).strict();
const webRemoteServicePairCancel = z.object({
  pairingId: z.string().regex(WEB_REMOTE_UUID_RE),
}).strict();
const webRemoteServiceRevoke = z.object({
  serviceId: z.string().regex(WEB_REMOTE_UUID_RE),
}).strict();
const webRemoteServiceSetStartWork = z.object({
  serviceId: z.string().regex(WEB_REMOTE_UUID_RE),
  targets: z.array(z.string().min(1).max(4096)).max(200),
}).strict();
const webRemoteRelayClientRevoke = z.object({
  clientId: z.string().uuid(),
}).strict();

const webRemoteAuditTail = z.object({
  lines: z.number().int().min(1).max(500).optional(),
}).strict();

// ──────────────────────────────────────────── History
const DATE_YYYY_MM_DD = /^\d{4}-\d{2}-\d{2}$/;

const historyAggregate = z.object({
  fromDate: z.string().regex(DATE_YYYY_MM_DD).optional(),
  toDate: z.string().regex(DATE_YYYY_MM_DD).optional(),
}).nullish();

const historyDashboard = z.object({
  rangeDays: z.union([z.literal(30), z.literal(60), z.literal(90), z.literal(0)]),
}).strict();

// ──────────────────────────────────────────── Tasks (lib/tasks/taskIpc.cjs)
const TaskCwd = z.string().min(1).max(4096).refine((s) => path.isAbsolute(s), 'cwd must be absolute');
const TaskFilter = z.string().min(1).max(512).optional();
const TaskListQuery = z.object({
  cwd: TaskCwd,
  since: TaskFilter,
  until: TaskFilter,
  pipeline: TaskFilter,
  runId: TaskFilter,
  step: TaskFilter,
  agent: TaskFilter,
  status: TaskFilter,
  source: TaskFilter,
  provider: TaskFilter,
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();
const TaskGetQuery = z.object({ cwd: TaskCwd, id: z.string().min(1).max(200) }).strict();
const TaskSwitchQuery = z.object({ cwd: TaskCwd }).strict();
const TaskSwitchSet = z.object({ cwd: TaskCwd, enabled: z.boolean() }).strict();

// ──────────────────────────────────────────── Voice (F1/F5/F7/F8)
// Mirrors voiceSettings.cjs isValidConfig / isValidDevicePref / isValid…
// validators (ad-hoc on disk). Schemas here gate the IPC boundary so a
// malformed renderer payload can never reach the file writer.
const VOICE_ACCELERATOR_RE = /^(CommandOrControl|CmdOrCtrl|Cmd|Command|Ctrl|Control|Alt|Option|Shift|Super|Meta)(\+(CommandOrControl|CmdOrCtrl|Cmd|Command|Ctrl|Control|Alt|Option|Shift|Super|Meta))*\+([A-Z]|[0-9]|F([1-9]|1[0-9]|2[0-4])|Space|Tab|Enter|Backspace|Delete|Escape|Esc)$/;

const voiceSetHotkey = z.object({
  accelerator: z.string().max(128).regex(VOICE_ACCELERATOR_RE),
  mode: z.enum(['hold', 'toggle']),
  global: z.boolean(),
  schemaVersion: z.number().int().optional(),
}).passthrough();

const voiceSetDevicePref = z.object({
  selectedDeviceId: z.string().max(256).nullable(),
  selectedLabel: z.string().max(256).nullable(),
  schemaVersion: z.number().int().optional(),
}).passthrough();

const voiceSetTurnDetector = z.object({
  enabled: z.boolean(),
  mode: z.enum(['audio', 'text', 'off']),
  schemaVersion: z.number().int().optional(),
}).passthrough();

const voiceSetSubmit = z.object({
  autoSubmit: z.boolean(),
  delayMs: z.number().int().min(1000).max(30000),
  onMicStop: z.enum(['send', 'keep', 'cancel']),
}).strict();

const voiceSetRecording = z.boolean();
// voice:ensure-mic takes no payload; its result shape (mirrors VoiceEnsureMicResult in api.d.ts).
const voiceEnsureMicResult = z.object({ status: z.enum(['granted', 'denied']) });
// Shape only; length limits are the handler's ok:false reasons (voiceEngineIpc.cjs).
const voiceTranscribe = z.instanceof(Float32Array);
const voiceSetEngine = z.object({ engine: z.enum(['moonshine', 'parakeet']) });

// ──────────────────────────────────────────── Watchers
// watchers:add runs `spawn(command, { shell: true })` — second-highest blast
// radius after app:test-fire-hook. The 8 KiB cap on `command` is the same
// cap watchers.cjs uses internally; centralizing here so the schema is the
// injection fence rather than relying on the inline schemas in watchers.cjs.
const watchersAdd = z.object({
  tabId: z.string().min(1).max(128),
  label: z.string().max(256).optional().default(''),
  command: z.string().min(1).max(8192),
  cwd: z.string().max(4096).optional().nullable(),
});

const watchersList = z.object({ tabId: z.string().min(1).max(128) });
const watchersRemove = z.object({ watcherId: z.string().min(1).max(128) });
const watchersKillTab = z.object({ tabId: z.string().min(1).max(128) });

// ──────────────────────────────────────────── Hooks / git / plugins
// Free-form env: keys must be safe identifier shape (no '=' / NUL / weird
// unicode), values must be plain strings, both length-capped. We don't
// restrict the key set — Hooks can legitimately need any env name — but we
// do refuse anything that wouldn't survive a child_process env-block round
// trip.
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const appTestFireHook = z.object({
  command: z.string().min(1).max(16 * 1024),
  env: z.record(z.string().regex(ENV_KEY_RE).max(256), z.string().max(8 * 1024))
    .nullable()
    .optional(),
  payload: z.string().max(1 * 1024 * 1024).optional(),
  timeoutMs: z.number().int().min(0).max(30_000).optional(),
}).passthrough();

const appGitBranch = z.object({
  cwd: z.string().min(1).max(4096),
}).passthrough();

// git:status / git:file-status — see src/main/git.cjs. cwd is validatePath'd
// inside the handler (allowedRoots = home), so the schema only enforces shape.
const gitStatus = z.object({
  cwd: z.string().min(1).max(4096),
}).passthrough();

const gitFileStatus = z.object({
  cwd: z.string().min(1).max(4096),
}).passthrough();

const repoAnalyze = z.object({
  cwd: z.string().min(1).max(4096),
}).passthrough();

// Plugin install: mirrors pluginInstall.cjs SLUG_RE + length cap. Defense in
// depth — install() re-checks; the schema rejects earlier.
// Leading char must be alphanumeric — a `-` prefix would be parsed as a CLI flag
// by `claude plugin install` (argv injection). Mirrors pluginInstall.cjs SLUG_RE.
const PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9\-/]*$/;
const PLUGIN_MKT_ADD_RE = /^[A-Za-z0-9][A-Za-z0-9._\-]*\/[A-Za-z0-9._\-]+$/;
const pluginsInstall = z.object({
  slug: z.string().regex(PLUGIN_SLUG_RE).min(1).max(128),
  // Optional non-official marketplace: registered via `plugin marketplace add`
  // before install. pluginInstall.cjs re-validates (defense in depth).
  marketplace: z.object({
    // `owner/repo`, or the literal `bundled` sentinel (app's own packaged
    // marketplace — pluginInstall.cjs resolves it to an absolute path).
    add: z.string().min(1).max(200)
      .refine((v) => v === 'bundled' || PLUGIN_MKT_ADD_RE.test(v), 'invalid marketplace source'),
    name: z.string().regex(PLUGIN_SLUG_RE).min(1).max(128),
  }).optional(),
}).passthrough();
const pluginsAbort = z.object({
  slug: z.string().regex(PLUGIN_SLUG_RE).min(1).max(128),
}).passthrough();
const pluginsList = z.object({}).strict();
const pluginsSetEnabled = z.object({
  key: z.string().regex(PLUGIN_KEY_RE).max(256),
  enabled: z.boolean(),
}).strict();
const pluginsUninstall = z.object({
  slug: z.string().regex(PLUGIN_SLUG_RE).min(1).max(128),
  marketplaceName: z.string().regex(PLUGIN_SLUG_RE).min(1).max(128),
}).strict();

// ──────────────────────────────────────────── Product telemetry (bilko.run)
// Mirrors telemetrySettings.cjs's own isValid() shape — the renderer always
// round-trips a full config object it got from telemetry:get-config, same
// pattern as otel:set-config / OtelConfig.
const telemetrySetConfig = z.object({
  enabled: z.boolean(),
  installId: z.string().max(200),
  endpoint: z.string().min(1).max(2048),
  noticeAckedAt: z.string().max(64).nullable(),
  lastMachineReportAt: z.string().max(64).nullable(),
  lastMachineReportVersion: z.string().max(64),
  lastDailyFlushAt: z.string().max(64).nullable(),
  schemaVersion: z.literal(1),
});

const customerFeedbackSubmit = z.object({
  title: z.string().max(120),
  body: z.string().max(5000),
  tag: z.enum(['bug', 'feature', 'discussion']),
  images: z.array(z.object({ dataUrl: z.string().max(35_000_000) })).max(5).optional(),
  imagePaths: z.array(z.string().max(4096)).max(5).optional(),
  // Validated by feedbackReport.parseContext downstream (Report v1 rules, <= 262144 bytes).
  context: z.unknown().optional(),
});
const customerFeedbackMarkSeen = z.object({ ids: z.array(z.string().max(200)).max(500).optional() });
const customerFeedbackInboxList = z.object({ includeHidden: z.boolean().optional() });
const customerFeedbackInboxSetStatus = z.object({
  id: z.string().max(200),
  status: z.enum(['open', 'in_progress', 'resolved', 'wontfix']),
  note: z.string().max(500).optional(),
});
const customerFeedbackInboxLinkEpic = z.object({ id: z.string().max(200), epicId: z.string().max(200) });
const customerFeedbackInboxImage = z.object({ id: z.string().min(1).max(200), index: z.number().int().min(0).max(4) }).strict();

// ──────────────────────────────────────────── Website-feedback widgets (siteFeedbackIpc.cjs)
// Every object is .strict() so a renderer can never smuggle key material or paths through.
// siteFeedbackService re-normalises label/origins; these bounds only refuse junk early.
// Each schema mirrors the api.d.ts interface of the same name + `Input`, field for field:
// siteFeedbackWidgetCreate = SiteFeedbackWidgetCreateInput, siteFeedbackWidgetList =
// SiteFeedbackWidgetListInput, … siteFeedbackInboxLinkEpic = SiteFeedbackInboxLinkEpicInput;
// sfInboxStatus = SiteFeedbackStatus. Results (SiteFeedbackWidget, SiteFeedbackInboxItem,
// SiteFeedbackItemDetail) are typed in api.d.ts only — main builds them, nothing parses them.
const sfCwd = z.string().min(1).max(4096);
const sfBoxId = z.string().min(1).max(200);
const sfHostId = z.string().regex(/^FB-[0-9A-Z]{5}$/);
const sfLabel = z.string().min(1).max(80);
const sfOrigins = z.array(z.string().min(1).max(2048)).min(1).max(10);
const sfInboxStatus = z.enum(['open', 'in_progress', 'resolved', 'wontfix']);
/** Mirrors SiteFeedbackWidgetCreateInput (src/preload/api.d.ts). */
const siteFeedbackWidgetCreate = z.object({ cwd: sfCwd, label: sfLabel, allowedOrigins: sfOrigins }).strict();
/** Mirrors SiteFeedbackWidgetListInput (src/preload/api.d.ts). */
const siteFeedbackWidgetList = z.object({ cwd: sfCwd.optional() }).strict().default({});
/** Mirrors SiteFeedbackWidgetUpdateInput (src/preload/api.d.ts). */
const siteFeedbackWidgetUpdate = z.object({
  boxId: sfBoxId,
  label: sfLabel.optional(),
  allowedOrigins: sfOrigins.optional(),
  state: z.enum(['open', 'paused']).optional(),
}).strict();
/** Mirrors SiteFeedbackWidgetBoxInput (src/preload/api.d.ts). */
const siteFeedbackWidgetBox = z.object({ boxId: sfBoxId }).strict();
/** Mirrors SiteFeedbackInboxListInput (src/preload/api.d.ts). */
const siteFeedbackInboxList = z.object({ cwd: sfCwd, status: sfInboxStatus.optional() }).strict();
/** Mirrors SiteFeedbackInboxGetInput (src/preload/api.d.ts). */
const siteFeedbackInboxGet = z.object({ cwd: sfCwd, hostId: sfHostId }).strict();
/** Mirrors SiteFeedbackInboxImageInput (src/preload/api.d.ts). */
const siteFeedbackInboxImage = z.object({ cwd: sfCwd, hostId: sfHostId, which: z.enum(['screenshot', 'annotated']).optional() }).strict();
/** Mirrors SiteFeedbackInboxSetStatusInput (src/preload/api.d.ts). */
const siteFeedbackInboxSetStatus = z.object({
  cwd: sfCwd, hostId: sfHostId, status: sfInboxStatus, note: z.string().max(500).nullable().optional(),
}).strict();
/** Mirrors SiteFeedbackInboxLinkEpicInput (src/preload/api.d.ts). */
const siteFeedbackInboxLinkEpic = z.object({
  cwd: sfCwd, hostId: sfHostId, epicId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
}).strict();
const siteFeedbackDrainNow = z.object({}).strict().optional();

// ──────────────────────────────────────────── Artifacts store + Epic worktrees (lib/epic/artifactIpc.cjs)
// Read-only; .strict() so nothing but the project cwd crosses the bridge.
const artifactsList = z.object({ cwd: z.string().min(1).max(4096) }).strict();
const artifactsWorktrees = z.object({ cwd: z.string().min(1).max(4096) }).strict();

// ──────────────────────────────────────────── Desktop control (lib/desktop/desktopIpc.cjs)
// Same mode set as the admin route (desktopSettings.MODES).
const DESKTOP_MODES = ['dry-run', 'guide', 'background', 'drive'];
const desktopSetSettings = z.object({
  enabled: z.boolean().optional(),
  provider: z.string().min(1).max(100).optional(),
  defaultMode: z.enum(DESKTOP_MODES).optional(),
  hostedConsent: z.boolean().optional(),
}).strict();
// One run-task contract for IPC + admin route (lib/desktop/desktopContract.cjs).
const desktopRunTask = require('./lib/desktop/desktopContract.cjs').RunTaskSchema;

// ──────────────────────────────────────────── Ambient Agent (lib/ambient/ambientIpc.cjs)
const ambientSetEnabled = z.object({ enabled: z.boolean() }).strict();
const ambientTurn = z.object({ source: z.enum(['voice', 'typed']), text: z.string().min(1).max(2000) }).strict();
const ambientAnswer = z.object({ confirmId: z.string().min(1).max(100), approved: z.boolean() }).strict();
const ambientFocus = z.object({ epicId: z.string().min(1).max(200) }).strict();
const ambientOpenSession = z.object({ epicId: z.string().min(1).max(200) }).strict();
const ambientFit = z.object({ width: z.number().int().min(160).max(480), height: z.number().int().min(40).max(680) }).strict();
const ambientSetMode = z.object({ mode: z.enum(['mini', 'panel']) }).strict();
const ambientSpeakState = z.object({ speaking: z.boolean() }).strict();

/**
 * Wrap an IPC handler with schema validation. Returns a new handler that
 * parses the payload before calling the original. On invalid payload throws
 * a ZodError (caught by Electron's IPC harness → rejected promise). Existing
 * call sites already rely on throw semantics for malformed input, so we keep
 * that behavior for backwards compatibility.
 */
/**
 * @template T
 * @template R
 * @param {{ parse: (payload: unknown) => T }} schema
 * @param {(parsed: T) => R} handler
 * @returns {(_event: unknown, payload: unknown) => R}
 */
function validated(schema, handler) {
  return (_event, payload) => {
    const parsed = schema.parse(payload);
    return handler(parsed);
  };
}

// ──────────────────────────────────────────── Web Remote command allowlist
// Commands are split into three tiers:
//   READ_COMMANDS      — return data; allowed when remoteEnabled=true.
//   SAS_GATED_READS    — return sensitive user data (sessions, PRDs, logs,
//                        transcript summaries, machine hostname); additionally require
//                        _e2eAuthenticated=true (SAS confirmed by user).
//                        A compromised relay cannot exfiltrate this data from
//                        a session that has not been SAS-confirmed.
//   MUTATE_COMMANDS    — write files, spawn processes, or mutate persisted
//                        state; gated behind remoteControlEnabled=true AND
//                        _e2eAuthenticated=true.
// ALLOWED_COMMANDS is the union, kept for existing import compatibility.
//
// Ungated READ_COMMANDS (justify each):
//   cmd:session:unsubscribe — teardown lifecycle; returns nothing sensitive.
const READ_COMMANDS = new Set([
  // v2 mobile: unsubscribe is a teardown lifecycle call with no data payload.
  'cmd:session:unsubscribe',
]);

// Sensitive reads — return user data; require SAS confirmation same as MUTATE.
const SAS_GATED_READS = new Set([
  // Web app's multi-desktop picker: { version, platform, hostname }. The
  // hostname identifies the machine, so this is SAS-gated.
  'cmd:app:info',
  // subscribe initiates a live stream of session state/summary — sensitive.
  'cmd:session:subscribe',
  // Picker data (projects, personas, tags, macros) for the phone's New Session.
  'cmd:session:options',
  // Drill-down: project list, one project's Epics, one session's recent
  // transcript text — all user data, so SAS-gated.
  'cmd:projects:list',
  'cmd:project:sessions',
  'cmd:session:transcript',
  // PRD slugs/titles/statuses for one Epic — project work content, so SAS-gated.
  'cmd:session:prds',
  // NOTE: cmd:exchanges:list is intentionally NOT allowlisted — webRemote.cjs has
  // no dispatch handler for it, so an allowlist entry would only fail closed with
  // an opaque reject. Re-add here together with the handler when remote exchanges
  // are wired, so the allowlist always mirrors an actual capability.
  //
  // Scheduler/Epics commands (cmd:schedule:*) were removed here deliberately
  // (core scheduler/Epics redesign) — Remote no longer reaches into scheduler
  // internals at all; a future Remote rebuild will talk to Scheduler/Epics
  // through whatever higher-level surface that redesign lands on, not this
  // per-command allowlist.
]);

const MUTATE_COMMANDS = new Set([
  // Pushes a prompt into an open tab's chat queue — a real mutation of that
  // tab's session, a mutation.
  'cmd:chat:send',
  // Starts a new Session on the desktop via the renderer's launchSession.
  'cmd:session:create',
]);

const ALLOWED_COMMANDS = new Set([...READ_COMMANDS, ...SAS_GATED_READS, ...MUTATE_COMMANDS]);

module.exports = {
  // Centralized slug regex — used by scheduler.cjs and queueOps.cjs for
  // direct test()/match() containment checks alongside the zod parses.
  SCHEDULE_SLUG_RE,
  SCHEDULE_RUN_ID_RE,
  CHAT_PROMPT_MAX_BYTES,
  PRD_CREATE_SLUG_RE,
  ENTRY_ID_RE,
  READ_COMMANDS,
  SAS_GATED_READS,
  MUTATE_COMMANDS,
  ALLOWED_COMMANDS,
  APP_PREVIEW_SCRIPT_RE,
  schemas: {
    appPreviewScripts,
    appPreviewStart,
    appPreviewStop,
    webRemotePair,
    webRemoteRevokeDevice,
    webRemoteAuditTail,
    webRemoteConfirmSas,
    webRemoteServicePairStart,
    webRemoteServiceConfirmSas,
    webRemoteServicePairCancel,
    webRemoteServiceRevoke,
    webRemoteServiceSetStartWork,
    webRemoteRelayClientRevoke,
    sessionSubscribe,
    ptySpawn,
    ptyTabId,
    ptyAlive,
    ptyWrite,
    ptyResize,
    clipboardWriteText,
    transcriptSubscribe,
    transcriptTabId,
    transcriptPath,
    transcriptUsageFor,
    transcriptPage,
    transcriptReadRef,
    configPath,
    configReadText,
    configWriteJson,
    configWriteText,
    configCanWrite,
    configListDir,
    configWatch,
    configWatchOpts,
    configParseImports,
    sessionsPayload,
    layoutEnvelope,
    scheduleSlug,
    scheduleResetJob,
    scheduleReadLog,
    scheduleWritePrd,
    schedulerCreatePrd,
    adminCreatePrds,
    scheduleSetPrdDisposition,
    scheduleArchivePrd,
    scheduleRetagPrd,
    adminListPrdsQuery,
    adminListEventsQuery,
    adminGetPrdQuery,
    adminListEpicsQuery,
    adminGetEpicQuery,
    adminListAgentsQuery,
    adminUpdatePrd,
    adminCancelJob,
    setConfigSchema,
    setSessionSlotsSchema,
    shellOpen,
    archiveProject,
    historyAggregate,
    historyDashboard,
    TaskListQuery,
    TaskGetQuery,
    TaskSwitchQuery,
    TaskSwitchSet,
    voiceSetHotkey,
    voiceSetDevicePref,
    voiceSetTurnDetector,
    voiceSetSubmit,
    voiceSetRecording,
    voiceEnsureMicResult,
    voiceTranscribe,
    voiceSetEngine,
    appTestFireHook,
    appGitBranch,
    gitStatus,
    gitFileStatus,
    repoAnalyze,
    pluginsInstall,
    pluginsAbort,
    pluginsList,
    pluginsSetEnabled,
    pluginsUninstall,
    memoryList,
    memoryRead,
    memoryWrite,
    memoryDelete,
    memoryCreate,
    memoryAggregate,
    memoryStale,
    memoryAgents,
    memoryVerify,
    memoryArchive,
    memoryRestore,
    memoryListArchived,
    memoryAsk,
    memoryProposeFix,
    projectBriefCwd,
    projectPagesCwd,
    projectPagesMdNetwork,
    projectPagesMdReview,
    projectPagesRename,
    projectPagesDelete,
    projectHomeAdminWriteBody,
    projectDemoVideoAdminWriteBody,
    projectVideoMeta,
    projectPageMeta,
    projectPageAdminWriteBody,
    projectVideoAdminWriteBody,
    projectBriefSetPin,
    projectBriefUpdate,
    promptSessionTranscriptAppend,
    promptSessionTranscriptRead,
    epicDelegationStatsGet,
    promptSessionsMergeActiveIndex,
    promptSessionsWriteArchive,
    promptSessionsCreateEpic,
    promptSessionsListRestorable,
    promptSessionsListRestorableRecent,
    promptSessionsCreateWorktree,
    promptSessionsReopen,
    epicRefreshAgentSnapshot,
    epicPurge,
    promptSessionsCwd,
    promptSessionsReadArchived,
    promptSessionsOwnerComment,
    promptSessionsSendBack,
    promptSessionsReadSessionTranscript,
    promptSessionsMergeToMain,
    epicChangesGet,
    promptSessionsGetWorktreeDisabled,
    promptSessionsSetWorktreeDisabled,
    auditLogAppend,
    watchersAdd,
    watchersList,
    watchersRemove,
    watchersKillTab,
    filesDuplicate,
    filesSaveBinary,
    docEditRun,
    docEditRunInSession,
    chatRun,
    chatCancel,
    chatClassifyTicket,
    chatExternalSend,
    remoteChatSend,
    chatExternalSendResult,
    chatNoteQueuedHumanPrompt,
    chatNoteQueuedHumanPromptRemoved,
    chatExternalNewSessionResult,
    remoteSessionCreate,
    remoteProjectSessions,
    remoteSessionTranscript,
    remoteSessionPrds,
    exchangesList,
    agentsSavePersona,
    agentsTakeBundledPersona,
    agentsDismissPersonaUpgrade,
    agentsDeletePersona,
    agentsRetirePersona,
    agentsDismissPersonaRetire,
    agentsResetDefaultConfig,
    claudeConfigRead,
    claudeConfigPatch,
    toolRiskRead,
    toolRiskWrite,
    mcpCheckServer,
    macrosSave,
    macrosDelete,
    macrosSetProject,
    macrosRemoveFromProject,
    macrosDispatchJob,
    macrosJobStatus,
    projectVideosReviewList,
    projectVideosReviewDecide,
    projectVideosRebuildWithScript,
    projectVideosStylesList,
    projectVideosStylesSave,
    projectVideosStylesDelete,
    projectVideosReviewRetry,
    videosScriptSwitchGet,
    videosScriptSwitchSet,
    voicesList,
    voicesPreview,
    voicesApprove,
    voicesUnapprove,
    voicesDelete,
    needsYouList,
    needsYouAnswer,
    schedulerConfirmTool,
    agentsGetPersonaBody,
    agentsResolveModelInfo,
    modelsCatalog,
    agentsResolveEpicModel,
    agentsResolveEpicEffort,
    agentsArmory,
    agentsListMissions,
    agentsContextStart,
    delegationReadinessCwd,
    appCreateProjectFolder,
    telemetrySetConfig,
    customerFeedbackSubmit,
    customerFeedbackMarkSeen,
    customerFeedbackInboxList,
    customerFeedbackInboxSetStatus,
    customerFeedbackInboxLinkEpic,
    customerFeedbackInboxImage,
    siteFeedbackWidgetCreate,
    siteFeedbackWidgetList,
    siteFeedbackWidgetUpdate,
    siteFeedbackWidgetBox,
    siteFeedbackInboxList,
    siteFeedbackInboxGet,
    siteFeedbackInboxImage,
    siteFeedbackInboxSetStatus,
    siteFeedbackInboxLinkEpic,
    siteFeedbackDrainNow,
    artifactsList,
    artifactsWorktrees,
    desktopSetSettings,
    desktopRunTask,
    ambientSetEnabled,
    ambientTurn,
    ambientAnswer,
    ambientFocus,
    ambientOpenSession,
    ambientFit,
    ambientSetMode,
    ambientSpeakState,
  },
  validated,
};
