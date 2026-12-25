/**
 * scheduler.cjs — runs queued PRDs as headless `claude -p` jobs around
 * the next 5h token-window reset.
 *
 * Layout (under ~/.claude/session-manager/scheduled-plans/):
 *   prds/NN-slug.md      → user/Claude-authored PRD files (source of truth)
 *   queue.json           → scheduler state: schedule, runs, status per PRD
 *   runs/<ISO>/<slug>.log → captured stdout/stderr for one execution
 *   runs/<ISO>/<slug>.meta.json → per-job metadata (exit, duration, cwd)
 *
 * Time:
 *   - "Next reset" comes from /api/oauth/usage five_hour.resets_at
 *     (already exposed via billing.fetchUsage()).
 *   - Trigger fires at resets_at + offsetMinutes (default 15).
 *   - We schedule a single setTimeout for the next fire-time. On schedule
 *     change (queue updated, reset_at moves) we cancel + reschedule.
 *
 * Parallelism:
 *   - PRD filename `NN-slug.md` — `NN` is the parallel group. All PRDs in
 *     the same group launch simultaneously; the next group only starts
 *     after the previous group's jobs all settle.
 *   - User-set concurrency cap (default 5) is the within-group ceiling. If
 *     a group has more PRDs than the cap, the excess waits until a slot
 *     frees in that group.
 *
 * Execution:
 *   - `claude -p "<PRD body>" --model sonnet --dangerously-skip-permissions`
 *     per PRD. Backlog runs on Sonnet; interactive sessions stay on Opus.
 *   - Stdout/stderr → runs/<ts>/<slug>.log; meta json gets exit + duration.
 *   - PRD frontmatter `cwd` → child cwd. Default: PROJECT_CWD const below.
 *
 * Persistence:
 *   - queue.json is the system of record for scheduling. Edited atomically
 *     via fs.writeFileSync(tmp) + rename.
 *   - On startup, walk prds/, ensure every .md has a queue.json entry.
 *     Orphaned entries (.md gone) are pruned.
 *
 * Renderer events:
 *   - 'schedule:state' broadcasts the full state on mutation. Keeps the
 *     panel UI dead simple — no diff machinery. Sends are trailing-edge
 *     debounced (~BROADCAST_COALESCE_MS) by default so a burst of mutations
 *     collapses into one push; state-machine transitions (pause/resume, job
 *     start/finish) call broadcast({ flush: true }) to bypass the window.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { AsyncLocalStorage } = require('node:async_hooks');
const { startDispatchLoop } = require('./lib/scheduler/dispatchLoop.cjs');
const schedulerPaths = require('./lib/scheduler/schedulerPaths.cjs');
const { VOICE_ID_RE } = require('./lib/demo-video-kit/voiceLibrary.cjs');
const { randomUUID } = require('node:crypto');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const { buildJobSandboxSettings, environmentDirs, sandboxDependencies, sandboxChildEnv, jobEnvironmentName, environmentHookEnv, wouldBlockRecord } = require('./lib/claude/jobSandboxPolicy.cjs');
const { prepareDenyWriteDirs, sweepSandboxPlaceholders } = require('./lib/claude/sandboxPlaceholders.cjs');
const { loadEnvironment } = require('./lib/claude/environmentProfiles.cjs');
const { ipcMain } = require('electron');
const billing = require('./usage.cjs');
const { cleanChildEnv, pathWithUserBins, assertNoCredentials } = require('./lib/process/cleanEnv.cjs');
const { ensureTimeoutShim, withTimeoutShimOnPath } = require('./lib/process/timeoutShim.cjs');
const supervisor = require('./supervisor.cjs');
const { processGroupRssMb } = require('./lib/process/procGroupRss.cjs');
const { resolveClaudeBin, claudeSpawnTarget, probeClaudeVersion } = require('./lib/claude/claudeBin.cjs');
const { headlessPermissionArgs, ensureCliCapsProbed, excludeDynamicSectionsArgs } = require('./lib/claude/claudeCliCaps.cjs');
const headlessPromptCache = require('./lib/claude/headlessPromptCache.cjs');
// Fire-and-forget priming — by the time the first job dispatches, the cached
// probe result is almost always already warm for buildClaudeSpawnArgs's sync
// callers; async spawn sites still `await ensureCliCapsProbed()` themselves
// as the authoritative guarantee.
ensureCliCapsProbed().catch(() => {});
const launchFailure = require('./lib/scheduler/launchFailure.cjs');
const { createTurnTracker } = require('./lib/scheduler/pendingBackgroundTasks.cjs');
const { isProtectedClaudePath, sandboxWarnings } = require('./lib/prd/prdSandboxWarnings.cjs');
const { sandboxLimitFromStreamJson, environmentLimitStamp, environmentLimitMessage, ENVIRONMENT_LIMIT_MESSAGE } = require('./lib/scheduler/sandboxEnvironmentLimit.cjs');
const { sandboxEnvironmentPaths, describeSandboxWiden } = require('./lib/scheduler/sandboxWidenGuard.cjs');
const { decideVerifyDowngrade } = require('./lib/scheduler/refireCap.cjs');
const { finalizeReasonFor } = require('./lib/scheduler/finalizeReason.cjs');
const { shouldRunFlatSweep, FLAT_SWEEP_INTERVAL_MS } = require('./lib/scheduler/flatSweepThrottle.cjs');
const { appendError } = require('./lib/telemetry/opsErrorLog.cjs');
const { createSingleFlight, listKeyFor, flatString, flattenPrdEntry } = require('./lib/prd/listPrdsSingleFlight.cjs');
const { createPrdListCache } = require('./lib/prd/prdListCache.cjs');
const { readTail } = require('./lib/util/fileTail.cjs');
const {
  claudePidAlive, classifyRunOutcome, resolveReapGateOutcome, ORPHAN_REQUEUE_CAP, selectReapableJobs,
  findLiveProcessForJob, logHasOutput, resolvePidlessGateOutcome, resolveCommitGuardOutcome, fixParentSlug,
  readSpawnedPidFromLog, readLogMtimeMs, isClaudeArgv, isUnfinishedMission,
} = require('./lib/scheduler/reaperHelpers.cjs');
const { resolveProjectRoot, ensureRuntimeIgnores, RUNTIME_NAMESPACES, opsPath, assertOpsWrite } = require('./lib/opsOwnership.cjs');
const { BUILTIN_MACROS } = require('./lib/persona-macro/builtinMacros.cjs');
const {
  sweepStrandedJobBranches,
  loadBranchSweepBackoff,
  saveBranchSweepBackoff,
  takeUnreportedGiveUps,
  emptyBackoffState: emptyBranchSweepBackoffState,
} = require('./lib/git/branchSweep.cjs');
const { detectRateLimitInLog } = require('./lib/claude/rateLimitDetect.cjs');
const { stripAppOwnedChurn } = require('./lib/scheduler/jobDirtFilter.cjs');
const { worktreeSpawnDir } = require('./lib/epic/epicSpawnCwd.cjs');
const { GATE_AUTHORITY_VERDICTS, decideGateAuthority } = require('./lib/scheduler/gateAuthority.cjs');
const { decideBaselineAuthority } = require('./lib/scheduler/baselineGate.cjs');
const { formatSetupOutcome: formatWorktreeSetupOutcome, isSetupSettled: isWorktreeSetupSettled } = require('./lib/git/worktreeSetup.cjs');
const { linkDependencyDirs } = require('./lib/git/worktreeDeps.cjs');
const { checkMainDependencyHealth, repairMainDependencies } = require('./lib/git/depHealth.cjs');
// cwd -> last main-checkout dependency repair attempt (ms); caps repair to once per cooldown.
const mainDepsRepairAt = new Map();
const MAIN_DEPS_REPAIR_COOLDOWN_MS = 10 * 60_000;
const { resolveBindingRateLimitReset } = require('./lib/claude/rateLimitWindow.cjs');
const { isResetFresh, bindingWindow, usageWindows, degradedBudget, meterFailureBudget } = require('./lib/claude/usageCircuit.cjs');
// The one rule for whether an automatic tick may dispatch (named apart from the
// `utilizationHold` snapshot variable below).
const autoDispatchHold = require('./scheduler/utilizationHold.cjs');
const { computeQueueHealth } = require('./lib/scheduler/queueHealth.cjs');
const { createLoadGate, topCpuConsumers, formatLoadGateDetail, measuredMemoryGate, formatMemoryGateDetail } = require('./lib/scheduler/loadGate.cjs');
const jobMemoryStats = require('./lib/scheduler/jobMemoryStats.cjs');
const { openLog, withChildAndLog } = require('./lib/process/childWithLog.cjs');
const epicEventLog = require('./lib/epic/epicEventLog.cjs');
const { createJobToolUseEmitter } = require('./lib/toolUseClassify.cjs');
const { killTree, detachedSpawnOpts } = require('./lib/process/killTree.cjs');
const { reniceLeftovers } = require('./lib/process/leftoverRenice.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');
const { createBroadcastCoalescer } = require('./lib/broadcastCoalescer.cjs');
const prdParser = require('./scheduler/prdParser.cjs');
const reviewLadder = require('./scheduler/reviewLadder.cjs');
const { isCancelledRow } = require('./lib/scheduler/cancelledRow.cjs');
const starvation = require('./scheduler/starvation.cjs');
const budget = require('./scheduler/budget.cjs');
const { validatorEstimateMinutes } = require('./lib/epic/epicSweepValidator.cjs');
const gitTreeGuard = require('./scheduler/gitTreeGuard.cjs');
const prdPaths = require('./scheduler/prdPaths.cjs');
const sessionsStore = require('./sessionsStore.cjs');
const { enqueueExternalPrompt, isTabBusy } = require('./chatRunner.cjs');
const { appendResponseEventIfKnown, appendResponseEventWithReason } = require('./promptSessionEvents.cjs');
const { postArtifactReadyNotice } = require('./lib/epic/artifactNotice.cjs');
const { buildReviewNotice, selectDueReviewNotices, formatReviewNotice, holdMsFromEnv, buildPreflightHoldNotice, preflightHoldNoticeKey } = require('./lib/scheduler/reviewNotice.cjs');
const { phaseOfJob } = require('./lib/phaseProjection.cjs');
const epicValidationHook = require('./lib/epic/epicValidationHook.cjs');
const prdCreate = require('./lib/prd/prdCreate.cjs');
const { mcpReachWarnings } = require('./lib/prd/prdMcpReachWarnings.cjs');
const { resolveProjectContext } = require('./lib/projectRootResolve.cjs');
const { expandHome } = require('./lib/util/expandHome.cjs');
const { hasDownstreamValidator } = require('./lib/prd/planValidator.cjs');
const promptSessionTranscript = require('./promptSessionTranscript.cjs');
const { verifyRun, captureArtifactEvidence, parseLog, scanSentinel, scanForeignWipPathsClaim } = require('./runVerify.cjs');
const { latestTerminalOutcomeForSlug, createTerminalOutcomeLookup, COMPLETED_EQUIVALENT_VERDICTS } = require('./lib/scheduler/terminalRunOutcome.cjs');
const { isFixPlanSlug, classifyDiscoveredFixPlan, resolveIsFixPlan, fixPlanRecordPath } = require('./lib/scheduler/fixPlanSlug.cjs');
const { landedSinceRun, landedOnMainSince } = require('./lib/scheduler/landedSinceRun.cjs');
const { declaredPathsForPrd, issuedAtForPrd, extractDeclaredPaths } = require('./lib/prd/prdDeclaredPaths.cjs');
const { extractSection: extractPrdSection } = require('./lib/scheduler/definitionOfDone.cjs');
const { identity: procIdentityOf, isDifferentProcess } = require('./lib/process/procIdentity.cjs');
const jobLeftovers = require('./lib/scheduler/jobLeftovers.cjs');
const planReviewHold = require('./scheduler/planReviewHold.cjs');
const planReviewStore = require('./lib/scheduler/planReviewStore.cjs');
const chatReportStore = require('./lib/epic/chatReportStore.cjs');
const { applyReportResult } = require('./lib/epic/reportHandlerApply.cjs');
const { routeReport } = require('./lib/epic/reportRouter.cjs');
const { readChatCacheState } = require('./lib/epic/chatCacheState.cjs');
const { buildPlanReviewInput, planReviewScopeFromPrd, clipObjective } = require('./lib/epic/planReviewInput.cjs');
const { harvestPlanRecords, saveValidatorVerdicts } = require('./lib/scheduler/planRecordHarvest.cjs');
const artifactStore = require('./lib/epic/artifactStore.cjs');
const prdOutcomeRecord = require('./lib/scheduler/prdOutcomeRecord.cjs');
const logs = require('./logs.cjs');
const { schemas, validated, SCHEDULE_SLUG_RE } = require('./ipcSchemas.cjs');
const { readBody, sendJson } = require('./lib/feedback-remote/localAdminHttp.cjs');
const {
  POLL_INTERVAL_MS,
  USAGE_REFRESH_INTERVAL_MS,
  MAX_JOB_DURATION_MS,
  BROADCAST_COALESCE_MS,
  RECONCILE_SLOW_PASS_MS,
  QUARANTINE_ESCALATE_MS,
  PIDLESS_SPAWN_GRACE_MS,
  INVESTIGATION_MAX_MS,
  STARVATION_ESCALATE_MS,
  STARVE_ESCALATION_MS,
  environmentEnforcement,
} = require('./lib/scheduler/schedulerConfig.cjs');
// A running job past this fraction of its own budget gets a durable
// `budgetWarning` stamp on its row (see the budget watchdog below) so the
// renderer can warn BEFORE the kill, not only after.
const BUDGET_WARNING_FRACTION = 0.75;
const { pickForProject, pickNextBatch, findStarvedProjects, DEFAULT_PROJECT_CWD, DEP_HISTORY_FAIL_OPEN } = require('./lib/scheduler/schedulerBatch.cjs');
const { runDefinitionOfDoneOnDrain } = require('./lib/scheduler/dodDrainHook.cjs');
const { writeRcaReport, extractRcaBlock } = require('./lib/scheduler/rcaReport.cjs');
const queueHistory = require('./lib/scheduler/queueHistory.cjs');
const { resolveGate, runGateSequence, gateTimeoutMs } = require('./lib/scheduler/definitionOfDone.cjs');
const { runCriteriaChecks, HTTP_RETRY_ATTEMPTS, HTTP_RETRY_DELAY_MS } = require('./lib/scheduler/criteriaChecks.cjs');
const queueOps = require('./queueOps.cjs');
// Feedback-auto-PRD sweep — formerly only run by the external scheduler-watchdog
// while the app was down (PRD 686 moved it in-app so it also runs while alive).
// Plain Node module, no Electron dependency; queuePath/prdsDir defaults already
// match ROOT/QUEUE_PATH below since both resolve the same ~/.claude/session-manager
// home-dir layout.
const { listEpicPrdDirs, listArchivedPrdDirs, deriveProjectCwdFromPrdPath, isSafeEpicId } = require('./lib/prd/prdLocations.cjs');
const { ensureEpic, appendPrdCreatedEvent, readActiveIndex, activeIndexPath, resolvePersonaPaths } = require('./lib/epic/epicMint.cjs');

const PLAN_REVIEW_SECTIONS_CAP = 4000;
const PLAN_REVIEW_SECTION_ORDER = ['mission', 'input', 'actor'];
/**
 * planReviewSectionsText(sections) — the Epic's AIM sections joined Mission,
 * Input, Actor (unknown kinds last), or '' when there is no usable mission
 * entry or any entry lacks string text (caller falls back to openingPrompt).
 * @param {unknown} sections
 * @returns {string}
 */
function planReviewSectionsText(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return '';
  /** @type {{ kind: string, text: string }[]} */
  const items = [];
  for (const s of sections) {
    if (!s || typeof s !== 'object' || typeof s.text !== 'string') return '';
    items.push({ kind: typeof s.kind === 'string' ? s.kind.toLowerCase() : '', text: s.text.trim() });
  }
  if (!items.some((i) => i.kind === 'mission')) return '';
  const rank = (/** @type {string} */ k) => { const r = PLAN_REVIEW_SECTION_ORDER.indexOf(k); return r < 0 ? 3 : r; };
  return items.map((it, idx) => ({ it, idx }))
    .sort((a, b) => rank(a.it.kind) - rank(b.it.kind) || a.idx - b.idx)
    .map((x) => x.it.text).filter(Boolean).join('\n\n');
}

/**
 * readEpicGoalForPlanReview(cwd, epicId, deps) — the Epic goal block a
 * plan-review PRD carries: title, then the opening prompt clipped on a whole
 * line by clipObjective with a marker naming where the full text lives.
 * deps.projectDir / deps.globalDir override persona dirs (tests). Never throws.
 */
function readEpicGoalForPlanReview(cwd, epicId, deps = {}) {
  try {
    const sessions = readActiveIndex(cwd).sessions;
    const sess = sessions && Object.prototype.hasOwnProperty.call(sessions, epicId) ? sessions[epicId] : null;
    if (!sess) return '';
    const title = typeof sess.title === 'string' && sess.title.trim() ? sess.title.trim()
      : (typeof sess.goalText === 'string' ? sess.goalText.trim().split(/\n\s*\n/)[0].trim() : '');
    let objective = '';
    const sectionsText = planReviewSectionsText(sess.sections);
    if (sectionsText || typeof sess.openingPrompt === 'string') {
      /** @type {{ indexPath?: string, epicId?: string, personaPath?: string }} */
      const sources = { indexPath: activeIndexPath(cwd), epicId };
      try {
        if (typeof sess.agentType === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(sess.agentType)) {
          const { projectPath, globalPath } = resolvePersonaPaths(cwd, sess.agentType, { projectDir: deps.projectDir, globalDir: deps.globalDir });
          // ENOENT-only fallback: an unusable global path omits the persona.
          let globalMissing = false;
          try { if (fs.statSync(globalPath).isFile()) sources.personaPath = globalPath; }
          catch (e) { globalMissing = !!e && /** @type {any} */ (e).code === 'ENOENT'; }
          if (globalMissing) {
            try { if (fs.statSync(projectPath).isFile()) sources.personaPath = projectPath; } catch { /* omit persona */ }
          }
        }
      } catch { /* omit persona */ }
      objective = sectionsText
        ? clipObjective(sectionsText, PLAN_REVIEW_SECTIONS_CAP, { ...sources, label: 'Epic objective (Mission, Input, Actor order)', storedOrderNote: ' (stored in Actor, Input, Mission order)' }).text
        : clipObjective(String(sess.openingPrompt).trim(), 2000, sources).text;
    }
    return [title, objective].filter(Boolean).join('\n\n');
  } catch { return ''; }
}
const agentModelResolve = require('./lib/claude/agentModelResolve.cjs');
const agentSnapshot = require('./lib/claude/agentSnapshot.cjs');
const packSpawnArgs = require('./lib/packs/packSpawnArgs.cjs');
const { resolveHeadlessMcpServers, resolveProjectMcpPool } = require('./lib/claude/headlessMcpServers.cjs');
const { buildPersonaToolScope, personaToolScopeArgs, personaToolScopeEnv, resolvedMcpServerNames, resolveSkillDeny } = require('./lib/claude/personaToolScope.cjs');
const { PLAN_REVIEW_SCHEMA, parsePlanReview, isAllOk: isAllOkPlanReview, planReviewSchemaFor } = require('./lib/scheduler/planReviewSchema.cjs');
const { readSettingsModel } = require('./lib/claude/modelCatalog.cjs');
const { REPORT_HANDLER_SCHEMA } = require('./lib/epic/reportHandlerSchema.cjs');
const { VALIDATOR_VERDICT_SCHEMA, parseValidatorVerdict, verdictRowsFromStructured, expectedFromCriteria, formatCriteriaChecksSection } = require('./lib/scheduler/validatorVerdictSchema.cjs');
const { resolveEpicEffort, effortArgs } = require('./lib/claude/agentEffortResolve.cjs');
const { isLocalModel, localLaunch } = require('./lib/claude/localModel.cjs');
const { transitionJob, emitJobEvent, STATUS_HISTORY_CAP, LEGAL_TRANSITIONS } = require('./lib/scheduler/scheduleJobTransitions.cjs');
const { buildContextDigest, composeExecutorPrompt } = require('./lib/epic/epicContextDigest.cjs');
const { JOB_STATUSES } = require('./lib/scheduler/scheduleJobSchema.cjs');
const auditLogModule = require('./lib/telemetry/auditLog.cjs');
const { appendAuditEvent } = auditLogModule;
const heldSchedulerTurns = require('./lib/scheduler/heldSchedulerTurns.cjs');
const autoStartedSession = require('./lib/feedback-remote/autoStartedSession.cjs');
const preflightCheck = require('./lib/scheduler/preflightCheck.cjs');
const missionStore = require('./lib/scheduler/missionStore.cjs');
const { missionDir } = missionStore;
const { buildFirstRoundSection, buildNextRoundPrompt, buildRestartPrompt } = require('./lib/scheduler/missionPrompts.cjs');
const { normalizeMissionBrief, renderMissionBrief } = require('./lib/scheduler/missionBrief.cjs');
const { loadCraftNotes } = require('./lib/scheduler/missionCraft.cjs');
const { runMissionLoop } = require('./lib/scheduler/missionLoop.cjs');
const { bestRound: bestMissionRound } = require('./lib/scheduler/missionRounds.cjs');
const { runMissionJudge, runMissionCompare } = require('./lib/scheduler/missionJudge.cjs');
const needsYouStore = require('./lib/feedback-remote/needsYouStore.cjs');
const { withTimeout } = require('./lib/util/withTimeout.cjs');

// ---------- origin session resolution (PRD 832) ----------
// An Epic IS a tagged claude session — job rows carry the originating
// claudeSessionId alongside sourcePromptId so every PRD stays traceable to
// the session that spawned it. active-index.json is tiny; a short TTL cache
// keeps reconcile (every 60s, N jobs) at one read per project per pass.
const originIndexCache = new Map(); // cwd -> { at, sessions }
const ORIGIN_CACHE_TTL_MS = 30_000;
function resolveOriginSessionId(cwd, epicId) {
  if (!cwd || !epicId) return null;
  let entry = originIndexCache.get(cwd);
  if (!entry || Date.now() - entry.at > ORIGIN_CACHE_TTL_MS) {
    entry = { at: Date.now(), sessions: readActiveIndex(cwd).sessions };
    originIndexCache.set(cwd, entry);
  }
  const session = entry.sessions[epicId];
  return session && typeof session.claudeSessionId === 'string' ? session.claudeSessionId : null;
}
const sessionSlots = require('./lib/scheduler/sessionSlots.cjs');
const quietMachineLease = require('./lib/scheduler/quietMachineLease.cjs');
const runtimeState = require('./lib/scheduler/schedulerRuntimeState.cjs');
const jobWorktree = require('./lib/git/jobWorktree.cjs');
const gitWorktree = require('./lib/git/gitWorktree.cjs');
const sharedGitExec = require('./lib/git/gitExec.cjs');
const { buildJobWorktreeIsLive } = require('./lib/git/jobWorktreeBootLive.cjs');
const { buildTerminalOrphanIsLive } = require('./lib/git/jobWorktreeTerminalOrphanLive.cjs');
const { reconcileEpicWorktreesOnBoot } = require('./lib/epic/epicWorktreeBoot.cjs');
const queueStore = require('./lib/scheduler/queueStore.cjs');
const supervisorRecord = require('./lib/scheduler/jobSupervisorRecord.cjs');
const adoptedRunSupervisor = require('./lib/scheduler/adoptedRunSupervisor.cjs');
const { splitFrontmatter, parsePrdFile, serializePrdFile, isArtifactOnlyDeclaration } = require('./lib/prd/prdFrontmatter.cjs');
const { applyStructuredPrdPatch } = require('./lib/prd/prdBodyPatch.cjs');
const { resolvePersonaDefaultEstimate, DEFAULT_PRD_AGENT_TYPE } = require('./lib/prd/prdAgentType.cjs');
const { resolveDepSlug, findNearMatches, bareSlug } = require('./lib/prd/depSlugResolve.cjs');
const { writeJsonAtomic, readJsonOrSync, readJsonOr, writeTextAtomicSync } = require('./lib/util/atomicFs.cjs');
const { writeToolRiskGuardSettingsFile, mergeGuardIntoInlineSettingsArgs } = require('./lib/epic/guardSpawnSettings.cjs');
const toolRiskMarks = require('./lib/claude/toolRiskMarks.cjs');
const toolClearance = require('./lib/scheduler/toolClearance.cjs');
const { computeDispositionRewrite, mintPlanId, resolveInheritedPlanId } = require('./lib/prd/prdDisposition.cjs');
const cancelDependents = require('./scheduler/cancelDependents.cjs');
const { allProjectCwds } = require('./lib/activeSessions.cjs');

// Captured once at module load so every run's meta sidecar can record how
// stale the running process is relative to on-disk source (incident: PRD
// 812-commit-guard-retry — the scheduler process was booted ~52 min before
// an exemption it should have applied landed on disk, and nothing in the
// run record showed that; this is the fix).
const SCHEDULER_BOOTED_AT = new Date().toISOString();
// A production npx install ships no .git at all, so a runtime `git
// rev-parse` from __dirname was structurally always null there — every
// production run-meta sidecar recorded schedulerCodeSha: null. buildIdentity
// resolves build-info.json (baked at publish time) first, falling back to a
// non-walking git read only in a dev checkout / job worktree — see
// src/main/lib/buildIdentity.cjs's header.
const { resolveBuildIdentity, readInstalledBuildInfo } = require('./lib/buildIdentity.cjs');
const upgradeDrain = require('./lib/scheduler/upgradeDrain.cjs');
const SCHEDULER_BUILD_IDENTITY = resolveBuildIdentity({ bootedAt: SCHEDULER_BOOTED_AT });
const SCHEDULER_CODE_SHA = SCHEDULER_BUILD_IDENTITY.codeSha;
// Spread into EVERY metaPath writer below (grep `metaPath` for the full
// list) — single source so a future field never lands in some sidecars and
// not others, the exact gap that left 3 of 5 writers silently missing
// schedulerBootedAt/schedulerCodeSha before this constant existed.
const SCHEDULER_META_IDENTITY = {
  schedulerBootedAt: SCHEDULER_BOOTED_AT,
  schedulerCodeSha: SCHEDULER_CODE_SHA,
  schedulerVersion: SCHEDULER_BUILD_IDENTITY.version,
  schedulerBuiltAt: SCHEDULER_BUILD_IDENTITY.builtAt,
};

const MAX_INVESTIGATION_DURATION_MS = 30 * 60_000;

// After the agent emits a `result` event in its JSONL stream, the parent
// `claude -p` process should exit promptly. Real-world failure (2026-05-10
// cellar-publish): an agent emitted result=success, then spawned unbounded
// `until $(curl ...)` background bashes that kept the parent alive for 22
// minutes until manual intervention. The post-result watchdog catches this:
// if the process is still alive POST_RESULT_GRACE_MS after result, SIGTERM
// the whole process group; if still alive POST_RESULT_KILL_MS after SIGTERM,
// SIGKILL. The original `result.subtype` is preserved and used to map the
// kill exit code back to 0 so legit work isn't mismarked as failed.
const POST_RESULT_GRACE_MS = 90_000;
const POST_RESULT_KILL_MS = 30_000;
const RESULT_TAIL_POLL_MS = 5_000;
// Tests shorten the two times above through the environment; read once per job.
function resultTailTimings(env = process.env) {
  const ms = (raw, fallback) => (Number(raw) > 0 ? Number(raw) : fallback);
  return {
    graceMs: ms(env.SM_POST_RESULT_GRACE_MS, POST_RESULT_GRACE_MS),
    pollMs: ms(env.SM_RESULT_TAIL_POLL_MS, RESULT_TAIL_POLL_MS),
  };
}
// Budget-kill context scan (describeBudgetKillContext) reads at most this much run log.
const BUDGET_KILL_LOG_TAIL_BYTES = 2 * 1024 * 1024;

// Idle-output watchdog: if the log file mtime stops advancing for this long
// while the process is still alive, the agent is hung mid-work (network
// stall, infinite tool loop, compaction wedge). User rule: anything not
// making progress for 20 minutes is presumed stuck. SIGTERM the process
// group, then SIGKILL after POST_RESULT_KILL_MS. The scheduler logs this
// distinctly from MAX_JOB_DURATION_MS so post-mortems can tell them apart.
const IDLE_OUTPUT_KILL_MS = 20 * 60_000;
const IDLE_CHECK_INTERVAL_MS = 60_000;

// Foreground Bash budget for every spawned `claude -p` job (executor +
// investigation). The Claude Code harness auto-backgrounds any foreground
// Bash command past its own default (120s) or max (600s) timeout and returns
// a tool result promising a later notification — but a headless single-shot
// run has no later turn, so that notification can never arrive and the run
// dead-ends mid-verification with no commit and no verdict. Raising these
// via the child's env moves that trap out of reach of normal gate commands
// (test suites, builds). BASH_MAX_TIMEOUT_MS MUST stay strictly below
// IDLE_OUTPUT_KILL_MS with real margin: a long foreground Bash emits no
// stream-json events while it runs, so the log mtime stalls and the
// idle-tail watchdog above would SIGTERM the job mid-gate if the two ever
// crossed — trading one silent failure for another.
const BASH_DEFAULT_TIMEOUT_MS = 600_000; // 10 min
const BASH_MAX_TIMEOUT_MS = 900_000; // 15 min — must stay below IDLE_OUTPUT_KILL_MS

// Boot reconciliation: a job left 'running' by an app restart/crash whose log
// shows neither success nor a real failure result was merely interrupted — the
// host died, the PRD didn't. Re-queue it up to this many times before giving up
// and marking it failed, so a restart self-recovers instead of needing a manual
// flip + a wasted fix-plan investigation.
// Cap = 5: covers a self-development cycle that restarts the app up to 6 times
// total (1 original run + 5 requeues). Mirrors the spirit of the transient-retry
// path (live-kill, addressed in 4c5013c) but for boot reconciliation orphans.
// Raised from 2 → 5 to survive burst restart storms (feedback 2026-06-15-01).
// Value lives in reaperHelpers.cjs (imported above) so the external watchdog
// shares the exact same budget — both increment the same j.orphanRetries field.

// Appended to every scheduled job prompt so every PRD finishes the same way:
// review → security review → verify → commit → verdict line. It lives here,
// not in each PRD, so it covers every current and future PRD. The post-run
// commit guard backs up the commit step: a clean exit that leaves
// uncommitted changes is downgraded to needs_review.
//
// PRD 1408: a plan that ends in its own trailing `validator` job (PRD
// 1405/1407) already reviews every work item's diff once, so asking EVERY
// work item to also run /code-review + /security-review is duplicate work
// and the main cost tail on multi-file PRDs. buildFinishProtocol builds a
// `reviewInRun: false` variant that folds those two steps into one deferral
// note and renumbers the rest. Every other word is shared byte-for-byte with
// the default (`reviewInRun: true`, which is exactly FINISH_PROTOCOL) through
// the head / review-steps / tail pieces below.
//
// Plain words on purpose: short sentences, one rule each, rule first, then
// "Why:". Tests pin the load-bearing tokens (SYNCHRONOUSLY, background Bash,
// Monitor, TaskOutput, ScheduleWakeup, "no later turn", `timeout <n>`,
// `git add <path>`, the SCHEDULER_VERDICT lines, `/code-review medium --fix`
// and the "Never call /code-review with no level, or at xhigh, max or ultra"
// ban — PRD 2887: a level-less call took the session's max effort and outlived
// the job budget) — keep them exact.
//
// `isArtifactOnly: true` (PRD 3109) adds one VERDICT bullet and one COMMIT
// sentence for a PRD whose frontmatter declares deliverable: artifact +
// artifactPaths: it commits nothing by design, and runVerify already accepts
// its no-commit PASS (pass_no_commit_artifact_verified). Without the variant
// Self job 826-project-home-build saved its page, ran a green gate, and still
// printed a false FAIL for the missing commit (parked in needs_review). No line
// of this text may START with SCHEDULER_VERDICT: or FOREIGN_WIP_PATHS: —
// runVerify's scanners are line-anchored.
function buildFinishHead(verifyStepNum) {
  return `

---
# SCHEDULER FINISH PROTOCOL (required — do this after the work above)

When every acceptance criterion above is met, do the steps below in order.
Do not stop before your commit lands. The commit is part of the job.

Do not stop to ask a question. No one can answer it: this run has no later
turn. If something is unclear, make the safest reasonable choice, say what you
chose in your final report, and finish. If you truly cannot go on, end with the
verdict line SCHEDULER_VERDICT: FAIL and the reason.

Run every check in the foreground. This rule covers the whole run, not only step ${verifyStepNum}.
It covers every test, typecheck, lint and build command, while you build and while you verify.
- Run each command SYNCHRONOUSLY and wait for it to return.
- Never start a check as a background task (no background Bash).
- Never call Monitor, TaskOutput or ScheduleWakeup to collect a result later.
  Why: a headless \`claude -p\` run has no later turn. Nothing will deliver
  that result, and the run ends with no commit and no verdict.
- Your foreground Bash limit is ${BASH_DEFAULT_TIMEOUT_MS / 1000}s by default and ${BASH_MAX_TIMEOUT_MS / 1000}s at most.
  Wrap long commands to fit inside it, for example \`timeout ${Math.floor(BASH_MAX_TIMEOUT_MS / 1000)} npm test\`.
- If a check still cannot finish in time, stop and end with the verdict line
  SCHEDULER_VERDICT: FAIL and the reason. Do not put it off.

`;
}

const FINISH_REVIEW_STEPS_IN_RUN = `1. CODE REVIEW — run \`/code-review medium --fix\` on your changes.
   Always pass the level word medium.
   Never call /code-review with no level, or at xhigh, max or ultra, in this run.
   Why: with no level the skill uses this run's effort, and at max it starts 10 or
   more review agents and runs 30+ minutes, longer than the job budget. The run is
   killed before your verdict line.
   Apply the fixes it finds, correctness first. If you think a finding is wrong, say why in your final report.
   Do not skip a finding silently. If \`/code-review\` is not available here,
   review your own diff with the same care.
2. SECURITY REVIEW — run \`/security-review\` and fix every finding, or explain
   why it is safe. If it is not available, check your diff yourself for
   injection, secrets, path traversal and unsafe input handling.
   A review command may tell you its report must be your final reply. In this run it is not.
   Carry its findings into your final report and go on to the next step.
`;

const FINISH_REVIEW_STEP_DEFERRED = `1. REVIEW — skip it in this run. The plan's trailing validator job reviews code and security once, for the whole plan. Do NOT run /code-review or /security-review here.
`;

// Runtime folders the COMMIT step bans outright, built from opsOwnership's
// RUNTIME_NAMESPACES so a new runtime namespace is banned with no edit here.
const FINISH_RUNTIME_FOLDERS = RUNTIME_NAMESPACES
  .map((ns) => `session-manager-operations/${ns}/`).join(', ');

// Fix-plan-only VERDICT bullet: the scheduler already accepts a zero-edit fix
// plan's PASS (runVerify commitGuardVerdict's isFixPlanJob), so tell the
// executor so — otherwise "PASS needs a landed commit" pushes it into
// force-adding an ignored runtime record just to have something to commit.
const FINISH_FIX_PLAN_VERDICT_LINE = `
   - This job is an auto fix plan.
     An auto fix plan whose steps changed no file has nothing to commit
     and prints PASS when the gate is green. Do not invent a commit to have one.`;

// Artifact-only VERDICT bullet + COMMIT sentence (PRD 3109): a PRD with
// deliverable: artifact + artifactPaths commits nothing by design, and
// runVerify's artifact exemption already accepts its no-commit PASS — so say
// so, or "PASS needs a landed commit" yields a false FAIL after a green gate.
const FINISH_ARTIFACT_ONLY_VERDICT_LINE = `
   - This job is artifact-only: its PRD declares deliverable: artifact.
     It commits nothing by design, so no commit is expected. When the
     gate is green and the tree is clean, print PASS. Never print FAIL
     for the missing commit, and do not invent a commit to have one.`;

const FINISH_ARTIFACT_ONLY_COMMIT_LINE = `
   This job is artifact-only: its output is git-excluded, so there is nothing to stage. Skip the commit and go to the next step.`;

/**
 * jobDeclaredArtifactPaths(job) → Promise<string[]> — the job PRD's
 * frontmatter artifactPaths (live PRD, else its archived copy). [] on any
 * read/parse error; never throws.
 */
async function jobDeclaredArtifactPaths(job) {
  try {
    const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
    if (!prdPath) return [];
    const fm = parsePrdFile(fs.readFileSync(prdPath, 'utf8')).frontmatter;
    if (!fm || !Array.isArray(fm.artifactPaths)) return [];
    // Only plan-records entries are this harvest's; every other declared
    // artifact belongs to harvestJobArtifacts and must not log a refusal here.
    return fm.artifactPaths.filter((p) => typeof p === 'string'
      && path.posix.normalize(p.replace(/\\/g, '/')).startsWith(ARTIFACT_PLAN_RECORDS_PREFIX));
  } catch {
    return [];
  }
}

/**
 * harvestJobPlanRecords(job, worktreeDir, projectRoot, launchDir) — copy this run's
 * plan records from its worktree into the main checkout: the job's own
 * plan-records/<epicId>/ folder plus every plan record its PRD declares in
 * frontmatter artifactPaths (which may sit in another Epic's folder). Reads
 * launchDir (the folder the job ran in) first, then the worktree top.
 * Logs, never throws.
 */
async function harvestJobPlanRecords(job, worktreeDir, projectRoot, launchDir = undefined) {
  try {
    const epicId = job.epicId || job.sourcePromptId;
    if (!epicId || !worktreeDir || !projectRoot || path.resolve(worktreeDir) === path.resolve(projectRoot)) return;
    const declaredPaths = await jobDeclaredArtifactPaths(job);
    const { copied, skipped } = harvestPlanRecords({ worktreeDir, launchDir, projectRoot, epicId, declaredPaths });
    if (copied.length) console.log(`[scheduler] ${job.slug}: harvested ${copied.length} plan record(s) into ${projectRoot}`);
    for (const sk of skipped) console.warn(`[scheduler] ${job.slug}: plan record not harvested: ${sk.path} — ${sk.reason}`);
  } catch (e) {
    console.error(`[scheduler] ${job.slug}: plan record harvest failed`, e);
  }
}

const ARTIFACT_PLAN_RECORDS_PREFIX = 'session-manager-operations/plan-records/';

/**
 * jobArtifactRunId(job, runId) — the staging-folder key for ONE job run. The
 * batch runId (pickRunDir) is shared by every job in a tick, so the job slug
 * is appended; an id the store would refuse falls back to a stable hash.
 */
function jobArtifactRunId(job, runId) {
  const slug = job && typeof job.slug === 'string' ? job.slug : '';
  const base = [runId, slug].filter((v) => typeof v === 'string' && v).join('-');
  if (base && artifactStore.RUN_ID_RE.test(base)) return base;
  return `job-${require('node:crypto').createHash('sha256').update(base || 'unknown').digest('hex').slice(0, 32)}`;
}

/**
 * harvestJobArtifacts(job, worktreeDir, projectRoot, { runId, launchDir }) — copy
 * this job's declared artifactPaths (regular files, looked up in launchDir — the
 * folder the job ran in — then in worktreeDir; the first hit wins; plan records
 * excluded — harvestJobPlanRecords owns them) and its SM_ARTIFACTS_DIR staging
 * folder into the project's Artifacts store (artifacts/<epic-id>/, producer
 * prdSlug) before the worktree is removed. Logs, never throws.
 */
async function harvestJobArtifacts(job, worktreeDir, projectRoot, { runId = job && job.runId, launchDir = worktreeDir } = {}) {
  const slug = job && job.slug;
  try {
    const epicId = job.epicId || job.sourcePromptId;
    if (!epicId || !worktreeDir || !projectRoot) return;
    if (!fs.existsSync(worktreeDir)) {
      console.warn(`[scheduler] ${slug}: artifact harvest skipped — worktree missing: ${worktreeDir}`);
      return;
    }
    const producer = { epicId, prdSlug: slug || null, sessionId: job.sessionId || null };
    const wtBase = path.resolve(worktreeDir);
    const bases = [...new Set([path.resolve(launchDir), wtBase])];
    let published = 0;
    /** every publish result of this harvest, for the one 'artifact-ready' notice */
    const landed = [];
    const declared = Array.isArray(job.artifactPaths) ? job.artifactPaths : [];
    for (const p of declared) {
      if (typeof p !== 'string' || !p || p.includes('\0')) continue;
      const norm = path.posix.normalize(p.replace(/\\/g, '/'));
      if (norm.startsWith(ARTIFACT_PLAN_RECORDS_PREFIX)) continue;
      let abs = null;
      let miss = 'missing';
      for (const base of bases) {
        const candidate = path.resolve(base, p);
        const rel = path.relative(base, candidate);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { miss = 'outside the worktree'; continue; }
        let st;
        try { st = fs.lstatSync(candidate); } catch { continue; }
        if (!st.isFile()) { miss = 'not a regular file'; continue; }
        abs = candidate;
        break;
      }
      if (!abs) { console.warn(`[scheduler] ${slug}: artifact not harvested: ${p} — ${miss}`); continue; }
      const res = await artifactStore.publishArtifact({
        projectRoot, epicId, srcPath: abs, producer, allowedRoots: [wtBase],
      });
      if (res.ok) { published += 1; landed.push({ storedPath: res.storedPath, entry: res.entry }); }
      else console.warn(`[scheduler] ${slug}: artifact not harvested: ${p} — ${res.error}`);
    }
    if (runId) {
      let stagingDir = null;
      try { stagingDir = artifactStore.stagingDirFor({ runId: jobArtifactRunId(job, runId) }); } catch (e) {
        console.warn(`[scheduler] ${slug}: artifact staging folder unavailable — ${e && e.message ? e.message : e}`);
      }
      if (stagingDir) {
        const { published: pub, skipped } = await artifactStore.ingestDir({ projectRoot, epicId, srcDir: stagingDir, producer });
        published += pub.length;
        landed.push(...pub);
        for (const sk of skipped) console.warn(`[scheduler] ${slug}: staged artifact not harvested: ${sk.path} — ${sk.reason}`);
        try { fs.rmdirSync(stagingDir); } catch { /* not empty (skipped files) or already gone */ }
      }
    }
    if (published) console.log(`[scheduler] ${slug}: harvested ${published} artifact(s) into ${projectRoot}`);
    // One 'artifact-ready' notice for everything this harvest published (never throws).
    if (landed.length) await postArtifactReadyNotice({ cwd: projectRoot, epicId, entries: landed });
  } catch (e) {
    console.error(`[scheduler] ${slug}: artifact harvest failed`, e);
  }
}

// Validator jobs only (`--json-schema`): the CLI replaces the result text
// with the JSON, so the scheduler reads the verdict from structured output.
const FINISH_VALIDATOR_VERDICT_LINE = `
   - Your structured output's schedulerVerdict (and failReason) is what the scheduler reads as this verdict.`;

// Plan-reviewer jobs (`--json-schema` PLAN_REVIEW_SCHEMA): the structured
// object is the whole deliverable; there is nothing to commit.
// Plan-reviewer COMMIT sentence: the reviewer is not artifact-only (its PRD
// declares no deliverable: artifact), but it still commits nothing — say so in
// the COMMIT step too, not only in the VERDICT bullet below.
const FINISH_PLAN_REVIEWER_COMMIT_LINE = `
   PLAN REVIEWER: you edit no files, so there is nothing to stage. Skip the commit and go to the next step.`;

const FINISH_PLAN_REVIEWER_LINE = `
   - PLAN REVIEWER: your deliverable is the structured output object (PLAN_REVIEW_SCHEMA) ONLY. Do not commit, do not edit files; the scheduler reads the object, not this verdict line.`;

// Report-handler jobs (`--json-schema` REPORT_HANDLER_SCHEMA): same shape as
// the plan reviewer — the structured object is the whole deliverable.
const FINISH_REPORT_HANDLER_COMMIT_LINE = `
   REPORT HANDLER: you edit no files, so there is nothing to stage. Skip the commit and go to the next step.`;

const FINISH_REPORT_HANDLER_LINE = `
   - REPORT HANDLER: your deliverable is the structured output object (REPORT_HANDLER_SCHEMA) ONLY. There is nothing to commit; do not edit files. The scheduler reads the object, not this verdict line.`;

function buildFinishTail({ verifyStepNum, commitStepNum, verdictStepNum, isFixPlan = false, isArtifactOnly = false, isValidator = false, isPlanReviewer = false, isReportHandler = false }) {
  return `${verifyStepNum}. VERIFY — run every command in the PRD's \`# Gate\` section, in order, in the
   foreground. Each must exit 0. If the PRD has no \`# Gate\` section, run the
   project's own typecheck, lint and test commands instead. The project's
   CLAUDE.md names them; if it does not, find them in the repo. Do not assume npm.
${commitStepNum}. COMMIT — stage only the exact paths you created or changed for this PRD,
   then commit:
     \`git add <path> [<path>...] && git commit -m "<type>(<scope>): <summary>"\`
   If you found work worth doing outside this PRD's criteria, add one
   \`Follow-up: <one line>\` trailer per item (a second -m), for example:
     \`git commit -m "<type>(<scope>): <summary>" -m "Follow-up: <item>"\`
   Do not do that work.
   Never stage the whole tree with a wildcard or blanket git add.
   Why: other jobs may be writing files in this same working tree right now.
   A blanket add puts their half-done work in your commit and breaks both
   jobs' verdicts. Always commit your own work: this rule changes what you
   stage, never whether you commit.
   Never run \`git add -f\` or \`git add --force\` on a path git ignores, unless the
   PRD's # Files section names that exact path AND that path is not under
   session-manager-operations/. If git add refuses a path as
   ignored, leave it out of the commit and name it in your final report.
   Why: an ignored path is usually live runtime state, not work product.
   A record under session-manager-operations/plan-records/<epic-id>/ is written in this worktree and never staged; the scheduler copies it to the main checkout.
   Never commit any file under these folders (except each folder's top-level README.md, the layout contract), even when the PRD names it:
     ${FINISH_RUNTIME_FOLDERS}
   Why: those folders hold the app's live state. A commit of them breaks the
   running scheduler for every checkout that pulls it.${isArtifactOnly ? FINISH_ARTIFACT_ONLY_COMMIT_LINE : ''}${isPlanReviewer ? FINISH_PLAN_REVIEWER_COMMIT_LINE : ''}${isReportHandler ? FINISH_REPORT_HANDLER_COMMIT_LINE : ''}
${verdictStepNum}. VERDICT LINE — end your final report with exactly one of these lines.
   Put nothing after it, except the FOREIGN_WIP_PATHS line described below.
     SCHEDULER_VERDICT: PASS
     SCHEDULER_VERDICT: FAIL <one-line reason>
     SCHEDULER_VERDICT: BLOCKED_BY_FOREIGN_WIP
   - Print PASS only when the gate is green AND the commit from step ${commitStepNum} landed.${isFixPlan ? FINISH_FIX_PLAN_VERDICT_LINE : ''}${isArtifactOnly ? FINISH_ARTIFACT_ONLY_VERDICT_LINE : ''}${isValidator ? FINISH_VALIDATOR_VERDICT_LINE : ''}${isPlanReviewer ? FINISH_PLAN_REVIEWER_LINE : ''}${isReportHandler ? FINISH_REPORT_HANDLER_LINE : ''}
   - Print FAIL when the gate is red or the commit could not land. Also print
     FAIL when a step needs something this run cannot reach (live runtime
     state, credentials, an account or dashboard action, a host install): do
     everything else, commit it, and name exactly what is missing in the
     reason. Never ask a question.
   - Never print PASS on a red gate. Why: a false PASS ships broken work that
     no one notices. A true PASS plus a landed commit lets the scheduler ignore
     harmless noise in your transcript, such as grep hits for "Error", an early
     red test run, or debug tracebacks.
   - Print BLOCKED_BY_FOREIGN_WIP ONLY when your gate failed because of a
     sibling job's unfinished, uncommitted file — never because of your own
     change — AND every failing path is one this prompt already listed as
     foreign (see the "FOREIGN WORKING-TREE STATE" section above, if present).
     Add a second line that names every such path:
       FOREIGN_WIP_PATHS: <path1>, <path2>, ...
     The scheduler checks each listed path against the list it gave you. List
     a path only if (a) this prompt told you it is foreign work, not yours,
     and (b) it is why your gate failed. One path that is not on that list
     turns the whole verdict back into FAIL. Claiming this for your own bug is
     a false verdict, just like a false PASS.

A job that ends with uncommitted changes counts as INCOMPLETE and is flagged
for review. Do not add work beyond the acceptance criteria: these steps are the
only work after them. If you cannot fix a review finding within scope, commit
what you have, describe the finding in the commit body, and note the follow-up
in your final report.`;
}

/**
 * buildFinishProtocol({ reviewInRun }) → string
 *
 * `reviewInRun: true` (default) is byte-for-byte FINISH_PROTOCOL: steps 1-5
 * are CODE REVIEW, SECURITY REVIEW, VERIFY, COMMIT, VERDICT LINE.
 * `reviewInRun: false` collapses the two review steps into one deferral note
 * (step 1) and renumbers VERIFY/COMMIT/VERDICT LINE to 2-4 — used when
 * `hasDownstreamValidator` (lib/prd/planValidator.cjs) finds this job's diff will
 * be re-reviewed once by the plan's own trailing validator job, so asking
 * every work-item to also run /code-review + /security-review inline is
 * redundant review work.
 * `isFixPlan: true` (auto fix-plan jobs only) adds one VERDICT bullet: a fix
 * plan that changed no file has nothing to commit and prints PASS on a green
 * gate. Omitted/false leaves the text unchanged.
 * `isArtifactOnly: true` (PRDs whose own frontmatter has deliverable:
 * artifact + non-empty artifactPaths — PRD 3109) adds one VERDICT bullet
 * (after the fix-plan bullet when both are set) and one COMMIT sentence: the
 * job commits nothing by design and prints PASS on a green gate with a clean
 * tree, never FAIL for the missing commit. Self job 826 printed exactly that
 * false FAIL. Omitted/false leaves the text unchanged.
 * `isReportHandler: true` drops the review step whatever `reviewInRun` says (the
 * job changes no code) and says the structured object is the deliverable.
 */
function buildFinishProtocol({ reviewInRun = true, isFixPlan = false, isArtifactOnly = false, isValidator = false, isPlanReviewer = false, isReportHandler = false } = {}) {
  if (isReportHandler) {
    return buildFinishHead(1)
      + buildFinishTail({ verifyStepNum: 1, commitStepNum: 2, verdictStepNum: 3, isFixPlan, isArtifactOnly, isReportHandler });
  }
  if (reviewInRun) {
    return buildFinishHead(3) + FINISH_REVIEW_STEPS_IN_RUN
      + buildFinishTail({ verifyStepNum: 3, commitStepNum: 4, verdictStepNum: 5, isFixPlan, isArtifactOnly, isValidator, isPlanReviewer });
  }
  return buildFinishHead(2) + FINISH_REVIEW_STEP_DEFERRED
    + buildFinishTail({ verifyStepNum: 2, commitStepNum: 3, verdictStepNum: 4, isFixPlan, isArtifactOnly, isValidator, isPlanReviewer });
}

/** Pure: role flags for buildFinishProtocol. isArtifactOnly comes from the PRD only. */
function finishProtocolFlagsFor(job, isArtifactOnly) {
  return {
    isArtifactOnly: !!isArtifactOnly, isValidator: job.agentType === 'validator', isPlanReviewer: job.agentType === 'plan-reviewer',
    ...(job.agentType === 'report-handler' ? { isReportHandler: true } : {}),
  };
}

/**
 * Pure: the --json-schema a job of this agentType is spawned with, or null.
 * `planReviewJsonSchema` is the plan-narrowed schema (planReviewSchemaForSpawn).
 * @param {string|undefined} agentType
 * @param {object|null} planReviewJsonSchema
 * @returns {object|null}
 */
function jobJsonSchemaFor(agentType, planReviewJsonSchema) {
  if (agentType === 'validator') return VALIDATOR_VERDICT_SCHEMA;
  if (agentType === 'plan-reviewer') return planReviewJsonSchema;
  if (agentType === 'report-handler') return REPORT_HANDLER_SCHEMA;
  return null;
}

const FINISH_PROTOCOL = buildFinishProtocol({ reviewInRun: true });

// Machine-wide roots resolve lazily via lib/scheduler/schedulerPaths.cjs (SM_SCHEDULER_HOME
// override) — never module-scope consts. The ROOT/PRDS_DIR/RUNS_DIR/
// SCHEDULER_STATE_PATH exports below are lazy getters over the same resolver.
const HEARTBEAT_MAX_BYTES = 1024 * 1024;
// DEFAULT_PROJECT_CWD imported from lib/scheduler/schedulerBatch.cjs (single source of truth).

// Per-job memory reservations are MEASURED (lib/scheduler/jobMemoryStats.cjs: p75 for
// a new job, p50 growth for a running one, one shared spike buffer) and applied by
// loadGate.measuredMemoryGate in tickBody. The flat 2.5 GB/job rule (raised from 1.5 GB
// after the 2026-06-16 OOM: 3 concurrent jobs pushed a 24 GB host ~10 GB into swap and
// the OOM killer took Electron) survives only as jobMemoryStats' too-few-samples fallback.

// Absolute headroom kept free for the Electron host (main + renderer + GPU) and
// the OS — NEVER lent to jobs. Without it the gate green-lights a job whenever
// MemAvailable is just above per-job need, starving the very process that owns
// the ptys; that's the one the OOM killer then reaps. Subtracted from
// MemAvailable before the per-job gate runs. See availableForJobs().
const RESERVED_HOST_MB = 3000;

// oom_score_adj for each claude -p job (Electron stays 0): jobs die before Electron.
// Badness = rss + adj/1000 * (RAM+swap): 500 adds ~20 GB here, 200 ~8 GB (Chrome's own 200).
// 2026-10-31: a 388 MB Blender (+20 GB) outranked an 11.5 GB Chrome (+8 GB) and died in
// its place while the hog kept growing. 200 lets size decide among job children and
// still outranks Electron. The gate caps starts; this picks the victim of a slipped spike.
const OOM_SCORE_ADJ_JOB = 200;

const DEFAULT_CONFIG = {
  offsetMinutes: 15,
  defaultCwd: DEFAULT_PROJECT_CWD,
  // 'when-available' = poll usage and fire whenever utilization < threshold.
  // 'manual'          = only fire on explicit Run now click.
  firePolicy: 'when-available',
  // For 'when-available'. Fire only when BINDING-window utilization < this
  // percent. Binding = the most-consumed unscoped window (five_hour OR weekly):
  // dispatching into an exhausted weekly window would just produce 429s, so the
  // gate holds on it — a hold that can last days, which is why it is surfaced
  // loudly (utilizationHold snapshot field, heartbeat window name, health).
  utilizationThreshold: 90,
  // Opt-in per-lane pacing/pro-rating of 'pause above' (owner 2026-12-13); off = flat.
  utilizationProRate: false,
  schemaVersion: 1,
  supervisor: {
    enabled: true,
    intervalMinutes: 15,
    maxConcurrentProbes: 2,
    probeStaleThresholdMinutes: 10,
  },
};

// ---------- memory gate ----------

/**
 * Returns available system memory in MB.  Reads /proc/meminfo on Linux; fails
 * open (returns Infinity) on darwin or on any parse/read error so the gate
 * never blocks scheduling on unsupported platforms.
 */
function parseMemInfo(raw) {
  const kb = (name) => {
    const m = String(raw).match(new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm'));
    return m ? Math.floor(parseInt(m[1], 10) / 1024) : null;
  };
  const avail = kb('MemAvailable');
  return {
    availableMb: avail === null ? Infinity : avail,
    swapTotalMb: kb('SwapTotal') ?? 0,
    swapFreeMb: kb('SwapFree') ?? 0,
  };
}

/**
 * Reads /proc/meminfo; fails open (Infinity, no swap) off Linux or on any error.
 * SM_MEMINFO_PATH redirects the read to a fixture file. It is for tests only —
 * nothing in production sets it.
 */
function readMemInfo() {
  const open = { availableMb: Infinity, swapTotalMb: 0, swapFreeMb: 0 };
  if (process.platform !== 'linux') return open;
  try {
    return parseMemInfo(fs.readFileSync(process.env.SM_MEMINFO_PATH || '/proc/meminfo', 'utf8'));
  } catch {
    return open;
  }
}

let swapGateLogged = false;
function getAvailableMemMb() {
  return readMemInfo().availableMb;
}

const SWAP_LOW_FREE_FRACTION = 0.10;

/**
 * Pure helper: when swap is configured and under 10% free, allow at most ONE
 * job running in total (so 0 running still lets 1 start — never a hard hold
 * at zero). No swap configured = no clamp. Exported for unit tests.
 */
function swapLimitedBatchSize(mem, runningCount, batchLen) {
  const total = Number(mem?.swapTotalMb) || 0;
  if (total <= 0) return batchLen;
  const free = Number(mem?.swapFreeMb) || 0;
  if (free >= total * SWAP_LOW_FREE_FRACTION) return batchLen;
  return Math.min(batchLen, Math.max(0, 1 - runningCount));
}

/**
 * Memory available to LAUNCH jobs with: MemAvailable minus the host reserve,
 * floored at 0. Keeping the host reserve out of the job budget is what stops the
 * gate from green-lighting a job into an OOM that kills Electron. Fails open
 * (Infinity) on non-Linux where MemAvailable is unknown. Exported for tests.
 */
function availableForJobs(availableMb, reservedHostMb) {
  if (availableMb === Infinity) return Infinity;
  return Math.max(0, availableMb - reservedHostMb);
}

/**
 * Bias a spawned job's oom_score_adj up so the kernel OOM killer sacrifices the
 * (restartable) job before Electron. Raising a child's OWN score is privilege-
 * free; lowering Electron's would need CAP_SYS_RESOURCE. Linux-only, best-effort
 * — the job may have already exited (write ENOENTs), which is fine. See the
 * 2026-06-16 OOM-kills-Electron incident.
 */
function biasJobOomScore(pid) {
  if (process.platform !== 'linux' || !pid) return;
  try {
    fs.writeFileSync(`/proc/${pid}/oom_score_adj`, String(OOM_SCORE_ADJ_JOB));
  } catch {
    /* job already exited, or /proc unavailable — best-effort hardening only */
  }
}

// ---------- job memory scope (systemd cgroup cap) ----------

const memoryScope = require('./lib/process/memoryScope.cjs');

/**
 * Decide whether a job's spawn target is wrapped in a systemd memory scope.
 * Returns { spawn, unit }: unwrapped → the input target and unit null (today's
 * behaviour untouched); wrapped → systemd-run command/args (argv0 dropped: the
 * scope execs `claude` in place, so the pid and process group stay the job's).
 * Unit = sm-job-<sanitized slug>-<run timestamp>.
 */
function planJobScope({ jobSpawn, jobArgs, slug, startedAt, deps = {} }) {
  // Limits first: with the cap off, never probe systemd.
  const limits = deps.memoryLimitsFor
    ? deps.memoryLimitsFor({ totalRamMb: Math.floor(os.totalmem() / 1048576) })
    : memoryScope.schedulerJobMemoryLimits();
  const supported = limits ? (deps.scopeSupported || memoryScope.scopeSupported)() : false;
  if (!supported || !limits) return { spawn: jobSpawn, unit: null, memoryMaxMb: null };
  const unit = `sm-job-${memoryScope.sanitizeUnit(slug)}-${startedAt}`;
  const wrapped = (deps.wrapInMemoryScope || memoryScope.wrapInMemoryScope)({
    command: jobSpawn.command, args: jobSpawn.args || jobArgs, unit, limits,
  });
  return { spawn: { ...jobSpawn, command: wrapped.command, args: wrapped.args, argv0: undefined }, unit, memoryMaxMb: limits.memoryMaxMb };
}

/**
 * Failure reason for a job its own scope OOM-killed: the last sampled
 * oom_kill > 0 on a non-zero (or signal) exit. Null otherwise.
 */
function memoryCapFailureReason(state, exitCode) {
  if (!state || !(Number(state.oomKills) > 0) || exitCode === 0) return null;
  const cap = Number(state.memoryMaxMb) > 0 ? `${Math.round(state.memoryMaxMb / 1024)} GB ` : '';
  return `job hit its ${cap}memory cap (oom_kill=${state.oomKills})`;
}

/** Reads the job's cgroup dir from /proc/<pid>/cgroup (cgroup v2). Null when unavailable. */
function readJobCgroupDir(pid, unit, fsImpl = fs) {
  try {
    const line = String(fsImpl.readFileSync(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find((l) => l.startsWith('0::'));
    const rel = line ? line.slice(3).trim() : '';
    if (!rel || (unit && !rel.includes(unit))) return null;
    return path.join('/sys/fs/cgroup', rel);
  } catch {
    return null;
  }
}

/** Reads memory.peak + oom_kill into state.peak/state.oomKills; keeps the last good values when files are gone. */
function sampleJobScope(state, fsImpl = fs) {
  if (!state || !state.cgroupDir) return;
  try {
    const peak = Number(String(fsImpl.readFileSync(path.join(state.cgroupDir, 'memory.peak'), 'utf8')).trim());
    if (Number.isFinite(peak)) state.peak = peak;
  } catch { /* gone: keep last */ }
  try {
    const m = /^oom_kill\s+(\d+)/m.exec(String(fsImpl.readFileSync(path.join(state.cgroupDir, 'memory.events'), 'utf8')));
    if (m) state.oomKills = Number(m[1]);
  } catch { /* gone: keep last */ }
}

const JOB_SCOPE_SAMPLE_MS = 30000;

// Newest run logs the boot backfill reads at most (each read whole; repeats are deduped).
const MEMORY_BACKFILL_MAX_FILES = 500;

/** The heartbeat's view of the last memory-gate decision (deferred or clamped), or null. */
function heartbeatMemGate(g) {
  if (!g) return null;
  const pick = ['availableMb', 'threshold', 'reservationMb', 'spikeBufferMb', 'runningGrowthMb', 'consumedMb', 'measured', 'deferred', 'clamped', 'at'];
  return Object.fromEntries(pick.filter((k) => g[k] !== undefined).map((k) => [k, g[k]]));
}

/**
 * Seeds the job-memory store from the scheduler runs folder itself
 * (schedulerPaths.runsDir(): <runId>/<slug>.log). jobMemoryStats.backfillFromRunLogs
 * lists at most 2 × MEMORY_BACKFILL_MAX_FILES run folders, reads the newest
 * MEMORY_BACKFILL_MAX_FILES logs in bounded batches, runs only while the store holds
 * fewer than 30 samples, dedupes by run folder + unit, and never rejects. Its store
 * reads, run-log I/O and final store write (atomicFs.writeTextAtomic) are all async;
 * the one synchronous step is re-appending a live recordPeak that landed during that
 * write (see backfillFromRunLogs). `deps.runsDir` defaults to schedulerPaths.runsDir().
 * Resolves to the number of samples added.
 */
async function backfillMemoryStats(deps = {}) {
  const runsDir = deps.runsDir || schedulerPaths.runsDir();
  const added = await (deps.backfillFromRunLogs || jobMemoryStats.backfillFromRunLogs)(runsDir, { maxFiles: MEMORY_BACKFILL_MAX_FILES });
  if (added > 0) console.log(`[scheduler] memory stats: backfilled ${added} job peak(s) from ${runsDir}`);
  return added;
}

// Delay after scheduler start before the one memory backfill pass (keeps it off the boot path).
const MEMORY_BACKFILL_DELAY_MS = 60_000;
let memoryBackfillTimer = null;
let memoryBackfillPending = null;
let memoryBackfillSettle = null; // resolves memoryBackfillPending early (cancel)

/**
 * Schedules ONE backfillMemoryStats pass MEMORY_BACKFILL_DELAY_MS from now on an
 * unref'd timer, so boot itself never reads run logs. A second call while a pass
 * is pending returns the same promise. Resolves to the samples added (0 on error,
 * 0 when cancelMemoryBackfill() runs first). Scheduling itself does no fs work.
 */
function scheduleMemoryBackfill(deps = {}) {
  if (memoryBackfillPending) return memoryBackfillPending;
  const delayMs = deps.delayMs ?? MEMORY_BACKFILL_DELAY_MS;
  memoryBackfillPending = new Promise((resolve) => {
    memoryBackfillSettle = resolve;
    memoryBackfillTimer = setTimeout(() => {
      memoryBackfillTimer = null;
      backfillMemoryStats(deps).catch(() => 0).then(resolve);
    }, delayMs);
    if (memoryBackfillTimer.unref) memoryBackfillTimer.unref();
  });
  const pending = memoryBackfillPending.finally(() => {
    if (memoryBackfillPending === pending) { memoryBackfillPending = null; memoryBackfillSettle = null; }
  });
  memoryBackfillPending = pending;
  return pending;
}

/**
 * stop() path: clears a not-yet-fired backfill timer and settles the pending
 * scheduleMemoryBackfill() promise with 0, so no awaiter hangs after stop(). A pass
 * already reading logs is not interrupted (it never rejects and ends on its own);
 * its awaiters still see 0.
 */
function cancelMemoryBackfill() {
  if (memoryBackfillTimer) { clearTimeout(memoryBackfillTimer); memoryBackfillTimer = null; }
  const settle = memoryBackfillSettle;
  memoryBackfillSettle = null;
  memoryBackfillPending = null;
  if (settle) settle(0);
}

/** Starts the unref'd 30 s sampler once cgroupDir is known; finalizeJobScope clears it. */
function startJobScopeSampling(state, fsImpl = fs) {
  if (!state || !state.cgroupDir || state.finalized || state.sampler) return;
  sampleJobScope(state, fsImpl);
  state.sampler = setInterval(() => sampleJobScope(state, fsImpl), JOB_SCOPE_SAMPLE_MS);
  if (state.sampler.unref) state.sampler.unref();
}

/**
 * Logs the last sampled memory.peak + oom_kill to the run log, records the peak with
 * the job's agentType ('dev-lead' when absent) and run folder (state.runId) through jobMemoryStats.recordPeak (the
 * memory gate's measured reservations), then stops the scope exactly once.
 */
function finalizeJobScope(state, safeLog, deps = {}) {
  if (!state || !state.unit || state.finalized) return;
  state.finalized = true;
  const fsImpl = deps.fs || fs;
  if (state.sampler) { clearInterval(state.sampler); state.sampler = null; }
  try {
    if (!state.cgroupDir && state.pid) state.cgroupDir = readJobCgroupDir(state.pid, state.unit, fsImpl);
    sampleJobScope(state, fsImpl);
    const hasPeak = Number.isFinite(state.peak);
    const hasOom = state.oomKills !== undefined && state.oomKills !== null;
    if (hasPeak || hasOom) {
      safeLog(`\n[scheduler] memory scope ${state.unit}: peak=${hasPeak ? `${Math.round(state.peak / 1048576)}MB` : 'n/a'} ` +
        `oom_kill=${hasOom ? state.oomKills : 'n/a'}\n`);
    }
    if (hasPeak) {
      const agentType = typeof state.agentType === 'string' && state.agentType ? state.agentType : 'dev-lead';
      (deps.recordPeak || jobMemoryStats.recordPeak)({
        agentType, peakMb: Math.round(state.peak / 1048576), unit: state.unit,
        ...(state.runId ? { runId: state.runId } : {}),
      });
    }
  } catch { /* stats are best-effort */ }
  (deps.stopScope || memoryScope.stopScope)(state.unit);
}

// ---------- fs helpers ----------

// ---------- per-project PRD dir resolution (PRD 808) ----------
//
// PRDS_DIR above is now the LEGACY global dir — kept only as a migration
// source and a search fallback. Live PRDs resolve per-job to
// `<job.cwd>/session-manager-operations/scheduler/prds/` via prdLocations.cjs.

/**
 * Last-line guard before any 'prd-missing' retire: bust the project-cwd cache
 * and re-check every job-scoped dir plus findPrdDirForJob for
 * `<dir>/<slug>.md`. Returns the first existing absolute path, or null. A
 * stale allProjectCwds scan must never retire a PRD whose file exists.
 */
async function recheckPrdSourceForJob(job) {
  const slug = job && job.slug;
  if (typeof slug !== 'string' || !slug || path.basename(slug) !== slug) return null;
  try { require('./lib/activeSessions.cjs').bustProjectCwdCache({ deep: true }); } catch { /* best-effort */ }
  const dirs = [...(await prdPaths.jobScopedPrdDirs(job))];
  const found = await prdPaths.findPrdDirForJob(job);
  if (found) dirs.push(found);
  for (const dir of dirs) {
    const candidate = path.join(dir, `${slug}.md`);
    try { await fsp.access(candidate); return candidate; } catch { /* not here */ }
  }
  return null;
}

/**
 * Build the non-failure result + run meta for a queued job whose PRD source
 * is gone. Shared by both PRD-read failure exits in executeJob so the
 * stale-skip logic isn't duplicated. Two reasons, both exitCode: 0 (no RCA
 * feedback item, since neither is a real work failure):
 *   - 'prd-archived': the source was archived — archivedTwinExists found it
 *     under a prds-archived/ dir. The work already shipped.
 *   - 'prd-missing': the source is gone everywhere (ENOENT on every
 *     candidate dir, no archived twin either) — most commonly a PRD that
 *     existed at enqueue time and was deleted before dispatch (e.g. a test
 *     fixture that leaked into the live queue and was cleaned up by its own
 *     `finally` block). Retire the row rather than fail it.
 */
function prdArchivedSkipResult(job, cwd, sessionId, startedAt, safeLog, closeFd, metaPath, reason = 'prd-archived', extraMeta = {}) {
  const msg = reason === 'prd-missing'
    ? 'PRD source no longer exists on disk — retiring stale queue entry'
    : (() => {
        const archivedTwin = prdPaths.archivedPrdPathForJob(job);
        return `PRD already archived (${archivedTwin}) — work shipped; retiring stale queue entry`;
      })();
  safeLog(`[scheduler] ${msg}\n`);
  closeFd();
  const finishedAt = Date.now();
  config.writeJsonSync(metaPath, {
    slug: job.slug, cwd, sessionId, exitCode: 0, skipped: reason,
    note: msg, startedAt, finishedAt, durationMs: 0, ...SCHEDULER_META_IDENTITY, ...extraMeta,
  });
  return { exitCode: 0, durationMs: 0, skipped: reason, note: msg, sessionId };
}

/**
 * Mark any still-runnable (pending/running) queue job for the given slugs as
 * completed. Called after a PRD's .md is manually archived (queueOps.cjs's
 * `schedule:archive-prd`) so a stale queue entry can never survive to fire
 * against a PRD that no longer exists in the live prds/ dir — the same
 * ENOENT-avoidance archivedTwinExists provides in executeJob, applied at the
 * archiving source instead of at fire-time.
 *
 * MUST NEVER be called from inside a mutate() body (directly, or transitively
 * via reconcile()/tickBody, which always run inside one) — this function
 * itself calls mutate() below, and a mutate queued from inside a mutate body
 * queues behind the very mutate awaiting it, so mutateTail never settles:
 * every tick wedges machine-wide until the app restarts (proven live
 * 2026-09-25). That is exactly why queueOps.cjs's autoArchiveCompleted (which
 * DOES run inside reconcile()) calls archiveMany with { retire: false } and
 * skips this function entirely — it is exercised only by the manual archive
 * path (queueOps.cjs's `schedule:archive-prd`, called from outside mutate()).
 */
async function retireCompletedSlugs(slugs) {
  const list = Array.isArray(slugs) ? slugs.filter(Boolean) : [];
  if (list.length === 0) return;
  const slugSet = new Set(list);
  await mutate((s) => {
    for (const j of s.jobs) {
      if (!j || !slugSet.has(j.slug)) continue;
      if (j.status !== 'pending' && j.status !== 'running') continue;
      if (!transitionJob(j, 'completed', { reason: 'manual archive of an already-shipped PRD', source: 'retireCompletedSlugs' })) continue;
      j.finishedAt = new Date().toISOString();
      j.exitCode = 0;
      j.error = null;
      delete j.runtime;
    }
  });
  await broadcast({ flush: true });
}

// Bundled authoring guide seeded into the scheduler dir so the session-manager-dev
// plugin's /develop and /prd skills — which reference this stable `~`-absolute
// path — work on any user's machine, not just the author's.
// Line 1 of the template is `<!-- PRD_AUTHORING.md vN -->`: bump vN whenever the
// template changes, or existing installs never receive the update.
const PRD_AUTHORING_TEMPLATE = path.join(__dirname, 'templates', 'PRD_AUTHORING.md');

function ensureDirs() {
  fs.mkdirSync(schedulerPaths.prdsRoot(), { recursive: true });
  fs.mkdirSync(schedulerPaths.runsDir(), { recursive: true });
  // Re-seed the guide whenever the bundled template's version stamp differs.
  try {
    const authoringDest = path.join(schedulerPaths.scheduledPlansRoot(), 'PRD_AUTHORING.md');
    seedAuthoringGuide({
      src: PRD_AUTHORING_TEMPLATE,
      dest: authoringDest,
      write: (abs, text) => config.writeTextAtomic(abs, text, { writer: 'scheduler' }),
    }).catch(() => { /* non-fatal, same as below */ });
  } catch { /* non-fatal: the guide is a convenience, not load-bearing for a run */ }
}

// Atomic JSON write helpers delegate to config.cjs's shared implementation.
// Sync variant is required for the executeJob exit handler (Promise resolver
// callback that must flush meta.json before resolving) — replacing with async
// would deadlock the exit path.
const config = require('./config.cjs');
const { seedAuthoringGuide } = require('./lib/prd/prdAuthoringSeed.cjs');

// ---------- scheduler-state.json (sidecar) ----------

function loadSchedulerState() {
  try {
    const raw = fs.readFileSync(schedulerPaths.schedulerStatePath(), 'utf8');
    const s = JSON.parse(raw);
    if (s.lastObservedReset) cachedNextReset = s.lastObservedReset;
    if (typeof s.lastResetObservedAt === 'number') lastResetObservedAtMs = s.lastResetObservedAt;
    if (typeof s.consecutiveFailures === 'number') consecutiveFailures = s.consecutiveFailures;
    if (typeof s.backoffMs === 'number') backoffMs = s.backoffMs;
    if (typeof s.pauseClearedManuallyAt === 'number') pauseClearedManuallyAt = s.pauseClearedManuallyAt;
    if (typeof s.lastPollAt === 'number') lastPollAt = s.lastPollAt;
    if (typeof s.failureStreakWarned === 'boolean') failureStreakWarned = s.failureStreakWarned;
    if (typeof s.failureStreakWarnedAt === 'number') failureStreakWarnedAt = s.failureStreakWarnedAt;
    failureStreakWarnedAt = budget.restoreFailureStreakWarnedAt(failureStreakWarned, failureStreakWarnedAt, Date.now());
    if (typeof s.lastEscalationAt === 'number') lastEscalationAtMs = s.lastEscalationAt;
    if (typeof s.lastPollOk === 'boolean') lastPollOk = s.lastPollOk;
    if (typeof s.lastFailureKind === 'string' || s.lastFailureKind === null) lastFailureKind = s.lastFailureKind;
    if (typeof s.backoffNextAt === 'number' || s.backoffNextAt === null) backoffNextAt = s.backoffNextAt;
    if (typeof s.cachedUtilization === 'number' || s.cachedUtilization === null) cachedUtilization = s.cachedUtilization;
    if (typeof s.cachedBindingWindowName === 'string' || s.cachedBindingWindowName === null) cachedBindingWindowName = s.cachedBindingWindowName;
    // A pre-provenance file has no flag: a restored number was a real reading.
    cachedUtilizationKnown = typeof s.cachedUtilizationKnown === 'boolean'
      ? s.cachedUtilizationKnown
      : typeof cachedUtilization === 'number';
    restoredUsageWindows = isValidUsageWindowList(s.usageWindows) ? s.usageWindows : null;
    openAutoDispatchHold = restoreOpenAutoDispatchHold(s.openAutoDispatchHold);
    restoreScriptLaneAlert(s.scriptLaneAlert);
  } catch { /* first boot or corrupt — start fresh */ }
}

/** Test-only seam: the module-level fields loadSchedulerState() restores that have no other exported reader. */
function getSchedulerStateSnapshot() {
  return { lastPollOk, lastFailureKind, backoffNextAt, cachedUtilization, cachedBindingWindowName };
}

/** A persisted open hold is trusted only with a string holdKey and a parseable startedAt; restored ones are marked. */
function restoreOpenAutoDispatchHold(v) {
  if (!v || typeof v !== 'object' || typeof v.holdKey !== 'string') return null;
  if (typeof v.startedAt !== 'string' || !Number.isFinite(Date.parse(v.startedAt))) return null;
  return {
    holdKey: v.holdKey,
    reason: typeof v.reason === 'string' ? v.reason : null,
    window: typeof v.window === 'string' ? v.window : null,
    threshold: Number.isFinite(v.threshold) ? v.threshold : null,
    resetsAt: typeof v.resetsAt === 'string' ? v.resetsAt : null,
    lastResetsAt: typeof v.lastResetsAt === 'string' ? v.lastResetsAt : (typeof v.resetsAt === 'string' ? v.resetsAt : null),
    startedAt: v.startedAt,
    maxPercent: Number.isFinite(v.maxPercent) ? v.maxPercent : null,
    heldTicks: Number.isFinite(v.heldTicks) ? v.heldTicks : 0,
    restored: true,
  };
}

/** Test-only seam: the open audit hold, and a reset that drops it from memory (a simulated process exit). */
function _getOpenAutoDispatchHoldForTests() { return openAutoDispatchHold; }
function _forgetOpenAutoDispatchHoldForTests() { openAutoDispatchHold = null; }
/** Test-only seam: a fresh process — no previous tick. */
function _resetPreviousTickUnheldForTests() { previousTickUnheld = false; }

const HOLD_RESET_CONTINUITY_MS = 60_000;

/**
 * Whether `hold` continues the open audit hold: same reason and window, and
 * resetsAt within 60 s (equal strings when either is unparseable). Not
 * holdIdentityKey equality — its nearest-minute rounding flips when a reset
 * near hh:mm:30 jitters by under a second.
 * @param {{ reason?: string | null, window?: string | null, resetsAt?: string | null } | null} open
 * @param {{ reason?: string | null, window?: string | null, resetsAt?: string | number | null } | null} hold
 */
function continuesOpenHold(open, hold) {
  if (!open || !hold) return false;
  if ((open.reason ?? null) !== (hold.reason ?? null)) return false;
  if ((open.window ?? null) !== (hold.window ?? null)) return false;
  const a = open.lastResetsAt ?? open.resetsAt ?? null;
  const b = hold.resetsAt ?? null;
  const ta = a == null ? NaN : Date.parse(String(a));
  const tb = b == null ? NaN : Date.parse(String(b));
  if (Number.isFinite(ta) && Number.isFinite(tb)) return Math.abs(ta - tb) <= HOLD_RESET_CONTINUITY_MS;
  return (a == null ? null : String(a)) === (b == null ? null : String(b));
}

/**
 * Track the auto-dispatch hold in audit-log.jsonl: one started event when a
 * hold opens, one ended event when it lifts or its identity changes. Never
 * throws (an audit failure must not break the tick).
 * @param {object | null} hold currentAutoDispatchHold() result
 * @param {number} pending pending-row count for the started event
 */
function trackAutoDispatchHoldAudit(hold, pending, startObserved = false) {
  try {
    const identity = hold ? autoDispatchHold.holdIdentityKey(hold) : null;
    const open = openAutoDispatchHold;
    if (open && continuesOpenHold(open, hold)) {
      if (Number.isFinite(hold.percent) && (open.maxPercent == null || hold.percent > open.maxPercent)) open.maxPercent = hold.percent;
      open.heldTicks += 1;
      open.lastResetsAt = hold.resetsAt ?? open.lastResetsAt;
      persistSchedulerState();
      return;
    }
    if (open) {
      appendAuditEvent('auto_dispatch_hold_ended', {
        reason: open.reason,
        window: open.window,
        threshold: open.threshold,
        resetsAt: open.resetsAt,
        lastResetsAt: open.lastResetsAt ?? open.resetsAt,
        holdKey: open.holdKey,
        startedAt: open.startedAt,
        endedAt: new Date().toISOString(),
        maxPercent: open.maxPercent,
        heldTicks: open.heldTicks,
        ...(open.restored ? { endedAcrossRestart: true } : {}),
      });
      openAutoDispatchHold = null;
    }
    if (hold) {
      appendAuditEvent('auto_dispatch_hold_started', {
        reason: hold.reason,
        window: hold.window ?? null,
        percent: hold.percent ?? null,
        threshold: hold.threshold ?? null,
        baseThreshold: hold.baseThreshold ?? null,
        resetsAt: hold.resetsAt ?? null,
        holdKey: identity,
        pending,
        startObserved,
        version: SCHEDULER_BUILD_IDENTITY.version,
      });
      openAutoDispatchHold = {
        holdKey: identity,
        reason: hold.reason,
        window: hold.window ?? null,
        threshold: hold.threshold ?? null,
        baseThreshold: hold.baseThreshold ?? null,
        resetsAt: hold.resetsAt ?? null,
        lastResetsAt: hold.resetsAt ?? null,
        startedAt: new Date().toISOString(),
        maxPercent: Number.isFinite(hold.percent) ? hold.percent : null,
        heldTicks: 1,
      };
    }
    persistSchedulerState();
  } catch (e) {
    console.warn('[scheduler] auto-dispatch hold audit failed', e?.message);
  }
}

/**
 * Script-lane usage-hold alert (owner toast). Its own open hold, never
 * openAutoDispatchHold: the paced queue lane holds earlier than the script lane.
 * @type {{ holdKey: string, reason: string, window: string | null, resetsAt: string | null, lastResetsAt: string | null, startedAt: string, unsentToast?: { stage: string, message: string } | null } | null}
 */
let openScriptHold = null;
/** An unsent toast whose hold lifted or was replaced; sent once a window is alive. @type {{ stage: string, message: string } | null} */
let pendingScriptToast = null;

/** Moves an unsent toast off the open hold (newer overwrites older). @returns {boolean} changed */
function keepUnsentScriptToast() {
  if (!openScriptHold || !openScriptHold.unsentToast) return false;
  pendingScriptToast = { ...openScriptHold.unsentToast };
  openScriptHold.unsentToast = null;
  return true;
}

function scriptToastWindowAlive() {
  const w = /** @type {any} */ (mainWindow);
  if (!w || w.isDestroyed()) return false;
  const wc = w.webContents;
  return !!wc && !wc.isDestroyed() && !(typeof wc.isCrashed === 'function' && wc.isCrashed());
}

/** @param {unknown} v */
function restoreScriptLaneAlert(v) {
  openScriptHold = null;
  pendingScriptToast = null;
  if (!v || typeof v !== 'object') return;
  const p = /** @type {any} */ (v).pendingScriptToast;
  if (p && typeof p.message === 'string') pendingScriptToast = { stage: String(p.stage), message: p.message };
  const o = /** @type {any} */ (v).openScriptHold;
  if (o && typeof o.holdKey === 'string' && typeof o.startedAt === 'string' && Number.isFinite(Date.parse(o.startedAt))) {
    openScriptHold = {
      holdKey: o.holdKey,
      reason: typeof o.reason === 'string' ? o.reason : 'utilization-held',
      window: typeof o.window === 'string' ? o.window : null,
      resetsAt: typeof o.resetsAt === 'string' ? o.resetsAt : null,
      lastResetsAt: typeof o.lastResetsAt === 'string' ? o.lastResetsAt : (typeof o.resetsAt === 'string' ? o.resetsAt : null),
      startedAt: o.startedAt,
      unsentToast: o.unsentToast && typeof o.unsentToast.message === 'string' ? { stage: String(o.unsentToast.stage), message: o.unsentToast.message } : null,
    };
  }
  try { usageHoldAlertRegistry().restore(/** @type {any} */ (v).alert); } catch { /* corrupt snapshot: start fresh */ }
}

/** Test-only seam: the open script-lane alert hold, and a simulated process exit. */
function _getOpenScriptHoldForTests() { return openScriptHold; }
function _forgetScriptLaneAlertForTests() { openScriptHold = null; pendingScriptToast = null; usageHoldAlertRegistry().reset(); }

/**
 * Each tick: follow the script-lane hold and, when the registry says an alert
 * is due, append 'usage_hold_alert' and toast via 'schedule:stall'. An unknown
 * reading changes nothing. A stage is marked sent only after the toast went
 * out, so a missing window retries on a later tick. Never throws.
 * @param {number} pendingCount
 */
function trackScriptLaneAlert(pendingCount) {
  try {
    if (pendingScriptToast && scriptToastWindowAlive()) {
      sendIfAlive(mainWindow, 'schedule:stall', { message: `Lifted since this alert: ${pendingScriptToast.message}`, projects: [], kind: 'usage-hold' });
      pendingScriptToast = null;
      persistSchedulerState();
    }
    if (utilizationReading().known !== true) return;
    const raw = currentScriptJobHold();
    const hold = raw && raw.reason === 'utilization-held' ? raw : null;
    if (!hold) {
      if (openScriptHold) { keepUnsentScriptToast(); openScriptHold = null; persistSchedulerState(); }
      return;
    }
    let changed = false;
    if (openScriptHold && continuesOpenHold(openScriptHold, hold)) {
      const nextResetsAt = hold.resetsAt ?? openScriptHold.lastResetsAt;
      if (nextResetsAt !== openScriptHold.lastResetsAt) changed = true;
      openScriptHold.lastResetsAt = nextResetsAt;
    } else {
      changed = true;
      keepUnsentScriptToast();
      openScriptHold = {
        holdKey: autoDispatchHold.holdIdentityKey(hold),
        reason: hold.reason,
        window: hold.window ?? null,
        resetsAt: hold.resetsAt ?? null,
        lastResetsAt: hold.resetsAt ?? null,
        startedAt: new Date().toISOString(),
      };
    }
    const open = openScriptHold;
    const due = usageHoldAlertRegistry().due({
      holdKey: open.holdKey,
      window: open.window,
      startedAt: open.startedAt,
      pendingSlugs: new Array(Math.max(0, pendingCount)).fill(''),
    });
    if (due) {
      appendAuditEvent('usage_hold_alert', {
        stage: due.stage,
        holdKey: open.holdKey,
        window: open.window,
        startedAt: open.startedAt,
        heldJobs: due.heldJobs,
        pending: pendingCount,
      });
      open.unsentToast = { stage: due.stage, message: due.message };
      changed = true;
    }
    // The toast is marked sent only once it went out; no live window (missing, destroyed, crashed) = retry next tick.
    if (open.unsentToast && scriptToastWindowAlive()) {
      sendIfAlive(mainWindow, 'schedule:stall', { message: open.unsentToast.message, projects: [], kind: 'usage-hold' });
      open.unsentToast = null;
      changed = true;
    }
    if (changed) persistSchedulerState();
  } catch (e) {
    console.warn('[scheduler] usage-hold alert failed', e?.message);
  }
}

/** A persisted usageWindows list is trusted only if every entry names a window with a finite percent. */
function isValidUsageWindowList(v) {
  return Array.isArray(v) && v.every((w) => w && typeof w.window === 'string' && Number.isFinite(w.percent));
}

function persistSchedulerState() {
  // Sync write: called from many sync hot paths (clearPause, pollLoop catch
  // block) and the sidecar is tiny (<1 KB). Converting to async here would
  // require threading awaits through pause/resume bookkeeping for negligible
  // benefit — the file is well under one page.
  try {
    config.writeJsonSync(schedulerPaths.schedulerStatePath(), {
      version: 1,
      lastObservedReset: cachedNextReset,
      // Only stamped at the moment a FRESH reset was actually observed (see
      // recordObservedReset) — never Date.now() on every persist call, which
      // used to make a stale cachedNextReset look freshly-confirmed on every
      // tick even when nothing new had been read.
      lastResetObservedAt: lastResetObservedAtMs,
      lastPollAt,
      consecutiveFailures,
      backoffMs,
      pausedReason: null,
      pausedSince: null,
      pauseClearedManuallyAt,
      failureStreakWarned,
      failureStreakWarnedAt,
      lastEscalationAt: lastEscalationAtMs,
      // Circuit fields are read fresh from the live shared breaker each
      // persist — health.cjs (a separate `npm run health` process) reads
      // THESE persisted values, since it never holds the in-memory circuit.
      usageCircuitState: billing.usageCircuit.state(),
      usageCircuitOpenedAt: billing.usageCircuit.openedAt(),
      // Footer/KPI display fields — previously memory-only, so a restart showed
      // misleading placeholders (poll-failed, no rate-limit banner, "—" utilization)
      // until the next post-boot billing poll overwrote them.
      lastPollOk,
      lastFailureKind,
      backoffNextAt,
      cachedUtilization,
      cachedBindingWindowName,
      // Real reading vs the 100% "no reading ever" placeholder, and every
      // unscoped window of the last real reading — so a restart during a
      // non-429 outage (no payload held) still knows weekly_all, not only
      // the binding session window.
      cachedUtilizationKnown,
      usageWindows: utilizationReading().windows,
      openAutoDispatchHold: openAutoDispatchHold
        ? {
          holdKey: openAutoDispatchHold.holdKey,
          reason: openAutoDispatchHold.reason,
          window: openAutoDispatchHold.window,
          threshold: openAutoDispatchHold.threshold,
          resetsAt: openAutoDispatchHold.resetsAt,
          lastResetsAt: openAutoDispatchHold.lastResetsAt,
          startedAt: openAutoDispatchHold.startedAt,
          maxPercent: openAutoDispatchHold.maxPercent,
          heldTicks: openAutoDispatchHold.heldTicks,
        }
        : null,
      scriptLaneAlert: { openScriptHold, pendingScriptToast, alert: usageHoldAlertRegistry().snapshot() },
    });
  } catch (e) {
    console.warn('[scheduler] failed to persist scheduler state', e?.message);
  }
}

// ---------- heartbeat log ----------

// Memory time series stamped on every heartbeat line (MB, whole numbers).
function memoryFields() {
  const m = process.memoryUsage();
  const mb = (b) => Math.max(0, Math.round((b || 0) / 1048576));
  return {
    rssMB: mb(m.rss),
    heapUsedMB: mb(m.heapUsed),
    heapTotalMB: mb(m.heapTotal),
    externalMB: mb(m.external),
    arrayBuffersMB: mb(m.arrayBuffers),
  };
}

function appendHeartbeat(entry) {
  try {
    const line = JSON.stringify({ ...memoryFields(), ...entry }) + '\n';
    let size = 0;
    try { size = fs.statSync(schedulerPaths.heartbeatPath()).size; } catch { /* new file */ }
    if (size >= HEARTBEAT_MAX_BYTES) {
      const rotated = schedulerPaths.heartbeatPath() + '.1';
      try { fs.unlinkSync(rotated); } catch { /* */ }
      try { fs.renameSync(schedulerPaths.heartbeatPath(), rotated); } catch { /* */ }
    }
    fs.appendFileSync(schedulerPaths.heartbeatPath(), line);
  } catch (e) {
    console.warn('[scheduler] heartbeat write failed', e?.message);
  }
}

// Build identity stamped on every heartbeat line — memoized at boot
// (SCHEDULER_BUILD_IDENTITY), so a tick costs no git or fs work.
function heartbeatBuild() {
  const { version, codeSha, builtAt } = SCHEDULER_BUILD_IDENTITY;
  return { version, codeSha, builtAt };
}

// ---------- upgrade drain driver (lib/scheduler/upgradeDrain.cjs) ----------

// Set by index.cjs: performs the actual app teardown + relaunch + exit.
let restartHandler = null;
function setRestartHandler(fn) { restartHandler = typeof fn === 'function' ? fn : null; }
let drainDriving = false;

function drainSnapshot(jobs) {
  const running = new Set();
  let investigating = 0;
  for (const j of jobs ?? []) {
    if (j?.status === 'running') running.add(j.slug);
    else if (j?.status === 'investigating') investigating++;
  }
  for (const slug of runningSet) running.add(slug);
  // Deferred investigations are not busy: while draining they never spawn.
  return { running: running.size, investigating: Math.max(investigating, runtimeState.investigationCount()) };
}

/**
 * Restart is triggered automatically ONLY when the installed build-info.json
 * differs from the running codeSha (an install/update already happened) —
 * never by polling npm.
 */
function maybeAutoRequestRestart() {
  if (process.env.SM_DEV === '1') return null;
  const installed = readInstalledBuildInfo();
  const installedSha = typeof installed?.gitShortSha === 'string' ? installed.gitShortSha : null;
  if (!upgradeDrain.installedBuildDiffers({ running: SCHEDULER_CODE_SHA, installed: installedSha })) return null;
  return upgradeDrain.requestRestart({ reason: `installed build ${installedSha} differs from running ${SCHEDULER_CODE_SHA}`, requestedBy: 'auto-upgrade' });
}

async function driveUpgradeDrain(state) {
  if (drainDriving) return;
  drainDriving = true;
  try {
    let request = upgradeDrain.readRestartRequest();
    if (!request && !state.drain?.active) request = maybeAutoRequestRestart();
    const { action, reason } = upgradeDrain.evaluateDrain({
      request,
      queueSnapshot: drainSnapshot(state.jobs),
      drainState: state.drain,
      now: Date.now(),
      // A request older than this process asked for a restart that already happened.
      bootedAt: SCHEDULER_BOOTED_AT,
    });
    if (action === 'none' || action === 'wait') { drainActive = Boolean(state.drain?.active); return; }
    if (action === 'pause') {
      await mutate((s) => { s.drain = { active: true, since: new Date().toISOString(), requestedAt: request.requestedAt }; });
      drainActive = true;
      appendAuditEvent('upgrade_drain_started', { reason: request.reason, requestedBy: request.requestedBy });
      await broadcast({ flush: true });
      return;
    }
    if (action === 'abort') {
      upgradeDrain.retireRestartRequest();
      await mutate((s) => { s.drain = null; });
      drainActive = false;
      appendAuditEvent('upgrade_drain_aborted', { reason });
      await broadcast({ flush: true });
      runDueJobs().catch(() => {});
      return;
    }
    // 'restart': the FINAL zero-busy check runs inside a mutate, immediately
    // before exit — the snapshot above may be stale by now.
    let go = false;
    await mutate((s) => {
      const snap = drainSnapshot(s.jobs);
      if (!s.drain?.active || snap.running + snap.investigating > 0) return;
      upgradeDrain.stampDrainCompleted();
      go = true;
    });
    if (!go) return;
    appendAuditEvent('upgrade_drain_restart', { reason: request.reason, requestedBy: request.requestedBy });
    try {
      if (!restartHandler) throw new Error('no restart handler registered');
      upgradeDrain.markRestarting();
      await restartHandler(request);
      // Only reached when the handler did NOT exit the process (dev-server
      // in-place reboot): the restart is done, so retire the drain here.
      upgradeDrain.clearRestartingMarker();
      upgradeDrain.retireRestartRequest();
      await mutate((s) => { s.drain = null; });
      drainActive = false;
    } catch (e) {
      // Never strand the queue drained-and-paused: fall back to an abort.
      console.error('[scheduler] drain restart failed — aborting drain:', e?.message ?? e);
      upgradeDrain.clearRestartingMarker();
      upgradeDrain.retireRestartRequest();
      await mutate((s) => { s.drain = null; });
      drainActive = false;
      runDueJobs().catch(() => {});
    }
  } finally {
    drainDriving = false;
  }
}

/** Boot: clear a leftover drain whose request is complete (the restart happened) or gone. */
async function clearStaleDrainAtBoot(boot) {
  const request = upgradeDrain.readRestartRequest();
  const action = upgradeDrain.bootDrainAction({ drainState: boot.drain, request, bootedAt: SCHEDULER_BOOTED_AT });
  upgradeDrain.clearRestartingMarker();
  if (request && (request.drainCompletedAt || (action === 'clear' && upgradeDrain.requestPredatesBoot(request, SCHEDULER_BOOTED_AT)))) upgradeDrain.retireRestartRequest();
  if (action === 'clear') await mutate((s) => { s.drain = null; });
  drainActive = action === 'keep';
}

/**
 * heartbeatTick(deps?) — one 60 s heartbeat interval body. Each subsystem
 * (queue read + starvation watchdog, stall detector, heartbeat write) runs in
 * its own try/catch so one throw can't silently skip the others. Any failure
 * makes the written line `degraded: true` + `errors`; watchdogHelpers'
 * heartbeatFresh() and health.cjs's readFreshHeartbeat() treat such a line as
 * NOT fresh, so a throw never disarms the external watchdog or fakes
 * utilization health never read.
 */
function heartbeatTick(deps = {}) {
  const readQueue = deps.readQueueSync ?? readQueueSync;
  const errors = [];
  const guard = (subsystem, fn) => {
    try {
      return fn();
    } catch (e) {
      errors.push({ subsystem, error: e?.message ?? String(e) });
      console.error(`[scheduler] heartbeat subsystem "${subsystem}" failed`, e);
      return undefined;
    }
  };

  const s = guard('queue-read-starvation-watchdog', () => {
    const q = readQueue();
    // NEVER-STOP INVARIANT: if a queue holds ready PRDs and nothing is
    // running, something must drive it. This is the only driver that does
    // not depend on the billing poll loop, a pause timer, or a completing
    // job to schedule the next tick — every one of which has failed at
    // least once. See classifyQueueStarvation.
    if (!q.unreadable) {
      runQueueStarvationWatchdog(q).catch((e) => console.error('[scheduler] starvation watchdog error', e));
      // Restart-request drain state machine rides this same 60 s interval —
      // no new driver.
      driveUpgradeDrain(q).catch((e) => console.error('[scheduler] upgrade drain error', e));
    }
    return q;
  });

  let stall;
  if (s) {
    stall = guard('stall-detector', () => {
      const summary = budget.computeStallSummary(s);
      // Per-project alerting (see computeStallSummary's header): a project
      // stalled while others are busy must still fire, and one project
      // recovering must not clear or suppress another's still-open episode —
      // that is exactly what a single module-level stallSince/stallToasted
      // flag masked before (the burrow-vs-others incident this PRD fixes).
      const now = Date.now();
      const stalledCwds = Object.keys(summary.byProject).filter((cwd) => summary.byProject[cwd].stalled);
      // Dependency-held stall: pending rows that can never dispatch because
      // every one waits (directly or down its chain) on a failed/cancelled/
      // unresolved row. computeStallSummary needs 0 pending, so it never saw
      // Self's 16 rows held behind a cancelled dep (2026-11-22). Classified
      // from the dispatch tick's cached satisfied map; until one exists, a
      // refresh is kicked off asynchronously so the heartbeat never blocks.
      const heldByDependencyByCwd = {};
      if (lastSatisfiedSlugsByCwd) {
        const classified = budget.classifyPendingHolds(s.jobs, {
          satisfiedSlugsByCwd: lastSatisfiedSlugsByCwd,
          holds: lastTick?.holds ?? [],
          now,
          thresholdMs: POLL_INTERVAL_MS,
          loadGated: lastTick?.reason === 'load-deferred',
        });
        Object.assign(heldByDependencyByCwd, budget.findDependencyStalledProjects(s.jobs, classified));
        applyDepHoldNotices(classified).catch((e) => console.error('[scheduler] dep-hold Needs-you error', e));
      } else {
        refreshSatisfiedSlugsCache(s);
      }
      for (const cwd of Object.keys(heldByDependencyByCwd)) {
        if (summary.byProject[cwd]) summary.byProject[cwd].heldByDependency = heldByDependencyByCwd[cwd];
        if (!stalledCwds.includes(cwd)) stalledCwds.push(cwd);
      }
      for (const cwd of [...stallSince.keys()]) {
        if (!stalledCwds.includes(cwd)) {
          stallSince.delete(cwd);
          stallToasted.delete(cwd);
        }
      }
      const toAlert = [];
      for (const cwd of stalledCwds) {
        if (!stallSince.has(cwd)) stallSince.set(cwd, now);
        if (!stallToasted.get(cwd) && now - stallSince.get(cwd) >= POLL_INTERVAL_MS) {
          stallToasted.set(cwd, true);
          toAlert.push(cwd);
        }
      }
      if (toAlert.length > 0) {
        const heldByDependency = toAlert.flatMap((cwd) => (heldByDependencyByCwd[cwd] ?? []).map((h) => ({ cwd, ...h })));
        console.error(
          `[scheduler] STALL DETECTED in project(s): ${toAlert.join(', ')} — nothing dispatchable `
          + `(0 running + 0 pending, or every pending row held by a dead dependency), not paused, `
          + `for >= ${Math.round(POLL_INTERVAL_MS / 1000)}s`,
          summary.byProject,
        );
        appendAuditEvent('scheduler_stall_detected', {
          projects: toAlert, total: summary.total, byProject: summary.byProject, heldByDependency,
        });
        if (mainWindow && !mainWindow.isDestroyed()) {
          const rootPhrases = toAlert.map((cwd) => rootBlockerPhrase(starveRootFor(projectRowsFor(s.jobs, cwd)).root)).join('');
          sendIfAlive(mainWindow, 'schedule:stall', {
            message: `Scheduler stall in ${toAlert.length} project(s): ${toAlert.join(', ')}.${rootPhrases} Check the Scheduler tab.`,
            projects: toAlert,
            total: summary.total,
            byProject: summary.byProject,
            heldByDependency,
          });
        }
      }
      return summary;
    });
  }

  let entry = null;
  if (s && stall && errors.length === 0) {
    entry = guard('heartbeat-write', () => {
      // Initialise from the real status union (scheduleJobSchema.cjs) rather
      // than a hand-maintained subset — the old `{ pending, running, completed,
      // failed }` literal silently minted a NEW key for any other value, which
      // is how a heartbeat with a `queued: 2` bucket looked like "normal" 24h
      // visibility instead of the alarm it should have been. Any row whose
      // status isn't in JOB_STATUSES routes into `unknown`, never a
      // freshly-minted key.
      const counts = Object.fromEntries(JOB_STATUSES.map((st) => [st, 0]));
      counts.unknown = 0;
      for (const j of s.jobs) {
        if (Object.prototype.hasOwnProperty.call(counts, j.status) && j.status !== 'unknown') {
          counts[j.status] += 1;
        } else {
          counts.unknown += 1;
        }
      }
      // Logical-liveness signal for the external watchdog (see watchdogHelpers
      // evaluateDispatchLiveness): computed once per heartbeat from the same
      // queue snapshot. pendingDispatchable = pending rows minus those
      // terminally blocked behind a failed/skipped dependency.
      const blockedPending = starvation.computeBlockedChains(s.jobs).reduce((n, c) => n + c.blocked, 0);
      const dispatch = {
        lastDispatchAttemptAt: s.lastDispatchAttemptAt ?? null,
        lastRunAt: s.lastRunAt ?? null,
        lastTickReason: lastTick?.reason ?? null,
        lastTickDetail: lastTick?.detail ? stripTickDetailPrefix(lastTick.detail, { keepWord: true }).slice(0, 200) : null,
        pendingDispatchable: Math.max(0, counts.pending - blockedPending),
        runningCount: counts.running,
        quietLeaseHolder: quietMachineLease.isHeld() ? (quietMachineLease.holder() ?? null) : null,
        paused: Boolean(s.paused),
        drain: s.drain?.active ? { since: s.drain.since ?? null, requestedAt: s.drain.requestedAt ?? null } : null,
      };
      return {
        ts: Date.now(),
        pid: process.pid,
        build: heartbeatBuild(),
        counts,
        dispatch,
        stall: { stalled: stall.stalled, total: stall.total },
        paused: s.paused ? { reason: s.paused.reason, resumeAt: s.paused.resumeAt } : null,
        quarantinedCwds: (s.unreadableCwds ?? []).map((u) => u.cwd),
        nextReset: cachedNextReset,
        utilization: cachedUtilization,
        // Which window `utilization` (and nextReset) refer to — a reader of
        // this log can't otherwise tell a 5h hold from a weekly one.
        utilizationWindow: cachedBindingWindowName,
        utilizationHold,
        // Scheduler chat turns the usage hold is keeping (heldSchedulerTurns.cjs).
        heldSchedulerTurns: (() => {
          const sum = heldSchedulerTurns.summary() || {};
          return {
            count: Number(sum.count) || 0,
            tabs: Array.isArray(sum.tabs) ? sum.tabs : [],
          };
        })(),
        consecutiveFailures,
        // Why a memory-held tick held (PRD 4019): the new job's reservation, the
        // shared spike buffer and the running jobs' growth term. null = not gated.
        memGate: heartbeatMemGate(lastMemGate),
        // State/consecutiveFailures/degraded-budget snapshot of the shared
        // usage-meter breaker, so a human reading only the heartbeat log can
        // see the meter's own health apart from the queue's.
        usageMeter: {
          state: billing.usageCircuit.state(),
          consecutiveFailures,
          degradedBudget: computeDegradedBudget(),
          // The cap tickQueue actually applies (degradedBudget above is a
          // display recompute); null = the full slot pool.
          appliedConcurrencyCap: degradedConcurrencyCapValue,
        },
      };
    });
  }
  if (!entry || errors.length > 0) {
    // Deliberately carries no utilization/counts: this line says "I ran but
    // could not read state", and consumers must not mistake it for a fresh read.
    entry = { ts: Date.now(), pid: process.pid, build: heartbeatBuild(), degraded: true, errors };
  }
  appendHeartbeat(entry);
  // Deliver held scheduler turns once the hold has cleared (no-op while held).
  guard('held-scheduler-turns-drain', () => {
    const run = deps.drainHeldSchedulerTurns ?? drainHeldSchedulerTurns;
    Promise.resolve(run()).catch(() => {});
  });
  guard('orphan-reports', () => {
    const run = deps.recoverOrphanReports ?? recoverOrphanReports;
    Promise.resolve(run()).catch(() => {});
  });
  return entry;
}

/**
 * autoResolveQuarantine(job, ageMs) → Promise<'skipped'|null>
 *
 * Applies the bounded automatic exit to a single quarantined row (mutates in
 * place; calls transitionJob + appendAuditEvent) — extracted so it's
 * unit-testable without going through mutate()/queue.json IO, same shape as
 * applyNeedsReviewAutoResolve above.
 *
 * Re-validates status + the attempts cap itself (race guard, mirrors the
 * other auto-resolve loops in the 10-minute interval body), THEN re-reads the
 * PRD file's createdVia frontmatter fresh from disk before doing anything
 * else. That ordering is load-bearing: reconcile()'s adopt path (the only
 * OTHER route off 'quarantined') promotes a row to 'pending' the instant it
 * observes a createdVia stamp, on its own independent pass — if this
 * function trusted a snapshot taken before its own turn to run, it could
 * transition a row to 'skipped' the same tick reconcile() already adopted it
 * to 'pending', silently discarding a PRD a human just fixed. Checking here,
 * immediately before the transition, inside the caller's mutate() callback,
 * closes that window.
 *
 * A PRD file that cannot be found or parsed at all is treated as still
 * lacking provenance — there is no proof it has one, and stalling forever on
 * an unreadable file would defeat the point of a bounded exit (same
 * can't-prove-it/don't-guess-but-don't-stall posture as the rest of this
 * file's stale-row detectors).
 */
async function autoResolveQuarantine(job, ageMs) {
  if (!job || job.status !== 'quarantined') return null;
  if ((job.quarantineResolveAttempts ?? 0) >= budget.QUARANTINE_RESOLVE_CAP) return null;

  let createdVia = null;
  try {
    const resolvedDir = await prdPaths.findPrdDir(job.slug);
    const prdPath = resolvedDir ? path.join(resolvedDir, `${job.slug}.md`) : prdPaths.prdPathForJob(job);
    const parsed = await parsePrd(prdPath);
    createdVia = parsed.createdVia ?? null;
  } catch { /* unreadable/gone — no provenance found, so it stays "lacking" */ }
  if (createdVia) return null; // reconcile()'s own adopt path owns this row now

  const attempt = (job.quarantineResolveAttempts ?? 0) + 1;
  job.quarantineResolveAttempts = attempt;
  job.error = `quarantined without createdVia provenance past the ${Math.round(QUARANTINE_ESCALATE_MS / 3_600_000)}h `
    + 'escalation window — auto-resolved to skipped';
  transitionJob(job, 'skipped', {
    reason: 'quarantined without createdVia provenance past escalation window',
    source: 'autoResolveQuarantine',
  });
  appendAuditEvent('quarantine_auto_resolved', { slug: job.slug, cwd: job.cwd ?? null, ageMs: ageMs ?? null, attempt });
  return 'skipped';
}

// An empty queue and an unreadable queue are NOT the same thing, and
// conflating them is destructive: reconcile() treats every PRD .md with no
// matching jobs[] row as a brand-new goal and re-mints it as 'pending', so a
// single failed read that yields `jobs: []` re-queues the entire archive of
// already-completed work — then mutate() writes that empty array back and the
// real statuses are gone. (2026-07-31: 189 completed jobs resurrected and
// fired into an ENOENT retry storm.)
//
// So: a MISSING file is a legitimately empty queue (first boot). A file that
// exists but won't read or parse is `unreadable` — a poison state that must
// never reach reconcile() or writeQueue(). Callers get the flag, not a lie.
// (The single-file EMPTY_QUEUE/shapeQueue readers were retired with the
// global queue.json — queueStore.cjs's merged readers own the shape now.)

// Quarantine a corrupt shard alongside itself (once per PATH, not once per
// process — a module-level boolean let one file's tear consume the latch and
// silently swallow every other file's `.corrupt-*` copy for the rest of the
// process's life, observed live 2026-09-11) so a human can diff it against
// the .bak-* snapshots.
const quarantinedPaths = new Set();
function flagUnreadable(state) {
  // Per-shard quarantine (queueStore.unreadableCwds): snapshot each torn shard
  // once and name it, but never halt — other projects keep dispatching.
  for (const u of state.unreadableCwds ?? []) {
    if (!quarantinedPaths.has(u.file)) {
      quarantinedPaths.add(u.file);
      try {
        fs.copyFileSync(u.file, `${u.file}.corrupt-${Date.now()}`);
      } catch { /* best-effort: the read already failed, the copy may too */ }
      console.error(`[scheduler] project queue shard quarantined (${u.cwd}): ${u.error}`);
      logs.writeLine({
        level: 'error', scope: 'scheduler',
        message: `project queue shard unreadable — ${u.cwd} is quarantined, other projects keep dispatching`,
        meta: { cwd: u.cwd, path: u.file, error: u.error },
      });
    }
  }
  if (!state.unreadable) return state;
  if (state.unreadablePath && !quarantinedPaths.has(state.unreadablePath)) {
    quarantinedPaths.add(state.unreadablePath);
    try {
      fs.copyFileSync(state.unreadablePath, `${state.unreadablePath}.corrupt-${Date.now()}`);
    } catch { /* best-effort: the read already failed, the copy may too */ }
  }
  console.error(`[scheduler] queue state unreadable — refusing to treat as empty: ${state.unreadable}`);
  logs.writeLine({
    level: 'error', scope: 'scheduler',
    message: 'queue state unreadable — scheduling halted until it reads clean',
    meta: { path: state.unreadablePath, error: state.unreadable },
  });
  return state;
}

// Storage is FEDERATED (lib/scheduler/queueStore.cjs, 2026-07-31): per-project job
// shards under `<cwd>/session-manager-operations/scheduler/state/queue.json`
// plus one machine-runtime file (config/paused/lastRunAt). Reads merge every
// shard into the single state object all downstream logic already expects;
// writes split it back. The old global scheduled-plans/queue.json is retired.

// Sync queue read — passed to the supervisor module (which calls it from
// supervisorTick / applyAction with no await) and the heartbeat interval.
// IPC handlers and mutate() use readQueue (async) below.
// Migration: the retired legacy fire policy becomes 'when-available'
// so an old install keeps dispatching. Persisted by the next mutate() write.
function normalizeConfig(cfg) {
  if (cfg && cfg.firePolicy === 'on-reset') return { ...cfg, firePolicy: 'when-available' };
  return cfg;
}

// Last config object a queue read produced — the same object tickBody hands
// currentAutoDispatchHold (state.config). The held-turns store's hold provider
// reads it synchronously; undefined before the first read (DEFAULT_CONFIG applies).
let lastSeenConfig;
function _forgetLastSeenConfigForTests() { lastSeenConfig = undefined; }

function readQueueSync() {
  const s = queueStore.readMergedSync();
  s.config = normalizeConfig({ ...DEFAULT_CONFIG, ...(s.config || {}) });
  lastSeenConfig = s.config;
  return flagUnreadable(s);
}

// Async queue read — used on all IPC hot paths. Reading queue.json sync was
// blocking the main thread inside ipcMain.handle callbacks; awaiting the
// shard reads hands control back to the renderer between files.
async function readQueue() {
  const s = await queueStore.readMerged();
  s.config = normalizeConfig({ ...DEFAULT_CONFIG, ...(s.config || {}) });
  lastSeenConfig = s.config;
  return flagUnreadable(s);
}

async function writeQueue(state) {
  // Last line of defence: never persist a state derived from a failed read.
  if (state && state.unreadable) {
    throw new Error(`refusing to write queue state from an unreadable read (${state.unreadable})`);
  }
  ensureDirs();
  await queueStore.writeSplit(state, state.config?.defaultCwd ?? DEFAULT_PROJECT_CWD);
}

// ---------- serialized mutation queue ----------

// All read-modify-write operations on queue.json go through mutate() so
// concurrent job completions in a parallel wave cannot lose each other's
// status updates. mutateTail is always a resolved promise even when the
// preceding mutate threw, so the chain never deadlocks.
let mutateTail = Promise.resolve();

// Tracks whether the current async continuation is running inside a live
// mutate() body. A mutate() called (and awaited) from inside another mutate's
// `fn` would otherwise queue behind its own caller on mutateTail and deadlock
// forever — this turns that class of bug into an immediate, audited rejection.
// A callback (setTimeout/promise) scheduled from inside a mutate body but
// firing AFTER that body has finished sees ctx.active === false and proceeds
// normally, since AsyncLocalStorage propagates the store into it.
const mutateCtx = new AsyncLocalStorage();

// Observe-only watchdog: a mutate body over MUTATE_WATCHDOG_MS is logged and
// audited once per episode (latched until a mutate completes). mutateTail is
// deliberately NEVER reset — it is what enforces the single-writer law, and
// abandoning a live writer would let two read-modify-writes interleave.
const MUTATE_WATCHDOG_MS = 60_000;
let mutateWedgeLatched = false;

function mutate(fn) {
  if (mutateCtx.getStore()?.active === true) {
    const err = new Error('mutate() re-entered from inside a running mutate body — would deadlock');
    console.error('[scheduler] MUTATE RE-ENTRANT', err.stack);
    appendAuditEvent('mutate_reentrant', { stack: String(err.stack).split('\n').slice(0, 8).join('\n') });
    return Promise.reject(err);
  }
  const next = mutateTail.then(async () => {
    const wedgeTimer = setTimeout(() => {
      if (mutateWedgeLatched) return;
      mutateWedgeLatched = true;
      console.warn(`[scheduler] MUTATE WEDGED: a queue mutation has run > ${MUTATE_WATCHDOG_MS}ms`);
      appendAuditEvent('mutate_wedged', { budgetMs: MUTATE_WATCHDOG_MS });
    }, MUTATE_WATCHDOG_MS);
    if (typeof wedgeTimer.unref === 'function') wedgeTimer.unref();
    const ctx = { active: true };
    try {
      return await mutateCtx.run(ctx, () => mutateBody(fn));
    } finally {
      ctx.active = false;
      clearTimeout(wedgeTimer);
      mutateWedgeLatched = false;
    }
  });
  mutateTail = next.catch(() => {}); // keep chain alive on errors
  return next;
}

async function mutateBody(fn) {
  {
    const state = await readQueue();
    // Bail BEFORE fn runs: a mutator handed an unreadable (therefore empty)
    // state would compute its result from a queue that isn't there, and
    // writeQueue would then persist that fiction over the real file.
    if (state.unreadable) {
      throw new Error(`queue mutation skipped: queue.json unreadable (${state.unreadable})`);
    }
    const beforeBySlug = new Map(
      (state.jobs || []).map((j) => [
        j.slug,
        { status: j.status, historyLen: Array.isArray(j.statusHistory) ? j.statusHistory.length : 0 },
      ]),
    );
    const ret = await fn(state);
    // Detection-only regression check: transitionJob only ever APPENDS to
    // statusHistory (capped at STATUS_HISTORY_CAP, never shrunk below it) —
    // so a running->pending change whose statusHistory got SHORTER is not a
    // real transition, it's evidence this row's prior state was lost (e.g. a
    // finalize mutate working off a stale in-memory snapshot). Never
    // repaired here — mutate()'s job is to persist, not reconcile.
    for (const j of state.jobs || []) {
      const prior = beforeBySlug.get(j.slug);
      if (!prior) continue;
      const afterLen = Array.isArray(j.statusHistory) ? j.statusHistory.length : 0;
      if (gitTreeGuard.isQueueRowRegression({
        statusBefore: prior.status,
        statusAfter: j.status,
        historyLenBefore: prior.historyLen,
        historyLenAfter: afterLen,
      })) {
        console.error(
          `[scheduler] queue row regressed: slug=${j.slug} running->pending with `
          + `statusHistory ${prior.historyLen} -> ${afterLen}`,
        );
        appendAuditEvent('queue_row_regressed', {
          slug: j.slug,
          from: 'running',
          to: 'pending',
          historyBefore: prior.historyLen,
          historyAfter: afterLen,
        });
      }
    }
    await writeQueue(state);
    return ret;
  }
}

// ---------- PRD parsing ----------

/**
 * Parse YAML-ish frontmatter — only the keys we use. We don't take a
 * yaml dep; the schema is small (title, cwd, estimateMinutes, parallelGroup)
 * and the format is documented in the user-facing README.
 */
// PRD parsing + dir-mtime cache live in scheduler/prdParser.cjs. Local wrappers
// preserve the existing call shape (callers don't need to thread PRDS_DIR).
const parsePrdRaw = prdParser.parsePrdRaw;
const parsePrd = prdParser.parsePrd;
// Aggregates every candidate PRD dir's files into one flat, sorted list.
// prdParser caches each dir's listing by its path (validated by that dir's
// mtime), so a steady-state pass over N unchanged dirs costs N stats and no
// readdir, and two dirs sharing an mtime never see each other's files.
async function listPrdFiles(skipCwds) {
  ensureDirs();
  const dirs = prdPaths.candidatePrdsDirs();
  // A project whose PRD dir failed to enumerate this pass is recorded so
  // reconcile never drops its rows on a merely-not-visible PRD (5838 ac-2).
  const failedCwds = new Set();
  const perDir = await Promise.all(dirs.map(async (dir) => {
    try {
      return await prdParser.listPrdFiles(dir);
    } catch (e) {
      const c = deriveProjectCwdFromPrdPath(path.join(dir, 'x.md'));
      failedCwds.add(c ?? '*');
      console.warn('[scheduler] failed to enumerate PRDs in', dir, e?.message);
      return [];
    }
  }));
  // Forget cached folders this pass no longer scans (e.g. a removed Epic's prds/).
  prdParser.retainPrdDirs(dirs);
  let files = perDir.flat();
  // A quarantined project has no job rows this pass; scanning its PRDs would
  // mint fresh `pending` rows for work that may already be running.
  if (skipCwds && skipCwds.size > 0) {
    const prefixes = [...skipCwds].map((c) => c + path.sep);
    files = files.filter((f) => !prefixes.some((p) => f.startsWith(p)));
  }
  return { files: files.sort(), dirCount: dirs.length, failedCwds };
}

/** Set of cwds whose shard is quarantined in this merged read. */
function quarantinedCwdSet(state) {
  return new Set((state?.unreadableCwds ?? []).map((u) => u.cwd));
}

/**
 * Atomically mint a brand-new parallel-group NN for a PRD about to be
 * authored under the given project's own PRDs dir (falls back to
 * DEFAULT_PROJECT_CWD's dir when no cwd is supplied). See
 * prdParser.allocateParallelGroup for the collision-proof mechanics. Callers
 * wanting to join an EXISTING group (deliberate parallel siblings) skip this
 * and just reuse the NN prefix.
 */
async function allocateParallelGroup(cwd) {
  const dir = prdPaths.prdDirForCwd(cwd);
  await fsp.mkdir(dir, { recursive: true });
  // PRD 832: numbers are unique across the WHOLE project, not just the
  // allocator's bookkeeping dir — scan every Epic prds/ dir plus the
  // archive so a number used anywhere (even by a hand-authored or archived
  // PRD) is never reissued. The reservation markers + high-water sidecar
  // stay in `dir`; the cross-dir max only raises the floor.
  const targetCwd = cwd || DEFAULT_PROJECT_CWD;
  const extraDirs = [
    ...listEpicPrdDirs(targetCwd),
    path.join(prdPaths.prdDirForCwd(targetCwd), '..', 'prds-archived'),
  ];
  let extraFloor = 0;
  for (const d of extraDirs) {
    try {
      extraFloor = Math.max(extraFloor, await prdParser.maxParallelGroupInUse(d));
    } catch { /* missing dir — nothing allocated there */ }
  }
  return prdParser.allocateParallelGroup(dir, { extraFloor });
}

/**
 * Best-effort kill of a child claude PID that the previous app instance spawned
 * but never reaped. Used by init() to clean up the orphan tree on boot.
 *
 * Safety:
 *   - PID-recycling: between app death and this call, another process may have
 *     reused the PID. We read /proc/<pid>/cmdline (Linux) or `ps -p` (macOS)
 *     and only SIGTERM if the cmdline matches /\bclaude\b/. Since procName
 *     aliasing, cmdline[0] is the alias path (`.../procnames/sm-claude-job`) or
 *     the smArgv0 label (`sm-claude-job:<slug>`), NOT the claude bin path —
 *     both still contain the word `claude`. The macOS `ps -p <pid> -o command=`
 *     branch has the same exposure and the same guarantee (ps shows argv0).
 *     Migration: cmdline is fixed at exec, and no claude procIdentity is
 *     persisted (job.runtime carries none), so a pre-aliasing process recorded
 *     and compared after upgrade still compares equal to itself — no
 *     tolerance needed; unaliased legacy cmdlines also match /\bclaude\b/.
 *   - recordedIdentity (optional): when the caller has a COMPLETE prior
 *     procIdentity for this pid (startTicks + cmdline), it is used only as a
 *     VETO — if it provably differs from the pid's live identity right now,
 *     the pid was recycled and the kill is refused ('mismatch') even before
 *     the cmdline heuristic below runs. No recorded identity (today's only
 *     case — job.runtime carries no identity yet) falls through unchanged to
 *     the existing /\bclaude\b/ + `ps -p` heuristics.
 *   - Detached process group: jobs are spawned with detached:true so we kill
 *     -pid (the group). If the group leader is already gone, that fails
 *     silently and we fall back to single-pid kill.
 *   - Returns synchronously after issuing SIGTERM; a 5s SIGKILL follow-up is
 *     scheduled via setTimeout to clean up any process ignoring SIGTERM.
 *
 * Returns: 'killed' (cmdline matched + signal sent), 'gone' (pid not alive),
 *          'mismatch' (pid alive but cmdline doesn't look like claude, or a
 *          complete recorded identity proves the pid was recycled),
 *          'unknown' (couldn't read cmdline — leave the pid alone).
 */
function killOrphanClaudePid(pid, recordedIdentity = null) {
  if (!pid || typeof pid !== 'number' || pid <= 1) return 'gone';
  try { process.kill(pid, 0); } catch { return 'gone'; }
  if (recordedIdentity && recordedIdentity.complete
    && isDifferentProcess(recordedIdentity, procIdentityOf(pid))) {
    return 'mismatch';
  }
  // win32 has no /proc or `ps`: the identity heuristic can't run, so never reap.
  if (process.platform === 'win32') return 'unknown';
  let argv = [];
  try {
    argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (argv.length && argv[argv.length - 1] === '') argv.pop();
  } catch {
    try {
      const out = require('node:child_process').execSync(`ps -p ${pid} -o command=`, { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] });
      argv = out.trim().split(/\s+/).filter(Boolean);
    } catch { return 'unknown'; }
  }
  if (!isClaudeArgv(argv)) return 'mismatch';
  killTree(pid, 'SIGTERM');
  setTimeout(() => {
    try { process.kill(pid, 0); } catch { return; /* already gone */ }
    killTree(pid, 'SIGKILL');
  }, 5000).unref?.();
  return 'killed';
}

/**
 * Validate that a string is safe to pass as a child_process.spawn argv element.
 *
 * Node.js rejects argv strings containing NUL bytes with a cryptic error:
 *   "The argument 'args[1]' must be a string without null bytes. Received '...'"
 *
 * The error message truncates the offending string at ~120 chars, so when it
 * surfaces in the queue.json `error` field the user has no way to find the
 * actual byte. The real incident (2026-05-21, PRD 03-doc-editor-foundation)
 * was a single NUL inside backtick code-fence in the PRD body. Total wall-clock
 * to diagnose: ~30min. This validator catches it pre-spawn and reports the
 * file + offset + surrounding context.
 *
 * Also flags other ASCII control bytes (< 0x20 except TAB/LF/CR), since they
 * are virtually always a typo or copy-paste artifact in a markdown PRD body
 * and may cause subtle issues in claude's prompt tokenizer.
 */
function validatePromptForSpawn(body, srcLabel) {
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D) {
      const start = Math.max(0, i - 20);
      const end = Math.min(body.length, i + 20);
      const ctx = body.slice(start, end).replace(/[\x00-\x1F]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
      const hex = code.toString(16).padStart(2, '0');
      return {
        ok: false,
        error: `PRD body contains control char 0x${hex} at byte offset ${i} in ${srcLabel} (context: "${ctx}"). child_process.spawn would reject this with a truncated error message; remove the control char and re-queue.`,
      };
    }
  }
  return { ok: true };
}

// ---------- queue reconciliation ----------

/**
 * sourcePromptId backfill (PRD 830) is pending-only: a pending row always
 * takes the freshly-parsed value (explicit frontmatter, or the dir-derived
 * epic id parsePrd falls back to when frontmatter has none) since it hasn't
 * started executing yet. A running/completed row's sourcePromptId is left
 * exactly as it was minted at dispatch time — reconcile must not rewrite
 * linkage on work already in flight or finished.
 */
function reconcileSourcePromptId(job, parsedSourcePromptId) {
  return job.status === 'pending'
    ? (parsedSourcePromptId ?? job.sourcePromptId ?? null)
    : job.sourcePromptId;
}

/**
 * Walk prds/, ensure every .md has a queue entry. Drop entries whose .md
 * is gone. Refresh title/cwd/parallelGroup from disk every reconcile so
 * editing the .md after queueing is honored.
 *
 * Status is preserved: pending stays pending, completed stays completed.
 * Newly-discovered PRDs land as `pending`.
 */
// Epic ids already warned about (PRD-bearing but absent from
// active-index.json). Module-scoped so the warning is one line per Epic per
// process rather than one per 60s reconcile tick.
const warnedUnregisteredEpics = new Set();

/** @type {number | null} last flat-sweep start (ms); null until first pass. */
let lastFlatSweepMs = null;

// Parse cache for reconcile's parse loop, keyed by path and validated against
// a FRESH stat (mtimeMs + size) every pass — the cache never decides a file
// exists, only that its content is unchanged. Pruned to the live file list
// after each loop so deleted PRDs cannot accumulate.
/** @type {Map<string, { mtimeMs: number, size: number, parsed: any }>} */
const reconcileParseCache = new Map();
const RECONCILE_YIELD_EVERY = 10;

// Single-flight: one pass at a time; requests arriving mid-pass set ONE rerun
// flag and resolve when the following pass ends. The rerun uses the most
// recent waiter's state object.
let reconcileRunning = false;
let reconcileRerun = false;
/** @type {Array<{ resolve: (s: any) => void, reject: (e: any) => void }>} */
let reconcileWaiters = [];
let reconcileRerunState = null;
let reconcileFirstError = null;

async function reconcile(state) {
  if (reconcileRunning) {
    reconcileRerun = true;
    reconcileRerunState = state;
    return new Promise((resolve, reject) => { reconcileWaiters.push({ resolve, reject }); });
  }
  reconcileRunning = true;
  try {
    let result;
    try {
      result = await reconcilePass(state);
    } catch (e) {
      // Waiters still get their pass; the caller sees its own failure.
      if (!reconcileRerun) throw e;
      reconcileFirstError = e;
    }
    while (reconcileRerun) {
      reconcileRerun = false;
      const waiters = reconcileWaiters;
      reconcileWaiters = [];
      const st = reconcileRerunState;
      reconcileRerunState = null;
      try {
        const r = await reconcilePass(st);
        for (const w of waiters) w.resolve(r);
      } catch (e) {
        for (const w of waiters) w.reject(e);
      }
    }
    if (reconcileFirstError) { const e = reconcileFirstError; reconcileFirstError = null; throw e; }
    return result;
  } finally {
    reconcileRunning = false;
  }
}

async function reconcilePass(state) {
  // Defence in depth — tickQueue already gates on this, but reconcile is the
  // function that would do the damage (every unmatched PRD .md becomes a
  // fresh 'pending' row), so it refuses the poison state itself.
  if (state && state.unreadable) {
    throw new Error(`reconcile skipped: queue.json unreadable (${state.unreadable})`);
  }
  // Per-phase timing (PRD: reconcile evidence trail) — plain Date.now() diffs,
  // matching the ad-hoc elapsedMs idiom already used in health.cjs/
  // definitionOfDone.cjs. Only logged when the total exceeds
  // RECONCILE_SLOW_PASS_MS (see the warn emission at the bottom of this
  // function); a normal-speed pass logs nothing.
  const reconcileStartMs = Date.now();
  const phaseMs = {};

  // Sweep the retired flat prds/ dir BEFORE scanning it below. reconcile()
  // has several callers besides tickQueue's ~60s poll (broadcast()'s
  // coalescer, rescheduleTimer, schedule:rescan, schedule:adopt-prd) — this
  // lives here, not in any one caller, so the "a hand-written PRD in the flat
  // dir is swept before it can become a job" guarantee holds regardless of
  // which caller triggers this reconcile pass. A freshly hand-written file
  // has no queue row yet, so it is never "live" and gets archived here
  // instead of ever reaching the onDisk scan below.
  let phaseStartMs = Date.now();
  const skipCwds = quarantinedCwdSet(state);
  // Throttled: the flat layout is retired, and the sweep (plus the ~270 ms
  // allProjectCwds() scan) cost ~1 s per pass. A PRD dropped into a flat dir
  // is still consolidated within one FLAT_SWEEP_INTERVAL_MS; the first pass
  // after boot always runs.
  if (shouldRunFlatSweep(phaseStartMs, lastFlatSweepMs, FLAT_SWEEP_INTERVAL_MS)) {
    lastFlatSweepMs = phaseStartMs;
    await prdPaths.consolidateAllFlatPrds(allProjectCwds(), skipCwds);
    // Runtime namespaces self-ignore (once per project root; throttled with the sweep).
    try {
      const roots = new Set();
      for (const c of allProjectCwds()) {
        try { roots.add(resolveProjectRoot(c)); } catch { /* ephemeral/invalid cwd */ }
      }
      for (const r of roots) {
        try { ensureRuntimeIgnores(r); } catch (e) { console.warn('[scheduler] runtime self-ignore failed for', r, e && e.message); }
      }
    } catch { /* best-effort */ }
    phaseMs.flatPrdSweep = Date.now() - phaseStartMs;
  } else {
    phaseMs.flatPrdSweep = 0;
  }

  phaseStartMs = Date.now();
  const { files, dirCount, failedCwds } = await listPrdFiles(skipCwds);
  phaseMs.prdDirResolve = Date.now() - phaseStartMs;

  phaseStartMs = Date.now();
  const onDisk = new Map();
  // Slugs derive from title text with no cwd salt, so two different projects
  // can legitimately queue an identically-slugged PRD — onDisk alone can
  // only hold ONE parsed PRD per slug (last-file-wins), which would silently
  // hand an EXISTING row the wrong project's PRD (or none at all) when two
  // projects collide on a slug. This side index lets the two existing-row
  // lookups below (job refresh + invalid-row repair) disambiguate by the
  // row's own cwd first; the fresh-discovery loop further down still reads
  // the bare `onDisk` (unscoped) since a same-slug NEW-PRD collision across
  // two projects is a rarer edge this reconcile pass doesn't yet resolve.
  const onDiskByCwd = new Map();
  let parsedCount = 0;
  for (const f of files) {
    if (++parsedCount % RECONCILE_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    try {
      // Fresh stat every pass; reuse the cached parse only when path, mtimeMs
      // and size are all unchanged (no content read).
      let p;
      let st = null;
      try { st = await fsp.stat(f); } catch { reconcileParseCache.delete(f); }
      const hit = st ? reconcileParseCache.get(f) : null;
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        p = hit.parsed;
      } else {
        p = await parsePrd(f);
        if (st) reconcileParseCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, parsed: p });
      }
      onDisk.set(p.slug, p);
      if (p.cwd) onDiskByCwd.set(`${p.slug}::${p.cwd}`, p);
    } catch (e) {
      console.warn('[scheduler] failed to parse', f, e?.message);
      failedCwds.add(deriveProjectCwdFromPrdPath(f) ?? '*');
    }
  }
  // resolvePrdForJob(slug, cwd) — cwd-scoped PRD lookup for an EXISTING
  // queue row, falling back to the unscoped onDisk entry when this exact
  // (slug, cwd) pair has no PRD (e.g. cwd is null/stale) — same behavior as
  // a bare onDisk.get() for every slug that isn't cross-project-colliding.
  function resolvePrdForJob(slug, cwd) {
    if (cwd) {
      const scoped = onDiskByCwd.get(`${slug}::${cwd}`);
      if (scoped) return scoped;
    }
    return onDisk.get(slug);
  }
  if (reconcileParseCache.size > 0) {
    const liveFiles = new Set(files);
    for (const k of reconcileParseCache.keys()) if (!liveFiles.has(k)) reconcileParseCache.delete(k);
  }
  phaseMs.parseLoop = Date.now() - phaseStartMs;

  phaseStartMs = Date.now();

  const next = [];
  const seen = new Set();
  // Terminal (completed/failed) jobs whose .md vanished from disk BEFORE
  // their row ever crossed HISTORY_RETENTION_MS in partitionJobs — i.e. the
  // common case, since archiveCompletedPrd() (called right when a job
  // finishes, scheduler.cjs's `newlyCompletedPrds` handling) moves the PRD
  // file immediately, while partitionJobs' appendHistory only fires after 7
  // days. Bug found 2026-08-02: the old code below dropped these rows on the
  // very next reconcile() pass with NO history write at all — the file-gone
  // check couldn't tell "already recorded to history.jsonl on a prior pass"
  // apart from "never recorded anywhere", so a job that completed and had
  // its file auto-archived within minutes lost its history entirely. Both
  // Queue and History tabs then read as empty even for projects with real,
  // successfully-completed work. Collected here; reconciled against
  // historyTerminalBySlug() below and backfilled before being dropped.
  const terminalDroppedNeedingHistoryCheck = [];
  for (const job of state.jobs) {
    const p = resolvePrdForJob(job.slug, job.cwd);
    if (!p) {
      // A terminal job whose .md is gone was archived on purpose — dropping
      // its row is the intended end of the auto-archive flow, PROVIDED it's
      // already durably recorded in history.jsonl (checked below).
      //
      // A PENDING or RUNNING job whose .md is merely not VISIBLE is a
      // different thing entirely, and dropping it destroys queued work: the
      // file may be unreadable, on a project whose dir failed to enumerate,
      // or mid-move. "I can't see it" is not "the user deleted it", so the
      // row survives — worst case it re-resolves on the next pass.
      // Every NON-terminal status survives (needs_review, investigating, …):
      // listing only pending/running/quarantined here silently dropped a
      // parked needs_review row whose project was missing from
      // candidatePrdsDirs (CI run 49175355656; scheduler-reconcile-keeps-parked-row.test.cjs).
      if (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'skipped') {
        // Exception: any non-running row (pending, needs_review, …) whose PRD
        // has an archived twin at any depth (prds-archived/<ISO>/) was
        // retired on purpose (work landed by other means — e.g. implemented
        // inline — and the source .md moved to prds-archived/). Keeping it
        // would show a phantom "scheduled" job forever; firing it would just
        // hit executeJob's archived-twin skip anyway. Running rows are left
        // alone — the reaper owns their lifecycle. A quarantined row's file
        // going merely-not-visible must survive too — quarantine is meant to
        // be loud and reversible, never a silent drop (see this function's
        // header comment on the 2026-08-01 outage a silent skip caused).
        // Never when this row's project failed to enumerate this pass: its
        // live PRD may simply be invisible (5838 ac-2).
        const enumFailed = failedCwds.has('*') || (job.cwd && failedCwds.has(job.cwd));
        if (job.status !== 'running' && !enumFailed && (await prdPaths.archivedTwinExists(job))) {
          console.log(`[scheduler] reconcile: retiring ${job.status} job ${job.slug} — PRD already archived (work landed elsewhere)`);
          if (job.status === 'needs_review' || job.status === 'investigating' || job.status === 'failed') {
            // Durable record of the drop (kind != 'terminal', so
            // historyTerminalBySlug ignores it).
            const dropMs = Date.now();
            try {
              await queueHistory.appendHistory([{
                kind: 'orphan-row-drop', slug: job.slug, cwd: job.cwd ?? null, epicId: job.epicId ?? null,
                runId: `orphan-drop:${job.slug}:${job.status}:${dropMs}`, priorStatus: job.status,
                reason: 'prd-archived', at: new Date(dropMs).toISOString(),
              }]);
            } catch (e) {
              console.warn('[scheduler] reconcile: orphan-row-drop history write failed', job.slug, e?.message);
            }
          }
          continue;
        }
        seen.add(job.slug);
        next.push({ ...job });
        console.warn(`[scheduler] reconcile: keeping ${job.status} job ${job.slug} — PRD source not visible in any candidate dir`);
      } else if (job.status === 'completed' || job.status === 'failed' || job.status === 'skipped') {
        terminalDroppedNeedingHistoryCheck.push(job);
      }
      continue;
    }
    seen.add(job.slug);
    // p.cwd REFINES the row's existing cwd; it never erases one. A PRD
    // file with no `cwd:` frontmatter parses p.cwd as undefined — falling
    // through to a bare `cwd: p.cwd` here nulled the row's real cwd,
    // which queueStore.writeSplit then buckets into
    // schedulerBatch.js's DEFAULT_PROJECT_CWD, silently relocating the
    // row into the WRONG project's queue.json shard and emptying the
    // owning project's shard underneath it (2026-09 data-loss incident).
    // Resolved ONCE into a local so originSessionId's fallback below
    // resolves against the SAME cwd this row actually gets, not the raw
    // (possibly undefined) p.cwd — resolveOriginSessionId(undefined, ...)
    // returns null unconditionally, which silently dropped the origin link
    // for every PRD with no `cwd:` frontmatter even though a good cwd was
    // available one line below.
    const refreshedCwd = p.cwd ?? job.cwd ?? null;
    const updatedJob = {
      ...job,
      title: p.title,
      cwd: refreshedCwd,
      parallelGroup: p.parallelGroup,
      estimateMinutes: p.estimateMinutes,
      sourcePromptId: reconcileSourcePromptId(job, p.sourcePromptId),
      sourceTabId: p.sourceTabId,
      // Unlike sourcePromptId (frozen once a row leaves 'pending'), epicId is
      // refreshed from disk every pass: the PRD's directory IS its Epic
      // membership, so moving the file between Epic dirs must re-point the row.
      epicId: p.epicId ?? job.epicId ?? null,
      dependsOn: p.dependsOn,
      files: p.files ?? [],
      disposition: p.disposition ?? null,
      planId: p.planId ?? null,
      quietMachine: p.quietMachine === true,
      budgetExempt: p.budgetExempt === true,
      originSessionId: job.originSessionId
        ?? resolveOriginSessionId(refreshedCwd, p.epicId ?? reconcileSourcePromptId(job, p.sourcePromptId)),
      bodyPreview: p.body.split('\n').slice(0, 6).join('\n'),
      agentType: p.agentType ?? job.agentType ?? null,
      macroId: p.macroId ?? job.macroId ?? null,
      deliverable: p.deliverable ?? job.deliverable ?? null,
      artifactPaths: p.artifactPaths ?? job.artifactPaths ?? null,
      effort: p.effort ?? job.effort ?? null,
      voiceId: p.voiceId ?? job.voiceId ?? null,
      preflight: p.preflight ?? null,
      mission: p.mission ?? null,
      missionParent: p.missionParent ?? null,
      planReview: p.planReview ?? null,
    };
    // Fill a fix-plan row minted before its parent was known (5443).
    stampFixOfOnRow(updatedJob, p);
    // Adopt path: a row parked 'quarantined' (no createdVia provenance when
    // discovered) whose PRD file now carries a stamp — written via the
    // update-prd API's adopt patch, either the Scheduler tab's one-click
    // "adopt PRD" action or a manual scheduler_update_prd call — promotes to
    // 'pending' the very next reconcile pass. This is the ONLY way a
    // quarantined row becomes runnable; nothing else in reconcile() clears
    // that status.
    if (updatedJob.status === 'quarantined' && p.createdVia) {
      transitionJob(updatedJob, 'pending', {
        reason: `adopted via API (createdVia=${p.createdVia})`,
        source: 'reconcile-adopt',
      });
      console.log(`[scheduler] reconcile: adopted quarantined PRD ${job.slug} — createdVia=${p.createdVia}`);
      appendAuditEvent('scheduler_prd_adopted', { slug: job.slug, cwd: p.cwd, createdVia: p.createdVia, source: 'reconcile' });
    }
    // Backfill a quarantine timestamp for rows quarantined before the
    // statusHistory stamp below existed (e.g. the burrow-project rows
    // quarantined under the PRD-authoring lockdown) — findStaleQuarantinedJobs
    // needs SOME timestamp to escalate an un-adopted row past its age
    // threshold, and the PRD file's own mtime is the best available proxy
    // for "when this file first showed up unstamped" for a row that has
    // never been touched since.
    if (updatedJob.status === 'quarantined' && !(updatedJob.statusHistory || []).some((h) => h.to === 'quarantined')) {
      try {
        const at = new Date(fs.statSync(p.path).mtimeMs).toISOString();
        const history = Array.isArray(updatedJob.statusHistory) ? [...updatedJob.statusHistory] : [];
        history.push({ from: null, to: 'quarantined', reason: 'backfilled from PRD file mtime', source: 'reconcile-backfill', at });
        updatedJob.statusHistory = history;
      } catch { /* best-effort only — a missing/unreadable file just skips the backfill */ }
    }
    next.push(updatedJob);
  }
  // Slugs on disk with no matching state.jobs row are normally brand-new
  // PRDs — but once queueHistory.partitionJobs (above, later this same
  // function) has been dropping terminal jobs into history.jsonl across
  // prior reconcile passes, an old completed/failed job's row can ALSO be
  // "unmatched" simply because it already left jobs[]. Without this check
  // it would get resurrected below as a fresh 'pending' entry and the
  // scheduler would genuinely re-execute an already-completed PRD — the
  // exact backlog this auto-archive feature exists to clean up. Only pay
  // the history lookup when there's actually an unmatched slug to resolve.
  const unmatchedSlugs = [];
  for (const [slug] of onDisk) {
    if (!seen.has(slug)) unmatchedSlugs.push(slug);
  }
  // Rows quarantined by queueStore.shapeJobs because their `status` failed
  // ScheduleJobSchema (e.g. the 1021/1022 incident's `"status": "queued"`) —
  // see the repair pass below, right after historyBySlug is available.
  const invalidJobs = Array.isArray(state.invalidJobs) ? state.invalidJobs : [];
  phaseMs.rowRefresh = Date.now() - phaseStartMs;

  phaseStartMs = Date.now();
  const historyBySlug = (unmatchedSlugs.length > 0 || terminalDroppedNeedingHistoryCheck.length > 0 || invalidJobs.length > 0)
    ? await queueHistory.historyTerminalBySlug()
    : new Map();
  phaseMs.historyLookup = Date.now() - phaseStartMs;

  phaseStartMs = Date.now();

  // Backfill: any terminal job dropped above whose slug isn't already in
  // history.jsonl gets written now, before its row is gone for good. This is
  // the fix for the bug described where the loop collects
  // terminalDroppedNeedingHistoryCheck — without it, a job whose PRD file was
  // auto-archived immediately on completion (the normal case) is lost from
  // both jobs[] and history.jsonl in the same reconcile pass.
  if (terminalDroppedNeedingHistoryCheck.length > 0) {
    const missing = terminalDroppedNeedingHistoryCheck.filter((j) => !historyBySlug.has(j.slug));
    if (missing.length > 0) {
      await queueHistory.appendHistory(missing);
      console.log(`[scheduler] reconcile: backfilled ${missing.length} completed/failed job(s) into history.jsonl (PRD file already archived, row about to drop)`);
    }
  }

  // Repair pass: an invalid row must self-heal within this one tick, not
  // wait for its slug to also drop out of `seen` via some unrelated code
  // path. Before this pass, reconcile was add-only (`if (seen.has(slug))
  // continue` below) — a quarantined row simply vanished from state.jobs
  // with no log of what its bad status actually was and no repair, which is
  // how the 1021/1022 rows sat invisible for 4+ hours (2026-08-07).
  //
  // One lazy run-folder snapshot serves the repair loop and the discovery loop
  // below. Neither loop awaits, so it cannot go stale; add an await between
  // here and the end of discovery and you need a fresh lookup after it.
  const terminalOutcomeFor = createTerminalOutcomeLookup({ runsDir: schedulerPaths.runsDir() });
  // On-disk PRDs left unqueued this pass because the runs could not be read; a
  // Set because an invalid row's slug reaches both loops.
  const runsUnreadableDeferred = new Set();
  let repairedInvalidCount = 0;
  for (const inv of invalidJobs) {
    if (seen.has(inv.slug)) continue; // a valid row for this slug already exists
    const oldStatus = inv.row?.status;
    const hist = historyBySlug.get(inv.slug) ?? terminalOutcomeFor(inv.slug);
    if (hist?.status === 'unknown') {
      // The runs could not be read, so this row may already have finished.
      // Drop it for this pass; its PRD file is rediscovered on the next one.
      if (onDisk.has(inv.slug)) runsUnreadableDeferred.add(inv.slug);
      continue;
    }
    if (hist) {
      // Never resurrect: this slug already has a durable terminal record
      // elsewhere (history.jsonl or a run sidecar) — repairing its corrupted
      // row back to 'pending' would re-execute already-shipped work. Drop
      // the row (its real outcome is recorded elsewhere), loudly.
      console.warn(`[scheduler] reconcile: dropping invalid queue row ${inv.slug} (status was ${JSON.stringify(oldStatus)}) — already terminal (${hist.status}) in history/run sidecar, not resurrecting`);
      appendAuditEvent('scheduler_row_repaired', {
        slug: inv.slug, cwd: inv.row?.cwd ?? null, oldStatus: oldStatus ?? null,
        action: 'dropped-already-terminal', terminalStatus: hist.status, issues: inv.issues,
      });
      continue;
    }
    const p = resolvePrdForJob(inv.slug, inv.row?.cwd);
    if (!p) {
      // PRD file also gone with no terminal record anywhere — nothing to
      // repair against. queueStore already logged the quarantine once.
      continue;
    }
    // Same cwd-refines-not-erases rule as the normal refresh path above, and
    // same reason for resolving it once into a local: originSessionId's
    // fallback must resolve against the cwd this row actually gets, not the
    // raw (possibly undefined) p.cwd.
    const repairedCwd = p.cwd ?? inv.row?.cwd ?? null;
    const job = {
      ...inv.row,
      slug: inv.slug,
      title: p.title,
      cwd: repairedCwd,
      parallelGroup: p.parallelGroup,
      estimateMinutes: p.estimateMinutes,
      sourcePromptId: p.sourcePromptId ?? inv.row?.sourcePromptId ?? null,
      sourceTabId: p.sourceTabId ?? inv.row?.sourceTabId ?? null,
      epicId: p.epicId ?? inv.row?.epicId ?? null,
      dependsOn: p.dependsOn,
      files: p.files ?? [],
      disposition: p.disposition ?? null,
      planId: p.planId ?? null,
      quietMachine: p.quietMachine === true,
      budgetExempt: p.budgetExempt === true,
      originSessionId: inv.row?.originSessionId ?? resolveOriginSessionId(repairedCwd, p.epicId ?? p.sourcePromptId),
      bodyPreview: p.body.split('\n').slice(0, 6).join('\n'),
      agentType: p.agentType ?? inv.row?.agentType ?? null,
      macroId: p.macroId ?? inv.row?.macroId ?? null,
      deliverable: p.deliverable ?? inv.row?.deliverable ?? null,
      artifactPaths: p.artifactPaths ?? inv.row?.artifactPaths ?? null,
      effort: p.effort ?? inv.row?.effort ?? null,
      voiceId: p.voiceId ?? inv.row?.voiceId ?? null,
      preflight: p.preflight ?? null,
      mission: p.mission ?? null,
      missionParent: p.missionParent ?? null,
      planReview: p.planReview ?? null,
    };
    const reason = `reconcile: repaired invalid status ${JSON.stringify(oldStatus)}`;
    // A repair is not a lifecycle transition — the corrupted `status` was
    // never a legal predecessor to check against LEGAL_TRANSITIONS, so this
    // goes through transitionJob's allowAnyFrom escape hatch (still gets the
    // normal mutation/statusHistory/audit trail, just skips the legality
    // gate on `from`) rather than a bare field assignment.
    transitionJob(job, 'pending', { reason, source: 'reconcile-repair', allowAnyFrom: true });
    if (job.runId || job.startedAt || job.runtime) {
      // This row had actually begun executing before its status got
      // corrupted.
      job.runId = null;
      job.startedAt = null;
      job.finishedAt = null;
      job.exitCode = null;
      delete job.runtime;
      delete job.verifierVerdict;
    }
    job.error = null;
    seen.add(inv.slug);
    next.push(job);
    repairedInvalidCount += 1;
    console.warn(`[scheduler] reconcile: repaired invalid queue row ${inv.slug} — status was ${JSON.stringify(oldStatus)}, reset to 'pending' (${inv.issues})`);
    appendAuditEvent('scheduler_row_repaired', {
      slug: inv.slug, cwd: p.cwd, oldStatus: oldStatus ?? null, newStatus: 'pending', issues: inv.issues,
    });
  }
  if (repairedInvalidCount > 0) {
    console.warn(`[scheduler] reconcile: repaired ${repairedInvalidCount} invalid queue row(s) this pass`);
  }

  // Terminal-in-history slugs whose .md file is still on disk: fed into the
  // auto-archive selection pass below (as synthetic completed entries) so
  // their file can still be swept, without ever creating a live job row
  // for them (that row already exists, durably, in history.jsonl).
  const historyArchiveCandidates = [];

  // Cache active-index.json reads per cwd across this reconcile pass — many
  // unmatched PRDs typically share a project, and readActiveIndex is a
  // synchronous fs.readFileSync.
  const epicStatusCache = new Map(); // cwd -> { sessions }
  function epicStatus(cwd, epicId) {
    if (!cwd || !epicId) return null;
    let idx = epicStatusCache.get(cwd);
    if (!idx) {
      idx = readActiveIndex(cwd);
      epicStatusCache.set(cwd, idx);
    }
    return idx.sessions[epicId]?.status ?? null;
  }

  let staleNewDiscoveryCount = 0;
  // Reads use queueStore's cached project list (up to 120 s old) while PRD
  // discovery sees every project. A project with a real queue file that this
  // read never covered looks empty, so minting would write a shard holding
  // only fresh rows over the real ones (same danger listPrdFiles guards for
  // quarantined shards). Skip such PRDs and bust the cache for the next read.
  // Compared per queue FILE: a repo root covers its subfolders (GitHub issue 82).
  const queueFileByCwd = new Map(); // cwd -> { file, key }, or null for an unusable cwd
  const queueFileOf = (cwd) => {
    if (!queueFileByCwd.has(cwd)) {
      let resolved = null;
      try {
        const file = queueStore.projectQueuePath(cwd);
        resolved = { file, key: queueStore.queueFileKey(file) };
      } catch { /* an unusable cwd must not abort the pass */ }
      queueFileByCwd.set(cwd, resolved);
    }
    return queueFileByCwd.get(cwd);
  };
  const covered = Array.isArray(state.sourceCwds)
    ? new Set(state.sourceCwds.map((cwd) => queueFileOf(cwd)?.key).filter(Boolean))
    : null;
  const uncovered = new Map();
  for (const [slug, p] of onDisk) {
    if (seen.has(slug)) continue;
    if (covered) {
      const mintCwd = p.cwd ?? deriveProjectCwdFromPrdPath(p.path) ?? null;
      const queueFile = mintCwd ? queueFileOf(mintCwd) : null;
      if (queueFile && !covered.has(queueFile.key) && fs.existsSync(queueFile.file)) {
        if (!uncovered.has(mintCwd)) uncovered.set(mintCwd, []);
        uncovered.get(mintCwd).push(slug);
        continue;
      }
    }
    // Security gate: a PRD's file location IS its Epic membership
    // (prdLocations.deriveEpicIdFromPrdPath / p.epicId). Before this check,
    // the scheduler queued ANY .md file it found under an Epic's prds/ dir
    // regardless of that Epic's status or even whether it was ever properly
    // minted — so a PRD filed under a 'proposed' Epic (agent-proposed,
    // awaiting human Approve & start via EpicApprovalBar), or one dropped
    // straight onto disk under a directory that was never registered via
    // ensureEpic()/active-index.json at all (bypassing the app entirely),
    // would still execute as a claude -p job with --dangerously-skip-permissions.
    // Block ONLY an explicit 'proposed' — the actual human gate. The human's
    // Approve action flips status to 'active' (state/promptSessions.ts) and
    // the very next reconcile pass picks the PRD up with no other change.
    //
    // This deliberately does NOT require a positive 'active' registration.
    // That stricter form shipped briefly and caused a 6-hour silent outage
    // (2026-08-01): 23 real PRDs whose Epic dir existed on disk but had no
    // active-index.json entry were skipped forever with no log line, so the
    // scheduler looked simply dead. Absence of an entry is not evidence of a
    // rogue writer — an Epic archived on completion also leaves active-index,
    // and other paths can create the dir without registering it. Fail-closed
    // is right for the approval gate; it is wrong as a blanket requirement,
    // because the failure mode is invisible and unrecoverable by the user.
    const ownerStatus = epicStatus(p.cwd, p.epicId);
    if (p.epicId && ownerStatus === 'proposed') {
      continue;
    }
    // Unregistered Epic dir: allowed, but never silently — this is the only
    // signal that a PRD's Epic is missing from the index it should be in.
    if (p.epicId && ownerStatus === null && !warnedUnregisteredEpics.has(p.epicId)) {
      warnedUnregisteredEpics.add(p.epicId);
      console.warn(`[scheduler] epic ${p.epicId} (${p.cwd}) has PRDs on disk but no active-index.json entry — queuing anyway; register or archive it to silence this`);
    }
    const hist = historyBySlug.get(slug);
    if (hist) {
      if (hist.status === 'completed') {
        historyArchiveCandidates.push({ slug, status: hist.status, finishedAt: hist.finishedAt });
      }
      // 'failed' (or any other terminal status found in history) is left
      // alone entirely: not resurrected, not archived — matches "needs_
      // review and failed PRD files are NEVER auto-archived."
      continue;
    }
    // history.jsonl may not exist yet (nothing has crossed HISTORY_RETENTION_MS
    // since the feature shipped), which leaves historyBySlug empty and the
    // guard above inert. Fall back to reading the slug's own newest run
    // sidecars straight off disk — same "don't resurrect an already-terminal
    // slug" intent, independent of history.jsonl's existence.
    const fallback = terminalOutcomeFor(slug);
    if (fallback?.status === 'unknown') {
      // Not "no finished run": queuing here would re-run finished work.
      runsUnreadableDeferred.add(slug);
      continue;
    }
    if (fallback) {
      if (fallback.status === 'completed') {
        historyArchiveCandidates.push({ slug, status: fallback.status, finishedAt: fallback.finishedAt });
      }
      continue;
    }
    // No prior row exists to fall back to (this is a fresh discovery), so a
    // PRD file with no `cwd:` frontmatter falls back to the project root it
    // was actually found under (derived from its own file path) rather than
    // nulling out to schedulerBatch.js's DEFAULT_PROJECT_CWD. Resolved once
    // so originSessionId (below) resolves against this SAME cwd — passing
    // the raw p.cwd there instead would resolve against `undefined` for
    // exactly the no-frontmatter case this fallback exists to handle, since
    // resolveOriginSessionId(cwd, ...) returns null unconditionally when
    // `cwd` is falsy.
    const discoveredCwd = p.cwd ?? deriveProjectCwdFromPrdPath(p.path) ?? null;
    const entry = {
      slug,
      title: p.title,
      cwd: discoveredCwd,
      parallelGroup: p.parallelGroup,
      estimateMinutes: p.estimateMinutes,
      sourcePromptId: p.sourcePromptId,
      sourceTabId: p.sourceTabId,
      epicId: p.epicId ?? null,
      dependsOn: p.dependsOn,
      files: p.files ?? [],
      disposition: p.disposition ?? null,
      planId: p.planId ?? null,
      quietMachine: p.quietMachine === true,
      budgetExempt: p.budgetExempt === true,
      originSessionId: resolveOriginSessionId(discoveredCwd, p.epicId ?? p.sourcePromptId),
      bodyPreview: p.body.split('\n').slice(0, 6).join('\n'),
      agentType: p.agentType ?? null,
      macroId: p.macroId ?? null,
      deliverable: p.deliverable ?? null,
      artifactPaths: p.artifactPaths ?? null,
      effort: p.effort ?? null,
      voiceId: p.voiceId ?? null,
      preflight: p.preflight ?? null,
      mission: p.mission ?? null,
      missionParent: p.missionParent ?? null,
      planReview: p.planReview ?? null,
      status: 'pending',
      // Enqueue time (PRD 1086/1087): the cross-project fairness tiebreak and
      // the starvation escalation both need a provable age for a pending row;
      // before this stamp a freshly minted row carried no timestamp at all.
      queuedAt: new Date().toISOString(),
      runId: null,
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      error: null,
    };
    // Fix-plan classification (PRD 1131): a freshly-discovered PRD is a
    // genuine scheduler-authored fix plan only when its OWN provenance says
    // so — an explicit isFixPlan:true stamp (spawnInvestigation's prompt
    // template) or the absence of any createdVia stamp at all (legacy
    // fallback, matching the "no provenance = trust the name" rule the
    // quarantine gate below already applies) — never merely because the
    // slug looks like one. See lib/scheduler/fixPlanSlug.cjs's header for why (PRD
    // 1126: a scheduler_create_prd-authored PRD whose slug happened to start
    // with "fix-" was wrongly stamped investigationDepth before it ever ran).
    // Persisted onto the queue row so every later consumer
    // (commitGuardVerdict, isFixPlanBeyondDepthCap, the fix-plan-completion
    // checks) reads this stamp instead of re-deriving it from the name.
    entry.isFixPlan = classifyDiscoveredFixPlan(p, slug);
    // Parent slug recorded by the fix-plan template (`fixOf`): the slug's
    // leading number is the parent's parallelGroup, not its number.
    stampFixOfOnRow(entry, p);
    // Validator-quality provenance: the PRD's `fixes` frontmatter rides on the
    // row (and into history.jsonl) so validationQuality never re-reads PRD
    // files. Absent/empty → no key at all.
    if (Array.isArray(p.fixes) && p.fixes.length > 0) {
      entry.fixes = p.fixes.map((f) => ({ prd: f.prd, missKind: f.missKind, reason: f.reason }));
    }
    // Stamp investigationDepth relative to the original job it heals, so
    // selectAutoFixTargets/spawnInvestigation can bound the fix-of-a-fix
    // recursion (see MAX_INVESTIGATION_DEPTH). Non-fix-plan jobs get no
    // explicit field — they read as depth 1 via `?? 1`.
    if (entry.isFixPlan) {
      const parent = healTargetForFix(slug, state.jobs, entry.fixOf);
      entry.investigationDepth = parent ? (parent.investigationDepth ?? 1) + 1 : 2;
    }
    // A scheduler-authored fix plan whose # Files names a protected .claude path can never pass: the job
    // sandbox refuses every write there. Minted parked (born directly, like quarantine — not a transition)
    // with an environment limit so reviewLadder never auto-fixes it.
    if (entry.isFixPlan && Array.isArray(p.files)) {
      const protectedFiles = p.files.filter(isProtectedClaudePath);
      if (protectedFiles.length > 0) {
        const joined = protectedFiles.join(', ');
        const bornAt = new Date().toISOString();
        entry.status = 'needs_review';
        entry.environmentLimit = { kind: 'claude-dir-write', evidence: `${joined} in # Files` };
        entry.error = ENVIRONMENT_LIMIT_MESSAGE;
        entry.statusHistory = [{
          from: null,
          to: 'needs_review',
          reason: `fix plan lists protected path ${joined}; the job sandbox refuses writes there — lead-inline work (the Epic's lead session edits it)`,
          source: 'reconcile',
          at: bornAt,
        }];
        entry.reviewNotice = buildReviewNotice({ job: entry, report: null, epicId: entry.sourcePromptId ?? null, now: bornAt });
        console.warn(`[scheduler] reconcile: parking fix plan ${slug} — # Files lists protected .claude path(s) ${joined}`);
        appendAuditEvent('fix_plan_sandbox_refused', { slug, cwd: p.cwd, path: p.path, files: protectedFiles });
      }
    }
    // Provenance gate (PRD-authoring lockdown): a PRD discovered with no
    // `createdVia` stamp was never written through scheduler_create_prd/
    // chat:create-prd (prdCreate.cjs always stamps 'scheduler-api') or the
    // legacy-adopt boot migration ('legacy-adopted') — it bypassed the
    // sanctioned API, most likely via a raw Write/Edit tool call the
    // guard-prd-writes.cjs PreToolUse hook should have denied. Fix-plan PRDs
    // are exempt: spawnInvestigation's own probe writes them directly by
    // design (a trusted, scheduler-spawned internal loop, not an
    // agent/human authoring a PRD) — entry.isFixPlan (just classified above)
    // is the provenance-aware verdict for that exemption now, not a raw
    // isFixPlanSlug name check.
    //
    // Quarantine is loud and reversible, never a silent skip (see the
    // 2026-08-01 23-PRD outage this file's header references for what a
    // SILENT skip costs): logged at warn, audited, and surfaced in the
    // Scheduler tab's Quarantined filter with a one-click adopt action
    // (schedule:adopt-prd) that stamps the file via the same update-prd API
    // route the MCP tool uses — reconcile()'s adopt path above promotes it
    // to 'pending' on the very next pass, within one tick of being stamped.
    if (!p.createdVia && !entry.isFixPlan) {
      entry.status = 'quarantined';
      // Stamped at creation (not via transitionJob, since this is a
      // brand-new row minted directly at 'quarantined' rather than
      // transitioning through 'pending') so findStaleQuarantinedJobs has a
      // real quarantine timestamp to escalate against, instead of only the
      // reconcile-backfill fallback above.
      entry.statusHistory = [{
        from: null,
        to: 'quarantined',
        reason: 'missing createdVia provenance frontmatter',
        source: 'reconcile',
        at: new Date().toISOString(),
      }];
      console.warn(`[scheduler] reconcile: quarantining unstamped PRD ${slug} (${p.path}) — no createdVia provenance; adopt it from the Scheduler tab's Quarantined filter or via scheduler_update_prd to make it runnable`);
      appendAuditEvent('prd_quarantined', { slug, cwd: p.cwd, path: p.path, reason: 'missing createdVia provenance frontmatter' });
    }
    // A PRD with no queue row and no terminal record is normally a
    // brand-new file — but one whose mtime already predates a full poll
    // interval means it sat unpicked (a prior reconcile pass should have
    // caught it, or it's arriving from a source that bypassed the app's
    // normal write path). Report it rather than silently treating "first
    // seen this pass" as "just created".
    try {
      const ageMs = Date.now() - fs.statSync(p.path).mtimeMs;
      if (ageMs > POLL_INTERVAL_MS) {
        staleNewDiscoveryCount += 1;
        console.warn(`[scheduler] reconcile: discovered PRD ${slug} with no queue row and no terminal record — file is ${Math.round(ageMs / 1000)}s old, only first seen this pass`);
      }
    } catch { /* stat is best-effort reporting only */ }
    next.push(entry);
    // The Epic's event log records every queue-row insert (summary only);
    // fire-and-forget — a failed append is logged, never blocks reconcile.
    emitJobEvent(entry, { kind: 'job.queued', slug, agentType: entry.agentType ?? null });
  }
  if (uncovered.size > 0) {
    queueStore.bustCwdCache();
    console.warn(`[scheduler] reconcile: skipped minting PRDs for project(s) whose queue file this read did not cover: ${[...uncovered.keys()].join(', ')}`);
    for (const [cwd, skippedPrds] of uncovered) appendAuditEvent('reconcile_uncovered_project', { cwd, skippedPrds });
  }
  if (runsUnreadableDeferred.size > 0) {
    console.warn(`[scheduler] reconcile: runs folder unreadable — left ${runsUnreadableDeferred.size} PRD(s) unqueued this pass, will look again on the next one`);
    appendAuditEvent('reconcile_runs_unreadable', { deferredCount: runsUnreadableDeferred.size });
  }
  if (staleNewDiscoveryCount > 0) {
    console.warn(`[scheduler] reconcile: ${staleNewDiscoveryCount} PRD(s) discovered this pass were already older than one poll interval with no prior queue row`);
  }
  const sorted = next.sort((a, b) => b.slug.localeCompare(a.slug));
  phaseMs.discovery = Date.now() - phaseStartMs;

  // Move terminal jobs past the retention window out to history.jsonl so
  // queue.json (mutation cost, broadcast payload, pickNextBatch scan) stays
  // small. Append BEFORE dropping so a crash between the two can't lose a
  // record — appendHistory dedupes by slug+runId, so a replay of the same
  // batch on next boot is a safe no-op.
  phaseStartMs = Date.now();
  const nowMs = phaseStartMs;
  const { hot, toArchive } = queueHistory.partitionJobs(sorted, nowMs);
  if (toArchive.length > 0) {
    await queueHistory.appendHistory(toArchive);
    console.log(`[scheduler] queue history: archived ${toArchive.length} job(s), jobs[] ${sorted.length} -> ${hot.length}`);
    state.jobs = hot;
  } else {
    state.jobs = sorted;
  }

  // Auto-requeue any job parked 'skipped' over a validated BLOCKED_BY_FOREIGN_WIP
  // verdict once the paths that blocked it are no longer dirty in its own cwd —
  // the only place this check runs, so a sibling landing its commit resumes the
  // blocked job with no human action, on the very next reconcile() pass.
  await requeueForeignWipBlockedJobs(state.jobs);

  // Auto-archive completed PRDs' .md files out of the live prds/ dir. Runs
  // AFTER the history append above (which is awaited) so a job's queue row
  // is always durably in history.jsonl before its file can be moved — a
  // file is never removed ahead of its queue row. `sorted` (not `hot`) is
  // passed so a job that just crossed retention THIS pass is eligible for
  // file-archiving in the same pass, per its already-persisted history row.
  // `historyArchiveCandidates` adds slugs whose row left jobs[] on an
  // EARLIER pass (or before this feature shipped) — same predicate applies
  // via selectAutoArchivable, they just don't get a live job row.
  try {
    const archiveInput = historyArchiveCandidates.length > 0
      ? sorted.concat(historyArchiveCandidates)
      : sorted;
    const archiveResult = await queueOps.autoArchiveCompleted({ jobs: archiveInput }, { nowMs });
    if (archiveResult.archived > 0) {
      console.log(`[scheduler] auto-archived ${archiveResult.archived} completed PRD file(s) -> ${archiveResult.archivedTo}`);
    }
  } catch (e) {
    console.warn('[scheduler] autoArchiveCompleted failed', e?.message);
  }
  // Auto-dismiss cancelled rows of closed Epics (PRD 3492). In place on
  // state.jobs — this runs inside a mutate body, so it must never mutate().
  try {
    const dismissResult = await queueOps.autoDismissCancelled(state);
    if (dismissResult.dismissed?.length > 0) {
      console.log(`[scheduler] auto-dismissed ${dismissResult.dismissed.length} cancelled row(s) of closed Epics: ${dismissResult.dismissed.join(', ')}`);
    }
  } catch (e) {
    console.warn('[scheduler] autoDismissCancelled failed', e?.message);
  }
  phaseMs.queueWrite = Date.now() - phaseStartMs;

  const totalMs = Date.now() - reconcileStartMs;
  if (totalMs > RECONCILE_SLOW_PASS_MS) {
    logs.writeLine({
      level: 'warn',
      scope: 'scheduler',
      message: `reconcile() pass took ${totalMs}ms (threshold ${RECONCILE_SLOW_PASS_MS}ms)`,
      meta: { totalMs, phaseMs, prdFileCount: files.length, resolvedDirCount: dirCount },
    });
  }

  return state;
}

// ---------- next-reset detection ----------

let cachedNextReset = null; // bare ISO string or null
let cachedUtilization = null; // binding-window utilization %, 0–100, or null if unknown
let cachedBindingWindowName = null; // name/kind of the window cachedUtilization reads (e.g. 'five_hour', 'weekly_all')
// true when cachedUtilization is a real reading (poll, fresh/stale meter cache,
// no-meter 0, restored number); false for the 100% "no reading ever" placeholder.
let cachedUtilizationKnown = false;
// Window list restored from scheduler-state.json — read by utilizationReading()
// only while no payload is held (after a restart). Never updated per poll.
let restoredUsageWindows = null;
// Non-null while tickBody is holding automatic dispatch on the utilization
// rule (autoDispatchHold): { window, percent, threshold, resetsAt }. Snapshot-level.
let utilizationHold = null;
// `${reason}|${window}|${percent}` of the hold last logged — the hold line is
// written when the hold starts or changes, not on every 30 s tick.
let lastAutoDispatchHoldKey = null;
// The auto-dispatch hold currently open in audit-log.jsonl (one
// auto_dispatch_hold_started written, its _ended not yet): { holdKey, reason,
// window, threshold, resetsAt, lastResetsAt, startedAt, maxPercent, heldTicks, restored? },
// continued under continuesOpenHold (same reason + window, resetsAt within
// 60 s of the last-seen resetsAt, not the opening one) so percent changes and
// reset jitter write nothing. Persisted in scheduler-state.json so a restart
// neither re-opens nor loses it (the heartbeat log keeps only ~15-37 h).
let openAutoDispatchHold = null;
// True when this process's immediately preceding tick found no auto-dispatch
// hold: a hold opening now was seen to start (startObserved: true); one that
// replaces another hold, or is in force on the first tick after boot, was not.
let previousTickUnheld = false;
// ms timestamp of the last FRESH reset observation (see recordObservedReset)
// — distinct from Date.now(), so persistSchedulerState never re-stamps a
// stale cachedNextReset as "just observed" on every poll cycle.
let lastResetObservedAtMs = null;
// Full usage payload (`{ five_hour, limits?, ... }`) from the last SUCCESSFUL
// poll — the input degradedBudget() carries forward while the meter is down.
// Never itself defaults to 0; absent (null) reads as "no signal yet" and
// degradedBudget() treats that conservatively (100% / capped concurrency).
let lastGoodUsagePayload = null;
// Non-null while the meter is degraded (circuit open, or a poll otherwise
// failed to return 'ok') — narrows tickQueue's freeSlots as a picker-side
// hold instead of a second slot pool (see tickQueue's freeSlots computation).
// Cleared to null the moment a poll succeeds or the meter is inapplicable.
let degradedConcurrencyCapValue = null;
// Deliberately a named constant, not a bare zero literal assigned straight
// into cachedUtilization: a genuine "no consumer meter to poll" (enterprise
// auth) is categorically different from "the meter is down and we don't
// know" — the latter must never read as 0%/full-speed-ahead.
const NO_METER_UTILIZATION = 0;

/**
 * Records a freshly-observed reset, stamping lastResetObservedAtMs only when
 * there actually WAS a reset to observe (never on every poll regardless of
 * payload content — see persistSchedulerState's header).
 */
function recordObservedReset(resetIso) {
  if (resetIso) {
    cachedNextReset = resetIso;
    lastResetObservedAtMs = Date.now();
  } else {
    cachedNextReset = null;
  }
}

/** Pure: this poll/executor cycle's conservative budget while the meter is degraded. */
function computeDegradedBudget() {
  return degradedBudget(lastGoodUsagePayload, {
    // Only an executor-observed rate limit (the paused.reason === 'rate_limit'
    // path) may pin utilization; a 429 from the METER says nothing about the
    // account. That pause already holds dispatch itself, so no evidence here.
    observed429: false,
    resetsAt: null,
    now: Date.now(),
    configuredCap: sessionSlots.snapshot().total,
  });
}

/**
 * Computes AND applies this cycle's degraded budget to cachedUtilization /
 * degradedConcurrencyCapValue in one call — every "meter down" branch in
 * pollLoop/runQueueStarvationWatchdog needs the exact same
 * compute-then-assign-both-fields pair, so it lives once here rather than
 * being copy-pasted at each call site (where a future change to how the
 * budget applies would otherwise have to be made N times).
 */
function applyDegradedBudget() {
  const budget = computeDegradedBudget();
  if (lastGoodUsagePayload) {
    cachedUtilization = budget.utilization;
    cachedBindingWindowName = bindingWindow(lastGoodUsagePayload).name;
    cachedUtilizationKnown = true;
  } else if (!(cachedUtilizationKnown && Number.isFinite(cachedUtilization))) {
    // No payload and no real reading ever: the conservative placeholder.
    cachedUtilization = budget.utilization;
    cachedBindingWindowName = bindingWindow(lastGoodUsagePayload).name;
    cachedUtilizationKnown = false;
  }
  // else: no payload held (e.g. after a restart) but a known reading was
  // restored — keep it rather than replacing it with the 100 placeholder.
  degradedConcurrencyCapValue = budget.concurrencyCap;
  return budget;
}

/**
 * The current utilization reading and its provenance. `windows` is derived on
 * each call: every unscoped window of the held payload, else the list
 * restored from scheduler-state.json, else null.
 */
/**
 * The auto-dispatch hold in force right now for `config` (or DEFAULT_CONFIG's
 * values where config omits them), read over every window of the last real
 * reading. null = automatic ticks may dispatch.
 */
function currentAutoDispatchHold(config) {
  const cfg = config || {};
  return autoDispatchHold.evaluateAutoDispatchHold({
    firePolicy: cfg.firePolicy ?? DEFAULT_CONFIG.firePolicy,
    threshold: cfg.utilizationThreshold ?? DEFAULT_CONFIG.utilizationThreshold,
    reading: utilizationReading(),
    now: Date.now(),
    proRate: cfg.utilizationProRate === true,
    lane: 'queue',
  });
}

/**
 * The pro-rated (lane omitted) hold for `config`: scheduler chat turns,
 * continueJob and tool-confirmation resumes use it so Epic check-ins and a
 * human Continue are not delayed by queue pacing. Same shape as
 * currentAutoDispatchHold.
 */
function currentProRatedHold(config) {
  const cfg = config || {};
  return autoDispatchHold.evaluateAutoDispatchHold({
    firePolicy: cfg.firePolicy ?? DEFAULT_CONFIG.firePolicy,
    threshold: cfg.utilizationThreshold ?? DEFAULT_CONFIG.utilizationThreshold,
    reading: utilizationReading(),
    now: Date.now(),
    proRate: cfg.utilizationProRate === true,
  });
}

/**
 * The saved 'pause above' threshold (config.utilizationThreshold), read from
 * the machine-runtime scheduler state file only — never every project's queue
 * shard — so timers and routes can call it cheaply. DEFAULT_CONFIG's value
 * when unset, non-finite or unreadable.
 */
function usageHoldThreshold() {
  try {
    const t = queueStore.readMachineConfigSync().utilizationThreshold;
    return typeof t === 'number' && Number.isFinite(t) ? t : DEFAULT_CONFIG.utilizationThreshold;
  } catch {
    return DEFAULT_CONFIG.utilizationThreshold;
  }
}

/**
 * The saved utilizationProRate switch (owner 2026-12-13) from the machine
 * config; false when unset or unreadable.
 */
function usageHoldProRate() {
  try {
    return queueStore.readMachineConfigSync().utilizationProRate === true;
  } catch {
    return false;
  }
}

/** Current scheduler config (the scheduler.config agent op). */
async function getSchedulerConfig() {
  return mutate((state) => ({ ...DEFAULT_CONFIG, ...(state.config || {}) }));
}

/**
 * schedule:set-config body (also the scheduler.config_set agent op): merge the
 * validated partial (supervisor merged one level) and re-arm the timer.
 * @param {any} data
 */
async function setSchedulerConfig(data) {
  const config = await mutate((state) => {
    const { supervisor: supPartial, ...rest } = data;
    state.config = { ...state.config, ...rest };
    if (supPartial !== undefined) {
      state.config.supervisor = { ...(state.config.supervisor ?? {}), ...supPartial };
    }
    return state.config;
  });
  await rescheduleTimer();
  return { ok: true, config };
}

/**
 * Saves the usage hold's 'pause above' (config.utilizationThreshold) and/or
 * config.utilizationProRate through mutate() — the same state write the
 * schedule:set-config IPC does — then re-arms the timer like that handler.
 * Used by POST /admin/usage-hold. Returns the saved values and the previous threshold.
 * @param {{ threshold?: number, proRate?: boolean }} patch
 */
async function setUtilizationThreshold(patch) {
  const out = await mutate((state) => {
    const prev = state.config?.utilizationThreshold;
    const next = { ...state.config };
    if (typeof patch.threshold === 'number') next.utilizationThreshold = patch.threshold;
    if (typeof patch.proRate === 'boolean') next.utilizationProRate = patch.proRate;
    state.config = next;
    return {
      from: typeof prev === 'number' && Number.isFinite(prev) ? prev : DEFAULT_CONFIG.utilizationThreshold,
      threshold: next.utilizationThreshold ?? DEFAULT_CONFIG.utilizationThreshold,
      proRate: next.utilizationProRate === true,
    };
  });
  await rescheduleTimer();
  return out;
}

/**
 * The usage hold in force right now for claude -p runs started OUTSIDE the PRD
 * queue: Tasks (POST /admin/tasks), their timers, and outside readers. Applies
 * the same utilization rule as currentAutoDispatchHold over the last real
 * reading at usageHoldThreshold(), but never firePolicy — firePolicy is the PRD
 * queue's own setting. null, or { reason: 'utilization-held', window, percent,
 * threshold, resetsAt, detail }; never 'manual-fire-policy'.
 */
function currentUsageHold() {
  return autoDispatchHold.evaluateAutoDispatchHold({
    firePolicy: null,
    threshold: usageHoldThreshold(),
    reading: utilizationReading(),
    now: Date.now(),
    proRate: usageHoldProRate(),
  });
}

/** One module-level memory of script jobs (Tasks, macro presses) a usage hold refused — read by the owner alert. */
const usageHoldAlertState = require('./scheduler/usageHoldAlert.cjs').createUsageHoldAlert({ now: Date.now });

/**
 * Notes one script job refused by the script-lane hold. Never throws.
 * @param {{ cwd: string, kind: 'task'|'macro', name: string, holdKey: string }} args
 */
function noteScriptJobHeld(args) {
  try { usageHoldAlertState.noteHeld(args); } catch { /* noting never changes a refusal */ }
}

/** The usage-hold alert registry (createUsageHoldAlert instance) for the owner alert. */
function usageHoldAlertRegistry() {
  return usageHoldAlertState;
}

/**
 * The hold for script-started Tasks and macro presses: currentUsageHold's rule
 * on the 'script' lane (pro-rated plus a reserve band). null or a hold with
 * lane 'script'; never 'manual-fire-policy'.
 */
function currentScriptJobHold() {
  return autoDispatchHold.evaluateAutoDispatchHold({
    firePolicy: null,
    threshold: usageHoldThreshold(),
    reading: utilizationReading(),
    now: Date.now(),
    proRate: usageHoldProRate(),
    lane: 'script',
  });
}

/**
 * The PRD-queue hold (paced 'queue' lane) for the saved machine config —
 * what automatic dispatch obeys right now. A config read failure falls back
 * to DEFAULT_CONFIG, as usageHoldThreshold does.
 */
function currentQueueHold() {
  let cfg;
  try {
    cfg = queueStore.readMachineConfigSync();
  } catch {
    cfg = null;
  }
  return currentAutoDispatchHold(cfg);
}

/**
 * The limit in force now for queued PRD jobs and for script-started jobs
 * (Tasks, macro presses), held or not — GET /admin/usage-hold `limits` and the
 * snapshot's laneLimits.
 * @param {unknown} [threshold]
 * @param {boolean} [proRate]
 */
function currentLaneLimits(threshold = usageHoldThreshold(), proRate = usageHoldProRate()) {
  const args = { threshold, proRate, reading: utilizationReading(), now: Date.now() };
  return {
    queue: autoDispatchHold.laneLimitInForce({ ...args, lane: 'queue' }),
    script: autoDispatchHold.laneLimitInForce({ ...args, lane: 'script' }),
  };
}

/**
 * The auto-fix investigation probe is an automatic `claude -p` too, but it is
 * launched from spawnJob's failure path and the periodic auto-fix pass, never
 * through tickBody — so it checks the same hold itself. Returns the hold (and
 * appends one 'investigation_held' audit event per row per hold) or null.
 * A deferral stamps nothing on the row: it stays eligible for the periodic
 * auto-fix pass (selectAutoFixTargets), which launches it once the hold clears.
 */
function investigationHold(slug, config) {
  const hold = currentAutoDispatchHold(config);
  if (!hold) {
    // No hold: the row launches now, so a later hold audits it once again.
    investigationHeldKeys.delete(slug);
    return null;
  }
  if (noteHeldOnce(investigationHeldKeys, slug, hold)) {
    console.log(`[scheduler] investigation held for ${slug}: ${hold.reason} — ${hold.detail ?? ''}`);
    appendAuditEvent('investigation_held', { slug, reason: hold.reason });
  }
  return hold;
}

function utilizationReading() {
  const windows = lastGoodUsagePayload
    ? usageWindows(lastGoodUsagePayload).map((w) => ({ window: w.name, percent: w.utilization, resetsAt: w.resets_at }))
    : restoredUsageWindows;
  return {
    percent: cachedUtilization,
    window: cachedBindingWindowName,
    resetsAt: cachedNextReset,
    known: cachedUtilizationKnown,
    windows,
  };
}

/**
 * Fetches latest usage from billing API and returns its binding window as one
 * paired reading ({ window, resetsAt }). Throws on any error — callers handle it.
 * @returns {Promise<{ window: string | null, resetsAt: string | null }>}
 */
async function refreshBindingReading() {
  const r = await billing.fetchUsage();
  if (r.kind !== 'ok') throw new Error(`usage fetch failed (${r.kind}): ${r.message ?? ''}`);
  const window = bindingWindow(r.data?.usage);
  if (!Number.isFinite(window.utilization)) {
    // Successful fetch with no readable percent = meter/contract problem, not a reading.
    billing.usageCircuit.recordFailure('no_utilization');
    throw new Error('usage fetch ok but payload yielded no finite utilization');
  }
  recordObservedReset(window.resets_at ?? null);
  cachedUtilization = window.utilization;
  cachedBindingWindowName = window.name;
  cachedUtilizationKnown = true;
  lastGoodUsagePayload = r.data?.usage ?? lastGoodUsagePayload;
  return { window: window.name ?? null, resetsAt: cachedNextReset };
}

/** Fetches latest usage from billing API. Throws on any error — callers handle it. */
async function refreshNextReset() {
  return (await refreshBindingReading()).resetsAt;
}

/**
 * Pure: picks the reset to pause against for a rate-limited run (PRD 1118).
 * Prefers the BINDING window read off the run's own log — refreshNextReset()
 * only ever reports the binding window at POLL time, which can be a
 * different clock than what actually 429'd this run (five_hour can read 0%
 * utilization at the very same moment a seven_day window binds). Falls back
 * to the billing-endpoint-derived reset only when the log yields nothing —
 * and rejects EITHER source when it has already passed relative to `nowMs`
 * (usageCircuit.isResetFresh): a stale reset must never arm a resume timer
 * that already elapsed (that's the 30-second-nap bug computeEffectiveResumeAt
 * below also guards against), so a stale value here returns null and lets
 * the caller's 30-minute fallback take over instead. The billing fallback is
 * used only when its binding reading is at/above `threshold` — a 58% weekly
 * reading once paused the queue to the weekly reset 4 days out (2026-10-11);
 * an unknown/non-finite reading returns null so the 30-minute fallback applies.
 */
function resolveRateLimitPauseReset(logPath, billingResetIso, nowMs = Date.now(), { billingUtilization, threshold } = {}) {
  const logReset = resolveBindingRateLimitReset(logPath);
  if (logReset != null) {
    const iso = new Date(logReset * 1000).toISOString();
    if (isResetFresh(iso, nowMs)) return iso;
  }
  if (
    billingResetIso
    && Number.isFinite(billingUtilization)
    && Number.isFinite(threshold)
    && billingUtilization >= threshold
    && isResetFresh(billingResetIso, nowMs)
  ) return billingResetIso;
  return null;
}

/**
 * Flat base unless the utilizationProRate switch is on (owner decision
 * 2026-12-13: separate controls to SET the auto-job limit and to PRORATE it).
 * When on: the 'pause above' a rate_limit pause compares the billing binding window
 * with: the pro-rated (usage lane) threshold (utilizationHold.proRatedThreshold),
 * NOT the paced queue-lane cap automatic dispatch obeys, for THAT window and its reset, so a
 * weekly window in its last days is not read as over a flat cap the hold
 * itself has already raised. Window name and reset come from the SAME
 * reading (the caller's refreshed billing reading) — pairing a cached name
 * with a fresh reset pro-rates against the wrong window length. The cached
 * pair is used only when no reading is passed. Non-numeric base passes
 * through unchanged.
 * @param {unknown} base
 * @param {{ window?: string | null, resetsAt?: string | null } | null | undefined} reading
 * @param {number} nowMs
 * @param {boolean} [proRate]
 */
function bindingWindowPauseThreshold(base, reading, nowMs, proRate = false) {
  if (typeof base !== 'number' || !Number.isFinite(base)) return base;
  if (proRate !== true) return base;
  const pair = reading ?? { window: cachedBindingWindowName, resetsAt: cachedNextReset };
  return autoDispatchHold.proRatedThreshold({ base, window: pair.window ?? null, resetsAt: pair.resetsAt ?? null, now: nowMs });
}

/**
 * Effective 'pause above' for the binding window of the last known reading
 * (renderer snapshot field effectiveUtilizationThreshold); null with no known
 * reading or no numeric base. The flat base unless the utilizationProRate
 * switch is on, then the paced queue-lane value (owner decision 2026-12-13).
 * @param {unknown} base
 * @param {number} [nowMs]
 * @param {boolean} [proRate]
 * @returns {number | null}
 */
function effectiveUtilizationThreshold(base, nowMs = Date.now(), proRate = false) {
  const paced = utilizationPacePercent(base, nowMs);
  if (paced === null) return null;
  return proRate === true ? paced : /** @type {number} */ (base);
}

/**
 * Paced queue-lane value for the binding window of the last known reading,
 * shown as information in both modes (snapshot utilizationPacePercent); null
 * with no known reading or no numeric base.
 * @param {unknown} base
 * @param {number} [nowMs]
 * @returns {number | null}
 */
function utilizationPacePercent(base, nowMs = Date.now()) {
  if (typeof base !== 'number' || !Number.isFinite(base)) return null;
  const reading = utilizationReading();
  if (reading.known !== true || typeof reading.percent !== 'number' || !Number.isFinite(reading.percent)) return null;
  return autoDispatchHold.pacedThreshold({ base, window: reading.window, resetsAt: reading.resetsAt, now: nowMs });
}

/** Logs when a fresh billing reset was discarded because its reading is under threshold. */
function logBillingResetRejected(billingResetIso, billingUtilization, threshold) {
  if (!billingResetIso || !Number.isFinite(threshold)) return;
  if (Number.isFinite(billingUtilization) && billingUtilization >= threshold) return;
  console.log(`[scheduler] rate_limit pause: billing binding window at ${Number.isFinite(billingUtilization) ? `${billingUtilization}%` : 'unknown'} < ${threshold}% — using 30-min fallback, not ${billingResetIso}`);
}

/**
 * Shared by both rate-limit pause sites (spawnJob's rateLimited branch and
 * reapDeadRunningJobs): the billing-endpoint-derived fallback reset used
 * when the run's own log yields no binding window. While the shared
 * usageCircuit is OPEN, skip calling refreshNextReset() — it would just be
 * another request against the endpoint the breaker just decided is down —
 * and fall back to whatever was last cached instead (resolveRateLimitPauseReset
 * itself still rejects that cached value if it has since gone stale).
 */
async function billingResetForPause() {
  return (await billingReadingForPause()).resetsAt;
}

/**
 * billingResetForPause's reading with its binding window name kept beside the
 * reset ({ window, resetsAt }), so both come from one reading — the refreshed
 * one, or the cached pair when the circuit is open or the refresh fails.
 * @returns {Promise<{ window: string | null, resetsAt: string | null }>}
 */
async function billingReadingForPause() {
  const cached = () => ({ window: cachedBindingWindowName ?? null, resetsAt: cachedNextReset });
  if (billing.usageCircuit.state() === 'open') return cached();
  return refreshBindingReading().catch(cached);
}

// ---------- health / poll state ----------

let bootedAt = Date.now();
let lastPollAt = null;
let lastPollOk = false;
let consecutiveFailures = 0;
let backoffMs = 0;
let backoffNextAt = null;
let firstFailureAt = null;
let firstNon429FailureAt = null; // tracks only transient/config failures; 429s don't count toward network-pause threshold
let lastFailureKind = null; // 'transient' | 'meter_rate_limited' | 'auth' | null
let pauseClearedManuallyAt = null;
// In-memory only (no new persisted field): when clearPause last actually lifted a pause — a
// legitimate restart point of the dispatch-idleness clock (dispatchIdleMs).
let lastPauseClearedAt = null;
// PRD: the usage-poller silent-failure-streak WARN is emitted once per streak,
// not once per failure (57 failures must produce ONE opsErrorLog line, not 57).
// Reset alongside consecutiveFailures everywhere that resets to 0.
let failureStreakWarned = false;
// ms timestamp the initial WARN fired this streak — anchors the periodic
// escalation cadence below. Reset to null alongside failureStreakWarned.
let failureStreakWarnedAt = null;
// ms timestamp of the last periodic escalation (audit event + opsErrorLog
// line) this streak. Reset to null alongside failureStreakWarned so a LATER
// streak re-arms both the initial WARN and the escalation cadence.
let lastEscalationAtMs = null;

/** The failure-streak-WARN trio must always reset together — one helper, not 3 copies. */
function resetFailureStreak() {
  failureStreakWarned = false;
  failureStreakWarnedAt = null;
  lastEscalationAtMs = null;
}
/**
 * Emits the one-time opsErrorLog WARN the moment a failure streak crosses
 * the threshold, then — while that streak PERSISTS — re-escalates (audit
 * event + another opsErrorLog line) every FAILURE_STREAK_ESCALATION_MS so a
 * human watching only the audit log still sees a live incident, not just the
 * single opening WARN from hours ago.
 */
function warnFailureStreakIfNeeded() {
  const nowMs = Date.now();
  if (budget.shouldWarnFailureStreak(consecutiveFailures, failureStreakWarned)) {
    failureStreakWarned = true;
    failureStreakWarnedAt = nowMs;
    lastEscalationAtMs = nowMs;
    try {
      appendError({
        cwd: DEFAULT_PROJECT_CWD,
        scope: 'scheduler',
        level: 'warn',
        message: `usage/rate-limit poller has failed ${consecutiveFailures} consecutive times (kind=${lastFailureKind}, backoffMs=${backoffMs}) — see ${schedulerPaths.schedulerStatePath()}`,
        meta: { consecutiveFailures, backoffMs, lastFailureKind },
      });
    } catch { /* durable logging must never break the poll loop */ }
    return;
  }
  if (failureStreakWarned && budget.shouldEscalateFailureStreak(consecutiveFailures, lastEscalationAtMs, nowMs)) {
    lastEscalationAtMs = nowMs;
    const persistedMinutes = budget.persistedStreakMinutes(failureStreakWarnedAt, nowMs);
    try {
      appendAuditEvent('usage_poller_failure_streak_persists', { consecutiveFailures, backoffMs, lastFailureKind, persistedMinutes });
      appendError({
        cwd: DEFAULT_PROJECT_CWD,
        scope: 'scheduler',
        level: 'warn',
        message: `usage/rate-limit poller streak still failing after ${persistedMinutes}m (${consecutiveFailures} consecutive, kind=${lastFailureKind}, backoffMs=${backoffMs}) — see ${schedulerPaths.schedulerStatePath()}`,
        meta: { consecutiveFailures, backoffMs, lastFailureKind, persistedMinutes },
      });
    } catch { /* durable logging must never break the poll loop */ }
  }
}
// PRD 1119: consecutive-rapid-rate-limit hard-pause tracking, keyed per slug.
// See isCooldownSuppressed/nextRapidRateLimitCount below for the pure rules.
const consecutiveRapidRateLimitsBySlug = new Map();

// ---------- timer ----------

let mainWindow = null;
let resumeTimer = null;
let pollLoopTimer = null;
let rescheduleInterval = null;
let heartbeatInterval = null;
let dispatchLoopHandle = null;
// Stall-detector state (computeStallSummary), read/written only inside the
// heartbeat interval below. Keyed per-project cwd (never a single value) —
// a single module-level flag would let one busy project's activity clear or
// suppress another stalled project's alert. stallSince.get(cwd): wall-clock
// ms that project's stalled condition was first observed, absent when clear.
// stallToasted.get(cwd): rate-limits that project's error-log + toast to
// once per stall episode (cleared the moment that project stops being
// stalled) rather than every 60s heartbeat tick.
let stallSince = new Map();
let stallToasted = new Map();
// Latest budget.computeDepHistorySatisfaction map — set by every dispatch tick
// (and by refreshSatisfiedSlugsCache when the heartbeat runs before any tick)
// so the heartbeat's dependency-held stall check never does its own fs read.
let lastSatisfiedSlugsByCwd = null;
// Dependency-hold Needs-you notices (one per (cwd, blocking slug) episode).
// Ids of the notices this process has open; null until seeded from the store
// on first use, so a restart withdraws a notice whose hold cleared while down
// instead of orphaning it. budget.selectDepHoldNotices decides; this applies.
const DEP_HOLD_NEEDS_YOU_APP = 'session-manager';
let depHoldOpen = null; // Map<id, { cwd, blockerSlug, blockerStatus, heldSlugs } | null>
let depHoldApplyInFlight = false;
/**
 * applyDepHoldNotices(classified, deps?) — side-effect half of the dep-hold
 * notice: post/withdraw through needsYouStore (the same store the
 * /admin/needs-you routes use), audit stall_dep_hold_posted /
 * stall_dep_hold_withdrawn, and broadcast needsYou:changed. Never mints an
 * Epic or PRD. `deps` ({ store, audit, onChanged, thresholdMs }) is a test seam.
 */
async function applyDepHoldNotices(classified, deps = {}) {
  const store = deps.store ?? needsYouStore;
  const audit = deps.audit ?? appendAuditEvent;
  const onChanged = deps.onChanged ?? (() => { if (mainWindow) sendIfAlive(mainWindow, 'needsYou:changed', {}); });
  if (depHoldApplyInFlight) return;
  depHoldApplyInFlight = true;
  try {
    if (depHoldOpen === null) {
      const items = await store.listNeedsYou({ app: DEP_HOLD_NEEDS_YOU_APP, status: 'open' });
      depHoldOpen = new Map(items
        .filter((it) => typeof it.id === 'string' && it.id.startsWith(budget.DEP_HOLD_NOTICE_ID_PREFIX))
        .map((it) => [it.id, null]));
    }
    const { post, withdraw } = budget.selectDepHoldNotices(classified, depHoldOpen.keys(), {
      thresholdMs: deps.thresholdMs ?? budget.DEP_HOLD_NOTICE_MS,
    });
    let changed = false;
    for (const p of post) {
      const { title, why } = budget.formatDepHoldNotice(p);
      let result;
      try {
        result = await store.postNeedsYou({ app: DEP_HOLD_NEEDS_YOU_APP, id: p.id, title, why });
      } catch (e) {
        console.error(`[scheduler] dep-hold Needs-you post failed for ${p.blockerSlug} in ${p.cwd}`, e?.message ?? e);
        continue; // not marked open — retried next heartbeat
      }
      depHoldOpen.set(p.id, p);
      audit('stall_dep_hold_posted', {
        id: p.id, cwd: p.cwd, blockerSlug: p.blockerSlug, blockerStatus: p.blockerStatus,
        heldSlugs: p.heldSlugs, created: result.created, changed: result.changed,
      });
      if (result.changed) changed = true;
    }
    for (const id of withdraw) {
      const meta = depHoldOpen.get(id) ?? null;
      let item;
      try {
        item = await store.withdrawNeedsYou({ app: DEP_HOLD_NEEDS_YOU_APP, id });
      } catch (e) {
        console.error(`[scheduler] dep-hold Needs-you withdraw failed for ${id}`, e?.message ?? e);
        continue;
      }
      depHoldOpen.delete(id);
      audit('stall_dep_hold_withdrawn', {
        id, cwd: meta?.cwd ?? null, blockerSlug: meta?.blockerSlug ?? null, wasOpen: item != null,
      });
      if (item) changed = true;
    }
    if (changed) onChanged();
  } finally {
    depHoldApplyInFlight = false;
  }
}
function _resetDepHoldNoticesForTests() {
  depHoldOpen = null;
  depHoldApplyInFlight = false;
}
let satisfiedRefreshInFlight = false;
function refreshSatisfiedSlugsCache(state) {
  if (satisfiedRefreshInFlight) return;
  satisfiedRefreshInFlight = true;
  budget.computeDepHistorySatisfaction(state)
    .then((m) => { if (!lastSatisfiedSlugsByCwd) lastSatisfiedSlugsByCwd = m; })
    .catch((e) => console.error('[scheduler] satisfied-slugs cache refresh failed', e))
    .finally(() => { satisfiedRefreshInFlight = false; });
}
// (The 5-minute feedback sweep that used to piggyback on this heartbeat is
// gone: it scanned each active project's session-manager-operations/feedback/
// and auto-queued a /process-feedback PRD. Both the folder and that skill are
// retired, and nothing auto-creates work any more — a parked job is surfaced
// back into the Epic that authored its PRD instead. See lib/scheduler/rcaReport.cjs.)
// In-memory set of slugs currently spawned in this process. Prevents
// double-spawn when runDueJobs() is called while jobs are in flight.
const runningSet = new Set();
// Auto-fix investigations spawn Opus `claude -p` OUTSIDE runningSet/pickNextBatch,
// so they must be capped independently or a boot with N needs_review jobs fans out
// N concurrent Opus processes — the >3-concurrent class that OOM-killed Electron.
// Over-cap requests are QUEUED (not dropped) and drained as slots free, so a failed
// PRD that never reaches 'needs_review' still eventually gets its fix-plan authored.
const MAX_CONCURRENT_INVESTIGATIONS = 1;
const deferredInvestigations = new Map(); // fixable-job slug -> { failedJob, runDir }
// Mirror of machine `drain.active`, kept in memory so spawn sites need no queue read.
let drainActive = false;

function drainDeferredInvestigation() {
  if (drainActive || runtimeState.investigationCount() >= MAX_CONCURRENT_INVESTIGATIONS) return;
  // Skip the slug the background gate shadow is still deciding (gateShadowSlug,
  // set near reverifyNeedsReview's pick) — leave it queued rather than drain it
  // out from under the gate. Take the first OTHER entry instead, in queue order.
  for (const [slug, ctx] of deferredInvestigations) {
    if (slug === gateShadowSlug) continue;
    deferredInvestigations.delete(slug);
    spawnInvestigation(ctx.failedJob, ctx.runDir).catch((e) => {
      console.error('[scheduler] drained investigation error', slug, e);
    });
    return;
  }
}

/**
 * drainHeldSchedulerTurns(deps?) → Promise<Array<{ tabId, delivered, dropped }>>
 *
 * Deliver the scheduler chat turns the usage hold kept (heldSchedulerTurns.cjs)
 * once no hold is in force — each tab's held messages as one turn. An
 * auto-start follow-up is dropped when its session no longer needs a plan.
 * Every tab the drain touched is audited. Single-flight lives in the store.
 * Never rejects. Deps are injectable for tests.
 */
async function drainHeldSchedulerTurns(deps = {}) {
  const hold = deps.hold ?? (() => currentProRatedHold(lastSeenConfig));
  const send = deps.send ?? enqueueExternalPrompt;
  const needsPlan = deps.needsPlan ?? autoStartedSession.autoStartNeedsPlan;
  const audit = deps.audit ?? appendAuditEvent;
  try {
    if (hold()) return [];
    if (heldSchedulerTurns.summary().count <= 0) return [];
    const isStillNeeded = (entry) => (entry && entry.kind === 'auto-start-follow-up'
      ? needsPlan(entry.cwd, entry.sessionId)
      : true);
    const results = await heldSchedulerTurns.drain({ send, isStillNeeded });
    for (const r of results || []) {
      try {
        audit('scheduler_turns_delivered', { tabId: r.tabId, delivered: r.delivered, dropped: r.dropped });
      } catch { /* audit must not break the drain */ }
    }
    return results || [];
  } catch (e) {
    console.error('[scheduler] drainHeldSchedulerTurns error', e?.message ?? e);
    return [];
  }
}

const REPORT_HANDLER_PENDING_MS = 60 * 60 * 1000;
const REPORT_ACCEPTED = new Set(['sent', 'queued', 'held']);
const REPORT_UNDELIVERABLE = new Set(['completed', 'unknown-target']);
/** The sweep in progress, or null. harvestReportHandler waits for it. */
let orphanReportSweep = null;

/**
 * Wrap a chat sender for automatic reports: a send with no confirmed delivery
 * (no answer, a throw, or a chat open in a terminal) goes to the held-turn store,
 * which waits for the late answer and resends once. It then resolves 'held'.
 * When the store fails, the send's own result is returned.
 */
function keepUnconfirmedReport(sendPrompt) {
  return async (tabId, prompt, extra) => {
    let sent;
    try {
      sent = await sendPrompt(tabId, prompt, extra);
    } catch (e) {
      sent = { disposition: 'unconfirmed', reason: String(e?.message || e) };
    }
    const terminalAttached = sent?.disposition === 'refused' && sent.reason === 'terminal-attached';
    if (sent?.disposition !== 'unconfirmed' && !terminalAttached) return sent;
    // No await before defer: a late answer must find the entry.
    try {
      heldSchedulerTurns.defer({
        tabId,
        prompt,
        kind: extra?.heldKind,
        sessionId: extra?.sessionId,
        cwd: extra?.cwd,
        reason: 'unconfirmed-send',
        attempt: { requestId: sent.requestId },
      });
    } catch (e) {
      console.error('[scheduler] unconfirmed report not kept for a retry', tabId, e?.message ?? e);
      return sent;
    }
    return { disposition: 'held', reason: 'unconfirmed-send' };
  };
}

/** Ms when the row last became pending; NaN when no stamp is readable. */
function pendingSinceMs(row) {
  const history = Array.isArray(row.statusHistory) ? row.statusHistory : [];
  const last = history.filter((h) => h?.to === 'pending').pop();
  return Date.parse(last?.at ?? row.queuedAt ?? '');
}

/** Slugs whose job can still deliver a result: running, or pending under 60 minutes. */
function liveReportHandlerSlugs(rows, now) {
  return rows
    .filter((r) => r.status === 'running'
      || (r.status === 'pending' && now - pendingSinceMs(r) < REPORT_HANDLER_PENDING_MS))
    .map((r) => r.slug);
}

function orphanReportText(entry) {
  const lead = `The fresh session handling this automatic report (job ${entry.handlerSlug}) ended without a result.`;
  const warning = entry.actionsMayBeApplied
    ? ' Some of its actions may already be applied, so check the queue first.'
    : '';
  return `${lead}${warning}\n\n${entry.prompt}`;
}

/** Stop a job that has not started. A refused cancel is logged; the report is sent anyway. */
async function cancelPendingHandler(row, cancelRow) {
  try {
    const res = await cancelRow(row);
    if (res?.ok !== true) console.error('[scheduler] orphan report: cancel refused', row.slug, res?.error);
  } catch (e) {
    console.error('[scheduler] orphan report: cancel failed', row.slug, e?.message ?? e);
  }
}

async function returnOrphanReport(entry, row, deps) {
  const { store } = deps;
  if (row?.status === 'pending') await cancelPendingHandler(row, deps.cancelRow);
  // The job may have settled its report while earlier ones were being sent.
  if (store.findByHandler(entry.handlerSlug)?.state !== entry.state) return;
  const sent = await deps.sendPrompt(entry.epicId, orphanReportText(entry), {
    sessionId: entry.sessionId, cwd: entry.cwd, origin: 'scheduler', heldKind: 'scheduler-notice',
  });
  if (REPORT_ACCEPTED.has(sent?.disposition)) {
    store.markSent(entry.handlerSlug);
  } else if (sent?.disposition === 'refused' && REPORT_UNDELIVERABLE.has(sent.reason)) {
    store.markSent(entry.handlerSlug);
    await deps.appendEvent(
      entry.cwd,
      entry.epicId,
      `Automatic report (${entry.kind}) from job ${entry.handlerSlug} could not reach this chat (${sent.reason}). It will not be sent again.`,
      { prdSlug: entry.handlerSlug },
    );
  }
}

async function sweepOrphanReports(deps) {
  const store = deps.store ?? chatReportStore;
  const now = (deps.now ?? Date.now)();
  const isFinalizing = deps.isFinalizing ?? ((slug) => runningSet.has(slug));
  const readRows = deps.readRows ?? (async () => (await readQueue()).jobs || []);
  const sendDeps = {
    store,
    // 'clear' frees a later handler that waits for this one.
    cancelRow: deps.cancelRow
      ?? ((row) => remote.cancelJob(row.slug, { cwd: row.cwd, dependents: { action: 'clear' } })),
    sendPrompt: keepUnconfirmedReport(deps.sendPrompt ?? enqueueExternalPrompt),
    appendEvent: deps.appendEvent ?? appendResponseEventIfKnown,
  };
  store.prune({ now });
  if (!store.orphans({ now }).length) return; // The usual case: no queue read.
  const rows = await readRows();
  for (const entry of store.orphans({ liveSlugs: liveReportHandlerSlugs(rows, now), now })) {
    const slug = entry.handlerSlug;
    // A row turns terminal a moment before its result is harvested.
    if (isFinalizing(slug)) continue;
    try {
      await returnOrphanReport(entry, rows.find((r) => r.slug === slug), sendDeps);
    } catch (e) {
      console.error('[scheduler] orphan report not returned', slug, e?.message ?? e);
    }
  }
}

/**
 * recoverOrphanReports(deps?) → Promise<void>
 *
 * Send back to its chat every automatic report whose report-handler job is gone
 * (parked, cancelled, archived, lost in a crash, never started) or stopped
 * half-way. A send that is not accepted leaves the report open for a later tick.
 * Single-flight. Never rejects. Deps are injectable for tests.
 */
function recoverOrphanReports(deps = {}) {
  orphanReportSweep ??= sweepOrphanReports(deps)
    .catch((e) => { console.error('[scheduler] recoverOrphanReports error', e?.message ?? e); })
    .finally(() => { orphanReportSweep = null; });
  return orphanReportSweep;
}

let cancelToken = { cancelled: false };
// Last memory-gate observation; included in snapshot for renderer visibility.
let lastMemGate = null;
// CPU-load launch gate (PRD 1085, lib/scheduler/loadGate.cjs) — innermost launch
// predicate after pool → project cap → memory. Withholds launches only.
let loadGate = createLoadGate();
function _setLoadGateForTests(gate) { loadGate = gate; }
// tickBody's dispatch goes through this indirection so a test can record launches
// without forking a real child job (whose completion tick races the next test).
let dispatchSpawnJob = (...args) => spawnJob(...args);
function _setSpawnJobForTests(fn) { dispatchSpawnJob = fn || ((...args) => spawnJob(...args)); }
// The periodic auto-fix pass launches investigations through this indirection
// so a test can record them without forking a real probe child.
let dispatchSpawnInvestigation = (...args) => spawnInvestigation(...args);
function _setSpawnInvestigationForTests(fn) { dispatchSpawnInvestigation = fn || ((...args) => spawnInvestigation(...args)); }

// Last tickQueue outcome, kept for the UI. tickQueue already computes a precise
// reason for every way a batch can come back empty (dependency holds, slot
// exhaustion, the memory gate, pause, manual policy) and used to throw all of
// it into console.log — so the Home slot count read "5" while the queue was
// actually pinned at 1 with nothing on screen explaining why. This is that
// explanation, recorded once per tick and broadcast with the rest of the state.
let lastTick = null;
// Last tick that did NOT fire for a real hold (not already-running/drained); a fired
// tick stores no reason, so the starve alert reads this to still name the limiter.
let lastHoldTick = null;
// Strips the leading '[scheduler] <word> [..]: ' prefix from a tick detail.
// keepWord=true strips only the '[scheduler] ' tag and keeps '<word>: ' (the
// heartbeat wants the hold kind, e.g. 'quiet-machine: lease held ...').
function stripTickDetailPrefix(detail, { keepWord = false } = {}) {
  const re = keepWord ? /^\[scheduler\]\s*/ : /^\[scheduler\]\s*[\w-]+\s*(?:\[[^\]]*\])?:\s*/;
  return String(detail ?? '').replace(re, '');
}
function recordTick(outcome, extra = {}) {
  lastTick = { ...outcome, ...extra, at: new Date().toISOString() };
  if (!outcome.fired && outcome.reason !== 'already-running' && outcome.reason !== 'drained') lastHoldTick = lastTick;
  return outcome;
}

/**
 * Pure: applies clearPause()'s effect on the tick cancel-token.
 *
 * ROOT CAUSE (2026-07-14 stall, PRD 543/544): setPaused() cancels the
 * in-flight tick batch by setting cancelToken.cancelled = true (e.g. when a
 * job's run is rate-limited). That flag was previously only ever reset back
 * to false inside runDueJobs() (used by the force-tick/run-now IPC handlers
 * and the resume-timer callback). clearPause() itself — the function the
 * poll-loop's auth/network auto-recovery and the manual "Resume" button
 * actually call — never reset it. So once ANY pause fired and was later
 * cleared through one of THOSE paths instead of runDueJobs(), cancelToken
 * .cancelled stayed permanently true, and tickQueue()'s very first guard
 * (`if (cancelToken.cancelled) return {fired:false, reason:'cancelled'}`)
 * silently short-circuited every future tick — from spawnJob's own
 * post-completion tick, from the when-available poll, and from the
 * dead-process reaper — forever, even though queue.json's `paused` field
 * was correctly null and every other gate (enabled, concurrency, memory)
 * said go. This explains the full incident: lastRunAt froze at the last
 * tick that got past the guard, new PRDs kept appearing as `pending`
 * because reconcile() also runs independently from the `schedule:state` IPC
 * read (unrelated to tickQueue), and only a manual force-tick (which goes
 * through runDueJobs()) could ever unwedge it.
 *
 * Exported so this regression is unit-testable without touching the real
 * scheduler's fs-backed queue.json.
 */
function applyPauseCleared(wasPaused, token) {
  if (wasPaused) token.cancelled = false;
  return token;
}

// formatLoadGateDetail (the load-deferred tick's lastTick.detail) lives in
// lib/scheduler/loadGate.cjs beside the fields it reads.

function loadGateAuditFields(load) {
  return {
    loadavg1: load.loadavg1, cores: load.cores, ratio: load.ratio, threshold: load.threshold,
    // cpuBusy is the decision value: net of the app's own process tree (PRD 3495) and nice-19 processes (PRD 4021).
    cpuBusy: load.cpuBusy, cpuBusyRaw: load.cpuBusyRaw, cpuBusyNet: load.cpuBusyNet, cpuOwnBusy: load.cpuOwnBusy,
    cpuIdleNice: load.cpuIdleNice,
    cpuIowait: load.cpuIowait, cpuWindowMs: load.cpuWindowMs, heldMs: load.heldMs,
  };
}

function loadGateStallEvent(load, batch, lead) {
  const byProject = {};
  for (const j of batch) byProject[j.cwd] = { held: (byProject[j.cwd]?.held || 0) + 1 };
  return { message: `${lead} ${formatLoadGateDetail(load)}`, total: batch.length, byProject };
}

function attachWindow(w) { mainWindow = w; }

/**
 * Build the snapshot payload consumed by both the `schedule:state` IPC
 * handler and the `schedule:state` broadcast event.
 */
function buildScheduleStatePayload(state) {
  const payload = {
    config: state.config,
    // Cancelled rows ship as shallow copies marked `cancelled: true` (the one
    // rule in lib/scheduler/cancelledRow.cjs) so the renderer never re-derives
    // it. Copies only — the live rows (and so queue.json) never carry the key.
    jobs: Array.isArray(state.jobs)
      ? state.jobs.map((j) => (isCancelledRow(j) ? { ...j, cancelled: true } : j))
      : state.jobs,
    lastRunAt: state.lastRunAt,
    // Distinct from lastRunAt (only stamped when a batch actually launches):
    // stamped every time tickQueue reaches the picker at all. See
    // classifyQueueHealth/classifyQueueStarvation's header comments for why
    // the two must never merge.
    lastDispatchAttemptAt: state.lastDispatchAttemptAt ?? null,
    nextReset: cachedNextReset,
    paused: state.paused,
    drain: state.drain ?? null,
    // Launch circuit breaker (issue #11): which personas cannot launch right
    // now and why, plus any degraded-mode env in force. Empty objects when healthy.
    launchBlocks: state.launchBlocks ?? {},
    launchMitigations: state.launchMitigations ?? {},
    utilization: cachedUtilization,
    utilizationWindow: cachedBindingWindowName,
    utilizationHold,
    // Cap in force for the binding window: flat base, or paced when utilizationProRate is on.
    effectiveUtilizationThreshold: effectiveUtilizationThreshold(state.config?.utilizationThreshold, Date.now(), state.config?.utilizationProRate === true),
    // Paced queue-lane value, always shown as information (utilizationHold.pacedThreshold).
    utilizationPacePercent: utilizationPacePercent(state.config?.utilizationThreshold),
    laneLimits: currentLaneLimits(state.config?.utilizationThreshold ?? DEFAULT_CONFIG.utilizationThreshold, state.config?.utilizationProRate === true),
    pollHealth: {
      lastPollAt,
      lastPollOk,
      consecutiveFailures,
      lastFailureKind,
    },
    memGate: lastMemGate,
    // Why nothing is launching when the box is CPU-saturated (PRD 1085).
    loadGate: loadGate.snapshot(),
    lastTick,
    // The machine-wide slot pool IS the concurrency limit — there is no
    // separate scheduler cap any more. `source` distinguishes the
    // SM_SESSION_SLOTS env override from the persisted Home-tab value so the
    // UI can disable its own control when the env has taken over.
    effectiveConcurrency: (() => {
      const snap = sessionSlots.snapshot();
      // jobCapacity() excludes the held interactive-Task slot, so a held
      // slot never reads as free capacity the queue failed to use.
      return {
        cap: snap.total,
        free: jobFreeSlots(snap),
        source: snap.envOverride ? 'env' : 'pool',
      };
    })(),
  };
  return payload;
}

/**
 * Slots a scheduler job could still take: the pool's free slots, bounded by
 * jobCapacity() (cap minus the held interactive-Task slot) less the
 * non-interactive holders already counted against it.
 * @param {{ total: number, inUse: number, holders: Array<{ lane?: string }> }} snap
 */
function jobFreeSlots(snap) {
  const nonInteractive = snap.holders.filter((h) => h.lane !== 'task-interactive').length;
  return Math.max(0, Math.min(snap.total - snap.inUse, sessionSlots.jobCapacity() - nonInteractive));
}

// Trailing-edge debounce for the `schedule:state` IPC push: a burst of
// broadcast() calls (boot reverify healing several rows, poll-loop refreshes,
// queue-linter fixups) arms one BROADCAST_COALESCE_MS timer and sends a
// single payload built fresh at fire time, instead of one full-payload push
// per mutation. Callers where latency matters (pause/resume, job
// start/finish/reap/reset) pass `{ flush: true }` to bypass the window and
// send immediately.
// getPayload is the coalescer's ONLY entry point back into queue state, so
// routing the reconcile+write pair through it (rather than broadcast() doing
// its own bare readQueue/reconcile/writeQueue) is what makes a burst of
// broadcast() calls cost exactly one reconcile + one write per coalesce
// window. It goes through mutate() (not a bare read/write pair) so it
// serializes against every other concurrent mutation and inherits mutate's
// pre-fn `state.unreadable` bail — never write a state derived from a failed
// read. `module.exports.reconcile` (not the bare local binding) is the seam
// tests spy on, matching this file's existing testable-seam convention (see
// module.exports.stashList/evaluateSharedTreeGuard/committedInWindow above).
const broadcastCoalescer = createBroadcastCoalescer({
  delayMs: BROADCAST_COALESCE_MS,
  send: (payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    sendIfAlive(mainWindow, 'schedule:state', payload);
  },
  getPayload: () => mutate(async (state) => {
    await module.exports.reconcile(state);
    return buildScheduleStatePayload(state);
  }),
});

// Reconcile is unconditional — even with no window attached (a
// scheduler-passive or headless instance), discovery must still run so
// on-disk PRDs get onboarded. Only the actual IPC push is window-gated,
// inside the coalescer's own `send`.
async function broadcast(opts = {}) {
  if (opts.flush) {
    await broadcastCoalescer.flush();
  } else {
    broadcastCoalescer.schedule();
  }
}

// PRD 1446: refreshNextReset() awaits billing.fetchUsage(), which can hang
// or back off for minutes while the usage meter is rate-limited. Left
// unbounded, that stalled THIS function's own mutate(reconcile) call for as
// long as the fetch took — the 10-minute rescheduleTimer was meant to be a
// second, independent path into reconcile() alongside the 60s pollLoop, but
// a hung fetch silently took it out too, leaving newly-created PRDs
// unadopted (PRDs 1420-1441, 2026-09-25). Racing against this timeout lets
// the reconcile still run on the cached reset value; the abandoned
// refreshNextReset() call is left to resolve on its own and update the
// cache for next time.
const RESCHEDULE_TIMER_BILLING_RACE_MS = 10_000;

async function rescheduleTimer() {
  // Wrap in try/catch — on failure the cached value is kept.
  try {
    await Promise.race([
      refreshNextReset(),
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(cachedNextReset), RESCHEDULE_TIMER_BILLING_RACE_MS);
        if (typeof t.unref === 'function') t.unref();
      }),
    ]);
  } catch {
    // cachedNextReset stays as-is; reconcile below does not need the value.
  }
  await mutate(async (state) => {
    await reconcile(state);
  });
  await broadcast();
}

// ---------- pause / resume ----------

const MANUAL_PAUSE_COOLDOWN_MS = 300_000;
// PRD 1119: after this many consecutive rate-limited dispatches of the SAME
// slug that EACH also finished in under RAPID_RATE_LIMIT_WINDOW_MS, the rate
// limit is not a stale/flaky auto-detection any more — it's real and
// persistent for this job. Engage a hard pause the manual-clear cooldown
// cannot suppress at all. This exists because the freshness check alone
// (isCooldownSuppressed) is not sufficient: if the computed resumeAt is
// itself wrong or stale (e.g. a failed usage-API fetch), the resume timer
// can keep re-clearing the pause every ~30s, and every SUBSEQUENT dispatch
// is genuinely "fresh" (it started after that re-clear) — so freshness alone
// would let the spin continue indefinitely within the same 5-minute cooldown
// window. The rapid-repeat count is an independent circuit breaker of last
// resort for exactly that case.
const CONSECUTIVE_RAPID_RATE_LIMIT_THRESHOLD = 3;
const RAPID_RATE_LIMIT_WINDOW_MS = 30_000;

/**
 * Pure: should setPaused()'s manual-override cooldown suppress WRITING this
 * pause? `force` (the rapid-repeat hard pause) always answers no — that path
 * exists precisely to bypass the cooldown. Otherwise, suppress only while
 * inside the cooldown window AND the triggering observation is stale, i.e.
 * it was NOT produced by a run that started after the human's manual clear.
 * A run that started after the clear is fresh evidence the human's fix (if
 * any) did not hold, and must be allowed to re-engage the pause regardless
 * of the cooldown — the cooldown's job is to ignore STALE auto-detections,
 * never to ignore new evidence.
 */
function isCooldownSuppressed({ pauseClearedManuallyAt: clearedAt, now, observedAt, force }) {
  if (force) return false;
  if (!clearedAt) return false;
  if (now - clearedAt >= MANUAL_PAUSE_COOLDOWN_MS) return false;
  const isFresh = typeof observedAt === 'number' && observedAt > clearedAt;
  return !isFresh;
}

/**
 * Pure: the next consecutive-rapid-rate-limit count for a slug, given its
 * previous count and this run's outcome. Increments only on a rate-limited
 * run that ALSO ran under RAPID_RATE_LIMIT_WINDOW_MS (a genuine "dispatch,
 * 429, die" cycle — not a job that ran for a while before hitting the
 * limit). Resets to 0 on any non-rate-limited outcome. A rate-limited-but-
 * slow run leaves the count unchanged: still a rate limit, just not the
 * rapid-spin shape this cap exists to catch.
 */
function nextRapidRateLimitCount(prevCount, { rateLimited, durationMs }) {
  if (!rateLimited) return 0;
  if (durationMs < RAPID_RATE_LIMIT_WINDOW_MS) return (prevCount || 0) + 1;
  return prevCount || 0;
}

/**
 * Pure: decides the resumeAt actually armed for a pause. 'network' and
 * 'rate_limit' (PRD 1118) both get a bounded 30-minute fallback when no
 * explicit resumeAt is supplied, OR when the supplied resumeAtIso has
 * already passed (usageCircuit.isResetFresh) — a stale reset used to produce
 * `Math.max(30_000, <negative>)` downstream in computeResumeDelay, a
 * 30-SECOND nap instead of a real pause, spinning the queue right back into
 * the same still-active rate limit. The live failure mode is the billing
 * usage endpoint itself 429ing while the log yields no fresh binding window
 * either, which used to leave an indefinite pause with no resume timer at
 * all (a queue that never comes back on its own) — this covers both.
 */
const AGENT_PAUSE_TTL_MS = 30 * 60_000;

function computeEffectiveResumeAt(reason, resumeAtIso, nowMs = Date.now()) {
  if (resumeAtIso && isResetFresh(resumeAtIso, nowMs)) return resumeAtIso;
  if (reason === 'agent') return new Date(nowMs + AGENT_PAUSE_TTL_MS).toISOString();
  if (reason === 'network' || reason === 'rate_limit') {
    return new Date(nowMs + 30 * 60_000).toISOString();
  }
  return null;
}

/**
 * Pure: the setTimeout delay for a resume timer, plus whether it overflows
 * setTimeout's signed-32-bit max (~24.8 days) and must not be armed.
 * Resume fires 30s after the reset to give the auth/billing endpoint time
 * to flip.
 */
function computeResumeDelay(effectiveResumeAtIso, nowMs = Date.now()) {
  const delayMs = Math.max(30_000, new Date(effectiveResumeAtIso).getTime() - nowMs + 30_000);
  return { delayMs, tooFar: delayMs > 0x7fffffff };
}

async function setPaused(reason, resumeAtIso, opts = {}) {
  const { observedAt = null, force = false, by = null } = opts;
  const isManual = reason === 'manual';
  const isAgent = reason === 'agent';
  // Honor manual-override cooldown: if the user cleared a pause within the
  // last 5 minutes, suppress auto-pause re-engagement UNLESS this pause is
  // backed by a fresh observation (a run that started after the clear) or is
  // forced (the rapid-repeat hard pause, which the cooldown cannot suppress).
  // A user-initiated 'manual' pause is never an auto-detection, so the cooldown
  // (which exists to ignore STALE auto-detections) does not apply to it.
  if (!isManual && !isAgent && isCooldownSuppressed({ pauseClearedManuallyAt, now: Date.now(), observedAt, force })) {
    console.log(`[scheduler] setPaused(${reason}) suppressed by manual override cooldown`);
    return;
  }
  if (force) {
    console.log(`[scheduler] setPaused(${reason}) forced past manual override cooldown — rapid-repeat rate-limit cap engaged`);
  } else if (pauseClearedManuallyAt && Date.now() - pauseClearedManuallyAt < MANUAL_PAUSE_COOLDOWN_MS) {
    console.log(`[scheduler] setPaused(${reason}) engaging despite manual override cooldown — triggering run started after the manual clear`);
  }

  // 'manual' never arms a resume timer: only schedule:resume / run-now clears it.
  const effectiveResumeAt = isManual ? null : computeEffectiveResumeAt(reason, resumeAtIso);

  let committed = null;
  const kept = await mutate((s) => {
    // A user pause outranks every auto-pause (rate_limit/auth/network): the
    // auto path must not overwrite it, or its resume timer would auto-clear it.
    if (!isManual && s.paused && s.paused.reason === 'manual') return true;
    if (s.paused && s.paused.reason === reason) {
      if (effectiveResumeAt) s.paused.resumeAt = effectiveResumeAt;
    } else {
      s.paused = { reason, since: new Date().toISOString(), resumeAt: effectiveResumeAt || null };
    }
    if (by && isAgent) s.paused.by = by;
    committed = { reason: s.paused.reason, resumeAt: s.paused.resumeAt ?? null, by: s.paused.by ?? null };
    return false;
  });
  if (kept) {
    console.log(`[scheduler] setPaused(${reason}) ignored: a manual pause is in force`);
    return;
  }
  if (committed) appendAuditEvent('scheduler_pause', committed);
  await broadcast({ flush: true });
  cancelToken.cancelled = true;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
  if (!effectiveResumeAt) return;

  const { delayMs: delay, tooFar } = computeResumeDelay(effectiveResumeAt);
  if (tooFar) {
    console.warn(`[scheduler] paused (${reason}); resumeAt too far for setTimeout (${delay}ms)`);
    return;
  }
  resumeTimer = setTimeout(async () => {
    await clearPause('resume-timer');
    runDueJobs().catch(() => {});
  }, delay);
  console.log(`[scheduler] paused (${reason}); auto-resume in ${Math.round(delay / 1000)}s`);
}

async function clearPause(source) {
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
  const humanOverride = source === 'manual' || source === 'run-now';
  let clearedReason = null;
  const wasPaused = await mutate((s) => {
    // A human Resume / Run now also re-closes every launch circuit breaker:
    // the operator is asserting the environment is fixed (CLI updated,
    // re-logged-in). The next dispatch of each persona is its probe; if the
    // environment is still broken the breaker simply re-arms.
    if (humanOverride && s.launchBlocks && Object.keys(s.launchBlocks).length) {
      console.log(`[scheduler] clearPause (${source}): clearing launch blocks [${Object.keys(s.launchBlocks).join(', ')}]`);
      for (const j of s.jobs) if (j.status === 'pending' && j.heldReason && /^launch blocked/.test(j.heldReason)) delete j.heldReason;
      s.launchBlocks = {};
    }
    if (!s.paused) return false;
    console.log(`[scheduler] clearPause (${source || 'manual'})`);
    clearedReason = s.paused.reason ?? null;
    s.paused = null;
    return true;
  });
  if (wasPaused) appendAuditEvent('scheduler_resume', { source: source || 'manual', clearedReason });
  // Un-cancel the tick guard on every recovery path, not just runDueJobs().
  applyPauseCleared(wasPaused, cancelToken);
  if (wasPaused) lastPauseClearedAt = Date.now();
  // Track manual clears for the auto-pause cooldown.
  if (source === 'manual' || source === 'run-now') {
    pauseClearedManuallyAt = Date.now();
    // The user has just affirmed the queue should run — clear the failure
    // counters so the renderer doesn't keep nagging about stale poll fails.
    // The next poll will set them again if the condition still applies.
    consecutiveFailures = 0;
    backoffMs = 0;
    backoffNextAt = null;
    firstFailureAt = null;
    firstNon429FailureAt = null;
    lastFailureKind = null;
    resetFailureStreak();
    persistSchedulerState();
  }
  if (wasPaused) await broadcast({ flush: true });
}

/** True when the row's mission.json is on disk. A row whose ids cannot name a record has none. */
function missionRecordExists(job) {
  try {
    return fs.existsSync(path.join(missionDir(job.cwd || DEFAULT_PROJECT_CWD, job.epicId, job.slug), 'mission.json'));
  } catch { return false; }
}

/**
 * Whether a reset must drop the row's missionProgress: only when its mission
 * record is gone. While the record exists the next run continues its rounds.
 * Pure: `recordExists(job)` does the disk check.
 */
function shouldDropMissionProgress(job, recordExists) {
  return job.missionProgress !== undefined && !recordExists(job);
}

// Resets asked for by a person. Every other source re-dispatches the same mission.
const PERSON_RESET_SOURCES = new Set(['remote:resetJob', 'ipc:schedule:reset-job']);

/**
 * Sets a mission's record aside so its next dispatch starts at round 1. Folder and
 * pins get the same new name, `<slug>-reset-<ms>`: record retention finds the pins
 * of a mission by its folder's name. Synchronous: resetJobFields calls it inside a
 * queue mutation, so no dispatch can read the old record in between.
 */
function archiveMissionRecord(job) {
  if (!missionRecordExists(job)) return;
  const { slug, epicId } = job;
  const cwd = job.cwd || DEFAULT_PROJECT_CWD;
  const archived = `${slug}-reset-${Date.now()}`;
  fs.renameSync(missionDir(cwd, epicId, slug), missionDir(cwd, epicId, archived));
  if (missionsInFlight.has(slug)) missionsReset.add(slug);
  try {
    const git = (args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, input, stdio: ['pipe', 'pipe', 'pipe'] });
    const pins = git(['for-each-ref', '--format=%(refname) %(objectname)', `refs/sm-mission/${slug}/`]).split('\n').filter(Boolean).map((l) => l.split(' '));
    if (!pins.length) return;
    git(['update-ref', '--stdin'], pins.map(([ref, sha]) =>
      `create refs/sm-mission/${archived}/${ref.slice(`refs/sm-mission/${slug}/`.length)} ${sha}\ndelete ${ref} ${sha}\n`).join(''));
  } catch (e) {
    console.warn(`[scheduler] ${slug}: pins of the archived mission not renamed: ${e?.message ?? e}`);
  }
}

/**
 * Mutate a job in place to "pending" with cleared run metadata.
 *
 * Refuses (no-ops, returns false) on a job already in one of two terminal
 * statuses, unless opts.force is true:
 *   - 'completed': the work already shipped. Resetting it re-fires the PRD
 *     and re-executes already-shipped work (the false-failure class PRD
 *     812-workbench-review-nits-cleanup demonstrated: a completed job was
 *     reset to pending and re-ran a correct no-op that then got flagged
 *     needs_review).
 *   - 'skipped': the scheduler or a human already chose not to run this job.
 *     force:true is the deliberate override for that choice.
 * resetRefusalMessage() (right below) names the one of these two that
 * applies, for the two external callers that report a refusal to a caller.
 * All internal call sites operate on jobs that are still 'running'/'failed'
 * at the point they call this, so the guard is a no-op for them; only an
 * external reset request (IPC/admin API) can target an already-'completed'
 * or already-'skipped' job, and that path is exactly what this guards.
 */
function resetJobFields(job, errorMsg, opts = {}) {
  if ((job.status === 'completed' || job.status === 'skipped') && opts.force !== true) return false;
  // Durable cancel (2026-10-19 git-viewer incident): a human-cancelled row is
  // revived only by an explicit human reset, never by an automated pass.
  if (isCancelledRow(job) && opts.source !== 'remote:resetJob' && opts.source !== 'ipc:schedule:reset-job') return false;
  // Reset means "re-check the precondition now": the hold is dropped even
  // when the row is already pending (pending→pending is not a transition).
  delete job.preflightHold;
  if (job.status === 'pending' && typeof job.heldReason === 'string' && job.heldReason.startsWith('waiting on precondition:')) delete job.heldReason;
  if (job.interrupted && typeof job.heldReason === 'string' && job.heldReason.startsWith('interrupted by a human')) delete job.heldReason;
  if (!transitionJob(job, 'pending', { reason: errorMsg ?? 'reset to pending', source: opts.source ?? 'resetJobFields' })) return false;
  delete job.cancelledAt;
  delete job.cancelledRunId;
  // A reset restarts from scratch: an interrupted session is not resumed.
  delete job.interrupted;
  job.runId = null;
  job.startedAt = null;
  job.finishedAt = null;
  job.exitCode = null;
  job.error = errorMsg ?? null;
  delete job.runtime;
  delete job.verifierVerdict;
  // A reset starts the consecutive-downgrade count over (the refire path in
  // spawnJob re-sets it right after this call).
  delete job.verifyRefireCount;
  delete job.humanQuestion;
  delete job.uncommittedPaths;
  delete job.resumeRecoveryAttempted;
  // Same one-attempt-per-episode category as resumeRecoveryAttempted above —
  // a re-fired row must be able to earn a fresh mechanical-recovery attempt
  // if it parks needs_review again (PRD 1130).
  delete job.mechanicalRecoveryAttempted;
  // Quarantine (PRD 1128) is scoped to THIS run's episode exactly like
  // resumeRecoveryAttempted above — a re-fired row must be able to earn a
  // fresh quarantine attempt if it parks needs_review again.
  delete job.leftoverQuarantineAttempted;
  delete job.quarantinedTo;
  delete job.quarantinedCommit;
  delete job.quarantinedPaths;
  // Same "this run's outcome, not durable across a reset" category as the
  // fields above — a stale 'archive' recoveryAction from a prior life of this
  // slug must never survive a reset and silently exclude a genuinely-new
  // needs_review episode from selectAutoFixTargets (applyRcaClassification
  // only overwrites these on a successful RCA write, so without this they
  // can otherwise linger forever when RCA is disabled or errors).
  delete job.rcaFailureClass;
  delete job.rcaRecoveryAction;
  // Same "this run's outcome, not durable across a reset" category — a
  // human-driven reset must genuinely start the auto-fix budget over,
  // including the one-time dead-fix-plan-child reopen (PRD 1129).
  delete job.autoFixReopened;
  // Same category — an overrun badge is this run's outcome (see
  // findOverrunningJobs's header), never durable across a reset.
  delete job.overrun;
  // Like exitCode: this run's outcome, not durable across a reset — a stale
  // leak badge from a prior attempt must not linger once the job re-fires.
  delete job.leakedDescendants;
  // Same category — which phase a budget kill landed in is this run's outcome.
  delete job.budgetKillPhase;
  // A pending row is about to re-run fresh — a stale leftover badge or a
  // stale pre-run baseline from the attempt that just ended must not linger
  // and be mistaken for THIS (not-yet-run) attempt's own output. spawnJob
  // persists a brand-new guardBaseline at the next dispatch.
  delete job.guardBaseline;
  delete job.guardHeadBefore;
  delete job.leftoverPaths;
  delete job.leftoverCount;
  delete job.leftoverPathsTruncated;
  delete job.preRunDirtyPaths;
  // A manual/force reset (e.g. a human clearing a 3-strikes needs_review
  // park) must not leave the row permanently excluded from the auto-fix
  // chain (selectAutoFixTargets checks job.blockedByForeignWip) — this run's
  // BLOCKED_BY_FOREIGN_WIP history is done, the human is taking over.
  delete job.blockedByForeignWip;
  delete job.foreignWipBlockedPaths;
  delete job.foreignWipBlockCount;
  // A reset starts a new episode: whatever this row's last needs_review park
  // was about is over, so a later park must start its own hold clock from
  // scratch rather than inheriting a stale firstParkedAt from days earlier
  // (reviewNotice.cjs's own doc explains why that matters). The rung-6
  // ladder requeue (applyNeedsReviewAutoResolve) does NOT call
  // resetJobFields — it transitions the row directly — so that requeue
  // correctly keeps the same clock, because it is still the same episode.
  delete job.reviewNotice;
  // This run's completion evidence, not durable across a reset — an old
  // run's looksDone must never complete the NEXT run
  // (applyNeedsReviewAutoResolve completes on looksDone alone), and a stale
  // evidenceScannedAt must not block the next park's own scan.
  // computeLooksDone only counts commits since job.startedAt, so the next
  // park re-scans fresh once this run's own startedAt is set.
  delete job.looksDone;
  delete job.evidenceScannedAt;
  if (job.mission && PERSON_RESET_SOURCES.has(opts.source)) archiveMissionRecord(job);
  if (shouldDropMissionProgress(job, missionRecordExists)) delete job.missionProgress;
  // Deliberately NOT deleting job.landedCommit: it must outlive a reset so a
  // re-fired run of this same slug can pass it to verifyRun as
  // priorLandedCommit (pass_no_commit_prior_run_verified exemption).
  return true;
}

/**
 * Sends an unfinished mission row back to the queue: the next dispatch runs its
 * loop in a worktree. Leaves orphanRetries alone, since no run of the mission failed.
 * @returns {boolean} false when the row may not be reset (cancelled, ended).
 */
function requeueMissionRow(job, reason, source) {
  if (!resetJobFields(job, reason, { source })) return false;
  for (const k of ['adoptedAtBoot', 'supervisedAt', 'adoptedKill', 'dispatchPhase', 'dispatchPhaseAt']) delete job[k];
  return true;
}

/** requeueMissionRow on the live queue row, then a tick. `after(row)` stamps it in the same write. */
async function requeueMission(job, reason, source, after = null) {
  let done = false;
  await mutate((s) => {
    const row = s.jobs.find((x) => x.slug === job.slug && x.cwd === job.cwd);
    if (!row || row.status !== job.status || !isUnfinishedMission(row)) return;
    done = requeueMissionRow(row, reason, source);
    if (done && after) after(row);
  });
  if (!done) return false;
  await broadcast({ flush: true });
  tickQueue().catch(() => {});
  return true;
}

/**
 * Plain-word refusal message for a reset that resetJobFields' terminal-
 * status guard blocked. One branch per status that guard can refuse, plus a
 * generic fallback for any other status a caller might pass in (defensive —
 * resetJobFields today only refuses 'completed' and 'skipped').
 *
 * `canForce` tells the message whether force:true is actually available to
 * the caller: true for the admin/MCP resetJob (force threads through), false
 * for the renderer IPC schedule:reset-job (no force option there — see that
 * handler's own comment for why).
 */
function resetRefusalMessage(status, { canForce } = {}) {
  if (status === 'completed') {
    return `job already completed — resetting it would re-execute shipped work; archive the PRD instead${canForce ? ', or pass force:true' : ''}`;
  }
  if (status === 'skipped') {
    return canForce
      ? 'job was skipped — pass force:true to run it again'
      : 'job was skipped — only scheduler_reset_job with force:true can run it again';
  }
  return `job status is "${status}" — it cannot be reset now`;
}

/**
 * partitionBootOrphans(jobs, liveness) → { immediate: string[], adopted: string[] }
 *
 * Pure decision split for boot reconciliation of 'running' rows. A row PROVEN
 * ALIVE is `adopted`: left `running`, never signalled — the steady-state
 * reaper (reapDeadRunningJobs) finishes it on exit, exactly as it does for any
 * pidless-recovered row. Only rows proven dead or exited are `immediate` and go
 * through applyOrphanOutcome. `liveness` is the same injected set
 * selectReapableJobs takes (plus readRecord/runsDir/identityOf):
 * { pidAlive, getLogPid, getLogMtimeMs, logFreshWindowMs, findLiveProcess,
 *   readRecord(runDir, slug) }.
 *
 * classifyAdoption runs FIRST when the row has a supervisor record: 'adopt' and
 * 'over-budget' are alive (budget re-arm across restart is a separate PRD, so
 * an over-budget row is spared, not killed); 'exited' / 'dead' / 'foreign-pid'
 * are not. A row with no record falls to the reaper's own ladder: recorded
 * pid alive, then fresh log, log-pid alive, /proc cwd scan.
 * Complexity: O(jobs) plus one /proc probe per running row.
 */
function partitionBootOrphans(jobs, {
  pidAlive = claudePidAlive, getLogPid, getLogMtimeMs, logFreshWindowMs, findLiveProcess,
  readRecord = supervisorRecord.readSupervisorRecord, runsDir = null, identityOf = procIdentityOf,
  now = Date.now(),
} = {}) {
  const immediate = [];
  const adopted = [];
  const claimedPids = new Set();
  for (const r of jobs) {
    if (r.status === 'running' && r.runtime?.pid) claimedPids.add(r.runtime.pid);
  }
  for (const j of jobs) {
    if (j.status !== 'running') continue;
    if (isBootRowAlive(j, {
      pidAlive, getLogPid, getLogMtimeMs, logFreshWindowMs, findLiveProcess, readRecord, runsDir, identityOf, now,
      claimedPids,
    })) adopted.push(j.slug);
    else immediate.push(j.slug);
  }
  return { immediate, adopted };
}

function isBootRowAlive(j, {
  pidAlive, getLogPid, getLogMtimeMs, logFreshWindowMs, findLiveProcess, readRecord, runsDir, identityOf, now,
  claimedPids = new Set(),
}) {
  const logMtimeMs = typeof getLogMtimeMs === 'function' ? getLogMtimeMs(j) : null;
  const runDir = j.runId ? path.join(runsDir || schedulerPaths.runsDir(), j.runId) : null;
  const record = runDir && typeof readRecord === 'function' ? readRecord(runDir, j.slug) : null;
  if (record && record.pid) {
    const alive = !!pidAlive(record.pid);
    const verdict = supervisorRecord.classifyAdoption(record, {
      identity: alive ? identityOf(record.pid) : null,
      pidAlive: alive,
      logMtimeMs,
      exitMarker: supervisorRecord.hasExitMarker(runDir, record),
      now,
    });
    return verdict === 'adopt' || verdict === 'over-budget';
  }
  const pid = j.runtime?.pid;
  if (pid && pidAlive(pid)) return true;
  if (typeof logFreshWindowMs === 'number' && Number.isFinite(logMtimeMs) && now - logMtimeMs <= logFreshWindowMs) return true;
  const logPid = typeof getLogPid === 'function' ? getLogPid(j) : null;
  if (logPid && pidAlive(logPid)) return true;
  // No run log = dispatch never reached the spawn; a /proc scan could only misattribute a stray process.
  if (typeof findLiveProcess !== 'function' || !Number.isFinite(logMtimeMs)) return false;
  const livePid = findLiveProcess(j);
  if (!livePid || claimedPids.has(livePid)) return false;
  claimedPids.add(livePid);
  return true;
}

/**
 * applyOrphanOutcome(job, outcome, killNote?, confirmedLandedCommit?) → void
 *
 * Mutates `job` in place to finalize a boot-orphaned 'running' job given its
 * classified run outcome: success finalizes only with landed-commit evidence
 * (or for artifact-only PRDs), otherwise it takes the re-queue path below;
 * failed finalizes terminally; no_result/unknown
 * re-queues to pending bounded by ORPHAN_REQUEUE_CAP. The status-mutation
 * semantics (and the cap-exhaustion boundary) match the now-deleted
 * reconcileQueueOffline (src/main/lib/scheduler/watchdogHelpers.cjs) verbatim; killNote
 * plumbing differs slightly (see call sites) since this path always knows
 * pid liveness up front rather than re-checking per tick.
 *
 * `confirmedLandedCommit` is the same evidence-before-failure gate
 * reapDeadRunningJobs applies (see resolveLandedCommitEvidence): a job that
 * dies while the app itself is offline is classified 'failed' from its log
 * tail alone, exactly like the pre-fix reap path was — so without this, an
 * orphaned job that actually landed a real commit is reachable via boot
 * reconciliation even though the live reap path is now guarded. Callers
 * must resolve this (a git spawn) BEFORE calling mutate(), never inside it —
 * pass null when there is none (a 'success' then re-queues, unless artifact-only).
 *
 * `uncommittedSnapshot` ({ sha, ref } | null) is the commit the boot worktree
 * sweep pinned this row's uncommitted checkout work to before removing it
 * (PRD 2893). It is stamped on the row on every branch; a 'success' with no
 * landed commit whose only output is that snapshot parks needs_review rather
 * than re-queuing — a re-run would start from a clean tree and hide the work.
 */
function applyOrphanOutcome(job, outcome, killNote = '', confirmedLandedCommit = null, uncommittedSnapshot = null) {
  const now = new Date().toISOString();
  const snap = uncommittedSnapshot && uncommittedSnapshot.sha && uncommittedSnapshot.ref
    ? { sha: uncommittedSnapshot.sha, ref: uncommittedSnapshot.ref }
    : null;
  applyOrphanOutcomeInner(job, outcome, killNote, confirmedLandedCommit, snap, now);
  // Stamped after the branch so a reset (resetJobFields) can never drop it.
  if (snap) job.uncommittedSnapshot = snap;
}

function applyOrphanOutcomeInner(job, outcome, killNote, confirmedLandedCommit, snap, now) {
  if (isUnfinishedMission(job)) {
    requeueMissionRow(job, `app restarted during a mission round, re-queued${killNote}`, 'applyOrphanOutcome:mission');
    return;
  }
  // A reported 'success' completes only on landed-commit evidence, or for a
  // DECLARED artifact-only PRD (`deliverable: artifact` + artifactPaths — the
  // shared isArtifactOnlyDeclaration predicate) where no commit is legitimate.
  const artifactOnly = isArtifactOnlyDeclaration(job);
  if (outcome === 'success' && (confirmedLandedCommit || artifactOnly)) {
    if (confirmedLandedCommit) {
      transitionJob(job, 'completed', { reason: `boot orphan reconciliation: run succeeded, landedCommit ${confirmedLandedCommit} resolves`, source: 'applyOrphanOutcome:landed' });
      job.landedCommit = confirmedLandedCommit;
    } else {
      transitionJob(job, 'completed', { reason: 'boot orphan reconciliation: run succeeded (artifact-only PRD, no commit expected)', source: 'applyOrphanOutcome' });
    }
    job.exitCode = 0;
    job.error = null;
    job.finishedAt = now;
    delete job.runtime;
  } else if (outcome === 'success' && snap) {
    const reason = `boot orphan reconciliation: run reported success but no landed commit was found; its uncommitted worktree work was kept as ${snap.sha} (${snap.ref})${killNote}`;
    transitionJob(job, 'needs_review', { reason, source: 'applyOrphanOutcome:uncommitted' });
    job.verifierVerdict = 'uncommitted_changes';
    job.error = reason;
    job.finishedAt = now;
    delete job.runtime;
  } else if (outcome === 'failed') {
    if (confirmedLandedCommit) {
      transitionJob(job, 'completed', { reason: `orphaned: app restarted while running${killNote}, but landedCommit ${confirmedLandedCommit} resolves — completed on evidence`, source: 'applyOrphanOutcome:landed' });
      job.exitCode = 0;
      job.error = null;
      job.landedCommit = confirmedLandedCommit;
    } else {
      transitionJob(job, 'failed', { reason: `orphaned: app restarted while running${killNote}`, source: 'applyOrphanOutcome' });
      job.exitCode = job.exitCode ?? 1;
      job.error = `orphaned: app restarted while running${killNote}`;
    }
    job.finishedAt = now;
    delete job.runtime;
  } else {
    const tries = job.orphanRetries ?? 0;
    const noLanded = outcome === 'success' ? ' — run reported success but no landed commit was found' : '';
    if (tries < ORPHAN_REQUEUE_CAP) {
      resetJobFields(job, `orphaned: app restarted mid-run, re-queued (attempt ${tries + 1}/${ORPHAN_REQUEUE_CAP})${killNote}${noLanded}`, { source: 'applyOrphanOutcome' });
      job.orphanRetries = tries + 1;
    } else if (confirmedLandedCommit) {
      transitionJob(job, 'completed', { reason: `orphaned: app restarted while running, exhausted ${ORPHAN_REQUEUE_CAP} re-queue attempts${killNote}, but landedCommit ${confirmedLandedCommit} resolves — completed on evidence`, source: 'applyOrphanOutcome:landed' });
      job.exitCode = 0;
      job.error = null;
      job.landedCommit = confirmedLandedCommit;
      job.finishedAt = now;
      delete job.runtime;
    } else {
      transitionJob(job, 'failed', { reason: `orphaned: app restarted while running, exhausted ${ORPHAN_REQUEUE_CAP} re-queue attempts${killNote}${noLanded}`, source: 'applyOrphanOutcome' });
      job.exitCode = job.exitCode ?? 1;
      job.error = `orphaned: app restarted while running, exhausted ${ORPHAN_REQUEUE_CAP} re-queue attempts${killNote}${noLanded}`;
      job.finishedAt = now;
      delete job.runtime;
    }
  }
}

/**
 * Write the structured outcome record for a just-finalized job and append its
 * outcome.recorded Epic event (lib/scheduler/prdOutcomeRecord.cjs). Commits =
 * the landed commit plus any stranded worktree commits; files = the union of
 * files those commits touch. No Epic id → nothing to record. Never throws.
 * @param {any} row the finalized job row snapshot
 * @param {{ verifyResult?: any, landedCommit?: string|null, strandedCommits?: string[], fallbackCwd?: string }} run
 */
async function writeJobOutcomeRecord(row, { verifyResult = null, landedCommit = null, strandedCommits = [], fallbackCwd = DEFAULT_PROJECT_CWD } = {}) {
  const epicId = row && (row.epicId || row.sourcePromptId);
  if (!epicId) return;
  try {
    const cwd = row.cwd || fallbackCwd;
    const commits = [...new Set([landedCommit, ...strandedCommits].filter((x) => typeof x === 'string' && x))];
    const files = await prdOutcomeRecord.listCommitFiles(cwd, commits);
    const built = prdOutcomeRecord.buildOutcomeFromJob({ job: row, verifyResult, commits, files });
    await prdOutcomeRecord.writeOutcomeRecord({
      cwd, epicId, slug: row.slug, ...built,
      extra: { runId: row.runId ?? null, exitCode: row.exitCode ?? null, terminalReason: row.terminalReason ?? null, finishedAt: row.finishedAt ?? null },
    });
  } catch (e) {
    console.error('[scheduler] outcome record write failed', row && row.slug, e && e.message ? e.message : e);
  }
}

/**
 * isNotifiableTerminalStatus(effectiveStatus) → boolean
 *
 * Gates notifyOriginatingTab to true terminal transitions only: 'completed'
 * and 'failed'. Excludes 'needs_review' (not yet truly done — may still
 * auto-fix) and, implicitly, the rateLimited/paused-queue path, which never
 * reaches effectiveStatus computation at all (it takes the treatAsPending
 * branch in spawnJob and resets the job to pending instead).
 */
function isNotifiableTerminalStatus(effectiveStatus) {
  return effectiveStatus === 'completed' || effectiveStatus === 'failed';
}

/**
 * The LAST `{"type":"result",...}` event's `result` string, read through
 * launchFailure.readLastResultObject (64 KB tail, grown up to 4 MB when the
 * result line is torn). Null when the log is missing or that last event has
 * no string `result` — never falls back to an earlier result event.
 * Never throws — a missing/torn log must not break notifyOriginatingTab.
 */
function extractResultTextFromLog(logPath) {
  if (!logPath) return null;
  try {
    const parsed = launchFailure.readLastResultObject(logPath);
    return parsed && typeof parsed.result === 'string' ? parsed.result : null;
  } catch {
    return null;
  }
}

/**
 * The last result event's `structured_output` object (set by
 * `claude -p --json-schema`), read through launchFailure.readLastResultObject
 * (grows past 64 KB on a torn line). Null for a missing file, no result
 * event, or no such object field. Never throws.
 */
function extractStructuredOutputFromLog(logPath) {
  if (!logPath) return null;
  try {
    const parsed = launchFailure.readLastResultObject(logPath);
    const so = parsed ? parsed.structured_output : null;
    return so && typeof so === 'object' && !Array.isArray(so) ? so : null;
  } catch {
    return null;
  }
}

/**
 * extractModelFromLog(logPath) → string | null
 *
 * The model a run actually used: the first `modelUsage` key of the last
 * `result` event, read through launchFailure.readLastResultObject (grows past
 * 64 KB on a torn line). Null when the log or the key is absent. Never throws.
 */
function extractModelFromLog(logPath) {
  if (!logPath) return null;
  try {
    const parsed = launchFailure.readLastResultObject(logPath);
    const mu = parsed ? parsed.modelUsage : null;
    const key = mu && typeof mu === 'object' && !Array.isArray(mu) ? Object.keys(mu)[0] : null;
    return typeof key === 'string' && key ? key : null;
  } catch {
    return null;
  }
}

/** Spawn-resolved model from the run's <slug>.meta.json beside its log, or null. */
function readSpawnModelFromMeta(logPath) {
  if (!logPath) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(logPath.replace(/\.log$/, '.meta.json'), 'utf8'));
    return meta && typeof meta.model === 'string' && meta.model ? meta.model : null;
  } catch {
    return null;
  }
}

/**
 * resolveNotifyPrd(job, parsePrdRaw) → Promise<parsed PRD | null>
 *
 * Locate and parse a finishing job's PRD for the notification path, trying
 * the live Epic-scoped dir first (findPrdDir scans candidatePrdsDirs) and
 * then the archived twin (archivedPrdPathForJob scans listArchivedPrdDirs).
 *
 * Both lookups are required, and `prdPathForJob` is deliberately NOT used
 * here (PRD 985). It resolves to `resolvePrdWriteDir(cwd)` — the RETIRED
 * flat `<cwd>/session-manager-operations/scheduler/prds/` dir, which today
 * holds only zero-byte `.reserved-NNN` number stubs and no PRD at all, so it
 * ENOENT'd for every Epic-scoped PRD. On top of that, archiveCompletedPrd
 * renames the file into `prds-archived/` immediately BEFORE the notify call
 * (see tickQueue's newlyCompletedPrds loop), so even a correct live-dir
 * lookup finds nothing by the time we run. The net effect was that `prd`
 * was always null on the completed path: sourcePromptId never resolved, no
 * transcript turn was written, no response event was appended, and the
 * completed PRD silently never reported back to the Epic that authored it.
 * Verified live: PRDs 961/962/963/964/967 all completed 2026-08-03 and not
 * one response event landed on either authoring Epic's chain.
 *
 * Never throws — an unreadable/absent PRD returns null and each caller
 * falls back to the job's own `epicId`.
 */
async function resolveNotifyPrd(job, parsePrdRaw) {
  if (!job || !job.slug) return null;
  const livePath = await resolveVerifyPrdPath(job);
  if (livePath) {
    const parsed = await parsePrdRaw(livePath).catch(() => null);
    if (parsed) return parsed;
  }
  const archivedPath = prdPaths.archivedPrdPathForJob(job);
  if (!archivedPath) return null;
  return await parsePrdRaw(archivedPath).catch(() => null);
}

/**
 * resolveVerifyPrdPath(job) → Promise<string|null>
 *
 * Path-only sibling of resolveNotifyPrd's live-dir lookup (PRD 985/991):
 * find `<slug>.md` via findPrdDir's full candidate search (legacy flat dir +
 * every project's Epic-scoped dirs) and return its safe, containment-checked
 * path. Used by verifyRun call sites, which need a path string to read the
 * PRD body from — not a parsed object — so it stops short of the
 * parse-then-fall-back-to-archived step resolveNotifyPrd layers on top.
 * Deliberately does NOT fall back to `prdPathForJob` (the retired flat dir,
 * see that function's own doc comment) — a null here means the caller
 * should treat the PRD as unresolved, not read a path that is known to
 * never contain the file.
 */
async function resolveVerifyPrdPath(job) {
  if (!job || !job.slug) return null;
  const liveDir = await prdPaths.findPrdDir(job.slug).catch(() => null);
  return liveDir ? prdPaths.safeSlugPathIn(liveDir, job.slug) : null;
}

/**
 * resolveFixPlanPath(failedJob) → { fixPath, fixSlug, group, livePrdDir }
 *
 * Where spawnInvestigation's auto-fix plan for `failedJob` must be written.
 * The plan belongs in the SAME dir the original PRD lives in right now
 * (`livePrdDir`, from resolveVerifyPrdPath's live-dir search — usually the
 * originating Epic's `epics/<epicId>/prds/`), never the retired flat dir:
 * consolidateFlatPrds (prdMigration.cjs) sweeps only the flat dir and
 * archives any `.md` there with no live queue row, which a freshly-authored
 * fix plan never has yet — so writing it flat means the very next
 * reconcile() pass (src/main/scheduler.cjs's consolidateAllFlatPrds call)
 * archives it before it can ever be enqueued. `livePrdDir` is null (and the
 * flat dir, `prdDirForCwd`, is used instead) only when the original PRD
 * can't be found live anywhere on disk — an archived twin is deliberately
 * NOT treated as a live location for this purpose.
 *
 * Exported as a pure(ish) helper (one fs-free branch, one await) so tests
 * can prove the round trip — fix plan lands beside its original and
 * survives a consolidateFlatPrds(cwd) pass — without spawning a real
 * investigation.
 */
async function resolveFixPlanPath(failedJob) {
  const livePrdPath = await resolveVerifyPrdPath(failedJob);
  const livePrdDir = livePrdPath ? path.dirname(livePrdPath) : null;
  const baseSlug = failedJob.slug.replace(/^\d+-/, '');
  const group = failedJob.parallelGroup ?? 99;
  const fixSlug = `${String(group).padStart(2, '0')}-fix-${baseSlug}`;
  const fixPath = path.join(livePrdDir ?? prdPaths.prdDirForCwd(failedJob.cwd), `${fixSlug}.md`);
  return { fixPath, fixSlug, group, livePrdDir };
}

/**
 * Expected fix slug -> parent slug, recorded when an investigation spawns
 * (from resolveFixPlanPath). The LLM writes the fix plan mid-run, so the
 * pollLoop reconcile can mint its row before the exit callback stamps
 * `fixOf` into the file; this record lets that mint set row.fixOf anyway.
 */
const expectedFixParents = new Map();
function recordExpectedFixParent(fixSlug, parentSlug) {
  if (fixSlug && parentSlug) expectedFixParents.set(fixSlug, parentSlug);
}
/** Drop a spawn-time record (5446) — only when it still names this parent, if given. */
function clearExpectedFixParent(fixSlug, parentSlug) {
  if (!fixSlug) return;
  if (parentSlug && expectedFixParents.get(fixSlug) !== parentSlug) return;
  expectedFixParents.delete(fixSlug);
}

/**
 * Copy a fix plan's parent onto its queue row (reconcile mint + backfill):
 * the file's `fixOf` first, else the spawn-time record. Never overwrites an
 * already-set row.fixOf.
 */
function stampFixOfOnRow(entry, p) {
  if (!entry.isFixPlan || entry.fixOf) return entry;
  if (p && typeof p.fixOf === 'string' && p.fixOf) entry.fixOf = p.fixOf;
  else if (expectedFixParents.has(entry.slug)) entry.fixOf = expectedFixParents.get(entry.slug);
  // Row now carries its parent: the spawn-time record is spent (5446).
  if (entry.fixOf) clearExpectedFixParent(entry.slug, entry.fixOf);
  return entry;
}

/**
 * The scheduler — not the investigation LLM — records the parent slug: after
 * the fix plan lands at fixPath, write `fixOf: <parentSlug>` into its
 * frontmatter (replacing any existing fixOf line). Atomic, sync: called from
 * the investigation's non-async exit callback, before any reconcile reads it.
 */
function stampFixOfInFixPlan(fixPath, parentSlug) {
  const text = fs.readFileSync(fixPath, 'utf8');
  const m = text.match(/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---)/);
  const line = `fixOf: ${parentSlug}`;
  let next;
  if (m) {
    const fm = m[2].split(/\r?\n/).filter((l) => !/^fixOf\s*:/.test(l));
    fm.push(line);
    next = m[1] + fm.join('\n') + text.slice(m[1].length + m[2].length);
  } else {
    next = `---\n${line}\n---\n${text}`;
  }
  writeTextAtomicSync(fixPath, next);
}

/**
 * defaultScheduleSettle — production wiring for notifyOriginatingTab's
 * scheduleSettle option: arms the debounced Epic settle runner with live deps.
 * `remote` is defined later in the module but only read at call time.
 */
async function readValidatorGateMs(cwd, epicId, slugs) {
  const texts = await prdPaths.readEpicPrdTexts(cwd, epicId, slugs);
  const out = new Map();
  for (const [slug, text] of texts) out.set(slug, gateTimeoutMs(text));
  return out;
}

/**
 * resolveValidatorEstimate(job) → number | null — sizes a planner-written
 * validator (no estimateMinutes) from its dependsOn PRDs' gate timeouts.
 * Never rejects.
 */
async function resolveValidatorEstimate(job, { readGateMs = readValidatorGateMs } = {}) {
  try {
    if (!job || job.agentType !== 'validator' || job.estimateMinutes != null) return null;
    if (!Array.isArray(job.dependsOn) || job.dependsOn.length === 0) return null;
    const gateMap = await readGateMs(job.cwd, job.epicId || job.sourcePromptId, job.dependsOn);
    const values = job.dependsOn.map((slug) => (gateMap && typeof gateMap.get === 'function' ? gateMap.get(slug) : undefined));
    return validatorEstimateMinutes(values, { factor: budget.JOB_BUDGET_FACTOR });
  } catch {
    return null;
  }
}

/**
 * Stored mechanical check results of one judged PRD: the `checks` of its
 * outcome record (prdOutcomeRecord.cjs), exact slug first, then a bare-slug
 * match in the Epic's outcomes/ folder. [] when none. Never rejects.
 */
async function readStoredCriteriaChecks(cwd, epicId, slug) {
  try {
    const exact = await readJsonOr(prdOutcomeRecord.outcomeRecordPath(cwd, epicId, slug), null);
    if (exact && Array.isArray(exact.checks)) return exact.checks;
    const dir = path.dirname(prdOutcomeRecord.outcomeRecordPath(cwd, epicId, slug));
    const want = bareSlug(slug);
    const names = (await fsp.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json')).sort().reverse();
    for (const n of names) {
      const s = n.slice(0, -'.json'.length);
      if (s === slug || bareSlug(s) !== want) continue;
      const rec = await readJsonOr(path.join(dir, n), null);
      if (rec && Array.isArray(rec.checks)) return rec.checks;
    }
  } catch { /* unsafe id / unreadable → no stored checks */ }
  return [];
}

/**
 * runDispatchCriteriaChecks(cwd, epicId, slug, criteria, stored, { httpRetry }?) → merged checks.
 * Runs the PRD's http + file criteria fresh in `cwd` (outside the job
 * sandbox, whose Bash cannot reach host loopback), never command or manual
 * ones. A failed http check is retried (default HTTP_RETRY_ATTEMPTS,
 * HTTP_RETRY_DELAY_MS apart; `httpRetry` overrides, tests only) because a
 * local dev server may be mid-reload just after a landing; each http row
 * keeps its `attempts`. http bodies go to a sidecar file (writeCheckBody); the row keeps
 * only bodyPath/bodyBytes/truncated. Fresh rows replace stored ones by id;
 * the exact-slug outcome record (when one exists) is updated in place.
 * Falls back to `stored` on any error. Never rejects.
 * @param {string} cwd
 * @param {string} epicId
 * @param {string} slug
 * @param {Record<string, unknown>[]} criteria
 * @param {Record<string, unknown>[]} stored
 * @param {{ httpRetry?: import('./lib/scheduler/criteriaChecks.cjs').HttpRetry }} [opts]
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function runDispatchCriteriaChecks(cwd, epicId, slug, criteria, stored, { httpRetry } = {}) {
  try {
    const subset = criteria.filter((c) => c && c.check && (c.check.kind === 'http' || c.check.kind === 'gh' || c.check.kind === 'file'));
    if (!subset.length) return stored;
    const ranAt = new Date().toISOString();
    const rows = await runCriteriaChecks({
      criteria: subset,
      cwd,
      keepBody: true,
      httpRetry: httpRetry || { attempts: HTTP_RETRY_ATTEMPTS, delayMs: HTTP_RETRY_DELAY_MS },
    });
    const fresh = [];
    for (const r of rows) {
      const { body, ...rest } = r;
      /** @type {Record<string, unknown>} */
      const row = { ...rest, ranAt, stage: 'validator-dispatch' };
      if (typeof body === 'string') {
        const bodyPath = await prdOutcomeRecord.writeCheckBody({ cwd, epicId, slug, id: r.id, body });
        if (bodyPath) row.bodyPath = bodyPath;
      }
      fresh.push(row);
    }
    const freshIds = new Set(fresh.map((c) => c.id));
    const merged = [...(Array.isArray(stored) ? stored : []).filter((c) => !(c && freshIds.has(c.id))), ...fresh];
    let exactExists = false;
    try { exactExists = !!(await readJsonOr(prdOutcomeRecord.outcomeRecordPath(cwd, epicId, slug), null)); } catch { exactExists = false; }
    if (exactExists) await prdOutcomeRecord.mergeOutcomeChecks({ cwd, epicId, slug, checks: fresh });
    return merged;
  } catch (e) {
    console.error('[scheduler] runDispatchCriteriaChecks error', slug, e && e.message ? e.message : e);
    return stored;
  }
}

/**
 * loadValidatorCriteriaContext(job) → { expected, section } for a validator
 * job: per judged PRD (job.dependsOn) with frontmatter `criteria`, the
 * { ids, failedIds } parseValidatorVerdict cross-checks against, and the
 * prompt section listing each criterion's check result — http + file checks
 * run fresh here at dispatch (runDispatchCriteriaChecks), command results as
 * stored. Empty when
 * nothing is structured. Never rejects. With `runChecks: false` (the notify
 * fallback for a row without a dispatch-time stamp) it reads the stored
 * checks only: no http request, no outcome record or body file write.
 * `httpRetry` overrides the dispatch retry defaults (tests only).
 * @param {any} job
 * @param {{ runChecks?: boolean, httpRetry?: import('./lib/scheduler/criteriaChecks.cjs').HttpRetry }} [opts]
 * Also runs the validate PRD's own http + file criteria → `ownChecks`
 * (listed in the section, not in `expected`; [] with runChecks: false).
 * @returns {Promise<{ expected: Record<string, { ids: string[], failedIds: string[] }>, section: string, ownChecks: Record<string, unknown>[] }>}
 */
async function loadValidatorCriteriaContext(job, { runChecks = true, httpRetry } = {}) {
  /** @type {Record<string, { ids: string[], failedIds: string[] }>} */
  const expected = {};
  try {
    if (!job || job.agentType !== 'validator' || !Array.isArray(job.dependsOn) || !job.dependsOn.length) return { expected, section: '', ownChecks: [] };
    const epicId = job.epicId || job.sourcePromptId;
    if (!job.cwd || !isSafeEpicId(epicId)) return { expected, section: '', ownChecks: [] };
    const slugs = [...new Set([...job.dependsOn, ...(typeof job.slug === 'string' && job.slug ? [job.slug] : [])])];
    const texts = await prdPaths.readEpicPrdTexts(job.cwd, epicId, slugs);
    const prds = [];
    for (const slug of job.dependsOn) {
      if (slug === job.slug) continue; // the own PRD is never judged
      const text = texts.get(slug);
      if (typeof text !== 'string') continue;
      let criteria = null;
      try { criteria = parsePrdFile(text).frontmatter.criteria; } catch { criteria = null; }
      if (!Array.isArray(criteria) || !criteria.length) continue;
      const stored = await readStoredCriteriaChecks(job.cwd, epicId, slug);
      const checks = runChecks ? await runDispatchCriteriaChecks(job.cwd, epicId, slug, criteria, stored, { httpRetry }) : stored;
      const exp = expectedFromCriteria(criteria, checks);
      if (exp) expected[slug] = exp;
      prds.push({ slug, criteria, checks });
    }
    // The validate PRD's OWN http + file criteria run here too (its sandbox
    // cannot reach host loopback); never added to `expected`.
    /** @type {Record<string, unknown>[]} */
    let ownChecks = [];
    if (typeof job.slug === 'string' && job.slug) {
      const ownText = texts.get(job.slug);
      let ownCriteria = null;
      if (typeof ownText === 'string') {
        try { ownCriteria = parsePrdFile(ownText).frontmatter.criteria; } catch { ownCriteria = null; }
      }
      const mech = Array.isArray(ownCriteria)
        ? ownCriteria.filter((c) => c && c.check && (c.check.kind === 'http' || c.check.kind === 'gh' || c.check.kind === 'file'))
        : [];
      if (mech.length) {
        const mechIds = new Set(mech.map((c) => c.id));
        if (runChecks) {
          const stored = await readStoredCriteriaChecks(job.cwd, epicId, job.slug);
          const merged = await runDispatchCriteriaChecks(job.cwd, epicId, job.slug, mech, stored, { httpRetry });
          ownChecks = merged.filter((c) => c && mechIds.has(c.id) && c.stage === 'validator-dispatch');
        }
        prds.push({ slug: job.slug, criteria: mech, checks: ownChecks, own: true });
      }
    }
    return { expected, section: formatCriteriaChecksSection(prds), ownChecks };
  } catch (e) {
    console.error('[scheduler] loadValidatorCriteriaContext error', job && job.slug, e && e.message ? e.message : e);
    return { expected, section: '', ownChecks: [] };
  }
}

/** The Epic chat's CLI session id, or null when the index does not name one. */
function epicChatSessionId(cwd, epicId) {
  try {
    return readActiveIndex(cwd).sessions?.[epicId]?.claudeSessionId || null;
  } catch {
    return null;
  }
}

/**
 * Send one automatic report to its Epic chat, or to a fresh report-handler job
 * when that chat's prompt cache has expired (reportRouter.cjs). The chat send
 * gets `extra` plus the cwd and chat session id, which a window that has not
 * loaded the Epic needs. An unconfirmed send is kept for a retry, except a
 * 'reply': its text is already an event on the asking chat. `deps.sendPrompt`
 * replaces the chat send; the other deps override routeReport's. Never throws.
 * @param {{ cwd: string, epicId: string, kind: 'settled'|'reviewed'|'reply', prompt: string, extra?: object }} report
 * @param {Record<string, any>} [deps]
 */
function sendEpicReport({ cwd, epicId, kind, prompt, extra }, { sendPrompt = enqueueExternalPrompt, ...deps } = {}) {
  const sessionId = epicChatSessionId(cwd, epicId);
  const send = kind === 'reply' ? sendPrompt : keepUnconfirmedReport(sendPrompt);
  return routeReport({
    cwd, epicId, kind, prompt, sessionId,
    send: () => send(epicId, prompt, { ...extra, cwd, ...(sessionId ? { sessionId } : {}) }),
  }, {
    isBusy: isTabBusy,
    isQueuePaused: async () => Boolean((await readQueue()).paused),
    // Scheduler-internal mint: the handler's slug is timestamped, so the
    // cross-Epic duplicate guard is skipped.
    createPrd: (input) => prdCreate.createPrd(input, remote, { internalMint: true }),
    ...deps,
  });
}

function defaultScheduleSettle({ cwd, epicId }) {
  const deps = {
    loadJobs: async () => (await readQueue()).jobs || [],
    loadHistory: () => queueHistory.readHistory({ limit: 500 }),
    // Scheduler-internal mint: validate-sweep validator slugs are timestamped and
    // have collided across Epics before, so the cross-Epic duplicate guard is skipped.
    createPrd: (input) => prdCreate.createPrd(input, remote, { internalMint: true }),
    resolveBaseSha: async (c, commit) => {
      try {
        return String(await execGitAt(c, ['rev-parse', `${commit}^`])).trim() || null;
      } catch {
        return null;
      }
    },
    readGateMs: readValidatorGateMs,
    checkPreflight: (row) => settlePreflightCheck(row, cwd),
    jobBudget: { factor: budget.JOB_BUDGET_FACTOR, ceilingMs: budget.JOB_BUDGET_CEILING_MS },
    sendPrompt: (tabId, prompt, extra) => sendEpicReport({
      cwd, epicId: tabId, kind: 'settled', prompt, extra: { ...(extra || {}), origin: 'scheduler' },
    }),
    appendResponseEvent: appendResponseEventIfKnown,
  };
  epicValidationHook.scheduleEpicSettle({ cwd, epicId }, (args) => epicValidationHook.runEpicSettle(args, deps));
}

/**
 * armSettleAfterValidatorBudgetKill(job, { scheduleSettle }) → boolean
 *
 * A park never arms the settle (isNotifiableTerminalStatus excludes
 * needs_review), budget_exceeded is excluded from the review heal ladder, and
 * a split's carried PRDs only move on a settle — so a budget-killed validator
 * would strand them with no digest. Arms the settle for that one case only
 * (validator + budget_exceeded). Call OUTSIDE mutate with a row snapshot.
 * Returns whether it armed; never throws.
 */
function armSettleAfterValidatorBudgetKill(job, { scheduleSettle = defaultScheduleSettle } = {}) {
  try {
    if (!job || job.agentType !== 'validator' || job.verifierVerdict !== 'budget_exceeded') return false;
    const epicId = job.epicId || job.sourcePromptId;
    if (!job.cwd || !epicId) return false;
    scheduleSettle({ cwd: job.cwd, epicId });
    return true;
  } catch (e) {
    console.error('[scheduler] armSettleAfterValidatorBudgetKill error', job && job.slug, e);
    return false;
  }
}

// PRD 3116: a macro's background-build PRD (frontmatter `macroId`) ends with
// a DONE/FAILED notice naming what was saved, not the generic "PRD finished"
// line — the generic line read as "idle" and owners typed into the Epic to
// "start" a build that had already finished.
const MACRO_ARTIFACT_RE = /^session-manager-operations\/project-pages\/(videos|knowledge)\/([a-z0-9-]+)\/index\.html$/;
const MACRO_META_MAX_BYTES = 256 * 1024;

// A Project Video tool's review stage (macroJobDispatch.cjs REVIEW_MATERIAL_REL)
// saves review material, not the video: any path ending in this names one.
const MACRO_REVIEW_MATERIAL_RE = /\/review\/material\.json(?=$|["'`\s)])/;

function isMacroReviewStage(prd) {
  const strings = [];
  for (const k of ['artifactPaths', 'files', 'gate']) {
    const v = prd[k];
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') strings.push(x);
  }
  if (typeof prd.body === 'string') {
    const m = /```gate\r?\n([\s\S]*?)```/.exec(prd.body);
    if (m) strings.push(...m[1].split(/\r?\n/));
  }
  return strings.some((s) => MACRO_REVIEW_MATERIAL_RE.test(s.trim()));
}

const DEMO_VIDEO_MACRO_ID = 'builtin-demo-video';
const MACRO_REVIEW_ENTRY_RE = /^session-manager-operations\/project-pages\/videos\/([a-z0-9-]+)\/review\/material\.json$/;

function reviewEntryId(prd) {
  for (const v of [prd.artifactPaths, prd.files].flat()) {
    const m = typeof v === 'string' ? MACRO_REVIEW_ENTRY_RE.exec(v.trim()) : null;
    if (m) return m[1];
  }
  return null;
}

/**
 * What to say about a finished draft no person has to approve: a Demo Video
 * entry a script started. null for any other entry, or when the lookup
 * throws; the caller then asks for the approval. Never rejects.
 */
async function scriptedReviewMessage(cwd, prd, label) {
  if (!cwd || prd.macroId !== DEMO_VIDEO_MACRO_ID) return null;
  const entryId = reviewEntryId(prd);
  if (!entryId) return null;
  try {
    const entry = await require('./lib/project-pages/scriptedEntries.cjs').scriptedEntryOf(cwd, entryId);
    if (!entry) return null;
    let what = 'the script is saved and will be approved automatically';
    if (entry.status === 'approved') {
      what = 'the script was approved automatically and the video is building';
    } else if (entry.status === 'superseded') {
      const review = await require('./lib/project-pages/videoReview.cjs').readReview(cwd, entryId);
      what = `this draft was replaced by ${review?.decision?.supersededBy || 'another entry'} and will not be built`;
    }
    return `DONE — ${label}: ${what}. Nobody needs to do anything.`;
  } catch {
    return null;
  }
}

function macroLabelFor(prd) {
  const builtin = BUILTIN_MACROS.find((m) => m && m.id === prd.macroId);
  if (builtin && typeof builtin.label === 'string' && builtin.label) return builtin.label;
  const title = typeof prd.title === 'string' ? prd.title.replace(/:\s*(?:background build|review material)\s*$/i, '').trim() : '';
  return title || prd.macroId;
}

/**
 * readMacroBuildOutput(cwd, prd) → { kind, id, title, meta } | null
 * Never throws. The entry id must match /^[a-z0-9-]+$/; the meta.json path is
 * built with opsPath, never from the raw frontmatter string.
 */
function readMacroBuildOutput(cwd, prd) {
  try {
    if (!cwd) return null;
    const first = Array.isArray(prd.artifactPaths) ? prd.artifactPaths[0] : null;
    if (typeof first !== 'string') return null;
    if (MACRO_REVIEW_MATERIAL_RE.test(first.trim())) return null;
    const m = MACRO_ARTIFACT_RE.exec(first.trim());
    if (!m) return null;
    const dir = m[1];
    const id = m[2];
    const metaPath = opsPath(cwd, 'project-pages', dir, id, 'meta.json');
    const st = fs.statSync(metaPath);
    if (!st.isFile() || st.size > MACRO_META_MAX_BYTES) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta || typeof meta !== 'object' || typeof meta.title !== 'string' || !meta.title.trim()) return null;
    return { kind: dir === 'videos' ? 'video' : 'knowledge', id, title: meta.title.trim(), meta };
  } catch {
    return null;
  }
}

/**
 * macroBuildNotice(job, prd) → Promise<{ message, notice, buildOutput? } | null>
 * null for any PRD without a `macroId`, or a status other than completed/failed.
 * A failed job that is the approved 'final' run of a video review points at
 * that entry's Retry button (pressing the tool again would restart the
 * review). Async because videoReview.listReviews is; never rejects.
 */
async function macroBuildNotice(job, prd) {
  if (!prd || typeof prd.macroId !== 'string' || !prd.macroId) return null;
  if (job.status !== 'completed' && job.status !== 'failed') return null;
  const label = macroLabelFor(prd);
  if (job.status === 'failed') {
    const reason = job.error || job.verifierVerdict || job.status;
    try {
      if (job.cwd && job.slug) {
        const videoReview = require('./lib/project-pages/videoReview.cjs');
        const reviews = await videoReview.listReviews(job.cwd);
        const hit = reviews.find((r) => r && r.dispatch && r.dispatch.stage === 'final' && bareSlug(r.dispatch.slug) === bareSlug(job.slug));
        if (hit) {
          return {
            message: `FAILED — ${label}: the approved final run for entry ${hit.entryId} failed (${reason}). Press Retry on it in Project Home ▸ Video; your approval is kept.`,
            notice: 'build-failed',
          };
        }
      }
    } catch {
      // fall through to the generic failed message
    }
    return {
      message: `FAILED — ${label}: the background build failed (${reason}). Press it again in Project Home to retry.`,
      notice: 'build-failed',
    };
  }
  if (isMacroReviewStage(prd)) {
    const scripted = await scriptedReviewMessage(job.cwd, prd, label);
    if (scripted) return { message: scripted, notice: 'build-done' };
    return {
      message: `WAITING — ${label}: the review material is saved. Approve it or ask for changes in Project Home ▸ Video.`,
      notice: 'build-review',
    };
  }
  const out = readMacroBuildOutput(job.cwd, prd);
  if (!out) return { message: `DONE — ${label} finished.`, notice: 'build-done' };
  const buildOutput = { kind: out.kind, id: out.id, title: out.title };
  if (out.kind === 'video') {
    return {
      message: `DONE — ${label}: “${out.title}” is saved (${out.meta.lengthS} s · ${out.meta.style}). Watch it in Project Home ▸ Videos.`,
      notice: 'build-done',
      buildOutput,
    };
  }
  return {
    message: `DONE — ${label}: “${out.title}” is saved. Read it in Project Home ▸ Pages.`,
    notice: 'build-done',
    buildOutput,
  };
}

/**
 * notifyOriginatingTab(job) → void
 *
 * On a true terminal transition (completed/failed — never the benign
 * rateLimited auto-pause, which resets the job to pending instead), publish
 * a short status notification for the PRD that queued this job.
 *
 * Resolution order (PRD 814, extended by PRD 854): (1) if the PRD's
 * `sourcePromptId` resolves to a known, still-active PromptSession (minted
 * for a dev-work dispatch, PRD 813) under the job's cwd, append a 'response'
 * PromptSessionEvent to THAT session's own event chain — its own scoped Epic
 * conversation (EpicDetail.tsx), not whatever tab happens to be active — and
 * stop; (2) otherwise, fall back to pushing a short status prompt via
 * enqueueExternalPrompt (PRD 753) at a target id resolved from, in order,
 * the PRD's own `sourceTabId` frontmatter, then `sourcePromptId` again (a PRD
 * dispatched straight from an Epic's composer, dispatchPromptSessionToPrd,
 * never sets sourceTabId — sourcePromptId IS the Epic id and is a valid
 * chat:external-send target too, which the renderer now resolves against
 * both open tabs and known Epics, refusing a completed one), then the first
 * open tab (per sessionsStore's persisted tabs.json) whose cwd matches the
 * job's cwd — first match only, no fan-out to multiple matching tabs; (3)
 * no-op. The cwd-match step only runs when NEITHER sourceTabId nor
 * sourcePromptId is present in frontmatter at all — `sendPrompt` (
 * enqueueExternalPrompt) is fire-and-forget IPC with no ack, so once step
 * (2) picks either id it is not retried even if the renderer can't resolve
 * it either (e.g. a stale/garbage id) — same non-guaranteed-delivery
 * tradeoff this function already accepted for sourceTabId pre-PRD-854.
 * Never throws to the caller (fire-and-forget from spawnJob). Deps are
 * injectable (mirrors partitionBootOrphans's isAlive param) so unit tests
 * can exercise the resolution logic without touching disk/electron.
 */
async function notifyOriginatingTab(job, {
  parsePrdRaw = prdParser.parsePrdRaw,
  loadSessions = sessionsStore.load,
  sendPrompt = enqueueExternalPrompt,
  appendResponseEvent = appendResponseEventIfKnown,
  appendTranscriptTurn = promptSessionTranscript.appendTurn,
  readResultFromLog = extractResultTextFromLog,
  readStructuredFromLog = extractStructuredOutputFromLog,
  readModelFromLog = extractModelFromLog,
  writeVerdictsFile = writeJsonAtomic,
  scheduleSettle = defaultScheduleSettle,
  loadValidatorCriteria = loadValidatorCriteriaContext,
  planReviewRows = undefined,
  planReviewStoreImpl = undefined,
} = {}) {
  try {
    const prd = await resolveNotifyPrd(job, parsePrdRaw);
    let message = `PRD ${job.slug} finished: ${job.status}. Check Scheduler for details.`;
    if (job.verifierVerdict === 'pass_preexisting_gate_red') {
      const failures = Array.isArray(job.preexistingGateFailures) ? job.preexistingGateFailures : [];
      const shown = failures.slice(0, 10).join('; ');
      const more = failures.length > 10 ? ` (+${failures.length - 10} more)` : '';
      message = `PRD ${job.slug} completed; the gate was already red before this PRD`
        + (failures.length ? `. Pre-existing failures: ${shown}${more}` : '')
        + '. Check Scheduler for details.';
    }
    if (job.status === 'skipped' && Array.isArray(job.blockedDependents) && job.blockedDependents.length > 0) {
      const deps = job.blockedDependents;
      const shown = deps.slice(0, 10).join(', ');
      const more = deps.length > 10 ? ` (+${deps.length - 10} more)` : '';
      message = `PRD ${job.slug} was skipped: its PRD source could not be found on disk. Blocked dependents: ${shown}${more}.`
        + ' If the PRD file exists, run scheduler_reset_job with force:true; if it was intentionally removed, archive it with scheduler_archive_prd.';
    }
    const macroNotice = await macroBuildNotice(job, prd);
    if (macroNotice) message = macroNotice.message;

    // The EPIC this check-in belongs to. Deliberately does NOT consider
    // `sourceTabId` — that is a Terminal tab id, not an Epic id, and
    // appending an Epic event chain onto one would be a category error (a
    // pre-813 PRD carrying only sourceTabId must still take the
    // chat:external-send path below; covered by the 'no sourcePromptId at
    // all (pre-813 PRD)' test).
    //
    // `job.epicId` is the last resort and is what makes the notification
    // survive an entirely unreadable PRD: the queue row carries the Epic FK
    // independently of the .md on disk (20 of 21 history rows had it when
    // PRD 985 was written), so a parse failure degrades to "notified without
    // frontmatter detail" instead of "silently dropped". The
    // needs_review notice path carries the same fallback (PRD 854), which
    // is why needs_review routing kept working while completed/failed
    // routing did not.
    const epicId = prd?.sourcePromptId || job.epicId || null;

    // Persist the job's real result text (not just the short status chip
    // above) to the durable per-Epic transcript, keyed off whichever id
    // notifyOriginatingTab would otherwise notify. Unlike the event append
    // above, this one DOES accept sourceTabId — the durable transcript is
    // keyed by whatever id the run is associated with, not strictly by Epic
    // (pre-existing behaviour, unchanged by PRD 985 apart from the epicId
    // fallback). Best-effort: a missing cwd/epic id, an unreadable run log,
    // or an IPC error here must never block the notification below.
    const epicIdForTranscript = prd?.sourcePromptId || prd?.sourceTabId || job.epicId || null;
    // Read the job's raw result text once, up front, so both the transcript
    // append below and the validator-sentinel parsing further down (PRD
    // 1407) reuse the same read instead of hitting the run log twice. Only
    // read when at least one consumer needs it — an ordinary job with no
    // resolvable transcript target and no validator sentinels to parse must
    // not pay for a log-tail read it will throw away.
    const needsResultText = (epicIdForTranscript && job.cwd)
      || (job.agentType === 'validator' && job.status === 'completed');
    let resultText = null;
    const logPath = job.runId ? path.join(schedulerPaths.runsDir(), job.runId, `${job.slug}.log`) : null;
    if (needsResultText) {
      try {
        resultText = readResultFromLog(logPath);
      } catch (e) {
        console.error('[scheduler] notifyOriginatingTab readResultFromLog error', job?.slug, e);
      }
    }
    if (epicIdForTranscript && job.cwd) {
      try {
        await appendTranscriptTurn(job.cwd, epicIdForTranscript, {
          role: 'assistant',
          text: resultText || message,
          eventId: `prd-result:${job.slug}:${job.runId || ''}`,
        });
      } catch (e) {
        console.error('[scheduler] notifyOriginatingTab transcript append error', job?.slug, e);
      }
    }

    // PRD 1407: a plan-level validator job reports one verdict per PRD it
    // checked. Since `--json-schema` (PRD 3614) the verdicts come from the
    // result event's structured_output, checked by parseValidatorVerdict —
    // the CLI replaces the result text with the JSON string, so VALIDATION:
    // lines are no longer there. Missing/invalid output → no verdict events.
    // Every ordinary work-item job gets an empty array and behaves as before.
    /** @type {{ slug: string, verdict: string, reason: string, missKinds: string[] }[]} */
    let verdicts = [];
    /** @type {any} */
    let checkedVerdict = null;
    if (job.agentType === 'validator' && job.status === 'completed') {
      let structured = null;
      try {
        structured = readStructuredFromLog(logPath);
      } catch (e) {
        console.error('[scheduler] notifyOriginatingTab readStructuredFromLog error', job?.slug, e);
      }
      // Cross-check per-criterion entries against the judged PRDs' frontmatter
      // criteria + stored check results: a missing id or met-on-failed-check
      // refuses the whole verdict.
      // The dispatch-time stamp (job.validatorCriteriaExpected) is what the
      // validator was shown; re-running the http/file checks here would judge
      // it against results it never saw and overwrite the outcome record.
      let expected = null;
      try {
        const stamp = job && job.validatorCriteriaExpected;
        const isPlain = !!stamp && typeof stamp === 'object' && !Array.isArray(stamp);
        const ctx = isPlain ? { expected: stamp } : await loadValidatorCriteria(job, { runChecks: false });
        if (ctx && ctx.expected && Object.keys(ctx.expected).length) expected = ctx.expected;
      } catch (e) {
        console.error('[scheduler] notifyOriginatingTab loadValidatorCriteria error', job?.slug, e);
      }
      const checked = parseValidatorVerdict(structured, { expected });
      if (checked.ok) {
        checkedVerdict = checked.value;
        verdicts = verdictRowsFromStructured(checked.value);
      } else {
        console.error(`[scheduler] notifyOriginatingTab: validator ${job.slug} structured output rejected — ${checked.error}`);
      }
    }

    if (!epicId && verdicts.length > 0) {
      // No Epic to attach these to (unresolved sourcePromptId/epicId, same
      // rare case the check-in message below falls back on) — unlike the
      // check-in message, a verdict has no chat-notification fallback, so
      // without this log the parsed evidence vanishes with no trace at all.
      console.error(
        `[scheduler] notifyOriginatingTab: ${verdicts.length} validator verdict(s) parsed for ${job.slug} but no epicId to attach them to — dropped`,
      );
    }

    if (epicId) {
      // PRD 1407: append one response event per parsed verdict, BEFORE the
      // validator job's own check-in append below — each verdict stamps
      // `validation: 'verified' | 'refuted'` onto the authoring Epic's
      // event chain, which epicDerive.ts/epicTimeline.ts already render as
      // the Epic traffic light and which epicValidationHook.cjs's loop
      // guard already ignores (only 'unvalidated' can trigger a prompt).
      for (const v of verdicts) {
        try {
          await appendResponseEvent(
            job.cwd || null,
            epicId,
            `Validation ${v.verdict.toUpperCase()}: ${v.slug}${v.reason ? ` — ${v.reason}` : ''}`,
            {
              prdSlug: v.slug,
              outcome: 'completed',
              validation: v.verdict,
              reason: typeof v.reason === 'string' ? v.reason : '',
              missKinds: Array.isArray(v.missKinds) ? v.missKinds : [],
              validator: job.slug,
            },
          );
        } catch (e) {
          console.error('[scheduler] notifyOriginatingTab verdict appendResponseEvent error', job?.slug, v.slug, e);
        }
      }
    }
    if (epicId && checkedVerdict && job.cwd && !isSafeEpicId(epicId)) {
      // PRD 3688: mirror epicOutsideRead.readVerdictFiles — an unsafe id
      // ('../x', 'a/b') must never be concatenated into a write path.
      console.error('[scheduler] notifyOriginatingTab verdicts file skipped: unsafe epicId', job?.slug, JSON.stringify(epicId));
    } else if (epicId && checkedVerdict && job.cwd) {
      // PRD 3614: keep the checked object beside the Markdown plan record.
      try {
        // Writes the file, then appends validator.verdict to the Epic's event log.
        await saveValidatorVerdicts({
          cwd: job.cwd,
          epicId,
          validateSlug: bareSlug(job.slug),
          write: writeVerdictsFile,
          record: {
            validator: job.slug,
            runId: job.runId || null,
            at: new Date().toISOString(),
            schedulerVerdict: checkedVerdict.schedulerVerdict,
            verdicts: checkedVerdict.verdicts,
          },
        });
      } catch (e) {
        console.error('[scheduler] notifyOriginatingTab verdicts file write error', job?.slug, e);
      }
    }
    if (job.agentType === 'plan-reviewer' && (job.status === 'completed' || job.status === 'failed' || job.status === 'needs_review')) {
      await harvestPlanReview(job, epicId, logPath, { readStructured: readStructuredFromLog, readModel: readModelFromLog, sendPrompt, rows: planReviewRows, store: planReviewStoreImpl, reportDeps: { appendEvent: appendResponseEvent } });
    }
    if (job.agentType === 'report-handler' && isNotifiableTerminalStatus(job.status)) {
      await harvestReportHandler(job, logPath, { readStructured: readStructuredFromLog, sendPrompt, appendEvent: appendResponseEvent });
    }
    if (epicId) {
      // PRD 986: the check-in event is born validation:'unvalidated' — never
      // 'verified' — regardless of the job's self-reported outcome. The
      // check-in is a request to validate, not an assertion of done.
      const routed = await appendResponseEvent(job.cwd || null, epicId, message, {
        prdSlug: job.slug,
        outcome: job.status,
        validation: 'unvalidated',
        ...(typeof job.agentType === 'string' ? { agentType: job.agentType } : {}),
        ...(macroNotice ? { notice: macroNotice.notice } : {}),
        ...(macroNotice && macroNotice.buildOutput ? { buildOutput: macroNotice.buildOutput } : {}),
      }).catch((e) => {
        console.error('[scheduler] notifyOriginatingTab appendResponseEvent error', job?.slug, e);
        return false;
      });
      if (routed) {
        // The debounced Epic settle runner (lib/epic/epicValidationHook.cjs)
        // owns all validation messaging now (replaces the per-PRD prompts of
        // PRDs 986/1407/1408): every successful terminal check-in, a
        // validator's own included (its finish usually settles the Epic),
        // just re-arms the per-Epic debounce. A finished PRD never sends a
        // chat prompt into its authoring Epic by itself.
        try {
          scheduleSettle({ cwd: job.cwd || null, epicId });
        } catch (e) {
          console.error('[scheduler] notifyOriginatingTab scheduleSettle error', job?.slug, e);
        }
        return;
      }
    }

    // appendResponseEvent already refused above (unknown id, completed
    // Epic, or disk error) — the sourcePromptId fallback below re-sends to
    // the SAME id via chat:external-send, which the renderer independently
    // re-checks against its own live PromptSession store. Deliberate
    // defense-in-depth (main's disk-backed check vs. the renderer's
    // in-memory one can disagree/race), not a redundant duplicate to prune.
    let targetTabId = prd?.sourceTabId || prd?.sourcePromptId || job.epicId || null;
    if (!targetTabId) {
      const jobCwd = job.cwd || null;
      if (jobCwd) {
        const { tabs } = await loadSessions();
        const match = (tabs || []).find((t) => t && t.cwd === jobCwd);
        targetTabId = match?.id || null;
      }
    }
    if (!targetTabId) {
      console.log(`[scheduler] notifyOriginatingTab: no open tab and no Epic for ${job.slug}, skipping`);
      return;
    }

    sendPrompt(targetTabId, message, { origin: 'scheduler', heldKind: 'job-notice' });
  } catch (e) {
    console.error('[scheduler] notifyOriginatingTab error', job?.slug, e);
  }
}

/**
 * The queue actions a report-handler result may ask for, bound to the report's
 * project and Epic.
 */
function reportHandlerActions({ cwd, epicId }, readRows = async () => (await readQueue()).jobs || []) {
  return {
    // No internalMint: these PRDs are model-written, so the cross-Epic duplicate
    // guard and every authoring check apply.
    createPrds: (entries) => prdCreate.createPrdBatch(entries, remote),
    getPrd: async (slug) => {
      const prd = await remote.getPrdParsed(slug, cwd);
      if (!prd.ok) return null;
      return { epicId: prd.frontmatter.sourcePromptId || prd.frontmatter.epicId, body: prd.body };
    },
    updatePrd: (args) => remote.updatePrd(args),
    releasePlan: async ({ validateSlug, accepted, rejected }) => {
      const row = (await readRows()).find((r) => r.slug === validateSlug && r.cwd === cwd);
      if (row?.agentType !== 'validator' || (row.sourcePromptId || row.epicId) !== epicId) {
        throw new Error(`${validateSlug} is not a validator job of this Epic`);
      }
      return planReviewStore.recordPlanRelease({ cwd, epicId, validateSlug, by: 'planner', accepted, rejected });
    },
  };
}

/** Apply the result of a finished report-handler job. Never throws. */
async function harvestReportHandler(job, logPath, { readStructured, sendPrompt, appendEvent }) {
  // A sweep may be sending this very report: let it settle first.
  if (orphanReportSweep) await orphanReportSweep;
  try {
    const entry = chatReportStore.findByHandler(job.slug);
    if (!entry) return;
    const res = await applyReportResult({ job, structured: readStructured(logPath) }, {
      store: chatReportStore, ...reportHandlerActions(entry), sendPrompt: keepUnconfirmedReport(sendPrompt), appendEvent,
    });
    if (res.error) console.error(`[scheduler] harvestReportHandler: ${job.slug} ${res.action} — ${res.error}`);
  } catch (e) {
    console.error('[scheduler] harvestReportHandler error', job?.slug, e);
  }
}

/** Digest lines for one reviewed PRD: its heading, then each finding (pure). */
function planReviewPrdLines(p, note = '') {
  const lines = ['', `${p.prd}: ${p.decision}${note}`];
  for (const f of p.findings) {
    lines.push(`  - [${f.severity}] ${f.check}: ${f.text}`);
    if (f.suggestedEdit) lines.push(`    suggested edit: ${f.suggestedEdit}`);
  }
  return lines;
}

/**
 * Digest text for one harvested plan review (pure). `review` holds the entries
 * still in the plan; `landed` the entries of PRDs that already completed;
 * `running` the slugs in `review` that are running now. `nothingPending`: no
 * reviewed PRD can still start. `afterRelease`: the plan was released before
 * this review arrived. `rowGone`: the validate row left the queue.
 */
function buildPlanReviewDigest({
  validateSlug, round, outcome, review, error, dropped, raw, logPath,
  landed = [], running = [], nothingPending = false, afterRelease = false, rowGone = false,
}) {
  const suffix = outcome === 'late' ? ' (late)' : (afterRelease ? ' (after release)' : '');
  const head = `PLAN REVIEWED${suffix}: ${validateSlug} (round ${round})`;
  if (outcome === 'failed') {
    const text = `${head}\nThe independent review failed (${error || 'no structured output'}) — the plan was released without review (review-failed). Its PRDs are free to dispatch.`;
    if (raw == null) return text;
    // The reviewer DID produce output: hand it over so its findings still reach the architect.
    let body;
    try { body = JSON.stringify(raw, null, 1); } catch { body = String(raw); }
    const cap = 6000;
    if (body.length > cap) body = `${body.slice(0, cap)}\n… (truncated)`;
    return `${text}\nThe reviewer's raw output (unchecked — apply what still matters with scheduler_update_prd)${logPath ? `, full run log: ${logPath}` : ''}:\n${body}`;
  }
  const droppedLine = Array.isArray(dropped) && dropped.length
    ? `\nFindings for ${dropped.join(', ')} were dropped: no longer in the plan (archived or unlinked while the review ran).`
    : '';
  const withFindings = landed.filter((p) => p.findings.length > 0);
  const landedLines = withFindings.length
    ? ['', 'Already landed: these PRDs completed before the review arrived. Their findings need a new fix PRD, because scheduler_update_prd can no longer change them.',
      ...withFindings.flatMap((p) => planReviewPrdLines(p))]
    : [];
  const releasedEarlier = 'The plan was already released before this review arrived, and that release stays as it is.';
  const allStarted = 'Every reviewed PRD has already started, landed or left the plan, so the plan was released automatically.';
  if (outcome === 'ok') {
    let text;
    if (afterRelease) {
      text = `${withFindings.length ? 'Every PRD that has not landed is ok' : 'Every PRD is ok'} and there are no plan findings. ${releasedEarlier}`;
    } else if (nothingPending) {
      text = `${allStarted} There are no plan findings.`;
    } else {
      text = `${withFindings.length ? 'Every PRD still waiting is ok' : 'Every PRD is ok'} and there are no plan findings — the plan was released automatically. Its PRDs are free to dispatch.`;
    }
    return [`${head}\n${text}${droppedLine}`, ...landedLines].join('\n');
  }
  const applyRest = nothingPending
    ? 'Queue a fix PRD for what still matters.'
    : 'Apply what still matters with scheduler_update_prd to the PRDs that have not started.';
  let intro;
  let askRelease = false;
  if (outcome === 'late') {
    intro = `The reviewer was healed after this round was released as review-failed. The plan stays released. ${applyRest}`;
  } else if (afterRelease) {
    intro = `${releasedEarlier} ${applyRest}`;
  } else if (nothingPending) {
    intro = `${allStarted} ${applyRest}`;
  } else if (rowGone) {
    intro = `The plan's validate row is no longer in the queue, so nothing holds its PRDs. ${applyRest}`;
  } else {
    intro = 'The reviewer asks for changes before the PRDs dispatch.';
    askRelease = true;
  }
  const lines = [head, `${intro}${droppedLine}`];
  for (const p of review.prds) {
    lines.push(...planReviewPrdLines(p, running.includes(p.prd)
      ? ' (running: scheduler_update_prd refuses it; queue a fix PRD after it lands)' : ''));
  }
  if (review.planFindings.length) {
    lines.push('', nothingPending ? 'Plan findings (input for a fix PRD):' : 'Plan findings:');
    for (const f of review.planFindings) lines.push(`  - [${f.severity}] ${f.check}: ${f.text}`);
  }
  lines.push(...landedLines);
  if (askRelease) lines.push('', 'Apply the suggested edits with scheduler_update_prd, then call scheduler_release_plan with a one-line reason for each finding you reject.');
  return lines.join('\n');
}

/**
 * resolvePlanReviewTarget — the one lookup from a plan-reviewer job to its plan:
 * the `planReview: 'required'` validator row named by the job's slug
 * (`plan-review-<validate>[-r<n>]`), the review round, and the plan's member
 * rows. Shared by the reviewer spawn (its --json-schema) and harvestPlanReview
 * (its `expected` slugs) so the two sides cannot drift. null when the slug is
 * not a plan-review slug or no validator row resolves. Another Session's row
 * (both carry a sourcePromptId and they differ) never matches, as in
 * planReviewHold.reviewerRowsFor; the job's own Session's row wins over a row
 * that carries none. Never throws.
 * @param {{ slug?: string, cwd?: string, sourcePromptId?: string|null }} job
 * @param {any[]} rows
 */
function resolvePlanReviewTarget(job, rows) {
  if (!job || typeof job.slug !== 'string' || !Array.isArray(rows)) return null;
  const m = /^plan-review-(.+?)(?:-r(\d+))?$/.exec(bareSlug(job.slug));
  if (!m) return null;
  const own = job.sourcePromptId;
  const matches = rows.filter((r) => r && r.agentType === 'validator' && r.planReview === 'required'
    && bareSlug(r.slug) === m[1] && (!r.cwd || r.cwd === job.cwd)
    && (!own || !r.sourcePromptId || r.sourcePromptId === own));
  const validator = (own && matches.find((r) => r.sourcePromptId === own)) || matches[0];
  if (!validator) return null;
  return { validator, round: m[2] ? Number(m[2]) : 1, members: planReviewHold.planMembers(validator, rows) };
}

/**
 * planReviewSchemaForJob — the --json-schema a plan-reviewer spawn passes:
 * PLAN_REVIEW_SCHEMA narrowed to the union of the plan's live members and
 * `prdMembers` (the slugs the job's own PRD asks to review: a member that
 * completed and left the queue is only there), or the base schema (one
 * console.error line) when neither resolves.
 * @param {{ slug?: string, cwd?: string }} job
 * @param {any[]} rows
 * @param {string[]} [prdMembers]
 */
function planReviewSchemaForJob(job, rows, prdMembers = []) {
  const target = resolvePlanReviewTarget(job, rows);
  if (!target && prdMembers.length === 0) {
    console.error('[scheduler] plan-reviewer spawn: no validate row for', job && job.slug, '— using base PLAN_REVIEW_SCHEMA');
    return PLAN_REVIEW_SCHEMA;
  }
  return planReviewSchemaFor([...new Set([...(target ? target.members.map((r) => r.slug) : []), ...prdMembers])]);
}

/**
 * planReviewSchemaForJob with the members read from the PRD file; an unreadable
 * file adds none. A resumed job has no prdPath: its PRD is looked up by slug.
 */
async function planReviewSchemaForSpawn(job, rows, prdPath) {
  let text = null;
  try {
    text = prdPath
      ? await fsp.readFile(prdPath, 'utf8')
      : await readPlanReviewPrdText(job.cwd, job.epicId || job.sourcePromptId, job.slug);
  } catch { /* live members only */ }
  return planReviewSchemaForJob({ ...job, sourcePromptId: job.sourcePromptId || job.epicId }, rows, planReviewScopeFromPrd(text).members);
}

/** Text of a review job's own PRD (live or archived), or null. */
async function readPlanReviewPrdText(cwd, epicId, slug) {
  return (await prdPaths.readEpicPrdTexts(cwd, epicId, [slug])).get(slug) ?? null;
}

/**
 * Which of `slugs` (none has a queue row) ran and completed: the newest history
 * row is `completed` with a runId, or the PRD file sits directly in
 * prds-archived/. A PRD archived by hand has no runId and sits in a
 * timestamped subfolder, so it does not count.
 * @returns {Promise<Set<string>>}
 */
async function landedPlanSlugs(cwd, epicId, slugs) {
  const newest = new Map();
  for (const row of queueHistory.readHistoryFileTailSync(queueStore.projectHistoryPath(cwd))) {
    if (row && !newest.has(row.slug)) newest.set(row.slug, row);
  }
  const files = await prdPaths.readEpicPrdFiles(cwd, epicId, slugs);
  return new Set(slugs.filter((slug) => {
    if (planReviewHold.isLandedRow(newest.get(slug))) return true;
    // The file lookup falls back to a bare-slug match: another PRD's file proves nothing.
    const file = files.get(slug)?.path;
    return !!file && path.basename(file) === `${slug}.md` && path.basename(path.dirname(file)) === 'prds-archived';
  }));
}

/**
 * The plan a finished review job covers: from its validate row, else (the row
 * left the queue) from the job's own PRD. null when neither resolves.
 */
async function resolveHarvestTarget(job, epicId, rows, readPrdText) {
  const target = resolvePlanReviewTarget({ ...job, sourcePromptId: job.sourcePromptId || epicId }, rows);
  if (target) return { validateSlug: target.validator.slug, round: target.round, members: target.members, rowGone: false };
  let text = null;
  try { text = await readPrdText(job.cwd, epicId, job.slug); } catch { text = null; }
  const scope = planReviewScopeFromPrd(text);
  if (!scope.validateSlug) return null;
  const reviewer = planReviewHold.reviewerRowFor({ slug: scope.validateSlug, cwd: job.cwd }, [job]);
  return {
    validateSlug: scope.validateSlug,
    round: reviewer ? reviewer.round : 1,
    members: scope.members.map((slug) => planReviewHold.liveRowFor(slug, rows, job.cwd)).filter(Boolean),
    rowGone: true,
  };
}

/**
 * The reviewer's model for the review record: the log's result-event
 * modelUsage key, else the spawn-resolved model (job row, then run meta).
 */
function resolvePlanReviewModel(job, logPath, deps = {}) {
  let used = null;
  try { used = (deps.readModel || extractModelFromLog)(logPath); } catch { used = null; }
  if (typeof used === 'string' && used) return used;
  if (typeof job.model === 'string' && job.model) return job.model;
  return (deps.readSpawnMeta || readSpawnModelFromMeta)(logPath);
}

/**
 * Why a completed reviewer yielded no structured output, read from its run
 * log's last result event (deps.readResult overrides
 * launchFailure.readLastResultObject). Never throws.
 * @param {string|null|undefined} logPath
 * @param {{ readResult?: (p: string) => any }} [deps]
 * @returns {string}
 */
function noStructuredOutputReason(logPath, deps = {}) {
  if (!logPath) return 'no structured output (no run log path)';
  let parsed = null;
  try { parsed = (deps.readResult || launchFailure.readLastResultObject)(logPath); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return 'no structured output (no parseable result event in the run log)';
  if (!Object.prototype.hasOwnProperty.call(parsed, 'structured_output')) {
    return 'no structured output (result event has no structured_output field)';
  }
  const so = parsed.structured_output;
  if (so === null || typeof so !== 'object' || Array.isArray(so)) {
    const t = so === null ? 'null' : (Array.isArray(so) ? 'array' : typeof so);
    return `no structured output (result event structured_output is ${t}, not an object)`;
  }
  return 'no structured output (run log could not be read at harvest)';
}

/**
 * An all-ok review of a released plan asks nothing of the planner. When its chat
 * is cold, record it as an Epic event and a note for the chat's next turn, with
 * no job and no turn. Returns false when the digest must be delivered instead.
 */
async function noteOkReviewToColdChat({ job, epicId, validateSlug, round, text }, deps = {}) {
  const { env = process.env, isBusy = isTabBusy, readCacheState = readChatCacheState, appendEvent = appendResponseEventIfKnown } = deps;
  const { cwd, slug } = job;
  try {
    const sessionId = epicChatSessionId(cwd, epicId);
    if (env.SM_FRESH_REPORTS === '0' || !sessionId || isBusy(epicId)) return false;
    if (readCacheState({ cwd, claudeSessionId: sessionId })?.cold !== true) return false;
    const summary = `Plan review of ${validateSlug} (round ${round}): every PRD is ok, no findings, and the plan is released.`;
    if (!chatReportStore.openNoted({ cwd, epicId, sessionId, kind: 'reviewed', prompt: text, handlerSlug: slug }, summary)) return false;
  } catch (e) {
    console.error('[scheduler] noteOkReviewToColdChat: delivering the digest instead', slug, e);
    return false;
  }
  // The note is stored, so a failed event must not deliver the digest as well.
  try {
    if (!await appendEvent(cwd, epicId, text, { prdSlug: slug })) console.error('[scheduler] noteOkReviewToColdChat: event not recorded', epicId, slug);
  } catch (e) {
    console.error('[scheduler] noteOkReviewToColdChat: event failed', epicId, slug, e);
  }
  return true;
}

/**
 * harvestPlanReview — a finished plan-reviewer job: parse its structured output,
 * save the round, auto-release an all-ok plan (an unusable review releases as
 * 'review-failed'), and send the planner's Epic ONE digest per (validateSlug,
 * round). Findings on members that already landed are kept, listed apart in the
 * digest, and never decide the outcome. Late path: a round whose digest was 'review-failed' may later get a
 * completed run with valid output; that run saves the review and sends ONE
 * second 'PLAN REVIEWED (late)' digest (no release — the plan already released).
 * The sent round + kind is persisted in the record (`digestSent`) so a restart
 * does not resend. `deps.reportDeps` reaches sendEpicReport and
 * noteOkReviewToColdChat. Never throws.
 */
async function harvestPlanReview(job, epicId, logPath, deps = {}) {
  const store = deps.store || planReviewStore;
  try {
    if (!epicId || !job.cwd || !isSafeEpicId(epicId)) return;
    if (!/^plan-review-/.test(bareSlug(job.slug))) return;
    const rows = (deps.rows || (await readQueue()).jobs || []);
    const target = await resolveHarvestTarget(job, epicId, rows, deps.readPrdText || readPlanReviewPrdText);
    if (!target) {
      console.error('[scheduler] harvestPlanReview: no validate row for', job.slug);
      return;
    }
    const { validateSlug, round, rowGone } = target;
    const prior = store.readPlanReview(job.cwd, epicId, validateSlug);
    // digestSent entries: { round, kind: 'review-failed' | 'reviewed' | 'late' };
    // a bare number (old shape) reads as kind 'reviewed'.
    const sentBefore = (prior && Array.isArray(prior.digestSent) ? prior.digestSent : [])
      .map((e) => (typeof e === 'number' ? { round: e, kind: 'reviewed' } : e))
      .filter((e) => e && typeof e.round === 'number');
    const sentEntry = sentBefore.find((e) => e.round === round);
    if (sentEntry && sentEntry.kind !== 'review-failed') return;
    const late = !!sentEntry;

    const { expected, running, nothingPending } = planReviewHold.openMembers(target.members);
    let structured = null;
    try { structured = (deps.readStructured || extractStructuredOutputFromLog)(logPath); } catch { structured = null; }
    // Only a completed reviewer's output is parsed. A failed or needs_review
    // reviewer takes the review-failed branch below, which releases the plan
    // and sends the digest now instead of waiting for the hold timeout.
    const checked = job.status === 'completed' && structured
      ? parsePlanReview(structured, { expected, dropExtra: true })
      : { ok: false, error: job.status === 'completed' ? noStructuredOutputReason(logPath, deps) : `reviewer ${job.status}` };

    // A review-failed round accepts only a later completed run with valid output.
    if (late && !checked.ok) return;
    let split = { landed: [], removed: [] };
    if (checked.ok && checked.droppedPrds?.length) {
      const rowless = checked.droppedPrds.map((p) => p.prd).filter((slug) => !planReviewHold.liveRowFor(slug, rows, job.cwd));
      let landedSlugs = new Set();
      if (rowless.length) {
        try {
          landedSlugs = new Set(await (deps.landedSlugs || landedPlanSlugs)(job.cwd, epicId, rowless));
        } catch (e) {
          // Unknown: list the findings rather than lose them.
          console.error('[scheduler] harvestPlanReview: landed lookup failed', job.slug, e);
          landedSlugs = new Set(rowless);
        }
      }
      split = planReviewHold.splitDroppedPrds(checked.droppedPrds, { rows, cwd: job.cwd, landedSlugs });
    }
    let outcome;
    let afterRelease = false;
    if (checked.ok) {
      const saved = await store.savePlanReviewResult({
        cwd: job.cwd, epicId, validateSlug, round, reviewer: job.slug,
        runId: job.runId || null, model: resolvePlanReviewModel(job, logPath, deps),
        review: { ...checked.value, prds: [...checked.value.prds, ...split.landed] },
        landed: split.landed.map((p) => p.prd),
      });
      afterRelease = !late && !!(saved?.release || prior?.release);
    }
    if (late) {
      outcome = 'late';
    } else if (checked.ok) {
      outcome = isAllOkPlanReview(checked.value) ? 'ok' : 'amend';
      if (!afterRelease && (outcome === 'ok' || nothingPending)) {
        await store.recordPlanRelease({ cwd: job.cwd, epicId, validateSlug, by: 'auto', accepted: 0 });
      }
    } else {
      outcome = 'failed';
      console.error(`[scheduler] harvestPlanReview: ${job.slug} review-failed — ${checked.error} (log ${logPath})`);
      await store.recordPlanRelease({
        cwd: job.cwd, epicId, validateSlug, by: 'timeout',
        rejected: [{ finding: 'plan-review', reason: 'review-failed', detail: String(checked.error || '') }],
      });
    }

    // Persist the dedupe key (the store's own writes rebuild the record without it).
    const rec = store.readPlanReview(job.cwd, epicId, validateSlug);
    if (rec) {
      const file = store.planReviewPath(job.cwd, epicId, validateSlug);
      assertOpsWrite(file, 'scheduler');
      await writeJsonAtomic(file, { ...rec, digestSent: [
        ...sentBefore.filter((e) => e.round !== round),
        { round, kind: late ? 'late' : (checked.ok ? 'reviewed' : 'review-failed') },
      ] });
    }
    const text = buildPlanReviewDigest({
      validateSlug, round, outcome,
      review: checked.ok ? checked.value : null, error: checked.ok ? null : checked.error,
      dropped: split.removed.map((p) => p.prd), landed: split.landed,
      running, nothingPending, afterRelease, rowGone,
      raw: checked.ok ? null : structured, logPath: checked.ok ? null : logPath,
    });
    const nothingToDo = outcome === 'ok' && !!rec?.release && !split.landed.some((p) => p.findings.length > 0);
    if (nothingToDo && await noteOkReviewToColdChat({ job, epicId, validateSlug, round, text }, deps.reportDeps)) return;
    await sendEpicReport({
      cwd: job.cwd, epicId, kind: 'reviewed', prompt: text,
      extra: { origin: 'scheduler', heldKind: 'scheduler-notice' },
    }, { sendPrompt: deps.sendPrompt, ...deps.reportDeps });
  } catch (e) {
    console.error('[scheduler] harvestPlanReview error', job?.slug, e);
  }
}

// Single-flight guard for flushDueReviewNotices — same shape as
// gateShadowPending above: a module-level flag rather than a class, so two
// triggers landing close together (an auto-resolve skip right next to the
// heartbeat interval) read-modify-write queue.json in series, never racing
// each other over the same rows.
let reviewNoticeFlushPending = null;

/**
 * flushDueReviewNotices() → Promise<void>
 *
 * The only path that still sends a needs_review notice. Reads
 * the live queue, asks reviewNotice.cjs's selectDueReviewNotices which (cwd,
 * Epic, cause) groups have gone quiet — the ladder gave up
 * (needsReviewAutoResolvedSkip) or the hold time passed (holdMsFromEnv) —
 * and sends each group ONE message via formatReviewNotice, passing the
 * tick's own full job list so the message can name any `pending` row the
 * group still blocks.
 *
 * The default sender is appendResponseEventWithReason, which reports WHY a
 * send didn't land instead of collapsing every case to `false`. An injected
 * sender (tests) may still return a plain boolean — `true` is treated as ok,
 * `false` as a refusal with reason `'refused'` — and a sender that throws is
 * treated as reason `'error'`.
 *
 * What each outcome does to reviewNotice.sentAt, per row still at its
 * snapshotted (firstParkedAt, cause) and still needs_review/skipped live:
 *   - ok, or a refusal with any reason OTHER than 'error': stamp sentAt now.
 *     A refusal is logged (today it was silent) but is otherwise treated as
 *     permanent — a deleted Epic or a completed session will never un-refuse
 *     itself, so resending every tick forever would help no one.
 *   - 'error' (an exception, e.g. a disk hiccup): do NOT stamp. Increment
 *     reviewNotice.sendErrors instead, so the next pass retries. Once that
 *     reaches 3, stamp sentAt anyway, set sendFailed: true, and log it —
 *     retry a transient failure, but never loop on it forever.
 * A group with no resolved Epic/cwd never calls the sender at all — same
 * "report only" shape as before — and every row in it is stamped
 * unconditionally, same as a successful send.
 *
 * Single-flight via reviewNoticeFlushPending: a call while one is already in
 * flight returns the SAME promise instead of starting a second pass over the
 * same rows. Never throws — a bad read just leaves the notice for the next
 * pass to retry.
 */
async function flushDueReviewNotices({
  appendResponseEvent = appendResponseEventWithReason,
  now = Date.now(),
} = {}) {
  if (reviewNoticeFlushPending) return reviewNoticeFlushPending;
  reviewNoticeFlushPending = (async () => {
    try {
      const state = await readQueue();
      if (state.unreadable) return;
      const groups = selectDueReviewNotices(state.jobs || [], { now, holdMs: holdMsFromEnv() });
      for (const group of groups) {
        const slugs = new Set(group.jobs.map((j) => j.slug));
        // Snapshot each row's own (firstParkedAt, cause) as it was when THIS
        // message was built — the mutate below only touches a row whose live
        // notice still matches its own snapshot, so a row that re-parked
        // with a new episode between this read and that mutate is left
        // alone rather than wrongly marked sent for a notice that never
        // described it.
        const snapshotBySlug = new Map(group.jobs.map((j) => [
          j.slug,
          { firstParkedAt: j.reviewNotice?.firstParkedAt ?? null, cause: j.reviewNotice?.cause ?? null },
        ]));
        const sentAt = new Date(now).toISOString();
        const stampIfLiveMatches = (s, apply) => {
          for (const j of s.jobs) {
            if (!slugs.has(j.slug) || !j.reviewNotice || j.reviewNotice.sentAt) continue;
            if (j.status !== 'needs_review' && j.status !== 'skipped') continue;
            const snap = snapshotBySlug.get(j.slug);
            if (j.reviewNotice.firstParkedAt !== snap.firstParkedAt || j.reviewNotice.cause !== snap.cause) continue;
            apply(j);
          }
        };

        if (!group.epicId || !group.cwd) {
          console.log(`[scheduler] flushDueReviewNotices: no authoring Epic for ${group.jobs.map((j) => j.slug).join(', ')}, report only`);
          await mutate((s) => {
            stampIfLiveMatches(s, (j) => { j.reviewNotice.sentAt = sentAt; });
          }).catch(() => {});
          continue;
        }

        let outcome;
        try {
          const result = await appendResponseEvent(group.cwd, group.epicId, formatReviewNotice(group, { jobs: state.jobs }), {
            prdSlug: group.jobs[0].slug,
            outcome: 'needs_review',
            validation: 'unvalidated',
            allowInactive: true,
          });
          outcome = typeof result === 'boolean' ? { ok: result, reason: result ? undefined : 'refused' } : result;
        } catch (e) {
          console.error('[scheduler] flushDueReviewNotices appendResponseEvent error', group.epicId, e);
          outcome = { ok: false, reason: 'error' };
        }

        if (!outcome.ok && outcome.reason !== 'error') {
          console.warn(`[scheduler] flushDueReviewNotices: send refused (${outcome.reason}) for ${group.jobs.map((j) => j.slug).join(', ')}`);
        }

        await mutate((s) => {
          stampIfLiveMatches(s, (j) => {
            if (outcome.ok || outcome.reason !== 'error') {
              j.reviewNotice.sentAt = sentAt;
              return;
            }
            const sendErrors = (j.reviewNotice.sendErrors ?? 0) + 1;
            j.reviewNotice.sendErrors = sendErrors;
            if (sendErrors >= 3) {
              j.reviewNotice.sentAt = sentAt;
              j.reviewNotice.sendFailed = true;
              console.error(`[scheduler] flushDueReviewNotices: giving up on ${j.slug} after ${sendErrors} send errors`);
            }
          });
        }).catch(() => {});
      }
    } catch (e) {
      console.error('[scheduler] flushDueReviewNotices error', e);
    } finally {
      reviewNoticeFlushPending = null;
    }
  })();
  return reviewNoticeFlushPending;
}

/** Scan the tail of a job's log for a network-outage signal: the structured
 *  `terminal_reason":"api_error"` field alongside a network-class error
 *  string. This is NOT a real code defect — spawning an auto-fix
 *  investigation for it just burns a second run diagnosing an outage (PRD
 *  543's ENOTFOUND incident, 2026-07-14). Deliberately narrow: only fires on
 *  the structured terminal_reason field, never on ad-hoc "error" text that
 *  legitimately appears in TDD red-phase transcripts. */
function detectNetworkErrorInLog(logPath) {
  try {
    const text = readTail(logPath, 16384);
    if (!text) return false;
    if (!/"terminal_reason":"api_error"/.test(text)) return false;
    return /ENOTFOUND/.test(text)
      || /ECONNREFUSED/.test(text)
      || /ETIMEDOUT/.test(text)
      || /EAI_AGAIN/.test(text)
      || /network is unreachable/i.test(text);
  } catch {
    return false;
  }
}

// Bounded retry cap for transient (signal-kill or network-outage) failures.
// A small constant, not a config knob: the point is that it is impossible to
// loop unboundedly (queueOps.cjs lints for unbounded loops; see the fizzpop
// poll-hang in PRD_AUTHORING.md for why an unbounded retry is a real hazard).
const TRANSIENT_RETRY_CAP = 2;

/**
 * Classify a failed job's outcome as one of: retry it (transient, bounded),
 * fail it without auto-fix (transient but unsafe to retry, or the retry cap
 * is exhausted), or investigate it (a genuine code failure). Pure/no I/O so
 * the transient-vs-terminal boundary can be unit-tested directly rather than
 * only through a live spawnJob run.
 *
 * A 143/137 exit within the idle-watchdog window is a signal-kill transient
 * (external kill, not a real failure — see the call site's long-form
 * rationale). A `terminal_reason:"api_error"` + network-class error
 * (ENOTFOUND etc., detected by detectNetworkErrorInLog) is an outage
 * transient (PRD 543/545 incident) — same bounded-retry treatment, not a
 * second parallel classifier.
 */
function classifyFailureOutcome({ exitCode, networkError, durationMs, transientRetries, newlyDirtyCount, launchError, environmentLimit }) {
  // The run never started (argv too large): not transient, not investigable.
  if (launchError) return { action: 'fail-launch', launchError };
  // The job sandbox refused the run: not a code bug, and an investigation would hit the same wall.
  if (environmentLimit) return { action: 'fail-environment', environmentLimit };
  const signalTransient = (exitCode === 143 || exitCode === 137) && durationMs < IDLE_OUTPUT_KILL_MS;
  const networkTransient = networkError === true;
  const transient = signalTransient || networkTransient;
  if (!transient) return { action: 'investigate' };

  const transientKind = networkTransient ? 'network' : `exit=${exitCode}`;
  const retries = transientRetries ?? 0;
  // A transient failure can still leave partial work on disk (the 543
  // ENOTFOUND run wrote its renderer, then died before committing). Requeuing
  // over that dirt would either re-implement on top of it or conflict with
  // it — refuse and fail instead of silently re-running over orphaned edits.
  if (newlyDirtyCount > 0) {
    return { action: 'fail-dirty', transientKind, newlyDirtyCount };
  }
  if (retries >= TRANSIENT_RETRY_CAP) {
    return { action: 'fail-cap', transientKind, retries };
  }
  return { action: 'retry', transientKind, retries };
}

/**
 * Evidence gathering for the commit-guard's already-satisfied-on-main
 * exemption (PRD 1136): does a commit reachable from the base branch, landed AFTER
 * this job's `queuedAt`, touch a path this PRD itself declares? Scoped to
 * the PRD's own declared paths via declaredPathsForPrd — the same
 * path-extraction computeLooksDone already uses — so an unrelated commit
 * elsewhere in the repo is never credited to this job. The window starts at the
 * earlier valid date of the row's `queuedAt` and the PRD's own `issuedAt` (a
 * re-minted row gets a new queuedAt; issuedAt survives). Returns `[]` (never
 * fabricates evidence) when the PRD names no paths or neither date is valid.
 *
 * The PRD's `# Files` list is the declared change set; the backtick scan is
 * only for PRDs with no Files section.
 *
 * Requires EVERY declared path to have landed, not just one — for legacy PRDs
 * declaredPathsForPrd's regex matches any backtick-quoted path in the PRD's Implementation notes or
 * Acceptance criteria, including a path cited only as context (e.g.
 * `` `src/main/scheduler.cjs:1234` `` pointing at a call site, not a file this
 * PRD's own work touches). Unlike computeLooksDone's identical path-overlap
 * heuristic — which only ever annotates a still-needs_review row for a human
 * to confirm — this check drives an UNATTENDED transition straight to
 * 'completed', so a single incidental hot-file citation must never be
 * sufficient evidence on its own (code-review finding, 2026-09-07: a PRD
 * that cites both its real target file and one hot file purely as context
 * would auto-complete off any unrelated commit touching that hot file).
 * Requiring full coverage of the declared-path set trades recall for safety
 * exactly as this PRD's own constraint demands — a PRD that fails this
 * stricter check still falls back to the existing needs_review park, never
 * a false 'completed'.
 *
 * @returns {Promise<string[]>} full commit SHAs reachable from main, newest first
 */
async function findSatisfyingCommitOnMain(job) {
  if (!job) return [];
  const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
  const paths = declaredPathsForPrd(prdPath);
  if (!paths.length) return [];
  const starts = [job.queuedAt, issuedAtForPrd(prdPath)]
    .map((d) => (d ? Date.parse(d) : NaN))
    .filter((t) => Number.isFinite(t));
  if (!starts.length) return [];
  const since = new Date(Math.min(...starts)).toISOString();
  await gitTreeGuard.fetchAllRefs(job.cwd);
  const baseBranch = job.worktreeBaseBranch || await jobWorktree.resolveDefaultBranch(job.cwd);
  const perPathCommits = await Promise.all(paths.map((p) => landedOnMainSince(job.cwd, since, [p], { baseBranch })));
  if (perPathCommits.some((commits) => commits.length === 0)) return [];
  return landedOnMainSince(job.cwd, since, paths, { baseBranch });
}

/**
 * Commit-guard verdict decision. Pure/no I/O so the false-positive defenses
 * can be unit-tested directly rather than only through a live spawnJob run.
 * Returns the flagged verifyResult replacement, or null if the guard should
 * not fire (any of the defenses below applies).
 *
 * Runs for BOTH shapes of "no commit landed": (a) newlyDirty.length > 0 — the
 * finish protocol's COMMIT step didn't run and left evidence behind — and
 * (b) newlyDirty.length === 0 on a clean tree — the strongest possible silent
 * no-op signal (exitCode 0, no commit, nothing even left dirty; PRD 972's
 * shape). Before PRD 972-followup, case (b) bypassed the guard entirely
 * because the call site only invoked commitGuardVerdict when the working
 * tree was dirty — closed by widening that call site's condition, not by
 * changing this function's four defenses below, which still apply to both
 * shapes identically:
 *   - siblingRunning: on a SHARED tree only — a concurrent job in the same
 *     cwd makes working-tree evidence unreliable in both directions (extra
 *     dirt OR a clean tree that isn't this job's doing). Suppressed by
 *     ranInWorktree: when this job ran in its own git worktree, the
 *     newly-dirty set and the integrated HEAD are attributable to this job
 *     alone regardless of what siblings were doing concurrently in their own
 *     worktrees, so the excuse does not apply (PRD 109 shipped 'completed'
 *     with nothing committed specifically because this carve-out fired
 *     unconditionally during a high-concurrency run).
 *   - jobSelfCommitted: HEAD moved during the run, so the job's deliverable
 *     landed even if dirt (from a concurrent actor) remains.
 *   - legitimateNoOp (COMPLETED_EQUIVALENT_VERDICTS): runVerify.cjs's own
 *     pass_no_commit exemptions (pass_no_commit_already_shipped, etc.)
 *     already independently proved a truthful PASS-with-no-commit is
 *     correct; without this check the commit-guard double-punishes that
 *     same honest no-op (incidents: 655-needs-review-rca-feedback-hook,
 *     672-fix-feedback-session-manager, 2026-07-31).
 *   - isFixPlanJob (zero-edit case only): a fix-plan investigation
 *     (slug ^\d+-fix-) legitimately concluding "the original work already
 *     landed, nothing to change" makes no commit on an already-clean tree —
 *     runVerify.cjs:896 exempts this same shape from ever raising
 *     pass_no_commit in the first place (so its verdict stays 'clean', not a
 *     COMPLETED_EQUIVALENT member — legitimateNoOp alone can't catch it),
 *     which is why this is a distinct exemption. Only applies when
 *     newlyDirty is empty: a fix-plan job that left real dirt behind is
 *     still a genuine finish-protocol violation (incident:
 *     523-fix-bounded-fix-plan-retry, 2026-07-12).
 *   - artifactVerified (zero-edit case only): runVerify.cjs proved a PRD that
 *     DECLARED `deliverable: artifact` wrote its git-excluded artifacts inside
 *     the run window (pass_no_commit_artifact_verified). That verdict is
 *     deliberately NOT blanket-excused via legitimateNoOp (the call site
 *     excludes it) — it stands the guard down only on a clean tree, like the
 *     fix-plan carve-out, so stray uncommitted tracked edits still park as
 *     uncommitted_changes.
 */
function commitGuardVerdict({ newlyDirty, siblingRunning, ranInWorktree, jobSelfCommitted, legitimateNoOp, isFixPlanJob, artifactVerified, verifyResult, salvagePatch }) {
  if ((siblingRunning && !ranInWorktree) || jobSelfCommitted || legitimateNoOp) return null;
  const dirty = newlyDirty || [];
  if (dirty.length === 0 && (isFixPlanJob || artifactVerified)) return null;

  const carried = [...(verifyResult?.annotations ?? [])];
  if (verifyResult && verifyResult.verdict !== 'clean') {
    carried.push({ verdict: verifyResult.verdict, reason: verifyResult.reason });
  }

  if (dirty.length === 0) {
    return {
      verdict: 'silent_no_op',
      reason: 'finish protocol incomplete: run exited 0, made no commit, and left the working tree exactly as it started — no evidence any work was done',
      downgradeTo: 'needs_review',
      annotations: carried.length ? carried : undefined,
    };
  }

  const sample = dirty.slice(0, 3).join(', ');
  const salvageNote = salvagePatch ? ` — recoverable from salvage patch ${salvagePatch}` : '';
  return {
    verdict: 'uncommitted_changes',
    reason: `finish protocol incomplete: ${dirty.length} uncommitted file(s) left in working tree (e.g. ${sample})${salvageNote}`,
    downgradeTo: 'needs_review',
    annotations: carried.length ? carried : undefined,
    // The exact dirty-path list, persisted on the job row (see the
    // commit-guard call site) so a later resume-recovery attempt
    // (selectResumeRecoveryTarget) can name these paths without re-running
    // `git status` against a tree that may have moved on since.
    dirtyPaths: dirty,
  };
}

// Every path list this job leaves attributed on the row is capped here so a
// pathological run (thousands of newly-dirty files) never bloats queue.json
// or history.jsonl — the count is still recorded in full via leftoverCount,
// only the displayed sample is capped.
const LEFTOVER_PATHS_CAP = 50;

/**
 * Pure: turn a newly-dirty path list (or null, meaning "couldn't tell" —
 * never "left nothing") into the `leftoverPaths`/`leftoverCount`/
 * `leftoverPathsTruncated` triple stamped on a terminal job row, or null when
 * there is nothing to attribute (empty list, or the list itself is
 * unavailable). One shape for both the worktree-leftover path and the
 * in-place baseline-delta path — see this function's callers in spawnJob and
 * reapDeadRunningJobs, both of which diff against a persisted pre-run
 * baseline so a human's or a sibling's pre-existing WIP is never
 * misattributed to this job.
 */
function leftoverFieldsFrom(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return null;
  const fields = {
    leftoverPaths: paths.slice(0, LEFTOVER_PATHS_CAP),
    leftoverCount: paths.length,
  };
  if (paths.length > LEFTOVER_PATHS_CAP) fields.leftoverPathsTruncated = true;
  return fields;
}

/** Stamps (or clears) the leftover-attribution fields on a job row in place. */
function applyLeftoverFields(row, paths) {
  delete row.leftoverPaths;
  delete row.leftoverCount;
  delete row.leftoverPathsTruncated;
  const fields = leftoverFieldsFrom(paths);
  if (fields) Object.assign(row, fields);
}

// Same bloat concern as LEFTOVER_PATHS_CAP, applied to the PRE-run dirty
// snapshot (foreign WIP the job did not create) instead of the post-run
// leftover delta.
const PRE_RUN_DIRTY_PATHS_CAP = 200;

/**
 * Pure: cap a dirty-path list at PRE_RUN_DIRTY_PATHS_CAP, appending a
 * `+N more` marker entry when truncated, so queue.json/history.jsonl never
 * take on an unbounded row for a pathologically dirty shared tree. Returns
 * [] for null/empty input (never null) — callers gate storage/prompt
 * injection on `.length` the same way carriedPaths already does.
 */
function capDirtyPaths(paths, cap = PRE_RUN_DIRTY_PATHS_CAP) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  if (paths.length <= cap) return paths.slice();
  return [...paths.slice(0, cap), `+${paths.length - cap} more`];
}

// Stable, machine-greppable delimiter — a downstream PRD (verifier scoring
// foreign-WIP test failures separately) greps the executor log for this
// exact marker, so its text must never be reworded casually.
const FOREIGN_WIP_DELIMITER = '--- FOREIGN WORKING-TREE STATE (not your work) ---';
const FOREIGN_WIP_END_DELIMITER = '--- END FOREIGN WORKING-TREE STATE ---';

const FOREIGN_WIP_SECTION_MAX_BYTES = 16 * 1024;
const FOREIGN_WIP_SUMMARY_RESERVE_BYTES = 1024;
const FOREIGN_WIP_OMITTED_SENTENCE = 'The omitted paths are just as foreign: do not stage, commit, revert, or stash them either.';

/**
 * Pure: bound a foreign-WIP path list by count (PRE_RUN_DIRTY_PATHS_CAP) and
 * bytes. A trailing capDirtyPaths `+N more` marker is never listed; its N is
 * added to omittedCount. Omitted real paths are grouped by parent directory.
 * `fixedBytes` = byte length of the section's fixed sentences/delimiters.
 */
function limitForeignWipPaths(paths, fixedBytes = 0) {
  const all = Array.isArray(paths) ? paths.filter(Boolean) : [];
  let omittedCount = 0;
  if (all.length && /^\+\d+ more$/.test(all[all.length - 1])) {
    omittedCount += Number(all.pop().slice(1).split(' ')[0]);
  }
  const budget = FOREIGN_WIP_SECTION_MAX_BYTES - fixedBytes - FOREIGN_WIP_SUMMARY_RESERVE_BYTES;
  const listed = [];
  let used = 0;
  let i = 0;
  for (; i < all.length && listed.length < PRE_RUN_DIRTY_PATHS_CAP; i++) {
    const lineBytes = Buffer.byteLength(`  ${all[i]}\n`, 'utf8');
    if (used + lineBytes > budget) break;
    used += lineBytes;
    listed.push(all[i]);
  }
  const byDir = new Map();
  for (; i < all.length; i++) {
    const slash = all[i].lastIndexOf('/');
    const dir = slash >= 0 ? all[i].slice(0, slash + 1) : '(repo root)';
    byDir.set(dir, (byDir.get(dir) || 0) + 1);
    omittedCount += 1;
  }
  const omittedByDir = [...byDir.entries()].sort((x, y) => y[1] - x[1]);
  return { listed, omittedCount, omittedByDir };
}

function foreignWipSummaryLine(omittedCount, omittedByDir) {
  const fmt = (n) => n.toLocaleString('en-US');
  const clip = (d) => (d.length > 120 ? `${d.slice(0, 117)}...` : d);
  const top = omittedByDir.slice(0, 5);
  const parts = top.map(([d, n]) => `${fmt(n)} under ${clip(d)}`);
  const rest = omittedByDir.slice(5).reduce((sum, [, n]) => sum + n, 0);
  if (rest > 0) parts.push(`${fmt(rest)} elsewhere`);
  const tail = parts.length ? `: ${parts.join(', ')}` : '';
  return `  ... and ${fmt(omittedCount)} more path(s) not listed${tail}`;
}

/**
 * Pure: build the executor-prompt section warning about pre-existing dirty
 * paths this job does not own — either base WIP carried into an isolated
 * worktree (PRD 1094's carriedPaths, checked first since it's the more
 * specific/authoritative case) or the raw pre-run dirty snapshot of a shared
 * (non-isolated) tree. Returns '' when both lists are empty so a clean spawn
 * produces a byte-identical prompt to before this section existed. Both
 * branches are bounded by count and bytes (FOREIGN_WIP_SECTION_MAX_BYTES).
 */
function buildForeignWipSection({ preRunDirtyPaths, carriedPaths } = {}) {
  const carried = Array.isArray(carriedPaths) ? carriedPaths.filter(Boolean) : [];
  const dirty = Array.isArray(preRunDirtyPaths) ? preRunDirtyPaths.filter(Boolean) : [];
  if (!carried.length && !dirty.length) return '';
  const isCarried = carried.length > 0;
  const head = isCarried
    ? [
        FOREIGN_WIP_DELIMITER,
        'This job is running in an isolated git worktree, but the following paths carry uncommitted base-tree work-in-progress that was carried into this checkout so the tree is self-consistent. The authoritative copy of these files lives in the MAIN tree, not this worktree.',
        'These files were already modified before this job started. They are NOT this job\'s work:',
      ]
    : [
        FOREIGN_WIP_DELIMITER,
        'This job is running in a SHARED working tree (not isolated in its own worktree). The following paths were already modified when this job started:',
      ];
  const tailLines = isCarried
    ? ['Do not stage, commit, revert, or stash these paths. A test failure confined to these paths is not this job\'s regression.', FOREIGN_WIP_END_DELIMITER]
    : ['These files are NOT this job\'s work. Do not stage, commit, revert, or stash them. A test failure confined to these paths is not this job\'s regression.', FOREIGN_WIP_END_DELIMITER];
  const fixedBytes = Buffer.byteLength([...head, ...tailLines, FOREIGN_WIP_OMITTED_SENTENCE].join('\n'), 'utf8') + 8;
  const { listed, omittedCount, omittedByDir } = limitForeignWipPaths(isCarried ? carried : dirty, fixedBytes);
  const omitted = omittedCount > 0
    ? [foreignWipSummaryLine(omittedCount, omittedByDir), FOREIGN_WIP_OMITTED_SENTENCE]
    : [];
  return [...head, ...listed.map((p) => `  ${p}`), ...omitted, ...tailLines].join('\n');
}

// A job whose validated BLOCKED_BY_FOREIGN_WIP claim keeps recurring against
// the same sibling WIP is not making progress by re-firing forever — cap the
// auto-requeue cycle and hand it to a human instead, naming the paths that
// never went clean. Matches TRANSIENT_RETRY_CAP's "bounded self-heal, then
// escalate" shape.
const FOREIGN_WIP_BLOCK_STREAK_LIMIT = 3;

/**
 * Pure: validate an executor's BLOCKED_BY_FOREIGN_WIP claim against the exact
 * foreign-WIP manifest THIS job was disclosed at dispatch time
 * (preRunDirtyPaths / carriedPaths — PRD 1105). Every claimed path must be a
 * member of that manifest; a path the job was never told was foreign cannot
 * be laundered into a block, whether that's a genuine regression the
 * executor is trying to dodge or an honest mistake. `job` is any object
 * carrying those two array fields (the live queue row at finalize time).
 *
 * Returns `ok: false` for an empty claim too — a BLOCKED_BY_FOREIGN_WIP
 * verdict with no FOREIGN_WIP_PATHS evidence at all is exactly as
 * unsubstantiated as one naming an unlisted path.
 */
function validateForeignWipBlockClaim(claimedPaths, job) {
  const manifest = new Set([
    ...(Array.isArray(job?.preRunDirtyPaths) ? job.preRunDirtyPaths : []),
    ...(Array.isArray(job?.carriedPaths) ? job.carriedPaths : []),
  ]);
  const claimed = Array.isArray(claimedPaths) ? claimedPaths.filter(Boolean) : [];
  const validPaths = claimed.filter((p) => manifest.has(p));
  const invalidPaths = claimed.filter((p) => !manifest.has(p));
  return { ok: claimed.length > 0 && invalidPaths.length === 0, validPaths, invalidPaths };
}

/**
 * Auto-requeue jobs parked 'skipped' with a validated BLOCKED_BY_FOREIGN_WIP
 * verdict once none of the paths that blocked them are still dirty in their
 * own `cwd` — so a sibling job landing its commit (or a human resolving their
 * own WIP) resumes the blocked job with no human action needed, on the very
 * next reconcile() pass. `getDirtyPaths` is injectable (defaults to the real
 * `uncommittedChanges` git-status wrapper) so this is unit-testable without a
 * real git repo. Mutates eligible jobs in place via transitionJob; returns
 * nothing.
 */
async function requeueForeignWipBlockedJobs(jobs, { getDirtyPaths = gitTreeGuard.uncommittedChanges } = {}) {
  const candidates = (Array.isArray(jobs) ? jobs : []).filter(
    (j) => j && j.status === 'skipped' && j.blockedByForeignWip === true,
  );
  for (const job of candidates) {
    const blockedPaths = Array.isArray(job.foreignWipBlockedPaths) ? job.foreignWipBlockedPaths : [];
    if (!blockedPaths.length) continue;
    const dirty = await getDirtyPaths(job.cwd);
    if (dirty === null) continue; // non-git cwd or git error — best-effort, leave parked
    const dirtySet = new Set(dirty);
    const stillDirty = blockedPaths.filter((p) => dirtySet.has(p));
    if (stillDirty.length === 0) {
      // resetJobFields (not a bare transitionJob) so the row re-enters
      // 'pending' with none of the blocked run's stale exitCode/error/
      // verifierVerdict/finishedAt/leftoverPaths left on it for a viewer to
      // misread against the new 'pending' status — same reasoning as every
      // other terminal->pending path in this file. force:true is required
      // here: resetJobFields refuses skipped->pending without it.
      resetJobFields(job, `foreign WIP cleared (was blocked on: ${blockedPaths.join(', ')}) — auto-requeued`, {
        source: 'reconcile-foreign-wip-clear',
        force: true,
      });
    }
  }
}


/**
 * Short deterministic preamble for a resume-recovery dispatch — NEVER the
 * original PRD body (the resumed session already has that in its own
 * conversation history; re-embedding it would just waste context and risk
 * contradicting whatever state the session actually left behind). Names the
 * exact paths recorded on the parked job row so the resumed run can verify
 * them on disk before trusting them, rather than re-deriving them itself.
 */
/**
 * Prompt for a session resumed after the owner approved a tool-risk 'confirm'
 * request (toolClearance.cjs). The session already holds its PRD; this only
 * says that ONE exact call (same arguments) is now cleared, once.
 */
function buildConfirmationResumePreamble({ tool, summary }) {
  const what = summary && summary !== tool ? `${tool}: ${summary}` : tool;
  return `CONFIRMATION APPROVED: the owner approved the call your previous run in this same session was refused as 'pending confirmation' — \`${what}\`. This is a continuation of that same session, not a new task.

Run that call again now with EXACTLY the same arguments: it is cleared for ONE use only. A call with any different argument is refused again, and a second use is refused too. Then finish the rest of the work and follow the SCHEDULER FINISH PROTOCOL from your original prompt (verify, commit your own paths, end with the SCHEDULER_VERDICT line).
`;
}

/**
 * Prompt for a session continued after a human interrupt (remote.interruptJob
 * → remote.continueJob). The session already holds its PRD and everything it
 * did before the stop; this only says it was paused, not failed.
 * @param {{ dirtyPaths?: string[], salvagePatch?: string | null, message?: string | null }} args
 */
function buildInterruptContinuePreamble({ dirtyPaths, salvagePatch, message } = {}) {
  const paths = Array.isArray(dirtyPaths) ? dirtyPaths : [];
  const pathBlock = paths.length
    ? `\nThese path(s) were uncommitted when the run stopped:\n${paths.map((p) => `- ${p}`).join('\n')}\n`
    : '';
  const salvageLine = salvagePatch
    ? `A patch of that uncommitted work was saved at: ${salvagePatch} — apply it if any of those paths are missing from the working tree.\n`
    : '';
  const note = typeof message === 'string' && message.trim() ? `\nThe owner adds: ${message.trim()}\n` : '';
  return `CONTINUE AFTER INTERRUPT: the owner stopped your previous run in this same session and has now asked you to continue. This is the same session and the same task, not a new one — do not restart from scratch.
${pathBlock}${salvageLine}${note}
Run \`git status\` first and check what is already on disk, then finish the remaining work and follow the SCHEDULER FINISH PROTOCOL from your original prompt (verify, commit your own paths, end with the SCHEDULER_VERDICT line).
`;
}

function buildResumeRecoveryPreamble({ dirtyPaths, salvagePatch }) {
  const pathList = dirtyPaths.map((p) => `- ${p}`).join('\n');
  const salvageLine = salvagePatch
    ? `\nA salvage patch of this work was also captured at: ${salvagePatch} — apply it if any of the paths above are missing from the working tree.\n`
    : '';
  return `RESUME RECOVERY: your previous run in this same session left uncommitted work on disk and exited before the finish protocol's COMMIT step ran. This is a continuation of that same session, not a new task — do not restart from scratch.

The following path(s) were recorded as uncommitted when this job was parked for review:
${pathList}
${salvageLine}
Do the following now:
1. Run \`git status\` and verify each path above is present on disk and reflects your intended work. If a path is missing, investigate before recreating it — don't blindly redo work that may already be committed or salvaged elsewhere.
2. Run the project's verification gate (typecheck/lint/tests) in the FOREGROUND — wait for it to finish and read its real exit code before proceeding. Do not background it.
3. If the gate is green, stage exactly the paths you created or modified for this work and commit them: \`git add <path> [<path>...] && git commit -m "<type>(<scope>): <summary>"\`.
4. If the gate is red, fix it, then commit.

As the LAST LINE of your final result text, emit exactly one of:
  SCHEDULER_VERDICT: PASS
  SCHEDULER_VERDICT: FAIL <one-line reason>
Print PASS only once the commit above has actually landed.`;
}

/**
 * Stamps integrateBranch's failure subtype (`failureKind`) and conflicted
 * paths onto a job row at finalize; clears both when there is no failure so
 * a re-run never carries a stale subtype. Plain JSON values only.
 */
function stampIntegrationFailure(row, integration) {
  if (integration && integration.failureKind) {
    row.integrationFailureKind = integration.failureKind;
    if (Array.isArray(integration.conflictedPaths)) row.integrationConflictPaths = integration.conflictedPaths;
    else delete row.integrationConflictPaths;
    if (integration.baseHeadSha) row.integrationBaseHeadSha = integration.baseHeadSha;
    else delete row.integrationBaseHeadSha;
    if (integration.expectedBranch) row.integrationExpectedBranch = integration.expectedBranch;
    else delete row.integrationExpectedBranch;
    if (integration.actualBranch) row.integrationActualBranch = integration.actualBranch;
    else delete row.integrationActualBranch;
    if (integration.baseRewritten) row.integrationBaseRewritten = true;
    else delete row.integrationBaseRewritten;
  } else {
    delete row.integrationFailureKind;
    delete row.integrationConflictPaths;
    delete row.integrationBaseHeadSha;
    delete row.integrationExpectedBranch;
    delete row.integrationActualBranch;
    delete row.integrationBaseRewritten;
  }
}


/**
 * Resolves the current HEAD once per distinct cwd for a pass. Returns a
 * `(job) => sha|null` lookup over `jobs`; the memo lives only as long as the
 * returned closure. O(distinct cwds) git calls, not O(jobs).
 */
async function resolveHeadShasForPass(jobs) {
  const byCwd = new Map();
  for (const j of jobs || []) {
    if (!j || j.status !== 'needs_review' || !reviewLadder.isHeadSensitiveFailureKind(j.integrationFailureKind)) continue;
    const cwd = j.cwd || DEFAULT_PROJECT_CWD;
    if (!byCwd.has(cwd)) byCwd.set(cwd, gitTreeGuard.gitHead(cwd));
  }
  const resolved = new Map();
  for (const [cwd, p] of byCwd) resolved.set(cwd, await p);
  return (j) => (j && resolved.get(j.cwd || DEFAULT_PROJECT_CWD)) || null;
}


/**
 * Perform an already-selected mechanical recovery (selectMechanicalRecoveryTarget
 * above) — a direct re-attempt of integrateBranch against the job's preserved
 * branch, never a fresh `claude -p` dispatch. On success the job transitions
 * needs_review -> completed and its verifierVerdict is cleared; the branch,
 * now merged, is deleted like any other successfully-integrated job branch.
 * On failure (including a branch that no longer exists — already deleted or
 * already merged) the job stays needs_review, mechanicalRecoveryAttempted is
 * stamped, and the retry's own failure text is appended to `error`. Either
 * way mechanicalRecoveryAttempted is stamped in this SAME mutate, so a crash
 * between the git call returning and this mutate landing simply repeats an
 * idempotent git operation on the next pass rather than leaving the job
 * re-eligible forever.
 */
async function performMechanicalRecovery(job, target) {
  const integration = await jobWorktree.integrateJobBranch({
    cwd: target.cwd, branch: target.branch, slug: target.slug, carriedPaths: target.carriedPaths, baseBranch: target.baseBranch, allowRefLanding: true,
    // The branch's fork point, so a base rebased since the failure replays only
    // the job's own commits. Older rows fall back to the branch reflog.
    forkSha: typeof jobWorktree.resolveForkSha === 'function'
      ? await jobWorktree.resolveForkSha({ cwd: target.cwd, branch: target.branch, recorded: target.forkSha })
      : null,
  });
  if (integration.ok) {
    await jobWorktree.cleanupJobWorktree({ cwd: target.cwd, dir: undefined, branch: target.branch, keepBranch: false });
  }
  let becameCompleted = false;
  await mutate((s) => {
    const j = s.jobs.find((x) => x.slug === job.slug);
    if (!j) return;
    j.mechanicalRecoveryAttempted = true;
    if (integration.ok) {
      if (integration.viaRef) j.landedCommit = integration.sha;
      if (transitionJob(j, 'completed', {
        reason: `mechanical recovery: ${target.branch} re-integrated successfully`,
        source: 'scheduler:mechanicalRecovery',
      })) {
        delete j.verifierVerdict;
        j.exitCode = 0;
        j.error = null;
        becameCompleted = true;
      }
    } else {
      const pointer = `Mechanical recovery retry failed: ${integration.reason}`;
      j.error = j.error ? `${j.error}\n${pointer}` : pointer;
    }
  });
  if (integration.ok) {
    if (integration.viaRef) {
      console.log(`[scheduler] mechanical-recovery: ${job.slug} landed onto the base ref directly; the main checkout was busy on another branch and was never touched.`);
    }
    console.log(`[scheduler] mechanical-recovery: ${job.slug} → completed (branch ${target.branch} re-integrated)`);
    if (becameCompleted) await prdPaths.archiveCompletedPrd(job.slug, job.cwd);
  } else {
    console.error(`[scheduler] mechanical-recovery: ${job.slug} → retry failed: ${integration.reason}`);
  }
}

// Delegates to the shared gitExec.execGit (gitExec.cjs has zero requires of
// scheduler.cjs/gitWorktree.cjs, so no cycle) — semantics match: execFile
// with an argv array, same timeout default, same env-merge-over-process.env.
function execGitAt(cwd, args, { env, timeout = 20_000 } = {}) {
  return sharedGitExec.execGit(cwd, args, { timeout, env });
}

async function pathExistsInTree(cwd, treeish, p) {
  try {
    await execGitAt(cwd, ['cat-file', '-e', `${treeish}:${p}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * resolveLandedCommitEvidence(cwd, sha, sinceIso) → Promise<boolean>
 *
 * Bounded, non-fatal proof that `sha` is a real, resolvable commit in the
 * repo at `cwd`, committed no earlier than `sinceIso` — `git cat-file -e
 * <sha>^{commit}` plus a `git log -1 --format=%cI` timestamp check, both via
 * execGitAt's existing spawn+timeout bound (never shell:true, never an
 * unbounded execSync). This is the evidence gate reapDeadRunningJobs (PRD:
 * reaper must consult completion evidence) adds ahead of stamping a reaped
 * row 'failed': a landedCommit field being non-empty is not proof by itself
 * (job 1192 had one and still got reaped 'failed') — only a git-verified
 * resolution is.
 *
 * The timestamp bound matters because `landedCommit` deliberately survives
 * resetJobFields (see the comment there) so a re-fired run can consult it as
 * priorLandedCommit — which means a STALE landedCommit from an earlier
 * dispatch of the same slug can still be sitting on the row when a LATER
 * dispatch dies for real. Without `sinceIso`, that stale-but-real sha would
 * satisfy `cat-file -e` and wrongly promote a genuine failure to
 * 'completed'. Passing the current dispatch's `row.startedAt` as `sinceIso`
 * closes that: only a commit landed during THIS run counts as evidence.
 *
 * `cwd` is normalized through opsOwnership's resolveProjectRoot first (the
 * same "never trust a raw agent cwd" reasoning delegationReadiness.cjs
 * already relies on) so a row reaped while its cwd is an ephemeral worktree
 * checkout resolves the commit against the real project root instead.
 *
 * Never throws: a missing sha, a resolveProjectRoot failure (ephemeral cwd,
 * thrown error), a spawn failure, a timeout, or a cwd that no longer exists
 * on disk all resolve to `false` — the caller's safe default is 'failed',
 * exactly like today, whenever this can't positively prove landing.
 */
async function resolveLandedCommitEvidence(cwd, sha, sinceIso) {
  if (!sha || typeof sha !== 'string') return false;
  try {
    const root = resolveProjectRoot(cwd);
    await execGitAt(root, ['cat-file', '-e', `${sha}^{commit}`], { timeout: 10_000 });
    if (sinceIso) {
      const since = new Date(sinceIso).getTime();
      if (Number.isFinite(since)) {
        const committedIso = (await execGitAt(root, ['log', '-1', '--format=%cI', sha], { timeout: 10_000 })).trim();
        const committedAt = new Date(committedIso).getTime();
        // A commit dated before this dispatch even started can only be a
        // stale sha surviving from an earlier life of the row — never
        // evidence that THIS dispatch landed anything.
        if (Number.isFinite(committedAt) && committedAt < since) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}


/**
 * Commit exactly `paths` (must already be dirty on disk) onto a dedicated
 * `sm-salvage/<slug>` ref, built from `headBefore` (or current HEAD when
 * unavailable) via a THROWAWAY `GIT_INDEX_FILE` — never touches the live
 * index, never moves the checked-out branch — then restores those paths to
 * match that baseline commit's tree, so the shared working tree returns to
 * its pre-run state. This is deliberately NOT `git stash` (the destructive-
 * git guard blocks stash on a shared tree, and a stash nobody restores
 * strands the work invisibly — see standards.md).
 *
 * Never throws: any git failure, or a non-git cwd, aborts the WHOLE attempt
 * with the tree untouched (no partial restore) — restore only ever runs
 * after the salvage ref/commit has safely landed, so a failure there leaves
 * the data recoverable from the ref even though the tree stayed dirty.
 * A path no longer dirty on disk (already committed, or reverted since) is
 * skipped, never force-restored.
 */
async function quarantineLeftovers({ cwd, slug, paths, headBefore }) {
  if (!cwd || !slug || !Array.isArray(paths) || paths.length === 0) {
    return { ok: false, reason: 'no cwd/slug/paths given' };
  }
  let baseline = headBefore || null;
  try {
    if (!baseline) {
      baseline = (await execGitAt(cwd, ['rev-parse', 'HEAD'])).trim();
    }
    if (!baseline) return { ok: false, reason: 'could not resolve a baseline commit (non-git cwd?)' };

    const dirtyNowRaw = await execGitAt(cwd, ['status', '--porcelain', '--', ...paths]);
    const dirtyNow = new Set(gitTreeGuard.parsePorcelain(dirtyNowRaw));
    const toQuarantine = paths.filter((p) => dirtyNow.has(p));
    const skippedPaths = paths.filter((p) => !dirtyNow.has(p));
    if (!toQuarantine.length) {
      return { ok: true, ref: null, commit: null, quarantinedPaths: [], skippedPaths };
    }

    const tmpIndex = path.join(os.tmpdir(), `sm-salvage-index-${slug}-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: tmpIndex };
    let treeSha;
    let commitSha;
    try {
      await execGitAt(cwd, ['read-tree', baseline], { env });
      for (const p of toQuarantine) {
        if (fs.existsSync(path.join(cwd, p))) {
          await execGitAt(cwd, ['add', '--', p], { env });
        } else {
          await execGitAt(cwd, ['rm', '--cached', '--ignore-unmatch', '--', p], { env });
        }
      }
      treeSha = (await execGitAt(cwd, ['write-tree'], { env })).trim();
      commitSha = (await execGitAt(cwd, ['commit-tree', treeSha, '-p', baseline, '-m', `salvage: leftover changes from ${slug}`], { env })).trim();
    } catch (e) {
      return { ok: false, reason: `git command failed while building the salvage commit: ${(e && (e.stderrText || e.message)) || e}` };
    } finally {
      await fsp.rm(tmpIndex, { force: true }).catch(() => {});
    }

    const ref = `sm-salvage/${slug}`;
    try {
      await execGitAt(cwd, ['update-ref', `refs/heads/${ref}`, commitSha]);
    } catch (e) {
      return { ok: false, reason: `git command failed updating ${ref}: ${(e && (e.stderrText || e.message)) || e}` };
    }

    // The salvage commit is safely landed at this point — a failure from here
    // on is reported with the ref/commit still attached so nothing looks lost
    // even if the tree itself couldn't be fully restored.
    try {
      const inBaseline = [];
      const notInBaseline = [];
      for (const p of toQuarantine) {
        // eslint-disable-next-line no-await-in-loop
        if (await pathExistsInTree(cwd, baseline, p)) inBaseline.push(p); else notInBaseline.push(p);
      }
      if (inBaseline.length) {
        await execGitAt(cwd, ['checkout', baseline, '--', ...inBaseline]);
      }
      if (notInBaseline.length) {
        await execGitAt(cwd, ['reset', '--', ...notInBaseline]).catch(() => {});
        for (const p of notInBaseline) {
          // eslint-disable-next-line no-await-in-loop
          await fsp.rm(path.join(cwd, p), { force: true });
        }
      }
    } catch (e) {
      return {
        ok: false,
        ref,
        commit: commitSha,
        reason: `salvage commit landed at ${ref} (${commitSha}) but restoring the working tree failed: ${(e && (e.stderrText || e.message)) || e}`,
      };
    }

    return { ok: true, ref, commit: commitSha, quarantinedPaths: toQuarantine, skippedPaths };
  } catch (e) {
    return { ok: false, reason: `git command failed: ${(e && (e.stderrText || e.message)) || e}` };
  }
}

/**
 * Perform an already-selected quarantine (job.leftoverQuarantineAttempted
 * must already be true, stamped by the caller) and persist the outcome onto
 * the job row: `quarantinedTo`/`quarantinedCommit`/`quarantinedPaths` on
 * success, plus a one-line pointer appended to `error` naming the ref so a
 * human can recover with a single named command
 * (`git show sm-salvage/<slug>`). The belt-and-braces `salvagePatch` (when
 * present) is referenced alongside it, never removed. On failure, only a
 * diagnostic is appended — the job row's dirt-describing fields are left as
 * they were, since the tree itself was left untouched (or, for a
 * restore-only failure, the salvage ref is still named in the note).
 *
 * `headBefore`, when the caller has it fresh (spawnJob's own finalize still
 * has the local `guardHeadBefore` in scope for the run that just parked —
 * the same value is deleted off the job ROW earlier in that same finalize),
 * is used as the salvage ref's baseline commit; otherwise (the periodic
 * reverifyNeedsReview pass, re-discovering an already-parked row) this falls
 * back to the current HEAD inside quarantineLeftovers itself.
 */
async function performLeftoverQuarantine(job, paths, headBefore = null) {
  const result = await quarantineLeftovers({
    cwd: job.cwd || DEFAULT_PROJECT_CWD,
    slug: job.slug,
    paths,
    headBefore: headBefore || job.guardHeadBefore || null,
  });
  await mutate((s) => {
    const j = s.jobs.find((x) => x.slug === job.slug);
    if (!j) return;
    if (result.ok && Array.isArray(result.quarantinedPaths) && result.quarantinedPaths.length) {
      j.quarantinedTo = result.ref;
      j.quarantinedCommit = result.commit;
      j.quarantinedPaths = capDirtyPaths(result.quarantinedPaths);
      const salvageNote = j.salvagePatch ? `; salvage patch also at ${j.salvagePatch}` : '';
      const pointer = `Leftovers quarantined to ${result.ref} (commit ${result.commit}) — recover via \`git show ${result.ref}\`${salvageNote}`;
      j.error = j.error ? `${j.error}\n${pointer}` : pointer;
      console.log(`[scheduler] ${job.slug}: quarantined ${result.quarantinedPaths.length} leftover path(s) to ${result.ref} (${result.commit})`);
    } else if (!result.ok) {
      const pointer = `Leftover quarantine failed: ${result.reason}`;
      j.error = j.error ? `${j.error}\n${pointer}` : pointer;
      console.error(`[scheduler] ${job.slug}: leftover quarantine failed: ${result.reason}`);
    }
  });
}

// A headless `claude -p` run has no later turn. A tool that waits for a
// later turn (ScheduleWakeup, the Cron tools, Monitor) or for a human
// (AskUserQuestion, plan mode) stalls the run: it ends with no commit and no
// verdict, and the job parks in needs_review. EnterWorktree/ExitWorktree wait
// on a worktree handoff that never comes back in a headless run either.
// Agent and Skill stay allowed: the finish protocol runs /code-review and
// /security-review, both of which dispatch sub-agents.
const HEADLESS_DISALLOWED_TOOLS = Object.freeze([
  'ScheduleWakeup',
  'CronCreate',
  'CronDelete',
  'CronList',
  'Monitor',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
]);

/**
 * Pure argv builder for a `claude -p` child spawn, shared so the
 * resume-vs-fresh-session choice is made in exactly one place. `resume`
 * selects `--resume <sessionId>` (reconnect) INSTEAD of `--session-id
 * <sessionId>` (mint) — the two flags are mutually exclusive, never both.
 * `--model` is always explicit (never left to the CLI's drifting default —
 * see conventions.md). `effort`, when a level (persona `effort:` via
 * agentEffortResolve.cjs), appends `--effort <level>`; null/inherit → no flag. `systemPrompt`, when given (the PRD's `agentType`
 * persona body, resolved by agentModelResolve.cjs's resolvePrdPersonaForSpawn),
 * is passed as `--append-system-prompt` so the executor IS that persona at
 * launch rather than being asked in prose to adopt one.
 * `toolScope` (buildPersonaToolScope of the persona's `tools:` list; null =
 * unscoped) adds `--agents/--agent` so the persona's tool list is enforced —
 * `--allowedTools` is a no-op under --dangerously-skip-permissions. It is
 * inserted BEFORE that flag, never between `--disallowedTools` and its value.
 * `--disallowedTools` takes a variadic list, so another flag must always
 * follow it to end that list — `--output-format` does, right after. Never
 * put `--disallowedTools` last.
 * `jsonSchema` (object; validator jobs only) adds `--json-schema <json>` right
 * before `--dangerously-skip-permissions`; the caller must also grant
 * StructuredOutput in the tool scope — probe 2026-11-22 (CLI 2.1.325): a scoped
 * run without it silently ignores the schema. null/absent = today's argv.
 * `sandboxArgs` (buildJobSandboxSettings(...).argv) replaces the single
 * `--dangerously-skip-permissions` element at the same position; null/empty = today's argv.
 * The prompt is NOT in argv: callers send it on the child's stdin
 * (withChildAndLog's `stdinText`). Linux caps a single argv element at 128 KB,
 * and a large prompt failed with spawn E2BIG before the job started (the
 * 2026-10-26 incident). `claude -p` with no positional prompt reads stdin.
 */
/**
 * A job's tool-risk clearance list (env SM_SCHEDULER_JOB_RISK_TOOLS): the
 * PRD's riskTools plus the persona's tools, keeping only entries
 * toolRiskMarks.parseRule accepts (MCP names, Bash(...) rules). Deduped,
 * order-preserving. Never throws.
 * @param {unknown} prdRiskTools
 * @param {unknown} personaTools
 * @returns {string[]}
 */
function jobRiskToolsClearance(prdRiskTools, personaTools) {
  const out = [];
  const seen = new Set();
  for (const list of [prdRiskTools, personaTools]) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (typeof t !== 'string' || seen.has(t) || !toolRiskMarks.parseRule(t)) continue;
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

const modelTrialArm = require('./lib/scheduler/modelTrialArm.cjs');

/** Exact per-job trial log line (PRD 5993). */
function formatModelTrialLog({ arm, model, goalType }) {
  return `[scheduler] model-trial: arm=${arm} model=${model} goal=${goalType}`;
}

/** Text under a PRD body's '# Goal' heading, up to the next top-level heading; '' when absent. */
function prdGoalSection(body) {
  if (typeof body !== 'string') return '';
  const lines = body.split('\n');
  const start = lines.findIndex((l) => /^#\s+Goal\s*$/.test(l.trim()));
  if (start < 0) return '';
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#\s/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

/**
 * Pure: resolve this job's model trial arm (PRD 5993). A ledger entry for the
 * slug pins the arm + model across resumes and config changes; a PRD-level
 * effort is never overridden by config.effort.
 * @returns {{ model: string, effort: string|undefined, arm: 'trial'|'control'|null, logLine: string|null }}
 */
function resolveJobTrialModel({ job, goalText, personaModel, personaEffort, effortSource, config, ledgerEntry }) {
  const agentType = (job && job.agentType) || DEFAULT_PRD_AGENT_TYPE;
  const goalType = modelTrialArm.goalTypeOf(goalText);
  const keepPrdEffort = effortSource === 'prd';
  // A local model (ollama:<tag>) is never swapped for a Claude trial arm.
  if (isLocalModel(personaModel)) return { model: personaModel, effort: personaEffort, arm: null, logLine: null };
  if (ledgerEntry && (ledgerEntry.arm === 'trial' || ledgerEntry.arm === 'control')) {
    const goal = goalType || ledgerEntry.goal || 'unknown';
    if (ledgerEntry.arm === 'trial' && typeof ledgerEntry.model === 'string' && ledgerEntry.model) {
      const effort = !keepPrdEffort && config && config.effort ? config.effort : personaEffort;
      return { model: ledgerEntry.model, effort, arm: 'trial', logLine: formatModelTrialLog({ arm: 'trial', model: ledgerEntry.model, goalType: goal }) };
    }
    return { model: personaModel, effort: personaEffort, arm: 'control', logLine: formatModelTrialLog({ arm: 'control', model: personaModel, goalType: goal }) };
  }
  const picked = goalType ? modelTrialArm.pickTrialArm({ slug: String(job && job.slug), goalType, agentType, config }) : null;
  if (!picked) return { model: personaModel, effort: personaEffort, arm: null, logLine: null };
  if (picked.arm === 'trial') {
    const effort = !keepPrdEffort && picked.effort ? picked.effort : personaEffort;
    return { model: picked.model, effort, arm: 'trial', logLine: formatModelTrialLog({ arm: 'trial', model: picked.model, goalType }) };
  }
  return { model: personaModel, effort: personaEffort, arm: 'control', logLine: formatModelTrialLog({ arm: 'control', model: personaModel, goalType }) };
}

/**
 * Resolve a job's trial arm for spawn (PRD 5993). Owns the PRD goal read, the
 * ledger read and the ledger append. No trial config → no PRD read and no
 * findPrdDirForJob, but the ledger is still read so a pinned arm survives
 * resumes. findPrdDirForJob is skipped when prdPath is set.
 * @param {{
 *   job: { slug: string, agentType?: string } & Record<string, unknown>,
 *   prdPath?: string|null,
 *   spawnModel: string,
 *   personaEffort: string|undefined,
 *   effortSource?: string,
 *   deps: {
 *     readTrialConfig: () => object|null,
 *     findPrdDirForJob: (job: object) => Promise<string|null>,
 *     readFile: (file: string) => Promise<string>,
 *     readLedgerEntry: (slug: string) => { slug?: string, arm?: string, model?: string, goal?: string }|null,
 *     appendLedger: (line: string) => void,
 *     log: (...args: unknown[]) => void,
 *   },
 * }} opts
 * @returns {Promise<{ model: string, effort: string|undefined, arm: 'trial'|'control'|null, logLine: string|null }>}
 */
async function resolveJobTrialForSpawn({ job, prdPath, spawnModel, personaEffort, effortSource, deps }) {
  const config = deps.readTrialConfig();
  let goalText = '';
  if (config) {
    try {
      let goalFile = prdPath;
      if (!goalFile) {
        const goalDir = await deps.findPrdDirForJob(job);
        goalFile = goalDir ? path.join(goalDir, `${job.slug}.md`) : prdPaths.prdPathForJob(job);
      }
      goalText = prdGoalSection(parsePrdFile(await deps.readFile(goalFile)).body);
    } catch { goalText = ''; }
  }
  const ledgerEntry = deps.readLedgerEntry(job.slug);
  const res = resolveJobTrialModel({ job, goalText, personaModel: spawnModel, personaEffort, effortSource, config, ledgerEntry });
  if (res.arm && !ledgerEntry) {
    try {
      deps.appendLedger(`${JSON.stringify({ slug: job.slug, arm: res.arm, model: res.model, goal: modelTrialArm.goalTypeOf(goalText), at: new Date().toISOString() })}\n`);
    } catch (e) { deps.log('[scheduler] model-trial ledger append failed', job.slug, e); }
  }
  return res;
}

/**
 * Pure: spawn overrides for a local-model job. null for a non-local model;
 * otherwise the bare tag, no effort, and the local launch env. An `ollama:`
 * id the parser rejects throws (before spawn) so it never reaches Anthropic.
 * @param {unknown} spawnModel
 * @param {{ model?: unknown }|null} [trialResolution]
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ model: string, effort: null, envExtra: Record<string, string> }|null}
 */
function localJobSpawnOverrides(spawnModel, trialResolution, env = process.env) {
  const finalModel = trialResolution && typeof trialResolution.model === 'string' ? trialResolution.model : spawnModel;
  const launch = localLaunch(finalModel, env);
  if (launch) return { model: launch.modelArg, effort: null, envExtra: launch.env };
  for (const m of [finalModel, spawnModel]) {
    if (typeof m === 'string' && m.startsWith('ollama:')) {
      throw new Error(`invalid local model id ${JSON.stringify(m)}: expected ollama:<tag>`);
    }
  }
  return null;
}

function modelTrialLedgerPath() { return path.join(schedulerPaths.schedulerHome(), 'model-trial-runs.jsonl'); }

/** First ledger line for slug, or null (missing/malformed file → null). */
function readModelTrialLedgerEntry(slug) {
  let raw = '';
  try { raw = fs.readFileSync(modelTrialLedgerPath(), 'utf8'); } catch { return null; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && e.slug === slug) return e; } catch { /* skip */ }
  }
  return null;
}

function buildClaudeSpawnArgs({ model, effort, sessionId, resume, systemPrompt, toolScope, mcpServerNames = [], pluginDirArgs = [], jsonSchema = null, sandboxArgs = null, riskGuardSettingsPath = null, skillDeny = [], knownServers, promptCache = null }) {
  let permissionArgs = Array.isArray(sandboxArgs) && sandboxArgs.length ? sandboxArgs : ['--dangerously-skip-permissions'];
  let riskArgs = [];
  if (typeof riskGuardSettingsPath === 'string' && riskGuardSettingsPath) {
    const merged = mergeGuardIntoInlineSettingsArgs(permissionArgs, riskGuardSettingsPath);
    if (merged) permissionArgs = merged;
    else riskArgs = ['--settings', riskGuardSettingsPath];
  }
  const pc = promptCache && typeof promptCache === 'object' ? promptCache : null;
  if (pc && pc.settingsFragment && typeof pc.settingsFragment === 'object' && Object.keys(pc.settingsFragment).length) {
    if (riskArgs.length && !permissionArgs.includes('--settings')) {
      // Separate guard file: inline its contents plus the fragment as ONE --settings.
      const merged = headlessPromptCache.mergeInlineSettings(riskArgs, pc.settingsFragment);
      riskArgs = merged;
    } else {
      permissionArgs = headlessPromptCache.mergeInlineSettings(permissionArgs, pc.settingsFragment);
    }
  }
  const excludeDynamic = pc && Array.isArray(pc.excludeDynamicArgs) ? pc.excludeDynamicArgs : [];
  const agentDeny = pc && Array.isArray(pc.agentDeny) ? pc.agentDeny : [];
  return [
    '-p',
    '--model', model,
    ...effortArgs(effort),
    ...(systemPrompt ? ['--append-system-prompt', systemPrompt] : []),
    ...excludeDynamic,
    // Always strict: the persona's resolved servers plus the project pool (dispatch already
    // parked any job whose set names an unknown server — capability_unknown).
    ...personaToolScopeArgs(toolScope, { mcpServers: knownServers, declaredServers: mcpServerNames }).args,
    ...(Array.isArray(pluginDirArgs) ? pluginDirArgs : []),
    ...(jsonSchema && typeof jsonSchema === 'object' ? ['--json-schema', JSON.stringify(jsonSchema)] : []),
    ...riskArgs,
    ...permissionArgs,
    ...headlessPermissionArgs(),
    '--disallowedTools', HEADLESS_DISALLOWED_TOOLS.join(','),
    ...(Array.isArray(skillDeny) ? skillDeny : []),
    ...agentDeny,
    '--output-format', 'stream-json',
    '--verbose',
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ];
}

/**
 * A job's prompt-cache inputs (headlessPromptCache.cjs). Never throws.
 * @param {{ personaResolution?: any, cwd?: string, home?: string, deps?: { readFileSync?: Function, readdirSync?: Function, excludeDynamicSectionsArgs?: () => string[] } }} opts
 */
function buildJobPromptCache({ personaResolution, cwd, home, deps = {} } = {}) {
  const read = deps.readFileSync || fs.readFileSync;
  const readdir = deps.readdirSync || fs.readdirSync;
  const pr = personaResolution && typeof personaResolution === 'object' ? personaResolution : {};
  const h = typeof home === 'string' && home ? home : os.homedir();
  let enabledPlugins = {};
  try { enabledPlugins = JSON.parse(String(read(path.join(h, '.claude', 'settings.json'), 'utf8')))?.enabledPlugins || {}; } catch { enabledPlugins = {}; }
  let plugins = {};
  try {
    const { ENABLED_KEY } = require('./seedDevPlugin.cjs');
    plugins = headlessPromptCache.pluginsOffForLoadout({ enabledPlugins, keepKeys: [ENABLED_KEY], loadout: pr.loadout });
  } catch { plugins = {}; }
  const names = new Set();
  for (const dir of [path.join(h, '.claude', 'agents'), ...(cwd ? [path.join(cwd, '.claude', 'agents')] : [])]) {
    try {
      for (const f of readdir(dir)) {
        const n = typeof f === 'string' ? f : f && f.name;
        if (typeof n === 'string' && n.endsWith('.md')) names.add(n.slice(0, -3));
      }
    } catch { /* unreadable dir: no names */ }
  }
  let agentDeny = [];
  try { agentDeny = headlessPromptCache.agentDenyArgs({ personaNames: [...names], personaTools: pr.tools }); } catch { agentDeny = []; }
  let excludeDynamicArgs = [];
  try { excludeDynamicArgs = (deps.excludeDynamicSectionsArgs || excludeDynamicSectionsArgs)() || []; } catch { excludeDynamicArgs = []; }
  /** @type {Record<string, unknown>} */
  const settingsFragment = { skillListingBudgetFraction: headlessPromptCache.HEADLESS_SKILL_LISTING_BUDGET_FRACTION };
  if (Object.keys(plugins).length) settingsFragment.enabledPlugins = plugins;
  return {
    promptCache: { settingsFragment, agentDeny, excludeDynamicArgs },
    pluginsOff: Object.keys(plugins).length,
    agentsDenied: agentDeny.length,
  };
}

/** Awaits the CLI caps probe first so excludeDynamicArgs reflects the real CLI (ensureCliCapsProbed never rejects). */
async function buildJobPromptCacheAfterProbe(opts) {
  await ensureCliCapsProbed();
  return buildJobPromptCache(opts);
}

/** Pure: add the 5-minute prompt-cache TTL unless launchEnv sets the key. */
function applyPromptCacheEnv(childEnv, launchEnv) {
  for (const [k, v] of Object.entries(headlessPromptCache.HEADLESS_PROMPT_CACHE_ENV)) {
    if (launchEnv && typeof launchEnv === 'object' && Object.prototype.hasOwnProperty.call(launchEnv, k)) childEnv[k] = launchEnv[k];
    else childEnv[k] = v;
  }
  return childEnv;
}

/** Pure: stable marker line parsed by measurement PRD 5972. */
function formatPromptCacheLog({ pluginsOff, agentsDenied }) {
  return `[scheduler] prompt-cache: plugins-off=${Number(pluginsOff) || 0} agents-denied=${Number(agentsDenied) || 0}`;
}

// ---------- job sandbox dependencies ----------

// Computed once per process: which OS-sandbox binaries exist, and (linux)
// whether bwrap can actually create namespaces here. Never throws — any
// failure degrades to the tool-rules level with the reason recorded.
/** @type {{ available: boolean, missing: string[] }|null} */
let jobSandboxDeps = null;

function whichOnPath(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* next */ }
  }
  return null;
}

function resolveJobSandboxDeps() {
  if (process.env.SM_JOB_SANDBOX === '0') return { available: false, missing: ['disabled by SM_JOB_SANDBOX=0'] };
  if (jobSandboxDeps) return jobSandboxDeps;
  try {
    let deps = sandboxDependencies({ platform: process.platform, which: whichOnPath });
    if (deps.available && process.platform === 'linux') {
      const r = spawnSync(whichOnPath('bwrap') || 'bwrap',
        ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-net', '--unshare-pid', '--', 'true'],
        { timeout: 5000, stdio: 'ignore' });
      if (r.error || r.status !== 0) deps = { available: false, missing: ['bwrap self-test failed'] };
    }
    jobSandboxDeps = deps;
  } catch (e) {
    jobSandboxDeps = { available: false, missing: [`sandbox dependency probe failed: ${(e && e.message) || e}`] };
  }
  return jobSandboxDeps;
}

/**
 * The git common dir of the repo `cwd` is in, for the job sandbox policy, or
 * null (no repo, or the lookup failed). When it is `<cwd>/.git` itself, that
 * spelling is returned, so the policy sees the root it already grants. Never throws.
 * @param {string} cwd
 * @param {(cwd: string, args: string[], opts?: any) => Promise<string>} [git]
 * @returns {Promise<string|null>}
 */
async function resolveJobGitCommonDir(cwd, git = execGitAt) {
  try {
    const out = (await git(cwd, ['rev-parse', '--git-common-dir'], { timeout: 10_000 })).trim();
    if (!out) return null;
    // git answers relative to the real cwd (see worktreeDeps.addExcludeLines).
    const commonDir = path.resolve(fs.realpathSync(cwd), out);
    const ownGit = path.join(cwd, '.git');
    let same = false;
    try { same = fs.realpathSync(ownGit) === fs.realpathSync(commonDir); } catch { /* no <cwd>/.git */ }
    return same ? ownGit : commonDir;
  } catch {
    return null;
  }
}

// ---------- execution ----------

// Allocates the runId/dir pair at dispatch time WITHOUT creating the
// directory — a dispatch that aborts inside spawnJob before executeJob's
// openLog() call (slot-acquire miss, worktree-cap deferral, launch-gate
// block, ...) must leave no trace on disk. The directory is materialised
// lazily, the first time something actually needs to write into it (see
// openLog's mkdirSync in executeJob below). Because tickQueue hands ONE
// shared batch dir to every spawnJob in the batch, several jobs may race to
// create it — `recursive: true` makes that race safe.
function pickRunDir() {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(schedulerPaths.runsDir(), ts);
  return { runId: ts, dir };
}

// macOS ships no `timeout` command, but a PRD gate command starts with
// `timeout <seconds> ...`. ensureTimeoutShimOnce() installs a dependency-free
// stand-in (see lib/process/timeoutShim.cjs) once per process — not once per job — so
// most executeJob calls reuse the same cached promise instead of re-checking
// the files on disk. A failed install clears that cache, so the NEXT spawn
// retries the install instead of running shim-less for the rest of the
// process. It never throws and never blocks or fails a spawn: a failed
// install just logs one line and leaves the PATH addition pointing at a shim
// dir that may have nothing in it yet, no worse than today's
// no-shim-at-all.
let timeoutShimEnsured = null;
function ensureTimeoutShimOnce() {
  if (!timeoutShimEnsured) {
    timeoutShimEnsured = ensureTimeoutShim().then(
      (result) => {
        if (!result.ok && !result.skipped) {
          console.error(`[scheduler] could not install the timeout shim: ${result.error}`);
          timeoutShimEnsured = null;
        }
      },
      (err) => {
        console.error(`[scheduler] could not install the timeout shim: ${err?.message ?? err}`);
        timeoutShimEnsured = null;
      },
    );
  }
  return timeoutShimEnsured;
}

/**
 * Resolve the persona a job spawns as, via its AgentSnapshot.
 * Stamped row (job.agentSnapshotId) → readAgentSnapshot; null (missing or
 * tampered) → refusal agent_snapshot_missing. Unstamped → buildAgentSnapshot
 * (persona refusals pass through unchanged), writeAgentSnapshot, and stamp
 * job.agentSnapshotId in memory (spawnJob's onPid mutate persists it).
 * A store write failure is logged and the job spawns unpinned. Never throws.
 * Declared capabilities (ma-persona-declared-capabilities): an unpinned build
 * records the RESOLVED set in the snapshot — mcpServers = the persona's
 * `mcpServers:` plus its tool-named servers, packs = the Epic's packs plus the
 * persona's `packs:` — and every spawn (pinned or not) loads exactly the
 * snapshot's set.
 * @param {any} job
 * @param {string} cwd
 * @param {string[]|undefined} packs
 * @returns {Promise<{ refusal: null|{ code: string, detail: string }, systemPrompt?: string|null, model?: string, tools?: string[]|null, mcpServers?: string[], packs?: string[], personaPath?: string|null, agentSnapshotId?: string|null, pinned?: boolean }>}
 */
async function resolveJobAgentSnapshot(job, cwd, packs) {
  let repinFrom = null;
  let pinnedSnap = null;
  if (typeof job.agentSnapshotId === 'string' && job.agentSnapshotId) {
    pinnedSnap = await agentSnapshot.readAgentSnapshot(cwd, job.agentSnapshotId);
    if (!pinnedSnap) {
      return { refusal: { code: 'agent_snapshot_missing', detail: `pinned agent snapshot ${job.agentSnapshotId} is missing or does not match its id` } };
    }
    // An explicit persona change (the PRD's agentType moved) is an audited re-pin.
    if (pinnedSnap.name && pinnedSnap.name !== (job.agentType || DEFAULT_PRD_AGENT_TYPE)) {
      repinFrom = job.agentSnapshotId;
    }
  }
  if (pinnedSnap && !repinFrom) {
    const snap = pinnedSnap;
    return {
      refusal: null,
      systemPrompt: snap.body || null,
      model: snap.model || agentModelResolve.FALLBACK_MODEL,
      tools: Array.isArray(snap.tools) ? snap.tools : null,
      mcpServers: Array.isArray(snap.mcpServers) ? snap.mcpServers.map(String) : [],
      packs: Array.isArray(snap.packs) ? snap.packs.map(String) : [],
      loadout: typeof snap.loadout === 'string' ? snap.loadout : null,
      personaPath: null,
      agentSnapshotId: job.agentSnapshotId,
      pinned: true,
    };
  }
  let built;
  try {
    built = await agentSnapshot.buildAgentSnapshot({ cwd, agentType: job.agentType, packs });
  } catch (err) {
    console.error(`[scheduler] agent snapshot build failed for ${job.slug}: ${err?.message ?? err}`);
    return { refusal: { code: 'persona_invalid', detail: `agent snapshot build failed: ${err?.message ?? err}` } };
  }
  if (built.refusal) return { refusal: built.refusal };
  const declared = readPersonaDeclaredCapabilities(cwd, job.agentType);
  const resolvedPacks = [];
  for (const p of [...(Array.isArray(built.snapshot.packs) ? built.snapshot.packs : []), ...declared.packs]) {
    if (!resolvedPacks.includes(String(p))) resolvedPacks.push(String(p));
  }
  const snap = {
    ...built.snapshot,
    mcpServers: resolvedMcpServerNames(built.snapshot.tools, [...(built.snapshot.mcpServers || []), ...declared.mcpServers]),
    packs: resolvedPacks,
  };
  let id = null;
  try {
    id = (await agentSnapshot.writeAgentSnapshot(cwd, snap)).id;
    job.agentSnapshotId = id;
  } catch (err) {
    if (repinFrom) job.agentSnapshotId = null;
    console.error(`[scheduler] agent snapshot write failed for ${job.slug} (spawning unpinned): ${err?.message ?? err}`);
  }
  return {
    refusal: null,
    systemPrompt: snap.body || null,
    model: snap.model || agentModelResolve.FALLBACK_MODEL,
    tools: snap.tools,
    mcpServers: snap.mcpServers,
    packs: snap.packs,
    loadout: typeof snap.loadout === 'string' ? snap.loadout : null,
    personaPath: null,
    agentSnapshotId: id,
    pinned: false,
    ...(repinFrom && id ? { repinned: { from: repinFrom, to: id, reason: 'agentType_changed' } } : {}),
  };
}

/**
 * The persona's declared `mcpServers:` / `packs:` (agentLibrary.cjs's
 * parseCapabilityList), via the same persona reader the snapshot uses.
 * A missing/unreadable persona → both empty (the snapshot build already
 * refused that case). Never throws.
 * @param {string} cwd
 * @param {string|null|undefined} agentType
 * @returns {{ mcpServers: string[], packs: string[] }}
 */
function readPersonaDeclaredCapabilities(cwd, agentType) {
  try {
    const persona = agentModelResolve.readPersona(agentType || agentModelResolve.DEFAULT_PRD_AGENT_TYPE, { cwd });
    const fm = (persona && persona.fm) || {};
    const { parseCapabilityList } = require('./agentLibrary.cjs');
    return { mcpServers: parseCapabilityList(fm.mcpServers), packs: parseCapabilityList(fm.packs) };
  } catch {
    return { mcpServers: [], packs: [] };
  }
}

/**
 * The environment profile a job's sandbox is derived from: the persona's
 * declared `environment:` frontmatter, else jobSandboxPolicy's legacy
 * persona default (validator → validator-readonly, dev-lead →
 * headless-default), else null (tool rules). A declared name that does not
 * resolve is logged and falls back to null — the unpinned snapshot build
 * already refuses it, so this only matters for pinned rows. Never throws.
 * @param {string} cwd
 * @param {string} agentType
 * @param {(line: string) => void} [log]
 * @returns {{ id: string, profile: any }|null}
 */
function resolveJobEnvironment(cwd, agentType, log) {
  let declared = null;
  try {
    const persona = agentModelResolve.readPersona(agentType || agentModelResolve.DEFAULT_PRD_AGENT_TYPE, { cwd });
    const fm = (persona && persona.fm) || {};
    if (typeof fm.environment === 'string' && fm.environment.trim()) declared = fm.environment.trim();
  } catch { /* no persona file → legacy default */ }
  const name = jobEnvironmentName({ agentType, declared });
  if (!name) return null;
  try {
    const env = loadEnvironment({ cwd, name });
    if ('code' in env) {
      if (log) log(`[scheduler] environment ${name}: ${env.code}; sandbox falls back to tool rules\n`);
      return null;
    }
    return { id: env.id, profile: env.profile };
  } catch (e) {
    if (log) log(`[scheduler] environment ${name} load failed (${(e && e.message) || e}); tool rules\n`);
    return null;
  }
}

/**
 * Parks one queue row whose persona was refused at dispatch (agentModelResolve.cjs's
 * resolvePrdPersonaForSpawn `refusal`) — needs_review via transitionJob with
 * reason '<code>: <detail>'. The job never spawned, so there is no verify
 * pass, commit guard or transcript. Returns transitionJob's result.
 * @param {any} row
 * @param {{ code: string, detail: string }} refusal
 * @returns {boolean}
 */
function applyPersonaRefusalPark(row, refusal) {
  const reason = `${refusal.code}: ${refusal.detail}`;
  if (!transitionJob(row, 'needs_review', { reason, source: 'executeJob:persona-refusal' })) return false;
  row.finishedAt = new Date().toISOString();
  row.exitCode = -1;
  row.error = reason;
  row.terminalReason = refusal.code;
  delete row.runtime;
  return true;
}

/** Persists applyPersonaRefusalPark for `job`'s queue row, then broadcasts. */
async function parkPersonaRefusal(job, refusal) {
  await mutate((s) => {
    const idx = s.jobs.findIndex((x) => x.slug === job.slug);
    if (idx >= 0) applyPersonaRefusalPark(s.jobs[idx], refusal);
  });
  await broadcast({ flush: true });
}

/**
 * Moves a finished mission round's <slug>.log and <slug>.meta.json to
 * <slug>.round-<n>.* in the same run folder. The log is opened in append mode
 * and the watchdogs read its tail: a leftover result event would stop the next
 * round. A taken name is never overwritten (a round that ran twice gets
 * round-<n>.2). A missing file is skipped; any other rename error throws.
 * @param {string} runDir
 * @param {string} slug
 * @param {number} n
 * @returns {string[]} the new paths
 */
function rotateMissionRoundFiles(runDir, slug, n) {
  const exts = ['.log', '.meta.json'];
  let base = `${slug}.round-${n}`;
  for (let k = 2; exts.some((ext) => fs.existsSync(path.join(runDir, base + ext))); k += 1) base = `${slug}.round-${n}.${k}`;
  const moved = [];
  for (const ext of exts) {
    const to = path.join(runDir, base + ext);
    try {
      fs.renameSync(path.join(runDir, slug + ext), to);
      moved.push(to);
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
  }
  return moved;
}

/**
 * Creates <checkoutTop>/.sm-mission/evidence, self-ignored so git status stays
 * clean. It lives in the worktree because the run's temp folder dies with each round.
 * @param {string} checkoutTop
 * @returns {string} the evidence folder
 */
function prepareMissionEvidenceDir(checkoutTop) {
  const root = path.join(checkoutTop, '.sm-mission');
  const evidenceDir = path.join(root, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.gitignore'), '*\n');
  return evidenceDir;
}

/**
 * The craft notes a brief names, read from the project folder (`.claude/` is
 * often gitignored, so a job worktree lacks them). A note that does not load is
 * logged and stays in the answer with its reason: the round runs without it.
 */
function loadMissionCraft(brief, projectCwd, log) {
  const notes = loadCraftNotes(brief?.craft, { cwd: projectCwd });
  for (const n of notes) if (n.error) log(`craft note "${n.id}" not loaded: ${n.error}`);
  return notes;
}

/**
 * Execute a single PRD job. Writes stdout/stderr to a log file and a meta
 * JSON sidecar. Accepts an optional onPid(pid) callback called synchronously
 * after spawn so callers can persist the pid before the job finishes, and an
 * optional onPhase(phase) callback invoked at the top of this function (see
 * spawnJob's dispatchPhase breadcrumb) — this function has no access to
 * `mutate`, so the caller injects the stamping side effect instead.
 *
 * Uses withChildAndLog for the child lifecycle (fd open/close, watchdog timers).
 * Watchdogs are declared as an array; the result-tailer's exit-code mapping
 * (success+killedBySignal → 0) is scheduler-specific and lives in onExit.
 *
 * `execCwd` is the folder the child is launched in; `worktreeTop` is the top of
 * its worktree (they differ for a project in a subfolder of its repo). The
 * sandbox and the supervisor record's worktreeDir use the top, so the job can
 * write and commit anywhere in its own checkout.
 *
 * Mission rounds (a job with a `mission` brief) use `resumeTarget` two ways:
 *   { missionRound: n, sessionId, prompt }            round n resumes the session; `prompt` is the whole prompt
 *   { missionRestart: true, missionRound: n, prompt } round n is a fresh session; `prompt`
 *                                                     (buildRestartPrompt's text) follows the full first-run prompt
 * Both first move the earlier round's log and meta aside (rotateMissionRoundFiles).
 */
async function executeJob(job, runDir, defaultCwd, onPid, execCwd, resumeTarget = null, foreignWip = null, launchEnv = null, onPhase = null, reviewInRun = true, worktreeSetup = null, worktreeTop = execCwd) {
  // First statement — stamps the 'exec-entered' dispatch-phase breadcrumb
  // before openLog below, so a hang inside openLog/spawn itself still shows
  // execution reached this function (see spawnJob's dispatchPhase comment).
  if (onPhase) await onPhase('exec-entered');
  const logPath = path.join(runDir, `${job.slug}.log`);
  const metaPath = path.join(runDir, `${job.slug}.meta.json`);
  const setupMeta = worktreeSetup ? { worktreeSetup } : {};
  // `cwd` stays the MAIN tree throughout — PRD lookup (findPrdDir/prdPathForJob)
  // and every git call below key off this value, never the worktree. Only the
  // spawned child's own process cwd (spawnCwd) may point at a job worktree —
  // see jobWorktree.cjs's header comment for why the two must never merge.
  const cwd = job.cwd || defaultCwd;
  const spawnCwd = execCwd || cwd;
  const checkoutTop = worktreeTop || spawnCwd;
  const startedAt = Date.now();
  const missionTarget = resumeTarget && (resumeTarget.missionRestart || resumeTarget.missionRound) ? resumeTarget : null;
  // A mission restart is a fresh run in every respect, so nothing below may see a resume target.
  const missionRestart = missionTarget && missionTarget.missionRestart ? missionTarget : null;
  if (missionRestart) resumeTarget = null;
  // Resume mode (PRD 1111) reconnects to the SAME session that left the
  // uncommitted work — reusing its id via `--resume` instead of minting a
  // fresh one via `--session-id` is the entire point of the recovery.
  const sessionId = resumeTarget ? resumeTarget.sessionId : randomUUID();

  // Materialise the (possibly shared-batch) run dir lazily, right before the
  // first write into it — see pickRunDir's comment for why this is deferred
  // this far. recursive:true makes it safe if a sibling job in the same
  // batch dir already created it.
  fs.mkdirSync(runDir, { recursive: true });
  if (missionTarget) rotateMissionRoundFiles(runDir, job.slug, Math.max(1, (Number(missionTarget.missionRound) || 1) - 1));

  // Phase 1: open log fd so we can emit pre-spawn diagnostics (early-exit
  // error paths) before the child is created. withChildAndLog takes ownership
  // of fd/safeLog/closeFd from the point it is called.
  const { fd, safeLog, closeFd } = openLog(logPath);

  safeLog(`[scheduler] starting ${job.slug} at ${new Date().toISOString()}\n[scheduler] cwd=${cwd}` +
    (spawnCwd !== cwd ? ` (running isolated in worktree ${spawnCwd})` : '') + '\n\n');
  if (worktreeSetup) {
    try {
      const setupLines = formatWorktreeSetupOutcome(worktreeSetup);
      if (setupLines.length) safeLog(setupLines.join('\n') + '\n\n');
    } catch { /* logging must never break a run */ }
  }

  // Dead-cwd guard: verify the target directory exists and is traversable
  // before handing it to the child process. Checks spawnCwd (where the child
  // ACTUALLY runs) — cwd is only used for PRD/git bookkeeping.
  try { fs.accessSync(spawnCwd, fs.constants.X_OK); }
  catch {
    const errMsg = `cwd does not exist on this machine: ${cwd}`;
    safeLog(`[scheduler] ${errMsg}\n`);
    closeFd();
    // Sync write: this is an early-exit error path inside an async function,
    // so we could await, but using the sync variant keeps the error path
    // ordering identical to the spawn-failed branch below (also sync).
    config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: errMsg, startedAt, finishedAt: Date.now(), durationMs: 0, ...SCHEDULER_META_IDENTITY, ...setupMeta });
    return { exitCode: -1, durationMs: 0, error: errMsg, sessionId };
  }

  /** @type {string|null} */
  let missionEvidenceDir = null;
  if (job.mission) {
    try {
      missionEvidenceDir = prepareMissionEvidenceDir(checkoutTop);
    } catch (e) {
      const errMsg = `mission evidence folder not created: ${e?.message ?? e}`;
      safeLog(`[scheduler] ${errMsg}\n`);
      closeFd();
      config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: errMsg, startedAt, finishedAt: Date.now(), durationMs: 0, ...SCHEDULER_META_IDENTITY, ...setupMeta });
      return { exitCode: -1, durationMs: 0, error: errMsg, sessionId };
    }
  }

  let prompt;
  let prdPath = null;
  // Captured on a successful parsePrd() so the raw, untruncated PRD body can
  // be recorded as a 'user' turn in the durable per-Epic transcript below —
  // the durable store must see the actual prompt the executor ran, not just
  // the scheduler's own short status chip (that's notifyOriginatingTab's job
  // for the assistant side).
  let parsedPrdMeta = null;
  // The PRD file's own riskTools frontmatter (tool-risk clearance). Fresh
  // spawns fill it from the isArtifactOnly read; resume spawns re-resolve the
  // PRD file below so a resumed session keeps the same clearance.
  let prdRiskTools = [];
  if (resumeTarget) {
    // Resume mode (PRD 1111): a short deterministic preamble naming the
    // recorded dirty paths, NEVER the original PRD body — the resumed
    // session already has that in its own conversation history via
    // --resume, and re-embedding it here would just contradict whatever
    // state the session actually left on disk.
    // A later mission round brings its own whole prompt (the judge's notes).
    prompt = resumeTarget.missionRound
      ? String(resumeTarget.prompt ?? '')
      : resumeTarget.confirmation
      ? buildConfirmationResumePreamble(resumeTarget.confirmation)
      : resumeTarget.interrupt
        ? buildInterruptContinuePreamble({ dirtyPaths: resumeTarget.dirtyPaths, salvagePatch: resumeTarget.salvagePatch, message: resumeTarget.message })
        : buildResumeRecoveryPreamble({ dirtyPaths: resumeTarget.dirtyPaths, salvagePatch: resumeTarget.salvagePatch });
  } else {
  // Read full PRD body fresh from disk (queue stored only the preview).
  // Resolve through findPrdDirForJob's full candidate search (legacy flat
  // dir + every project's Epic-scoped dirs, then a stored absolute prd path,
  // then an ancestor-folder Epic walk above job.cwd) first, so the common
  // case — a live Epic-scoped PRD — is a first-try hit instead of probing
  // the retired flat dir and only then falling back.
  // Shared by both 'prd-missing' exits: resolves to null (truly missing), the
  // string 'resolved' (file found + parsed; prompt/prdPath/parsedPrdMeta set),
  // or a ready-to-return { exitCode: -1, error } result.
  const recheckBeforeMissingSkip = async () => {
    const found = await recheckPrdSourceForJob(job);
    if (!found) return null;
    try {
      const parsed = await parsePrd(found);
      prompt = parsed.body;
      prdPath = found;
      parsedPrdMeta = parsed;
    } catch (err) {
      const error = `PRD exists at ${found} but could not be read: ${err?.message}`;
      safeLog(`[scheduler] ${error}\n`);
      closeFd();
      return { exitCode: -1, durationMs: 0, error, sessionId };
    }
    safeLog(`[scheduler] PRD resolved on re-check at ${found}\n`);
    return 'resolved';
  };
  const resolvedDir = await prdPaths.findPrdDirForJob(job);
  prdPath = resolvedDir ? path.join(resolvedDir, `${job.slug}.md`) : prdPaths.prdPathForJob(job);
  try {
    const parsed = await parsePrd(prdPath);
    // The review → security-review → verify → commit finish sequence is
    // folded in below via composeExecutorPrompt, after the Epic digest is
    // resolved — never concatenated here, so it can't end up ahead of the
    // digest in the composed prompt (PRD 992).
    prompt = parsed.body;
    parsedPrdMeta = parsed;
  } catch (e) {
    // The project-scoped dir isn't the only place a PRD source can live — a
    // writer that hasn't migrated to prdLocations.cjs yet (or a not-yet-run
    // boot migration) can leave it in the legacy global dir. Fall back to
    // findPrdDirForJob's full candidate search before failing the job outright.
    const fallbackDir = await prdPaths.findPrdDirForJob(job);
    if (fallbackDir) {
      const fallbackPath = path.join(fallbackDir, `${job.slug}.md`);
      safeLog(`[scheduler] PRD not in project dir; found ${job.slug}.md in ${fallbackDir}\n`);
      try {
        const parsed = await parsePrd(fallbackPath);
        prompt = parsed.body;
        prdPath = fallbackPath;
        parsedPrdMeta = parsed;
      } catch (e2) {
        // Found the dir a moment ago but the read still failed. Case A: the
        // source has since been archived — stale-skip as usual. Case B: it
        // was deleted out from under us in the window between findPrdDir and
        // parsePrd (ENOENT) with no archived twin — also a stale row, not a
        // real failure. Anything else (malformed/unreadable PRD) is a real
        // failure and keeps exitCode: -1.
        if (await prdPaths.archivedTwinExists(job)) {
          return prdArchivedSkipResult(job, cwd, sessionId, startedAt, safeLog, closeFd, metaPath, 'prd-archived', setupMeta);
        }
        if (e2 && e2.code === 'ENOENT') {
          const rc = await recheckBeforeMissingSkip();
          if (rc && rc !== 'resolved') return rc;
          if (!rc) return prdArchivedSkipResult(job, cwd, sessionId, startedAt, safeLog, closeFd, metaPath, 'prd-missing', setupMeta);
        } else {
          safeLog(`[scheduler] failed to read PRD: ${e2?.message}\n`);
          closeFd();
          return { exitCode: -1, durationMs: 0, error: e2?.message };
        }
      }
    } else {
      // No candidate dir has the slug at all. Case A: it was archived —
      // stale-skip. Case B: the read error is ENOENT (the common case: a
      // source that existed at enqueue time and is gone by dispatch, e.g. a
      // leaked test fixture) with no archived twin — retire as stale rather
      // than a hard failure. Anything else (a real read/parse error) still
      // fails the job.
      if (await prdPaths.archivedTwinExists(job)) {
        return prdArchivedSkipResult(job, cwd, sessionId, startedAt, safeLog, closeFd, metaPath, 'prd-archived', setupMeta);
      }
      if (e && e.code === 'ENOENT') {
        const rc = await recheckBeforeMissingSkip();
        if (rc && rc !== 'resolved') return rc;
        if (!rc) return prdArchivedSkipResult(job, cwd, sessionId, startedAt, safeLog, closeFd, metaPath, 'prd-missing', setupMeta);
      } else {
        safeLog(`[scheduler] failed to read PRD: ${e?.message}\n`);
        closeFd();
        return { exitCode: -1, durationMs: 0, error: e?.message };
      }
    }
  }
  } // end resumeTarget ? preamble : normal-PRD-read

  // Record the raw, untruncated PRD body as a 'user' turn before any digest/
  // finish-protocol boilerplate is concatenated onto `prompt` below — mirrors
  // notifyOriginatingTab's epicId resolution order (sourcePromptId, then
  // sourceTabId, then job.epicId) so the same Epic's user/assistant turns
  // land in the same transcript file. Best-effort: never blocks a spawn.
  if (!resumeTarget && parsedPrdMeta) {
    const epicIdForPromptTurn = parsedPrdMeta.sourcePromptId || parsedPrdMeta.sourceTabId || job.epicId || null;
    if (epicIdForPromptTurn && cwd) {
      try {
        await promptSessionTranscript.appendTurn(cwd, epicIdForPromptTurn, {
          role: 'user',
          text: prompt,
          eventId: `prd:${job.slug}`,
        });
      } catch (e) {
        safeLog(`[scheduler] transcript append (PRD prompt) failed: ${e?.message ?? e}\n`);
      }
    }
  }

  let contextDigestApplied = false;
  let originSessionId = null;
  if (!resumeTarget) {
  // Prepend the Epic's own session digest (PRD 950/958) when this job traces
  // back to a known Epic — additive only, never mutates the PRD body itself.
  // A missing/unresolved epicId or a digest build failure is a silent no-op:
  // the PRD's own body must remain sufficient to complete the job on its own.
  const digestEpicId = job.epicId ?? job.sourcePromptId ?? null;
  originSessionId = resolveOriginSessionId(cwd, digestEpicId);
  let digestText = '';
  if (originSessionId) {
    try {
      digestText = await buildContextDigest({ cwd, epicId: digestEpicId });
      if (digestText) contextDigestApplied = true;
    } catch (e) {
      safeLog(`[scheduler] context digest build failed (job still dispatches without it): ${e?.message ?? e}\n`);
      digestText = '';
    }
  }
  // Quiet-machine degraded dispatch (PRD 1107): this job opted into
  // `quietMachine: true` but waited past quietMachineWaitMs() without the
  // machine ever going quiet, so pickNextBatch dispatched it anyway rather
  // than wedge the queue forever. Told to the executor as a plain prompt
  // line — its own wall-clock/timing acceptance criteria were measured (or
  // will be measured) under CPU contention from sibling jobs, not on a
  // quiet machine, so it should not report a timing result as trustworthy
  // without saying so.
  if (job.quietLeaseDegraded === true) {
    prompt = `NOTE: this job requested \`quietMachine: true\` but the machine never went idle within the `
      + `configured wait window, so it was dispatched anyway (degraded). Any timing/frame-rate/performance `
      + `measurement in this run may be affected by CPU contention from other concurrent jobs — say so explicitly `
      + `in your result rather than reporting it as a clean measurement.\n\n${prompt}`;
  }
  // Always route through composeExecutorPrompt (even with an empty digest)
  // so the finish protocol is appended in the prompt's tail exactly once,
  // after any digest fence rather than concatenated ahead of it.
  // Artifact-only finish variant (PRD 3109): read from the PRD FILE's own
  // frontmatter — queue rows and parsePrd()'s result carry no
  // deliverable/artifactPaths, so job.* would always be false. Uses the shared
  // isArtifactOnlyDeclaration predicate; any read/parse failure → false.
  let isArtifactOnly = false;
  if (prdPath) {
    try {
      const fm = parsePrdFile(await fsp.readFile(prdPath, 'utf8')).frontmatter;
      isArtifactOnly = isArtifactOnlyDeclaration(fm);
      // Tool-risk clearance (PRD scheduler-tool-risk-wiring): same read.
      prdRiskTools = Array.isArray(fm && fm.riskTools) ? fm.riskTools : [];
    } catch {
      isArtifactOnly = false;
    }
  }
  // Validator: list each judged PRD's structured criteria with their
  // mechanical check results (http + file run fresh here, outside the sandbox), so its per-criterion verdict entries use the
  // same ids and never mark a failed check met (parseValidatorVerdict refuses that).
  if (job.agentType === 'validator') {
    const { section, expected, ownChecks } = await loadValidatorCriteriaContext({ ...job, cwd: job.cwd || cwd });
    // Own http/file rows → outcome record `checks` (buildOutcomeFromJob).
    if (Array.isArray(ownChecks) && ownChecks.length) {
      job.criteriaChecks = { head: null, ranAt: new Date().toISOString(), results: ownChecks };
    }
    // Stamped onto the queue row (spawnJob onPid) so notifyOriginatingTab
    // cross-checks the verdict against exactly these results.
    job.validatorCriteriaExpected = expected;
    if (section) prompt = `${prompt}\n\n${section}`;
  }
  prompt = composeExecutorPrompt({ prdBody: prompt, digestText, finishProtocol: buildFinishProtocol({ reviewInRun, isFixPlan: resolveIsFixPlan(job.slug, job.isFixPlan), ...finishProtocolFlagsFor(job, isArtifactOnly) }) });

  // Foreign-WIP manifest (starry-night-ships PRD 148 postmortem): the
  // scheduler already knows, at spawn time, which dirty paths this job did
  // not create — either a shared tree's pre-existing dirty set or worktree
  // WIP carried in from the base tree (PRD 1094). Telling the executor
  // explicitly here means it never has to bisect by content to prove a test
  // failure isn't its own regression. '' (clean spawn) leaves prompt
  // byte-identical to before this section existed.
  const foreignWipSection = buildForeignWipSection(foreignWip || {});
  if (foreignWipSection) {
    prompt = `${prompt}\n\n${foreignWipSection}`;
  }
  if (missionEvidenceDir) {
    // A restart's own text carries the notes, so they are not sent twice.
    const craft = missionRestart ? [] : loadMissionCraft(job.mission, cwd, (m) => {
      safeLog(`[scheduler] ${m}\n`);
      console.warn(`[scheduler] ${job.slug}: mission: ${m}`);
    });
    prompt = `${prompt}\n\n${buildFirstRoundSection({ brief: job.mission, evidenceDir: missionEvidenceDir, craft })}`;
  }
  if (missionRestart) prompt = `${prompt}\n\n${String(missionRestart.prompt ?? '')}`;
  } // end !resumeTarget digest/finish-protocol composition

  const promptCheck = validatePromptForSpawn(prompt, resumeTarget ? `<resume recovery preamble for ${job.slug}>` : prdPath);
  if (!promptCheck.ok) {
    safeLog(`[scheduler] ${promptCheck.error}\n`);
    closeFd();
    config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: promptCheck.error, startedAt, finishedAt: Date.now(), durationMs: 0, ...SCHEDULER_META_IDENTITY, ...setupMeta });
    return { exitCode: -1, durationMs: 0, error: promptCheck.error, sessionId };
  }

  // PRD agentType → persona + model (PRD 1115): resolved for both fresh and
  // resume dispatches, keyed off job.agentType (persisted on the queue row
  // by reconcile()) rather than re-reading the PRD file — a resumed session
  // must keep launching as the SAME persona it started as. Never throws.
  // An absent agentType resolves as 'dev-lead'; a persona that is missing,
  // unreadable or fails its frontmatter schema is a REFUSAL — the job is
  // never spawned, and the caller parks it needs_review with the reason.
  // AgentSnapshot pin (ma-agent-snapshot-pin-dispatch): the persona body,
  // model and tools come from an immutable, content-addressed snapshot
  // (agentSnapshot.cjs). A row already stamped with agentSnapshotId (a
  // resume, or any later dispatch of the same row) re-runs exactly that
  // snapshot — never the live persona file, which may have been edited since.
  // An unstamped row builds one (same persona resolution + refusal as
  // before), writes it once, and stamps job.agentSnapshotId (persisted on the
  // queue row by spawnJob's onPid mutate). A pinned snapshot that is missing
  // or tampered (readAgentSnapshot → null) parks agent_snapshot_missing.
  const packEpicId = job.epicId || job.sourcePromptId;
  let packEpic = null;
  try { packEpic = packEpicId ? agentModelResolve.findEpicById(cwd, packEpicId) : null; } catch { packEpic = null; }
  const personaResolution = await resolveJobAgentSnapshot(job, cwd, packEpic?.packs);
  if (personaResolution.refusal) {
    const { code, detail } = personaResolution.refusal;
    const refusalError = `${code}: ${detail}`;
    safeLog(`[scheduler] persona refused for ${job.slug} — not spawned: ${refusalError}\n`);
    closeFd();
    config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: refusalError, personaRefusal: { code, detail }, startedAt, finishedAt: Date.now(), durationMs: 0, ...SCHEDULER_META_IDENTITY, ...setupMeta });
    return { exitCode: -1, durationMs: 0, error: refusalError, sessionId, personaRefusal: { code, detail } };
  }
  if (resumeTarget) {
    try {
      const dir = await prdPaths.findPrdDirForJob(job);
      const file = dir ? path.join(dir, `${job.slug}.md`) : prdPaths.prdPathForJob(job);
      const fm = parsePrdFile(await fsp.readFile(file, 'utf8')).frontmatter;
      prdRiskTools = Array.isArray(fm && fm.riskTools) ? fm.riskTools : [];
    } catch {
      prdRiskTools = [];
    }
  }
  // Tool-risk guard (PRD scheduler-tool-risk-wiring): a job worktree never
  // sees the project's untracked .claude/settings.json, so guard-tool-risk
  // loads via --settings <file>. Resolved once per job; null never blocks
  // the spawn.
  const jobRiskTools = jobRiskToolsClearance(prdRiskTools, personaResolution.tools);
  const riskGuardSettingsPath = await writeToolRiskGuardSettingsFile({ homeDir: os.homedir() });
  if (!riskGuardSettingsPath) {
    safeLog(`[scheduler] tool-risk guard settings unavailable for ${job.slug}; spawning without guard-tool-risk\n`);
  }
  const effortResolution = resolveEpicEffort({ cwd, agentType: job.agentType, prdEffort: job.effort });
  const personaEffort = effortResolution.effort;
  // Validator jobs (fresh and resume) return a schema-checked verdict:
  // --json-schema + StructuredOutput in scope (PRD 3613).
  const isValidator = job.agentType === 'validator';
  // Plan-reviewer jobs return a schema-checked review (PLAN_REVIEW_SCHEMA) on a
  // model that differs from the planner Epic's.
  const isPlanReviewer = job.agentType === 'plan-reviewer';
  // Report-handler jobs return a schema-checked decision, on the mission's own model.
  const isReportHandler = job.agentType === 'report-handler';
  let spawnModel = personaResolution.model;
  if (isPlanReviewer) {
    const plannerModel = (packEpic && typeof packEpic.model === 'string' && packEpic.model.trim())
      || readSettingsModel(cwd) || 'opus';
    spawnModel = planReviewHold.reviewerModelFor(personaResolution.model, plannerModel);
    job.model = spawnModel;
  }
  // Model trial (PRD 5993): opt-in, machine-local arm split for eligible
  // dev-lead PRDs; a ledger entry pins the arm across resumes.
  const trialResolution = await resolveJobTrialForSpawn({
    job, prdPath, spawnModel, personaEffort, effortSource: effortResolution.source,
    deps: {
      readTrialConfig: modelTrialArm.readTrialConfig,
      findPrdDirForJob: prdPaths.findPrdDirForJob,
      readFile: (f) => fsp.readFile(f, 'utf8'),
      readLedgerEntry: readModelTrialLedgerEntry,
      appendLedger: (line) => fs.appendFileSync(modelTrialLedgerPath(), line),
      log: (...a) => console.error(...a),
    },
  });
  if (trialResolution.arm) job.model = trialResolution.model;
  if (trialResolution.logLine) safeLog(`${trialResolution.logLine}\n`);
  const localJob = localJobSpawnOverrides(spawnModel, trialResolution);
  /** @type {object|null} */
  let planReviewJsonSchema = null;
  if (isPlanReviewer) {
    let queueRows = [];
    try { queueRows = (await readQueue()).jobs || []; } catch (e) { console.error('[scheduler] plan-reviewer spawn: readQueue failed', job.slug, e); }
    planReviewJsonSchema = await planReviewSchemaForSpawn({ ...job, cwd }, queueRows, prdPath);
  }
  const personaToolScope = buildPersonaToolScope(personaResolution.tools, { loadout: personaResolution.loadout, disallowed: HEADLESS_DISALLOWED_TOOLS, structuredOutput: isValidator || isPlanReviewer || isReportHandler });
  // Epic context packs (PRD 3154): the job's Epic's selected packs load as
  // --plugin-dir per pack, and their laws are appended AFTER the (already
  // capped) persona body — the persona cap never applies to laws. Fresh and
  // resume spawns alike; no Epic / no packs / an error = today's argv.
  // Persona-declared packs (`packs:`, recorded in the snapshot) load with the
  // Epic's. An unknown persona-declared pack parks the job (below); an
  // unknown Epic pack keeps being skipped (it was picked by a human at mint).
  const epicPackIds = Array.isArray(packEpic?.packs) ? packEpic.packs.map(String) : [];
  const personaPackIds = (personaResolution.packs || []).filter((p) => !epicPackIds.includes(p));
  const jobPackIds = [...epicPackIds, ...personaPackIds];
  let packArgs = { pluginDirArgs: [], laws: '' };
  /** @type {string[]|null} null = catalog unavailable (no pack refusal) */
  let unknownPacks = null;
  try {
    const composed = packSpawnArgs.composePackSpawnArgs({ packIds: jobPackIds.length ? jobPackIds : packEpic?.packs });
    if (composed && Array.isArray(composed.pluginDirArgs)) {
      packArgs = { pluginDirArgs: composed.pluginDirArgs, laws: typeof composed.laws === 'string' ? composed.laws : '' };
      unknownPacks = Array.isArray(composed.unknown) ? composed.unknown.map(String) : [];
    }
  } catch (err) {
    safeLog(`[scheduler] context packs skipped for ${job.slug}: ${err && err.message ? err.message : String(err)}\n`);
  }
  // Skills ride only inside packs: refuse every installed skill the persona's
  // packs (snapshot-pinned when pinned) do not carry.
  const skillDeny = await resolveSkillDeny({ packs: personaResolution.packs || [], loadout: personaResolution.loadout, cwd });
  safeLog(`[scheduler] skills=${skillDeny.denied} denied for ${job.slug}\n`);
  const jobPromptCache = await buildJobPromptCacheAfterProbe({ personaResolution, cwd, home: os.homedir() });
  safeLog(`${formatPromptCacheLog(jobPromptCache)}\n`);
  // Declared capabilities, fail-closed: an MCP server (declared or tool-named)
  // missing from the resolved known map, or an unknown persona-declared pack,
  // parks the job needs_review 'capability_unknown: <name>'; a credential-bearing
  // one parks 'capability_credentialed'. Never spawned with a widened config.
  const mcpResolution = resolveHeadlessMcpServers({ cwd, projectRoot: job.cwd || defaultCwd });
  let capRefusal = null;
  for (const name of resolvedMcpServerNames(personaToolScope?.tools, personaResolution.mcpServers || [])) {
    if (Object.prototype.hasOwnProperty.call(mcpResolution.credentialed, name)) {
      capRefusal = { code: 'capability_credentialed', detail: mcpResolution.credentialed[name] };
      break;
    }
  }
  if (!capRefusal) {
    const capabilityCheck = personaToolScopeArgs(personaToolScope, {
      mcpServers: mcpResolution.known,
      declaredServers: personaResolution.mcpServers || [],
      packs: unknownPacks ? personaPackIds : [],
      knownPacks: unknownPacks ? personaPackIds.filter((p) => !unknownPacks.includes(p)) : [],
    });
    if (capabilityCheck.refusal) {
      const { code, name } = capabilityCheck.refusal;
      const isPack = Array.isArray(unknownPacks) && unknownPacks.includes(String(name));
      capRefusal = { code, detail: code === 'capability_unknown' && !isPack ? `${name} (MCP server not defined in ~/.claude.json, <project>/.mcp.json or the project's local scope)` : name };
    }
  }
  if (capRefusal) {
    const { code, detail } = capRefusal;
    const refusalError = `${code}: ${detail}`;
    safeLog(`[scheduler] capability refused for ${job.slug} — not spawned: ${refusalError}\n`);
    closeFd();
    config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: refusalError, personaRefusal: { code, detail }, startedAt, finishedAt: Date.now(), durationMs: 0, ...SCHEDULER_META_IDENTITY, ...setupMeta, agentSnapshotId: personaResolution.agentSnapshotId || null });
    return { exitCode: -1, durationMs: 0, error: refusalError, sessionId, personaRefusal: { code, detail } };
  }
  // Project MCP pool: the job's project brings its approved, credential-free
  // servers, granted whole on top of the persona's own. Never a refusal source —
  // a credentialed/skipped pool server is logged and left out.
  const personaMcpNames = personaResolution.mcpServers || [];
  const projectMcpPool = resolveProjectMcpPool({ cwd, projectRoot: job.cwd || defaultCwd });
  const poolAdded = projectMcpPool.names.filter((n) => !personaMcpNames.includes(n) && Object.prototype.hasOwnProperty.call(mcpResolution.known || {}, n));
  const jobMcpServerNames = [...personaMcpNames, ...poolAdded];
  if (poolAdded.length) safeLog(`[scheduler] project MCP pool added for ${job.slug}: ${poolAdded.join(', ')}\n`);
  const poolLeftOut = [
    ...Object.entries(projectMcpPool.credentialed).map(([n, why]) => `${n} (credentialed: ${why})`),
    ...Object.entries(projectMcpPool.skipped).map(([n, why]) => `${n} (${why})`),
  ];
  if (poolLeftOut.length) safeLog(`[scheduler] project MCP pool skipped for ${job.slug}: ${poolLeftOut.join('; ')}\n`);
  const jobSystemPrompt = packArgs.laws
    ? (personaResolution.systemPrompt ? `${personaResolution.systemPrompt}\n\n${packArgs.laws}` : packArgs.laws)
    : personaResolution.systemPrompt;
  safeLog(`[scheduler] agentType=${job.agentType || '(none)'} agentSnapshot=${personaResolution.agentSnapshotId || '(unpinned)'}${personaResolution.pinned ? ' (pinned)' : ''}${personaResolution.repinned ? ` (re-pinned from ${personaResolution.repinned.from.slice(0, 8)}: agentType changed)` : ''} persona=${personaResolution.personaPath || '(from snapshot)'} model=${personaResolution.model}${personaEffort ? ` effort=${personaEffort}${effortResolution.source === 'prd' ? ' (prd)' : ''}` : ''} ${personaToolScope ? `tools=${personaToolScope.tools.length} scoped` : 'tools=unscoped'}\n`);

  // Authoritative guarantee that buildClaudeSpawnArgs (a pure sync helper,
  // called below via withChildAndLog) sees a resolved --permission-prompts
  // probe result — the module-load priming above is a warm-cache head start,
  // not a correctness guarantee on its own.
  await ensureCliCapsProbed();
  await ensureTimeoutShimOnce();

  const validatorEstimate = await resolveValidatorEstimate(job);
  // Only an os-sandbox policy uses it.
  const gitCommonDir = resolveJobSandboxDeps().available ? await resolveJobGitCommonDir(cwd) : null;

  return await new Promise((resolve) => {
    const claudeBin = resolveClaudeBin();
    // Strip Claude Code env and secrets that leak in when session-manager is
    // launched from a `claude` shell. CLAUDE_EFFORT=xhigh forces Opus and
    // overrides `--model sonnet`, so scheduled jobs burn Opus credits silently.
    // PATH must include Homebrew/user bins or the job's node/git children ENOENT
    // when Electron was launched from Finder/Dock on macOS (stripped PATH).
    // SM_PROJECT_ROOT is the main-tree cwd (never spawnCwd, which may be a
    // job/epic worktree) — forwarded by scheduler-mcp-server.cjs as
    // originProjectRoot so a job running inside its own worktree can still
    // resolve the real project for create-prd/open-session/readiness. See
    // projectRootResolve.cjs.
    // SM_SCHEDULER_JOB_SLUG marks the child (and the MCP servers it
    // inherits its env to) as a headless scheduled executor, so
    // scheduler-mcp-server.cjs can refuse scheduler_create_prd from inside a
    // run (issue #11 list C1 — the PRD 460 self-queue incident). Only a
    // persona whose whole job is decomposition may still queue.
    // SM_SCHEDULER_JOB_MCP_TOOLS tells scheduler-mcp-server.cjs which of its tools this job's
    // persona admits (see personaToolScope.cjs).
    // `launchEnv` is the launch circuit breaker's degraded-mode env (e.g.
    // MAX_THINKING_TOKENS=0 while an outdated CLI's thinking parameter is
    // being rejected — lib/scheduler/launchFailure.cjs); applied last so it wins.
    // Wall-clock budget, computed once: the budget watchdog below reads these
    // same values, and SM_SCHEDULER_JOB_DEADLINE_MS hands the child the epoch
    // ms at which that watchdog stops the job, so a tool it runs (e.g. a
    // batch voice render) can stop cleanly first. budgetExempt → no deadline.
    const budgetEstimate = budget.resolveBudgetEstimate({
      estimateMinutes: job.estimateMinutes,
      validatorEstimate,
      personaEstimate: job.estimateMinutes != null ? null : resolvePersonaDefaultEstimate(job.cwd, job.agentType || DEFAULT_PRD_AGENT_TYPE),
    });
    const jobBudgetMs = budget.computeJobBudgetMs(budgetEstimate);
    const budgetExempt = budget.isJobBudgetExempt(job);
    const jobVoiceId = (typeof job.voiceId === 'string' && VOICE_ID_RE.test(job.voiceId)) ? job.voiceId : null;
    const childEnv = cleanChildEnv({
      PATH: withTimeoutShimOnPath(pathWithUserBins()),
      SM_PROJECT_ROOT: cwd,
      SM_SCHEDULER_JOB_SLUG: job.slug,
      SM_SCHEDULER_JOB_MAY_QUEUE: (job.agentType === 'sm' || job.agentType === 'architect') ? '1' : '0',
      ...personaToolScopeEnv(personaToolScope, { declaredServers: jobMcpServerNames }),
      SM_SCHEDULER_JOB_RISK_TOOLS: JSON.stringify(jobRiskTools),
      // Names the Epic a tool-risk 'confirm' request belongs to (guard-tool-risk-policy.cjs).
      ...((job.epicId || job.sourcePromptId) ? { SM_SCHEDULER_JOB_EPIC_ID: job.epicId || job.sourcePromptId } : {}),
      BASH_DEFAULT_TIMEOUT_MS: String(BASH_DEFAULT_TIMEOUT_MS),
      BASH_MAX_TIMEOUT_MS: String(BASH_MAX_TIMEOUT_MS),
      ...(budgetExempt ? {} : { SM_SCHEDULER_JOB_DEADLINE_MS: String(Date.now() + jobBudgetMs) }),
      // The PRD's library voice (frontmatter voiceId) for a voiced tool the job runs; only a valid id, never otherwise.
      ...(jobVoiceId ? { SM_VOICE_ID: jobVoiceId } : {}),
      ...(launchEnv && typeof launchEnv === 'object' ? launchEnv : {}),
    });
    // cleanChildEnv inherits process.env; a job without a valid voiceId must never carry one.
    if (!jobVoiceId) delete childEnv.SM_VOICE_ID;
    // Same for a mission's evidence folder.
    if (missionEvidenceDir) childEnv.SM_MISSION_EVIDENCE_DIR = missionEvidenceDir;
    else delete childEnv.SM_MISSION_EVIDENCE_DIR;
    // Set AFTER cleanChildEnv returns, never inside the object passed to it:
    // cleanChildEnv strips every CLAUDE_CODE_*-prefixed key from its own
    // merged result (see cleanEnv.cjs), so setting it there would delete its
    // own addition. A headless run has no later turn, so a background task
    // it starts has nothing to report back to — same stall as a tool that
    // waits for one.
    childEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
    if (localJob) Object.assign(childEnv, localJob.envExtra);
    applyPromptCacheEnv(childEnv, launchEnv);
    // This run's artifact staging folder; harvestJobArtifacts ingests it
    // into the Artifacts store before the worktree is removed.
    try {
      childEnv.SM_ARTIFACTS_DIR = artifactStore.stagingDirFor({ runId: jobArtifactRunId(job, path.basename(runDir)) });
    } catch (e) {
      safeLog(`[scheduler] ${job.slug}: SM_ARTIFACTS_DIR not set — ${e && e.message ? e.message : e}\n`);
    }
    if (launchEnv && Object.keys(launchEnv).length) {
      safeLog(`[scheduler] launch mitigation env applied: ${Object.entries(launchEnv).map(([k, v]) => `${k}=${v}`).join(' ')}\n`);
    }

    // Track whether the agent has emitted a `result` event in its JSONL stream.
    // null until seen; then one of "success" | "error_max_turns" | … per the
    // claude harness's result subtype taxonomy.
    // Declared here (outer scope) so the onExit handler can reference it for
    // the success+killedBySignal → exitCode:0 mapping.
    let agentResultSubtype = null;

    // ---------- watchdog declarations ----------
    //
    // All three use fire-once-on-condition semantics (auto-clear on first fire).
    // Secondary timers created inside action() are registered via ctx.addTimer()
    // so they are cleared on child exit even if fired after the primary watchdog.

    // Result-tailer: a {"type":"result"} event that really ends the run starts
    // a grace timer — the agent declared done, so it should exit promptly. If
    // it doesn't, SIGTERM the process group (the cellar-publish failure mode:
    // unbounded background bashes kept the parent alive 22 min after the agent
    // emitted result=success).
    // `claude -p` also prints a result while a workflow it started still runs,
    // then takes a second turn. So the timer waits for pending tasks, and a
    // newer system/init or task_started cancels it. The wait is counted across
    // polls inside shouldFire, which fires once and then stops watching.
    // killedByWatchdog is set only when the grace expires, so a clean exit
    // during it is not misattributed to this watchdog.
    const { graceMs: resultGraceMs, pollMs: resultPollMs } = resultTailTimings();
    const turnTracker = createTurnTracker(logPath);
    let grace = null; // { since, activity } while the exit-grace timer runs
    const resultTailWatchdog = {
      label: 'result-tail',
      intervalMs: resultPollMs,
      shouldFire(ctx) {
        const turn = turnTracker.poll();
        if (grace && (!turn.settled || turn.activity !== grace.activity)) {
          ctx.safeLog('\n[scheduler] a newer turn or background task started; exit-grace timer cancelled\n');
          grace = null;
        }
        // An unfinished turn has no result to map a later kill onto.
        agentResultSubtype = turn.settled ? turn.resultSubtype : null;
        if (!turn.settled) return false;
        if (!grace) {
          grace = { since: Date.now(), activity: turn.activity };
          ctx.safeLog(`\n[scheduler] result event detected (subtype=${agentResultSubtype}); ` +
            `starting ${Math.round(resultGraceMs/1000)}s exit-grace timer\n`);
        }
        return Date.now() - grace.since >= resultGraceMs;
      },
      action(ctx) {
        ctx.safeLog(`\n[scheduler] post-result grace expired (${Math.round(resultGraceMs/1000)}s); ` +
          `child still alive — SIGTERM process group\n`);
        ctx.killedByWatchdog = 'result-tail';
        ctx.killTree('SIGTERM');
        const postResultKillTimer = setTimeout(() => {
          ctx.safeLog(`\n[scheduler] still alive ${Math.round(POST_RESULT_KILL_MS/1000)}s after SIGTERM — SIGKILL\n`);
          ctx.killTree('SIGKILL');
        }, POST_RESULT_KILL_MS);
        if (postResultKillTimer.unref) postResultKillTimer.unref();
        ctx.addTimer(postResultKillTimer);
      },
    };

    // Deadman: kill the child unconditionally after MAX_JOB_DURATION_MS.
    // shouldFire: () => true means the interval fires once at intervalMs then
    // auto-clears (fire-once-on-condition with a condition that's always true).
    const deadmanWatchdog = {
      label: 'deadman',
      intervalMs: MAX_JOB_DURATION_MS,
      shouldFire: () => true,
      action(ctx) {
        ctx.safeLog(`\n[scheduler] watchdog SIGKILL after ${MAX_JOB_DURATION_MS}ms\n`);
        ctx.killedByWatchdog = 'deadman';
        ctx.killTree('SIGKILL');
      },
    };

    // Idle-output watchdog: if log mtime stalls for IDLE_OUTPUT_KILL_MS the
    // agent is presumed stuck (network stall, infinite tool loop, compaction
    // wedge). SIGTERM the group, SIGKILL after POST_RESULT_KILL_MS.
    const idleTailWatchdog = {
      label: 'idle-tail',
      intervalMs: IDLE_CHECK_INTERVAL_MS,
      shouldFire(ctx) {
        try {
          const stat = fs.statSync(ctx.logPath);
          return Date.now() - stat.mtimeMs > IDLE_OUTPUT_KILL_MS;
        } catch { return false; }
      },
      action(ctx) {
        let idleMs = 0;
        try { idleMs = Date.now() - fs.statSync(ctx.logPath).mtimeMs; } catch { /* */ }
        ctx.safeLog(`\n[scheduler] idle-output watchdog: log mtime stalled ` +
          `${Math.round(idleMs/1000)}s (> ${Math.round(IDLE_OUTPUT_KILL_MS/1000)}s threshold) — SIGTERM process group\n`);
        ctx.killedByWatchdog = 'idle-tail';
        ctx.killTree('SIGTERM');
        const idleKillTimer = setTimeout(() => {
          ctx.safeLog(`\n[scheduler] idle watchdog: still alive ${Math.round(POST_RESULT_KILL_MS/1000)}s after SIGTERM — SIGKILL\n`);
          ctx.killTree('SIGKILL');
        }, POST_RESULT_KILL_MS);
        if (idleKillTimer.unref) idleKillTimer.unref();
        ctx.addTimer(idleKillTimer);
      },
    };

    // Wall-clock budget watchdog: unlike idleTailWatchdog above (which only
    // fires when the log mtime STALLS), this fires on total elapsed wall-
    // clock time regardless of whether the job keeps writing output — the
    // gap a chatty-but-runaway executor slips through (see
    // computeJobBudgetMs's header for the measured p50/p90/max this budget
    // is calibrated against). Only a PRD with an
    // explicit `budgetExempt: true` opts out entirely — logged once here so
    // an unbounded job is never silently unbounded.
    // budgetEstimate / jobBudgetMs / budgetExempt are computed once above,
    // before childEnv, so SM_SCHEDULER_JOB_DEADLINE_MS matches this watchdog.
    if (budgetExempt) {
      safeLog(`[scheduler] wall-clock budget watchdog EXEMPT for ${job.slug} ` +
        `(budgetExempt) — no wall-clock kill ceiling this run\n`);
    }
    let budgetWarningStamped = false;
    const budgetWatchdog = {
      label: 'budget',
      intervalMs: IDLE_CHECK_INTERVAL_MS,
      shouldFire(ctx) {
        if (budgetExempt) return false;
        const elapsedMs = Date.now() - ctx.startedAt;
        if (!budgetWarningStamped && elapsedMs >= jobBudgetMs * BUDGET_WARNING_FRACTION) {
          budgetWarningStamped = true;
          // Fire-and-forget (side effect inside a sync predicate, same pattern
          // resultTailWatchdog's shouldFire already uses for agentResultSubtype)
          // — exposes the warning on the row well before the kill fires, so
          // the renderer can show it without waiting for the next tick.
          mutate((state) => {
            const j = state.jobs.find((x) => x.slug === job.slug);
            if (!j) return;
            j.budgetWarning = { budgetMs: jobBudgetMs, elapsedMs, at: new Date().toISOString() };
          }).catch((e) => console.warn('[scheduler] budget-warning stamp failed', job.slug, e?.message));
        }
        return budget.shouldKillForBudget(elapsedMs, jobBudgetMs);
      },
      action(ctx) {
        const elapsedMs = Date.now() - ctx.startedAt;
        ctx.safeLog(`\n[scheduler] wall-clock budget watchdog: ran ${Math.round(elapsedMs / 60_000)}m ` +
          `(> ${Math.round(jobBudgetMs / 60_000)}m budget, estimateMinutes=${budgetEstimate ?? 0}) — SIGTERM process group\n`);
        ctx.killedByWatchdog = 'budget';
        ctx.killTree('SIGTERM');
        const budgetKillTimer = setTimeout(() => {
          ctx.safeLog(`\n[scheduler] budget watchdog: still alive ${Math.round(POST_RESULT_KILL_MS/1000)}s after SIGTERM — SIGKILL\n`);
          ctx.killTree('SIGKILL');
        }, POST_RESULT_KILL_MS);
        if (budgetKillTimer.unref) budgetKillTimer.unref();
        ctx.addTimer(budgetKillTimer);
      },
    };

    // ---------- spawn ----------

    // Distinct comm (`sm-claude-job`) + slug-labelled argv0 for System Monitor.
    // Both keep the word `claude`, which the /\bclaude\b/ reaper gates need.
    // An os-sandbox job gets its own private temp dir as its only tmp write
    // root (TMPDIR/TMP/TEMP point at it), so its Bash cannot write into other
    // /tmp dirs. Kept short and directly under os.tmpdir(): the CLI puts its
    // proxy unix sockets under $TMPDIR and socket paths cap at 108 bytes —
    // never move it under the run directory.
    const sandboxDeps = resolveJobSandboxDeps();
    const sandboxAgentType = job.agentType || 'dev-lead';
    const jobEnvironment = resolveJobEnvironment(cwd, sandboxAgentType, safeLog);
    const enforcementMode = environmentEnforcement();
    /** @type {string|null} */
    let sandboxTmpDir = null;
    if (sandboxDeps.available && jobEnvironment && jobEnvironment.profile.osSandboxRequired) {
      try {
        sandboxTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smj-'));
      } catch (e) {
        sandboxTmpDir = null;
        safeLog(`[scheduler] sandbox: private tmp dir not created (${(e && e.message) || e}); using ${os.tmpdir()}\n`);
      }
    }
    /** @type {any} */
    let sweepPolicy = null;
    const removeSandboxTmp = () => {
      const p = sweepPolicy;
      sweepPolicy = null;
      cleanupJobSandbox({ tmpDir: sandboxTmpDir, policy: p, cwd, spawnCwd: checkoutTop, launchCwd: spawnCwd, slug: job.slug, readQueue, defaultProjectCwd: DEFAULT_PROJECT_CWD, log: (m) => safeLog(`${m}\n`) });
      sandboxTmpDir = null;
    };
    const sandboxPolicy = buildJobSandboxSettings({
      agentType: sandboxAgentType,
      environment: jobEnvironment,
      worktreeDir: checkoutTop,
      launchDir: spawnCwd,
      projectRoot: cwd,
      gitCommonDir,
      homeDir: os.homedir(),
      tmpDir: sandboxTmpDir || os.tmpdir(),
      artifactsDir: childEnv.SM_ARTIFACTS_DIR || null,
      deps: sandboxDeps,
      mode: enforcementMode,
    });
    // Enforce mode: an environment that needs the OS sandbox and cannot get it
    // is never downgraded to tool rules — the job is not spawned and
    // spawnJob parks it needs_review 'environment_unavailable: <missing deps>'
    // through the personaRefusal path (parkPersonaRefusal → transitionJob).
    if (sandboxPolicy.refusal) {
      const { code, detail } = sandboxPolicy.refusal;
      const refusalError = `${code}: ${detail}`;
      try {
        appendAuditEvent('environment_would_block', wouldBlockRecord({
          slug: job.slug, persona: sandboxAgentType, environment: jobEnvironment ? jobEnvironment.id : null,
          what: 'os_sandbox_unavailable', detail: sandboxPolicy.summary.reason, mode: enforcementMode,
        }));
      } catch { /* audit must not break dispatch */ }
      safeLog(`[scheduler] environment ${jobEnvironment ? jobEnvironment.id : '(none)'} refused for ${job.slug} — not spawned: ${refusalError}\n`);
      closeFd();
      removeSandboxTmp();
      config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: refusalError, personaRefusal: { code, detail }, startedAt, finishedAt: Date.now(), durationMs: 0, sandbox: { ...sandboxPolicy.summary, tmpDir: null, enforcement: enforcementMode }, ...SCHEDULER_META_IDENTITY, ...setupMeta, agentSnapshotId: personaResolution.agentSnapshotId || null });
      resolve({ exitCode: -1, durationMs: 0, error: refusalError, sessionId, personaRefusal: { code, detail } });
      return;
    }
    prepareJobSandboxDirs({ policy: sandboxPolicy, cwd, spawnCwd: checkoutTop, launchCwd: spawnCwd, gitCommonDir, homeDir: os.homedir(), log: (m) => safeLog(`${m}\n`) });
    sweepPolicy = sandboxPolicy;
    // childEnv was built (and cleanChildEnv already ran) above.
    Object.assign(childEnv, sandboxChildEnv(sandboxPolicy, sandboxTmpDir || os.tmpdir()));
    // guard-tool-risk reads these to deny (enforce) or report (report mode)
    // the WebFetch/WebSearch calls the environment disallows.
    Object.assign(childEnv, environmentHookEnv({ environment: jobEnvironment, mode: enforcementMode, agentType: sandboxAgentType }));
    for (const wb of sandboxPolicy.wouldBlock) {
      try {
        appendAuditEvent('environment_would_block', wouldBlockRecord({
          slug: job.slug, persona: sandboxAgentType, environment: jobEnvironment ? jobEnvironment.id : null,
          what: wb.what, detail: wb.detail, mode: enforcementMode,
        }));
      } catch { /* audit must not break dispatch */ }
      safeLog(`[scheduler] environment would block (report mode, not blocked): ${wb.what} — ${wb.detail}\n`);
    }
    const sandboxAllowWrite = sandboxPolicy?.settings?.sandbox?.filesystem?.allowWrite;
    const sandboxWriteRoots = Array.isArray(sandboxAllowWrite) ? sandboxAllowWrite : null;
    const sandboxMeta = { ...sandboxPolicy.summary, tmpDir: sandboxTmpDir, enforcement: enforcementMode };
    safeLog(`[scheduler] sandbox: level=${sandboxMeta.level} environment=${sandboxMeta.environment ?? 'none'} profile=${sandboxMeta.profile ?? 'none'} ` +
      `network=${sandboxMeta.network ? (sandboxMeta.network.join(',') || 'none') : 'unrestricted'} reason=${sandboxMeta.reason ?? 'none'} ` +
      `tmp=${sandboxTmpDir ?? 'none'}\n`);
    const jobArgs = buildClaudeSpawnArgs({
      sandboxArgs: sandboxPolicy.argv,
      model: localJob ? localJob.model : trialResolution.model,
      effort: localJob ? localJob.effort : trialResolution.effort,
      sessionId,
      resume: !!resumeTarget,
      systemPrompt: jobSystemPrompt,
      toolScope: personaToolScope,
      mcpServerNames: jobMcpServerNames,
      pluginDirArgs: packArgs.pluginDirArgs,
      jsonSchema: jobJsonSchemaFor(job.agentType, planReviewJsonSchema),
      riskGuardSettingsPath,
      skillDeny: skillDeny.args,
      knownServers: mcpResolution.known,
      promptCache: jobPromptCache.promptCache,
    });
    const jobSpawn = claudeSpawnTarget('job', job.slug, claudeBin, jobArgs);

    // Spawn-time credential assertion: the FINAL env (after every
    // Object.assign above) must carry no SECRET_KEY_RE key. Refuse, never spawn.
    try {
      assertNoCredentials(childEnv, { site: 'scheduler-job' });
    } catch (credErr) {
      const errMsg = String((credErr && credErr.message) || credErr);
      safeLog(`[scheduler] ${errMsg}\n`);
      closeFd();
      config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: errMsg, startedAt, finishedAt: Date.now(), durationMs: 0, sandbox: sandboxMeta, ...SCHEDULER_META_IDENTITY, ...setupMeta, agentSnapshotId: personaResolution.agentSnapshotId || null });
      removeSandboxTmp();
      resolve({ exitCode: -1, durationMs: 0, error: errMsg, launchError: 'credentials_in_env', sessionId });
      return;
    }

    // Pre-spawn argv guard: one oversized argument makes spawn throw E2BIG.
    const oversized = launchFailure.findOversizedArg(jobSpawn.args || jobArgs);
    if (oversized) {
      const errMsg = `argv too large: ${oversized.flag} is ${oversized.bytes} bytes, over the ${launchFailure.MAX_ARG_BYTES}-byte per-argument limit; not spawned`;
      safeLog(`[scheduler] ${errMsg}\n`);
      closeFd();
      config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: errMsg, startedAt, finishedAt: Date.now(), durationMs: 0, sandbox: sandboxMeta, ...SCHEDULER_META_IDENTITY, ...setupMeta, agentSnapshotId: personaResolution.agentSnapshotId || null });
      removeSandboxTmp();
      resolve({ exitCode: -1, durationMs: 0, error: errMsg, launchError: 'argv_too_large', sessionId });
      return;
    }

    const scopePlan = planJobScope({ jobSpawn, jobArgs, slug: job.slug, startedAt });
    const scopeState = { unit: scopePlan.unit, runId: path.basename(runDir), pid: null, cgroupDir: null, finalized: false, memoryMaxMb: scopePlan.memoryMaxMb, agentType: job.agentType || 'dev-lead' };
    const launchSpawn = scopePlan.spawn;

    // Epic event log: job.tool_use per tool_use block in the job's stream-json
    // log (summary only, ≤200 chars, secrets redacted). Polled alongside the
    // other watchdogs (never fires), flushed once more on exit.
    const toolUseEmitter = createJobToolUseEmitter({
      job, logPath, appendEvent: epicEventLog.appendEpicEvent, logError: (msg) => console.error(msg),
    });
    const toolUseWatchdog = toolUseEmitter ? {
      label: 'tool-use-events',
      intervalMs: RESULT_TAIL_POLL_MS,
      shouldFire() { try { toolUseEmitter.poll(); } catch { /* never throws */ } return false; },
      action() {},
    } : null;

    const { child } = withChildAndLog({
      fd,
      logPath,
      safeLog,
      closeFd,
      spawn: {
        command: launchSpawn.command,
        stdinText: prompt,
        // Resume mode passes `--resume <sessionId>` (reconnect to the SAME
        // session) INSTEAD of `--session-id <sessionId>` (mint a new one) —
        // never both, see buildClaudeSpawnArgs.
        args: launchSpawn.args || jobArgs,
        options: {
          cwd: spawnCwd,
          env: childEnv,
          ...(launchSpawn.argv0 ? { argv0: launchSpawn.argv0 } : {}),
          ...(jobSpawn.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          // detached:true puts the child in its own process group so we can kill
          // the entire descendant tree (including any stray background bashes the
          // agent spawned) with killTree(pid). Without this, child.kill()
          // only kills the immediate `claude` process, leaving orphaned subprocs
          // that keep the parent alive (the 2026-05-10 cellar-publish hang).
          ...detachedSpawnOpts(),
        },
      },
      watchdogs: [resultTailWatchdog, deadmanWatchdog, idleTailWatchdog, budgetWatchdog, ...(toolUseWatchdog ? [toolUseWatchdog] : [])],
      onExit({ exitCode, signal, killedByWatchdog, error, spawnFailed, pid, safeLog: sl }) {
        if (toolUseEmitter) { try { toolUseEmitter.flush(); } catch { /* never breaks the exit path */ } }
        const leaked = jobLeftovers.listJobSurvivors(job.slug, pid);
        const durationMs = Date.now() - startedAt;
        finalizeJobScope(scopeState, sl);
        if (leaked.length > 0) {
          sl(`\n[scheduler] leaked ${leaked.length} descendant(s) left behind after the job exited: ` +
            `${leaked.map((p) => `pid=${p.pid} comm=${p.comm} pcpu=${p.pcpu} etimes=${p.etimes}s`).join(', ')}\n`);
        }

        if (error) {
          // Covers both synchronous spawn failure and child 'error' events.
          const errMsg = spawnFailed
            ? `spawn failed: ${error?.message ?? String(error)}`
            : error.message;
          sl(`\n[scheduler] ${errMsg}\n`);
          // Sync write: inside a Promise executor callback; must flush meta
          // before resolve() so the spawnJob mutate() that follows sees it.
          config.writeJsonSync(metaPath, { slug: job.slug, cwd, sessionId, exitCode: -1, error: errMsg, startedAt, finishedAt: Date.now(), durationMs, leakedDescendants: leaked, sandbox: sandboxMeta, ...SCHEDULER_META_IDENTITY, ...setupMeta, originSessionId, contextDigestApplied, agentSnapshotId: personaResolution.agentSnapshotId || null });
          removeSandboxTmp();
          resolve({ exitCode: -1, durationMs, error: errMsg, leakedDescendants: leaked, sessionId,
            ...(launchFailure.isArgvTooLargeSpawnError(error?.message) ? { launchError: 'argv_too_large' } : {}) });
          return;
        }

        // If we killed the child (via any watchdog or externally) AND the agent
        // had already emitted result=success, the work succeeded; only the
        // cleanup hung. Map the kill exit code to 0 so the job is marked
        // completed, not failed.
        // Node's child.on('exit') reports either code (normal) or signal (killed);
        // when killed by signal, code is null. We also check 143 (128+SIGTERM)
        // and 137 (128+SIGKILL) in case the process exited via signal-as-code.
        let effectiveCode = exitCode;
        const killedBySignal = signal === 'SIGTERM' || signal === 'SIGKILL' || exitCode === 143 || exitCode === 137 || exitCode === null;
        // A run that ended by itself reports its last result, even one printed
        // after the last poll. A killed run keeps what the watchdog last saw:
        // a dying child may print one more result.
        if (!killedBySignal) agentResultSubtype = turnTracker.finish().resultSubtype;
        // A budget kill must NEVER be laundered into a clean exit=0, even when
        // the agent had already emitted result=success before it fired — the
        // AC requires it always park needs_review, never silently 'completed'.
        // idle-tail/deadman/result-tail kills keep the existing success-mapping.
        const mappedToSuccess = agentResultSubtype === 'success' && killedBySignal && killedByWatchdog !== 'budget';
        if (mappedToSuccess) {
          effectiveCode = 0;
          sl(`\n[scheduler] mapping exit code=${exitCode} signal=${signal} → 0 ` +
            `(result=success was emitted before kill)\n`);
        }
        sl(`\n[scheduler] exit code=${effectiveCode} (raw code=${exitCode} signal=${signal}) ` +
          `duration=${Math.round(durationMs / 1000)}s\n`);
        // The scope's own OOM killer fired: name the cap instead of a generic exit.
        const memoryCapReason = memoryCapFailureReason(scopeState, effectiveCode);
        if (memoryCapReason) sl(`\n[scheduler] ${memoryCapReason}\n`);
        // Post any tool-risk 'confirm' requests the guard recorded (this job's, and
        // any a crashed run left behind) as Needs-you items. Fire-and-forget: never throws.
        needsYouStore.drainConfirmationRequests().then((r) => {
          if (r.created > 0 && mainWindow) sendIfAlive(mainWindow, 'needsYou:changed', {});
        }, () => {});
        const rateLimited = effectiveCode !== 0 && detectRateLimitInLog(logPath);
        const networkError = effectiveCode !== 0 && !rateLimited && detectNetworkErrorInLog(logPath);
        // Non-run detection (issue #11 lists A1–A3): the harness's `result`
        // event tells us whether the model ever got a turn. A first-request
        // API rejection (num_turns ≤ 1, output_tokens 0, `API Error:` text)
        // is a broken ENVIRONMENT, not a failed PRD — spawnJob routes it to
        // the launch circuit breaker instead of failed/investigation.
        const resultStats = launchFailure.readResultEvent(logPath);
        const launchFailed = (effectiveCode !== 0 && !rateLimited && !networkError)
          ? launchFailure.classifyLaunchFailure(resultStats)
          : null;
        if (launchFailed) {
          sl(`\n[scheduler] LAUNCH FAILURE (${launchFailed.kind}${launchFailed.httpStatus ? ` HTTP ${launchFailed.httpStatus}` : ''}): ` +
            `${launchFailed.message} — no turn was taken; this is not a PRD failure\n`);
        }
        // Formatted once, here, off the FINAL durationMs (more accurate than
        // the watchdog action's own snapshot at kill time) — matches the
        // reason string format the AC requires verbatim. See
        // resolveBudgetKillOutcome's own header for why this is gated on
        // killedBySignal, not on killedByWatchdog alone.
        const budgetKillOutcome = budget.resolveBudgetKillOutcome({
          killedByWatchdog, killedBySignal, durationMs, jobBudgetMs, estimateMinutes: budgetEstimate,
        });
        const { budgetKillReason } = budgetKillOutcome;
        const effectiveKilledByWatchdog = budgetKillOutcome.killedByWatchdog;
        // Sync write: child 'exit' handler must flush meta before resolve()
        // so the spawnJob mutate() that follows sees the persisted exit code.
        config.writeJsonSync(metaPath, {
          slug: job.slug, cwd, sessionId, exitCode: effectiveCode, rateLimited, networkError,
          launchFailure: launchFailed,
          numTurns: resultStats?.numTurns ?? null, outputTokens: resultStats?.outputTokens ?? null,
          totalCostUsd: resultStats?.totalCostUsd ?? null, terminalReasonFromHarness: resultStats?.terminalReason ?? null,
          launchEnvApplied: launchEnv && Object.keys(launchEnv).length ? Object.keys(launchEnv) : [],
          startedAt, finishedAt: Date.now(), durationMs, leakedDescendants: leaked,
          agentResultSubtype, mappedFromSignal: mappedToSuccess ? signal || `code=${exitCode}` : null,
          killedByWatchdog: effectiveKilledByWatchdog, budgetKillReason,
          ...(memoryCapReason ? { error: memoryCapReason, memoryCapKill: { oomKills: scopeState.oomKills, memoryMaxMb: scopeState.memoryMaxMb ?? null } } : {}),
          sandbox: sandboxMeta,
          ...SCHEDULER_META_IDENTITY, ...setupMeta,
          originSessionId, contextDigestApplied,
          agentSnapshotId: personaResolution.agentSnapshotId || null,
          ...(personaResolution.repinned ? { agentSnapshotRepinned: personaResolution.repinned } : {}),
          ...(isPlanReviewer ? { agentType: 'plan-reviewer', model: spawnModel } : {}),
        });
        removeSandboxTmp();
        // Only the OS-sandboxed run can hit a sandbox refusal; stamped at finalize if the row ends failed/needs_review.
        const sandboxLimit = sandboxMeta.level === 'os-sandbox'
          ? sandboxLimitFromStreamJson(readTail(logPath, 16384), sandboxWriteRoots ? { writeRoots: sandboxWriteRoots } : {}) : null;
        resolve({
          exitCode: effectiveCode, durationMs, rateLimited, networkError, sandboxLimit, launchFailure: launchFailed, resultStats,
          leakedDescendants: leaked, sessionId, killedByWatchdog: effectiveKilledByWatchdog, budgetKillReason,
          ...(memoryCapReason ? { error: memoryCapReason, memoryCapReason } : {}),
        });
      },
    });

    if (child) {
      safeLog(`[scheduler] spawned pid=${child.pid} sessionId=${sessionId} (process group)\n\n`);
      // The one synchronous, authoritative dispatch record (see
      // jobSupervisorRecord.cjs). detached:true → setsid → pgid === pid, so
      // no process.getpgid. A write failure must never fail the dispatch.
      try {
        supervisorRecord.writeSupervisorRecord({
          runDir, slug: job.slug, cwd, runId: path.basename(runDir), pid: child.pid, pgid: child.pid,
          identity: procIdentityOf(child.pid), execCwd: spawnCwd,
          worktreeDir: worktreeTop || null, worktreeBranch: worktreeTop ? `sm-job/${job.slug}` : null,
          sessionId, startedAt, budgetMs: budgetExempt ? null : jobBudgetMs, maxDurationMs: null,
          idleKillMs: IDLE_OUTPUT_KILL_MS, schedulerPid: process.pid, codeSha: SCHEDULER_CODE_SHA,
          scopeUnit: scopePlan.unit,
        });
      } catch (e) {
        const message = e?.message ?? String(e);
        console.error(`[scheduler] FAILED to write supervisor record for ${job.slug} pid=${child.pid}: ${message}`);
        appendAuditEvent('supervisor_record_write_failed', { slug: job.slug, cwd, pid: child.pid, error: message });
      }
      // Make this job the OOM killer's preferred victim over Electron.
      biasJobOomScore(child.pid);
      if (scopeState.unit) {
        // systemd-run moves itself into the scope just before exec; read the
        // cgroup now (the process may be gone at finalize), retrying briefly.
        scopeState.pid = child.pid;
        scopeState.cgroupDir = readJobCgroupDir(child.pid, scopeState.unit);
        startJobScopeSampling(scopeState);
        for (const delay of scopeState.cgroupDir ? [] : [500, 3000]) {
          const t = setTimeout(() => {
            if (!scopeState.cgroupDir && !scopeState.finalized) {
              scopeState.cgroupDir = readJobCgroupDir(child.pid, scopeState.unit);
              startJobScopeSampling(scopeState);
            }
          }, delay);
          if (t.unref) t.unref();
        }
      }
      // Persist runtime.pid with one retry — still fire-and-forget (must
      // never block the spawn), but a final failure is now loud instead of
      // silently swallowed. A silent failure here is exactly what let the
      // pidless-grace reaper terminalize a live, working job (runtime.pid
      // never landed, so selectReapableJobs had no way to tell "never
      // spawned" from "spawned but unrecorded").
      if (onPid) {
        (async () => {
          try {
            await onPid(child.pid, sessionId, cwd);
          } catch (firstErr) {
            try {
              await onPid(child.pid, sessionId, cwd);
            } catch (finalErr) {
              const message = finalErr?.message ?? String(finalErr);
              console.error(`[scheduler] FAILED to persist runtime.pid for ${job.slug} pid=${child.pid}: ${message}`);
              appendAuditEvent('job_pid_persist_failed', { slug: job.slug, cwd, pid: child.pid, error: message });
            }
          }
        })();
      }
    }
  });
}

// pickNextBatch and pickForProject are defined in lib/scheduler/schedulerBatch.cjs and
// required at the top of this file. Group-ordering gates are evaluated per
// project (keyed by cwd) so jobs in different repos run concurrently up to
// the cap; within one project, sequential-group semantics are preserved.

// isFixPlanSlug/classifyDiscoveredFixPlan/resolveIsFixPlan now live in
// lib/scheduler/fixPlanSlug.cjs (PRD 1131) — see that module's header for why slug
// shape alone is no longer sufficient to classify a fix plan.


/**
 * Returns true for statuses that a fix-plan completion should promote
 * (clear) on the original job. Both 'failed' and 'needs_review' are
 * recoverable via a fix-plan; 'completed', 'running', 'pending' are not.
 */
function isPromotableOriginal(status) {
  return status === 'failed' || status === 'needs_review';
}

/**
 * Pure helper: given a completed fix-plan slug (e.g. '451-fix-foo'), find the
 * SPECIFIC promotable original job it heals. Matches on the full
 * numeric-prefixed slug ('451-foo'), not just the base ('foo') — two
 * needs_review jobs can share a base slug with different NN prefixes
 * (e.g. '451-foo' and '453-foo'), and a fix plan must only heal the
 * lineage whose NN it was authored against. Exported for tests.
 */
function healTargetForFix(fixSlug, jobs, fixOf) {
  const own = fixOf ?? (jobs.find((x) => x && x.slug === fixSlug) || {}).fixOf;
  const originalSlug = fixParentSlug(fixSlug, own);
  return jobs.find((x) => x.slug === originalSlug && isPromotableOriginal(x.status) && !isCancelledRow(x)) || null;
}

/**
 * A fix plan succeeded for `orig`. An artifact-only parent (PRD declares
 * deliverable: artifact) is re-queued to pending for a fresh run, because
 * promoting it would mark it done without its record (4418: live probe never
 * re-run, artifactEvidence stayed ok:false). Any other parent is promoted to
 * completed as before. Returns 'requeued' | 'completed' | 'skipped'
 * ('skipped' = already re-queued once for this fix plan; a repeat boot pass
 * must not loop the parent back to pending after it failed again).
 */
function applyFixSuccessToOriginal(orig, fixSlug, { promoteReason, promoteSource, requeueSource }) {
  if (orig.deliverable === 'artifact') {
    if (orig.requeuedByFix === fixSlug) return 'skipped';
    const ok = resetJobFields(orig, `requeued: fix plan ${fixSlug} succeeded`, { source: requeueSource });
    if (ok) {
      orig.error = null; // the reason lives on the transition, not as a row error
      orig.requeuedByFix = fixSlug;
      delete orig.completedBy;
      delete orig.looksDone;
      return 'requeued';
    }
    return 'skipped';
  }
  transitionJob(orig, 'completed', { reason: promoteReason, source: promoteSource });
  orig.exitCode = 0;
  orig.error = null;
  orig.completedBy = fixSlug;
  delete orig.looksDone;
  return 'completed';
}

/**
 * Build the Opus investigation prompt. Pure/hermetic so its content can be
 * unit-tested (no spawn, no fs). Inputs are the already-resolved values that
 * spawnInvestigation computes.
 */
function buildInvestigationPrompt({ failedJob, cwd, failedLogPath, originalBody, logTail, fixPath, deadChild = null, recordPath = null, recordIgnored = true }) {
  const runtimePaths = RUNTIME_NAMESPACES.map((ns) => `session-manager-operations/${ns}/`).join(', ');
  const recordRule = (recordPath && !recordIgnored)
    ? `- The only allowed record location is ${recordPath}. If the fix plan asks for a record file, it must be exactly this path.
- Stage the record with plain \`git add ${recordPath}\`.`
    : recordPath
      ? '- This repo\'s .gitignore ignores the fix-plan record path, so the fix plan must not ask for any record file.'
      : '- No record path is available for this repo, so the fix plan must not ask for any record file.';
  const recordsSection = `

# Records and commits
${recordRule}
- A fix plan that only confirms already-landed work changes no file and makes no commit.
- The scheduler closes such a fix plan on a truthful SCHEDULER_VERDICT: PASS with no commit, so never add a record just so the job can close.
- Never name any of these paths as a file to write or commit (machine-local runtime state): ${runtimePaths}
- Never tell the executor to run \`git add -f\` or \`git add --force\`.`;
  const deadFixChildNote = deadChild ? `

# This is a REOPENED investigation — your own prior fix plan died
You already investigated this job once and produced a fix-plan PRD, \`${deadChild.slug}\`, which was
supposed to heal it. That fix-plan job itself reached a terminal, non-completed status
(\`${deadChild.status}\`) without ever fixing the original failure — so the parent job you are now
investigating is stuck again with nothing left to retry it automatically. This is the ONE reopen
this parent gets; do not cold-read the log and re-derive the plan that already failed.

Dead fix-plan child's own outcome:
- Slug: ${deadChild.slug}
- Status: ${deadChild.status}
- Verifier verdict: ${deadChild.verifierVerdict ?? '(none recorded)'}
- Error: ${deadChild.error ?? '(none recorded)'}

Read why THAT job died (its own run log, if any, under the runs directory) before writing a new
fix-plan PRD, and make sure your new plan is genuinely different from — not a repeat of — whatever
that dead child attempted.` : '';
  const abandonedBackgroundTaskNote = failedJob.verifierVerdict === 'abandoned_background_task' ? `

# Known failure class: abandoned background task
This job's verifier verdict is \`abandoned_background_task\`: the transcript shows a Bash command
auto-backgrounded past its foreground timeout, and the run ended waiting for a "you will be
notified when it completes" callback a headless run structurally cannot receive. This is NOT
evidence the work failed — it is evidence the run stopped short of its finish protocol. The work is
usually already written and correct; only the commit is missing.

By the time this investigation runs, the failed job's isolated worktree (if it ran in one) has
already been cleaned up — \`${cwd}\` is the BASE repo, not that worktree, so a plain \`git status\`/
\`git diff\` there will usually show nothing even though real work was produced. The scheduler
salvages any uncommitted diff from a killed job's worktree BEFORE deleting it${
    failedJob.salvagePatch ? `, and this job's salvage patch was captured at:\n\n   ${failedJob.salvagePatch}` : ', to a `.uncommitted.patch` file next to the run log — check the run dir for one'
  }.

The fix-plan PRD you write for this MUST instruct its executor to, in order:
1. Check for a salvage patch (named \`<slug>.uncommitted.patch\` in the run directory${failedJob.salvagePatch ? `, e.g. \`${failedJob.salvagePatch}\`` : ''}) and, if found, apply it to the working tree BEFORE inspecting \`git status\`/\`git diff\` in ${cwd} for uncommitted changes matching the original PRD's acceptance criteria.
2. If the work is present (via the applied patch or already in the tree) and satisfies the acceptance criteria, run the project's verify commands and COMMIT it — do not re-implement or re-plan the PRD from scratch.
3. Only fall back to re-implementing whatever acceptance criteria are genuinely missing after applying any salvage patch, not the whole PRD.` : '';
  const runCommitNotLandedNote = failedJob.verifierVerdict === 'run_commit_not_landed' ? `

# Known failure class: run_commit_not_landed
This job's verifier verdict is \`run_commit_not_landed\`: the run committed its work on a detached
HEAD or a branch that never reached the base, and the scheduler pinned each such commit under
\`refs/sm-stranded/${failedJob.slug}/\`. The finished work EXISTS; it just never landed. This is NOT
evidence the work failed.

The job's worktree is gone, but the git object store is shared with every new worktree, so a
\`git cherry-pick <sha>\` of a pinned commit works from any checkout of ${cwd}. List the pinned commits with:

   git -C ${cwd} for-each-ref refs/sm-stranded/${failedJob.slug}/

If no pin exists, the failure log names the SHA instead (${failedLogPath}).

The fix-plan PRD you write for this MUST instruct its executor to, in order:
1. Cherry-pick the pinned commits onto the base branch, oldest first.
2. Run the original PRD's gate on the result.
3. Then re-implement only the acceptance criteria that do not apply or are still missing after the cherry-pick — do not re-implement or re-plan the whole PRD from scratch.` : '';
  return `You are investigating a failed scheduled job in the session-manager queue. Your ONLY job is to write a fix-plan PRD file. Do NOT attempt the fix yourself.${deadFixChildNote}${abandonedBackgroundTaskNote}${runCommitNotLandedNote}

# Failed job
- Slug: ${failedJob.slug}
- Title: ${failedJob.title}
- cwd: ${cwd}
- Exit code: ${failedJob.exitCode}
- Full failure log: ${failedLogPath}

# Original PRD body (this is what the job was trying to do)
\`\`\`
${originalBody}
\`\`\`

# Last ~16KB of the failure log (stream-json format from \`claude -p\`)
\`\`\`
${logTail}
\`\`\`
Log format note: the log is one JSON object per line, with keys in no fixed order. Select events by their parsed \`type\` field, never by a line prefix such as \`{"type":"result"\`. Example:
python3 -I -c "import json,sys; L=[o for o in (json.loads(l) for l in open(sys.argv[1]) if l.startswith('{')) if o.get('type')=='result']; print(L[-1].get('structured_output'))" <log>

# Your task
1. Read the full failure log at ${failedLogPath} if the tail above isn't sufficient.
2. Read source files in ${cwd} as needed to understand the context.
3. Identify the root cause of the failure.
3.5. Before writing the fix-plan PRD file, print a block summarizing the root
   cause in 15 lines or fewer, in exactly this form (plain text between the
   tags, no markdown fences):

   <RCA>
   <your root-cause summary here>
   </RCA>

   This is parsed out of your transcript and folded into the RCA feedback item
   already filed for this job, so it must stand alone (the reader won't have
   your reasoning, only this block).
4. Write a NEW fix-plan PRD file at exactly this path:

   ${fixPath}

5. The frontmatter MUST be exactly this format (no extra keys):
   \`\`\`
   ---
   title: Fix: <short summary of the fix>
   cwd: ${cwd}
   estimateMinutes: <your time estimate>
   isFixPlan: true
   ---
   \`\`\`
   \`isFixPlan: true\` is REQUIRED — it is the scheduler's provenance signal that this PRD is a
   genuine auto-authored fix plan (not a human/agent PRD whose slug merely happens to start with
   "fix-"); omitting it means this fix plan will not get its depth-cap/zero-edit-commit-guard
   exemptions.
   \`cwd\` must be the git repo root where the fix will actually land. If the failed job's cwd is
   not that repo (e.g. a scratch dir like \`/tmp\`), set \`cwd:\` to the correct repo root instead —
   the scheduler's commit guard and post-run verifier read git state from this path, and a
   non-repo cwd parks even a fully green, committed run in \`needs_review\`.
   List each file under \`# Files\` as \`- <repo-relative path>\` with nothing else on the line; put any note about a file in the Implementation notes, never on its path line.
   The job sandbox refuses every write under \`.claude/agents\`, \`.claude/commands\`, \`.claude/skills\`, \`.claude/hooks\` and \`.claude/settings*.json\` (Edit and Write too), so the fix plan must NEVER list such a path in \`# Files\`. If the only fix is there, write no fix plan and report that the edit is lead-inline work for the Epic's lead session in the Epic chat (see PRD_AUTHORING.md #job-sandbox-limits).
6. The PRD body MUST be self-contained — \`claude -p\` runs it on a fresh Sonnet session with NO conversation context. Include:
   - Root-cause analysis (what went wrong and why)
   - Concrete fix steps (specific files / commands / edits)
   - Verification command(s) the next agent should run to confirm the fix
   - Acceptance criteria
   - Before writing the fix-plan PRD body, read
     \`plugins/session-manager-dev/skills/develop/standards.md\` (resolve it relative to the failed
     job's repo root — for session-manager-authored PRDs that is this cwd). Inline its
     \`## Execution discipline (headless runs)\` section VERBATIM into the new fix-plan PRD under an
     \`## Engineering standards\` heading, exactly as the \`/develop\` skill's Phase 1 does for normal
     PRDs. Reuse that convention — do not invent a second, paraphrased set of warnings. The headless
     Sonnet executor that runs your fix-plan sees no skills and no conversation, so inlining these
     rules verbatim is the only way they reach it.
   - Known failure class — "delegated instead of executed": if the failure log tail above shows the
     failed run invoked the \`Skill\` tool with a \`session-manager-dev:develop\` or
     \`session-manager-dev:process-feedback\` argument, and/or called \`ScheduleWakeup\`, and then exited
     0 without producing the diff/tests its PRD demanded, recognize this as a self-delegation failure.
     In that case LEAD the fix-plan PRD by quoting VERBATIM the canonical rule from standards.md's
     Execution discipline section — "You ARE the executor — never re-queue or self-schedule" — rather
     than authoring new prose. Instruct the fix-plan's executor plainly that a queued PRD is the task,
     not evidence of completion, and that the deliverable is the code diff.${recordsSection}

DO NOT attempt the fix. ONLY write the file. When the file exists, exit immediately.`;
}

/**
 * Pure predicate: a run whose meta.json shows a clean exit (exitCode 0) and
 * whose verdicts.json verdict is completed-equivalent (clean / the
 * pass_no_commit exemptions) has nothing left to diagnose — spawning an
 * Opus investigation for it just manufactures a depth+1 fix-of-a-fix PRD for
 * already-shipped work. Any missing/malformed input is treated as "don't
 * skip" (fail-open: never let a missing artifact suppress a real
 * investigation). Exported for tests.
 */
function shouldSkipInvestigationForCleanRun({ meta, verdicts }) {
  if (!meta || meta.exitCode !== 0) return false;
  if (!verdicts || !COMPLETED_EQUIVALENT_VERDICTS.has(verdicts.verdict)) return false;
  return true;
}

/**
 * Reads <runDir>/<slug>.meta.json + <slug>.verdicts.json off disk for the
 * shouldSkipInvestigationForCleanRun guard. Fails safe to {} on any read/parse
 * error (never suppresses an investigation on a missing artifact).
 */
function readRunOutcomeSidecars(runDir, slug) {
  const readJson = (p) => {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
  };
  return {
    meta: readJson(path.join(runDir, `${slug}.meta.json`)),
    verdicts: readJson(path.join(runDir, `${slug}.verdicts.json`)),
    // outcome.json (launchFailure.writeOutcomeSidecar) is the one sidecar
    // that carries landedCommit — reused by the dispatch-time sidecar-
    // reconcile guard and the pre-dispatch landedCommit backfill below,
    // rather than growing a second reader for the same directory.
    outcome: readJson(path.join(runDir, `${slug}.outcome.json`)),
  };
}

/**
 * Spawn an Opus investigation session for a failed job. The investigator's job
 * is to read the failure log + original PRD, identify the root cause, and write
 * a fix-plan PRD into prds/<NN>-fix-<base>.md. Reconcile picks it up; the next
 * Sonnet slot fires it. Investigations themselves are NOT queue entries — they
 * run out-of-band, so they don't consume the concurrency cap. They DO consume
 * tokens, which the when-available throttle will reflect on the next poll.
 *
 * Skipped if the failed job is itself a fix-plan (avoids infinite recursion),
 * or if the run being investigated actually verified clean (nothing to fix —
 * see shouldSkipInvestigationForCleanRun).
 */
const INVESTIGATION_LAUNCH_KEY = 'investigation';

function spawnInvestigation(failedJob, runDir, opts) { return trackInFlight(spawnInvestigationUntracked(failedJob, runDir, opts)); }

async function spawnInvestigationUntracked(failedJob, runDir, { deadChild = null } = {}) {
  if (isUnfinishedMission(failedJob)) {
    console.log(`[scheduler] skip investigation: ${failedJob.slug} is a mission; the ladder re-queues it`);
    return { deferred: false };
  }
  // Auto-dispatch hold first — before anything below can spawn a process
  // (probeClaudeVersion included). A held needs_review row stays eligible for
  // the periodic auto-fix pass; a plain 'failed' row (never a
  // selectAutoFixTargets target) waits in deferredInvestigations, which that
  // same pass drains once the hold clears.
  const queueState = await readQueue().catch(() => null);
  if (investigationHold(failedJob.slug, queueState?.config)) {
    if (failedJob.status !== 'needs_review' && !deferredInvestigations.has(failedJob.slug)) {
      deferredInvestigations.set(failedJob.slug, { failedJob, runDir });
    }
    return { deferred: true, held: true };
  }
  // A row waiting on its own red preflight spends nothing on the model
  // ladder: the precondition is the cause, not the work.
  if (reviewLadder.hasActivePreflightHold(failedJob)) {
    console.log(`[scheduler] skip investigation: ${failedJob.slug} is held on its preflight`);
    return { deferred: false };
  }
  // The probe launches with the same CLI as the job it diagnoses. While
  // that CLI cannot launch at all (launch circuit breaker, issue #11 list
  // B1: probes e4f82da2/d374e6bf died on the same HTTP 400 as the runs
  // they were investigating) there is nothing to diagnose — skip, loudly.
  {
    const state = queueState;
    const block = state?.launchBlocks?.[INVESTIGATION_LAUNCH_KEY];
    const jobBlock = state?.launchBlocks?.[launchFailure.launchBlockKeyFor(failedJob)];
    const gate = launchFailure.evaluateLaunchGate(block || jobBlock, { now: Date.now(), claudeVersion: await probeClaudeVersion() });
    if (gate.state === 'blocked') {
      console.log(`[scheduler] skip investigation: ${failedJob.slug} — ${gate.reason}`);
      await mutate((s) => {
        const j = s.jobs.find((x) => x.slug === failedJob.slug);
        if (j) { j.autoFixOutcome = 'launch-blocked'; j.autoFixNote = gate.reason; }
      }).catch(() => {});
      return { deferred: false };
    }
  }
  // Resume-first recovery (PRD 1111) always gets first refusal — a job
  // eligible for a bounded `--resume` dispatch must never also get a
  // cold-read fix-plan PRD authored in the same pass. selectResumeRecoveryTarget
  // returns null for every job shape spawnInvestigation is normally called
  // with (e.g. plain 'failed' jobs never carry verifierVerdict
  // 'uncommitted_changes'), so this is a no-op for the common case.
  if (reviewLadder.selectResumeRecoveryTarget(failedJob)) {
    console.log(`[scheduler] skip investigation: ${failedJob.slug} is resume-recovery eligible`);
    return { deferred: false };
  }
  // Mechanical recovery (PRD 1130): same first-refusal treatment — a job
  // eligible for a pure-git retry must never also get a cold-read fix-plan
  // PRD authored in the same pass.
  if (reviewLadder.selectMechanicalRecoveryTarget(failedJob, reviewLadder.isHeadSensitiveFailureKind(failedJob.integrationFailureKind) ? await gitTreeGuard.gitHead(failedJob.cwd || DEFAULT_PROJECT_CWD) : null)) {
    console.log(`[scheduler] skip investigation: ${failedJob.slug} is mechanical-recovery eligible`);
    return { deferred: false };
  }
  // stray_checkout is environmental (the project's own checkout sits off the
  // expected base branch) — no fix-plan PRD can ever land against it; a human
  // must fix the checkout. Authoring one anyway just re-hits the same refusal
  // on every retry, forever blocking dependents.
  if (failedJob.integrationFailureKind === 'stray_checkout') {
    console.log(`[scheduler] skip investigation: ${failedJob.slug} integration blocked by stray checkout (environmental)`);
    return { deferred: false };
  }
  if (reviewLadder.isFixPlanBeyondDepthCap(failedJob.slug, failedJob.investigationDepth, failedJob.isFixPlan)) {
    console.log(`[scheduler] skip investigation: ${failedJob.slug} is a fix plan at/beyond depth cap (depth=${failedJob.investigationDepth ?? 'none'})`);
    return { deferred: false };
  }
  {
    const { meta, verdicts } = readRunOutcomeSidecars(runDir, failedJob.slug);
    if (shouldSkipInvestigationForCleanRun({ meta, verdicts })) {
      console.log(`[scheduler] skip investigation: ${failedJob.slug} last run verified ${verdicts.verdict} (exit 0) — nothing to diagnose`);
      return { deferred: false };
    }
  }
  // A drain (lib/scheduler/upgradeDrain.cjs) admits no NEW work: queue instead of spawning.
  if (drainActive || runtimeState.investigationCount() >= MAX_CONCURRENT_INVESTIGATIONS) {
    // Queue for retry when a slot frees rather than dropping — otherwise a failed
    // job (never 'needs_review', so reverifyNeedsReview won't retry it) would
    // silently never get an auto-authored fix-plan.
    if (!deferredInvestigations.has(failedJob.slug)) {
      deferredInvestigations.set(failedJob.slug, { failedJob, runDir });
      console.log(`[scheduler] investigation queued for ${failedJob.slug} (slot busy, ${deferredInvestigations.size} waiting)`);
    }
    return { deferred: true };
  }
  // Reserve the slot synchronously (before any await) so concurrent callers can't
  // both pass the cap check. Released in onExit, on any pre-spawn early return, or
  // on a synchronous throw (try/catch below) — and releasing hands the slot to a
  // queued investigation so none are stranded.
  runtimeState.reserveInvestigation(failedJob.slug);
  let slotReleased = false;
  const releaseSlot = () => {
    if (slotReleased) return;
    slotReleased = true;
    runtimeState.releaseInvestigation(failedJob.slug);
    drainDeferredInvestigation();
  };
  try {

  const failedLogPath = path.join(runDir, `${failedJob.slug}.log`);
  const investigationLogPath = path.join(runDir, `${failedJob.slug}.investigation.log`);

  // livePrdDir is the SAME dir the original PRD lives in right now (usually
  // its Epic-scoped `epics/<epicId>/prds/`) — the fix plan must land there
  // too, since consolidateFlatPrds only ever sweeps the retired flat dir
  // (prdDirForCwd) and would archive a freshly-authored fix plan on the very
  // next reconcile() pass before it ever gets a queue row. Only fall back to
  // the flat dir when the original PRD can't be found on disk at all — an
  // archived twin (archivedPrdPathForJob) is deliberately NOT used for the
  // write dir, only for reading originalBody below.
  let originalBody = '';
  const { fixPath, fixSlug, livePrdDir } = await resolveFixPlanPath(failedJob);
  try {
    const originalPath = livePrdDir ? path.join(livePrdDir, `${failedJob.slug}.md`) : prdPaths.archivedPrdPathForJob(failedJob);
    originalBody = (await parsePrd(originalPath)).body;
  } catch {
    originalBody = failedJob.bodyPreview || '(original PRD missing from disk)';
  }

  const logTail = readTail(failedLogPath, 16 * 1024) || '(failed to read log)';

  // A dead-fix-plan reopen (PRD 1129) targets the SAME fixPath its dead
  // child was originally authored at, by construction (fixSlugFor is a pure
  // function of the parent) — the file existing is not staleness here, it's
  // the whole reason a reopen was offered. Skip the guard in that one case
  // so the second investigation can overwrite the dead plan; every other
  // caller keeps the original protection against clobbering a live sibling.
  if (fs.existsSync(fixPath) && !deadChild) {
    console.log(`[scheduler] skip investigation: fix plan already exists at ${fixPath}`);
    releaseSlot();
    return { deferred: false };
  }
  recordExpectedFixParent(fixSlug, failedJob.slug);

  // cwd fallback: if the failed job's cwd is missing on disk, the investigator
  // child would itself fail to spawn (ENOENT). Fall back to DEFAULT_PROJECT_CWD
  // so the investigation can still write a fix plan that updates the cwd or
  // re-creates the missing project directory.
  let cwd = failedJob.cwd || DEFAULT_PROJECT_CWD;
  try { fs.accessSync(cwd, fs.constants.X_OK); }
  catch {
    console.warn(`[scheduler] investigation cwd missing (${cwd}); falling back to ${DEFAULT_PROJECT_CWD}`);
    cwd = DEFAULT_PROJECT_CWD;
  }
  // A non-git cwd is unusable as a fix-plan cwd: the commit guard, worktree
  // isolation, and runVerify's PASS+commit sentinel override all read git
  // state from job.cwd, so a fix plan rooted at e.g. /tmp gets parked in
  // needs_review even when its commit really landed. (Incident:
  // 99-fix-e2e-needs-review-test, 2026-08-07 — green, committed 6ecbd40,
  // PASS sentinel, still needs_review.)
  if (!gitTreeGuard.isGitRepoSync(cwd)) {
    console.warn(`[scheduler] investigation cwd is not a git repo (${cwd}); falling back to ${DEFAULT_PROJECT_CWD}`);
    cwd = DEFAULT_PROJECT_CWD;
  }
  // The one record path a fix plan may name (PRD 2883), and whether the target
  // repo ignores it — several sibling repos ignore all of
  // session-manager-operations/, so it is checked, never assumed tracked.
  // exit 0 = ignored, exit 1 = not ignored, anything else = treat as ignored.
  const recordPath = fixPlanRecordPath(failedJob.epicId, fixSlug);
  let recordIgnored = true;
  try {
    await sharedGitExec.execGit(cwd, ['check-ignore', '-q', '--no-index', '--', recordPath], { timeout: 10000 });
    recordIgnored = true;
  } catch (err) {
    recordIgnored = !(err && err.code === 1);
  }
  const prompt = buildInvestigationPrompt({ failedJob, cwd, failedLogPath, originalBody, logTail, fixPath, deadChild, recordPath, recordIgnored });

  // Phase 1: open log fd for pre-spawn diagnostics.
  const { fd, safeLog, closeFd } = openLog(investigationLogPath);
  const sessionId = randomUUID();
  safeLog(`[scheduler] investigation starting for ${failedJob.slug} at ${new Date().toISOString()}\n[scheduler] target fix PRD: ${fixPath}\n[scheduler] sessionId=${sessionId}\n\n`);

  const investigationPromptCheck = validatePromptForSpawn(prompt, `<investigation prompt for ${failedJob.slug}>`);
  if (!investigationPromptCheck.ok) {
    safeLog(`\n[scheduler] ${investigationPromptCheck.error}\n`);
    closeFd();
    releaseSlot();
    return { deferred: false };
  }

  // Mark the job 'investigating' so the Queue UI shows an active status for
  // the whole probe duration — previously this left the job's persisted
  // status frozen at 'failed'/'needs_review' the entire time, which read as
  // "nothing is happening" even though an Opus process was actively running.
  //
  // Live-row check, in the SAME mutate: `failedJob` can be a stale snapshot
  // (the deferred-investigation path keeps one from the moment the slot was
  // busy) and the row underneath it can have moved on — most commonly the
  // background gate shadow completed it in this same pass. Re-check the row
  // actually read here, not the snapshot the caller passed in: it must
  // exist, its live status must still be 'needs_review' or 'failed', and
  // transitionJob must accept the move. Fail closed on any of the three —
  // never spawn a probe for a row that is already finished or gone.
  let liveCheck = { ok: false, status: 'gone' };
  await mutate((s) => {
    const j = s.jobs.find((x) => x.slug === failedJob.slug);
    if (!j) return;
    const statusEligible = (j.status === 'needs_review' || j.status === 'failed') && !isCancelledRow(j) && !reviewLadder.hasActivePreflightHold(j);
    const transitioned = statusEligible && transitionJob(j, 'investigating', { reason: 'spawning investigation probe', source: 'spawnInvestigation:start' });
    liveCheck = { ok: statusEligible && transitioned, status: j.status };
  });
  if (!liveCheck.ok) {
    const msg = `[scheduler] skip investigation: ${failedJob.slug} is now ${liveCheck.status} — not probing`;
    console.log(msg);
    safeLog(`${msg}\n`);
    closeFd();
    releaseSlot();
    return { deferred: false };
  }
  await broadcast({ flush: true });

  await ensureCliCapsProbed();
  await ensureTimeoutShimOnce();
  const claudeBin = resolveClaudeBin();
  const childEnv = cleanChildEnv({
    PATH: withTimeoutShimOnPath(pathWithUserBins()), // Homebrew/user bins for macOS
    BASH_DEFAULT_TIMEOUT_MS: String(BASH_DEFAULT_TIMEOUT_MS),
    BASH_MAX_TIMEOUT_MS: String(BASH_MAX_TIMEOUT_MS),
  });
  // Set AFTER cleanChildEnv returns, never inside the object passed to it:
  // cleanChildEnv strips every CLAUDE_CODE_*-prefixed key from its own merged
  // result (see cleanEnv.cjs), so setting it there would delete its own
  // addition. A headless run has no later turn, so a background task it
  // starts has nothing to report back to — same stall as a tool that waits
  // for one.
  childEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';

  // Investigation needs only a deadman watchdog — no idle-tail or result-tail
  // since investigations are short-running Opus probes with a hard ceiling.
  const deadmanWatchdog = {
    label: 'deadman',
    intervalMs: MAX_INVESTIGATION_DURATION_MS,
    shouldFire: () => true,
    action(ctx) {
      ctx.safeLog(`\n[scheduler] investigation watchdog SIGKILL after ${MAX_INVESTIGATION_DURATION_MS}ms\n`);
      ctx.killedByWatchdog = 'deadman';
      ctx.killTree('SIGKILL');
    },
  };

  // Phase 2: spawn with lifecycle managed by withChildAndLog.
  const probeSpawn = claudeSpawnTarget('aux', 'investigate', claudeBin);
  const { child } = withChildAndLog({
    fd,
    logPath: investigationLogPath,
    safeLog,
    closeFd,
    spawn: {
      command: probeSpawn.command,
      stdinText: prompt,
      args: [
        '-p',
        '--model', 'opus',
        ...buildJobSandboxSettings({
          agentType: 'investigation', worktreeDir: cwd, projectRoot: cwd,
          homeDir: os.homedir(), tmpDir: os.tmpdir(), deps: resolveJobSandboxDeps(),
        }).argv,
        ...headlessPermissionArgs(),
        '--disallowedTools', HEADLESS_DISALLOWED_TOOLS.join(','),
        '--output-format', 'stream-json',
        '--verbose',
        '--session-id', sessionId,
      ],
      options: { cwd, env: childEnv, ...(probeSpawn.argv0 ? { argv0: probeSpawn.argv0 } : {}) },
    },
    watchdogs: [deadmanWatchdog],
    onExit({ exitCode, error, spawnFailed, safeLog: sl }) {
      releaseSlot();
      clearExpectedFixParent(fixSlug, failedJob.slug); // 5446: any outcome
      // Restore the pre-investigation status now that the probe has exited —
      // 'investigating' must never be the job's resting state.
      mutate((s) => {
        const j = s.jobs.find((x) => x.slug === failedJob.slug);
        if (j && j.status === 'investigating') {
          transitionJob(j, failedJob.status || 'failed', { reason: 'investigation probe exited — restoring prior status', source: 'spawnInvestigation:onExit' });
          delete j.runtime;
        }
      })
        .then(() => broadcast({ flush: true }))
        .catch(() => {});
      if (error) {
        const errMsg = spawnFailed
          ? `investigation spawn failed: ${error?.message ?? String(error)}`
          : `investigation error: ${error.message}`;
        sl(`\n[scheduler] ${errMsg}\n`);
        // Stamp the outcome even on this early exit — otherwise the job is
        // left with autoFixAttempted: true and no outcome, which used to
        // read as a permanent dead-end (see selectAutoFixTargets).
        mutate((s) => {
          const j = s.jobs.find((x) => x.slug === failedJob.slug);
          if (j) j.autoFixOutcome = 'error';
        }).catch(() => {});
        return;
      }
      sl(`\n[scheduler] investigation exit code=${exitCode}\n`);
      if (exitCode !== 0) {
        const probeResult = launchFailure.readResultEvent(investigationLogPath);
        const probeLaunchFailure = launchFailure.classifyLaunchFailure(probeResult);
        if (probeLaunchFailure) {
          sl(`\n[scheduler] investigation LAUNCH FAILURE (${probeLaunchFailure.kind}): ${probeLaunchFailure.message} — arming '${INVESTIGATION_LAUNCH_KEY}' launch block\n`);
          probeClaudeVersion().then((claudeVersion) => mutate((s) => {
            s.launchBlocks = s.launchBlocks || {};
            s.launchBlocks[INVESTIGATION_LAUNCH_KEY] = launchFailure.armLaunchBlock(s.launchBlocks[INVESTIGATION_LAUNCH_KEY] || null, {
              kind: probeLaunchFailure.kind, httpStatus: probeLaunchFailure.httpStatus, message: probeLaunchFailure.message,
              now: Date.now(), claudeVersion, slug: failedJob.slug, runId: failedJob.runId ?? null,
            });
            const j = s.jobs.find((x) => x.slug === failedJob.slug);
            if (j) { j.autoFixOutcome = 'launch-blocked'; j.autoFixNote = `investigation probe never ran: ${probeLaunchFailure.message}`; }
          })).catch(() => {});
          return;
        }
      }
      // Fold the investigation's <RCA> summary into the root-cause report already
      // written for this job (needs_review jobs only — writeRcaReport no-ops when
      // failedJob has no verifierVerdict, e.g. plain 'failed' jobs never got one).
      const investigationText = extractRcaBlock(readTail(investigationLogPath, 64 * 1024));
      if (investigationText) {
        writeRcaReport({
          job: failedJob,
          runDir,
          verdict: failedJob.verifierVerdict,
          annotations: failedJob.verifierAnnotations,
          investigationText,
        }).catch((e) => {
          console.error('[scheduler] writeRcaReport (investigation enrichment) error', failedJob.slug, e);
        });
      }
      if (fs.existsSync(fixPath)) {
        console.log(`[scheduler] investigation produced fix plan: ${fixSlug}`);
        try { stampFixOfInFixPlan(fixPath, failedJob.slug); } catch (e) {
          console.error('[scheduler] stampFixOfInFixPlan error', fixPath, e);
        }
        mutate((s) => {
          const j = s.jobs.find((x) => x.slug === failedJob.slug);
          if (j) j.autoFixOutcome = 'plan';
          // Dead-fix-plan reopen (PRD 1129): fixSlugFor is a pure function of
          // the parent, so the freshly-authored plan landed at the SAME slug
          // as the dead child — reconcile() sees an already-known slug and
          // will never re-mint a pending row for it. Explicitly reset the
          // dead child's own row here so the overwritten plan actually gets
          // a chance to run, rather than sitting inert behind a permanently
          // terminal queue row. force:true because 'skipped' (a valid dead
          // status here) is otherwise reset-refused by design.
          if (deadChild) {
            const child = s.jobs.find((x) => x.slug === deadChild.slug);
            // A child held on its own red preflight is left alone — the
            // reset would drop the hold and re-fire it into the same wall.
            if (child && !reviewLadder.hasActivePreflightHold(child)) {
              resetJobFields(child, 'reset by dead-fix-plan reopen: parent investigation authored a new plan', {
                force: true, source: 'spawnInvestigation:dead-fix-plan-reopen',
              });
            }
          }
        }).catch(() => {});
      } else {
        console.log(`[scheduler] investigation finished WITHOUT producing fix plan (slug=${failedJob.slug}, code=${exitCode})`);
        // Record the no-plan outcome so selectAutoFixTargets can offer one
        // bounded retry instead of permanently dead-ending behind the
        // 1-attempt cap (autoFixAttempted stays true).
        mutate((s) => {
          const j = s.jobs.find((x) => x.slug === failedJob.slug);
          if (j) j.autoFixOutcome = 'no-plan';
        }).catch(() => {});
      }
      // Trigger a tick so the new fix plan is reconciled into the queue and fired.
      tickQueue().catch(() => {});
    },
  });

  if (child) {
    safeLog(`[scheduler] investigation pid=${child.pid}\n\n`);
    try {
      supervisorRecord.writeSupervisorRecord({
        runDir, slug: `${failedJob.slug}.investigation`, kind: 'investigation', cwd: failedJob.cwd ?? null,
        runId: path.basename(runDir), pid: child.pid, pgid: child.pid, identity: procIdentityOf(child.pid),
        execCwd: failedJob.cwd ?? null, worktreeDir: null, worktreeBranch: null, sessionId: null,
        startedAt: Date.now(), budgetMs: null, maxDurationMs: MAX_INVESTIGATION_DURATION_MS, idleKillMs: null,
        schedulerPid: process.pid, codeSha: SCHEDULER_CODE_SHA,
      });
    } catch (e) {
      const message = e?.message ?? String(e);
      console.error(`[scheduler] FAILED to write supervisor record for investigation ${failedJob.slug} pid=${child.pid}: ${message}`);
      appendAuditEvent('supervisor_record_write_failed', { slug: failedJob.slug, cwd: failedJob.cwd, pid: child.pid, error: message, kind: 'investigation' });
    }
    runtimeState.stampInvestigationPid(failedJob.slug, child.pid);
    // Recorded so findStrandedInvestigations (a post-restart maintenance
    // sweep — the live process has no other way to know a probe is still
    // running) can tell a live probe apart from one whose owning process is
    // long gone, the same way reapDeadRunningJobs checks a running job's
    // runtime.pid.
    mutate((s) => {
      const j = s.jobs.find((x) => x.slug === failedJob.slug);
      if (j && j.status === 'investigating') j.runtime = { pid: child.pid };
    }).catch(() => {});
  }
  return { deferred: false };
  } catch (e) {
    // A synchronous throw before onExit is wired (e.g. resolveClaudeBin not found,
    // openLog failure, spawn setup) must not strand the reserved slot, and must
    // not strand the job on the transient 'investigating' status either.
    releaseSlot();
    resolveFixPlanPath(failedJob).then((r) => clearExpectedFixParent(r.fixSlug, failedJob.slug)).catch(() => {});
    mutate((s) => {
      const j = s.jobs.find((x) => x.slug === failedJob.slug);
      if (j && j.status === 'investigating') {
        transitionJob(j, failedJob.status || 'failed', { reason: 'investigation spawn threw before exiting — restoring prior status', source: 'spawnInvestigation:catch' });
        delete j.runtime;
      }
    })
      .then(() => broadcast({ flush: true }))
      .catch(() => {});
    throw e;
  }
}

/**
 * computeLaunchHolds(state) → Map<slug, reason>
 *
 * The launch circuit breaker's per-tick view (lib/scheduler/launchFailure.cjs, issue
 * #11): every pending row whose persona is blocked is held with its reason;
 * when a persona's backoff has elapsed exactly ONE of its pending rows is
 * left pickable (the half-open probe) and the rest are held behind it. A
 * CLI version change drops the block outright — that is the incident's real
 * fix (`claude update`) and the queue must resume on the next tick.
 * Mutates nothing; spawnJob makes the durable decision at dispatch.
 */
async function computeLaunchHolds(state, { now = Date.now(), claudeVersion } = {}) {
  const held = new Map();
  const blocks = state?.launchBlocks;
  if (!blocks || typeof blocks !== 'object' || !Object.keys(blocks).length) return held;
  const version = claudeVersion === undefined ? await probeClaudeVersion() : claudeVersion;
  const probeAllowed = new Set();
  for (const j of state.jobs || []) {
    if (j.status !== 'pending') continue;
    const key = launchFailure.launchBlockKeyFor(j);
    const block = blocks[key];
    if (!block) continue;
    const gate = launchFailure.evaluateLaunchGate(block, { now, claudeVersion: version });
    if (gate.state === 'open') continue;
    if (gate.state === 'probe' && !probeAllowed.has(key)) {
      probeAllowed.add(key);
      continue;
    }
    held.set(j.slug, gate.state === 'probe'
      ? `launch blocked (${block.kind}) — waiting for this tick's probe of '${key}'`
      : gate.reason);
  }
  return held;
}

/**
 * A run that never got a turn (res.launchFailure — see executeJob's onExit)
 * is routed here instead of the failed/investigation path (issue #11 lists
 * A1–A3, B1): the row goes back to `pending` carrying the API's own message
 * as its error, no retry budget is consumed, no auto-fix probe is spawned
 * (it would die the same way), and the persona's launch circuit breaker is
 * armed so the queue stops re-dispatching identical doomed launches while
 * still self-healing on backoff / CLI update / human Retry.
 */
/**
 * Pure state mutation behind handleLaunchFailure (exported for tests): arms
 * the persona's breaker and returns the job's `running` row to `pending`
 * carrying the API message. Returns the armed block.
 */
function applyLaunchFailure(s, { job, lf, runId, launchKey, mitigationApplied, claudeVersion, now = Date.now() }) {
  s.launchBlocks = s.launchBlocks || {};
  s.launchMitigations = s.launchMitigations || {};
  const prev = s.launchBlocks[launchKey] || null;
  const armed = launchFailure.armLaunchBlock(prev, {
    kind: lf.kind, httpStatus: lf.httpStatus, message: lf.message, now, claudeVersion,
    slug: job.slug, runId, mitigationApplied,
  });
  s.launchBlocks[launchKey] = armed;
  // A mitigation that was in force and still failed is no longer proven —
  // drop it so the hint and the next probe are honest.
  if (mitigationApplied && s.launchMitigations[launchKey]) delete s.launchMitigations[launchKey];
  const i = (s.jobs || []).findIndex((x) => x.slug === job.slug);
  if (i >= 0 && s.jobs[i].status === 'running') {
    const prevCount = s.jobs[i].launchFailure?.count ?? 0;
    const msg = `launch failure (${lf.kind}${lf.httpStatus ? ` HTTP ${lf.httpStatus}` : ''}): ${lf.message}`;
    resetJobFields(s.jobs[i], msg, { source: 'spawnJob:launch-failure' });
    s.jobs[i].launchFailure = {
      kind: lf.kind, httpStatus: lf.httpStatus ?? null, message: lf.message,
      at: new Date(now).toISOString(), runId, count: prevCount + 1, mitigationApplied,
    };
    s.jobs[i].terminalReason = `launch_failure:${lf.kind}`;
    s.jobs[i].heldReason = armed.exhausted
      ? `launch blocked (${lf.kind}) after ${armed.attempts} failed probe(s) — ${armed.hint}`
      : `launch blocked (${lf.kind}) — re-probe at ${armed.until}. ${armed.hint}`;
  }
  return armed;
}

async function handleLaunchFailure({ job, res, runId, runDir, launchKey, launchEnv, claudeVersion }) {
  const lf = res.launchFailure;
  const now = Date.now();
  const mitigationApplied = !!(launchEnv && Object.keys(launchEnv).length);
  let armed = null;
  await mutate((s) => {
    armed = applyLaunchFailure(s, { job, lf, runId, launchKey, mitigationApplied, claudeVersion, now });
  });
  launchFailure.writeOutcomeSidecar(runDir, job.slug, {
    runId,
    exitCode: res.exitCode,
    durationMs: res.durationMs ?? null,
    numTurns: res.resultStats?.numTurns ?? null,
    outputTokens: res.resultStats?.outputTokens ?? null,
    totalCostUsd: res.resultStats?.totalCostUsd ?? null,
    verdict: null,
    status: 'pending',
    terminalReason: `launch_failure:${lf.kind}`,
    launchFailure: { kind: lf.kind, httpStatus: lf.httpStatus ?? null, message: lf.message },
    launchEnvApplied: launchEnv ? Object.keys(launchEnv) : [],
    filesChanged: 0,
    landedCommit: null,
  });
  try {
    appendError({
      cwd: job.cwd || DEFAULT_PROJECT_CWD,
      scope: 'scheduler',
      level: 'error',
      message: `launch failure (${lf.kind}) for ${job.slug}: ${lf.message} — persona '${launchKey}' blocked, attempt ${armed?.attempts}${armed?.exhausted ? ' (exhausted; needs CLI update or Retry)' : ''}`,
      meta: { slug: job.slug, runId, kind: lf.kind, httpStatus: lf.httpStatus ?? null, claudeVersion: claudeVersion ?? null, mitigationApplied, hint: armed?.hint },
    });
  } catch { /* durable logging must never break the queue */ }
  console.error(`[scheduler] ${job.slug}: LAUNCH FAILURE (${lf.kind}${lf.httpStatus ? ` HTTP ${lf.httpStatus}` : ''}) — ${lf.message}. ` +
    `Persona '${launchKey}' blocked (attempt ${armed?.attempts}${armed?.until ? `, re-probe at ${armed.until}` : ', exhausted'}). ${armed?.hint}`);
  await broadcast({ flush: true });
}

// Scheduler-scoped error sink for failures that would otherwise be invisible
// in packaged/npx builds (stdout unread). Never throws.
function reportSchedulerError(message, slug, e) {
  try {
    logs.writeLine({
      scope: 'scheduler',
      level: 'error',
      message,
      meta: { slug, error: e?.message || String(e), stack: e?.stack },
    });
  } catch { /* logging must never be the thing that fails */ }
  try {
    appendAuditEvent('scheduler_error', { slug, message, error: e?.message || String(e), stack: e?.stack });
  } catch { /* same */ }
}

/**
 * Salvage, integrate and clean up a job's throwaway worktree once its run has
 * ended. NEVER throws: any rejection (salvage / integrate / cleanup) is
 * reported through deps.reportSchedulerError and surfaces as
 * `worktreeIntegrationFailure`, so spawnJob's finalize mutate always runs and
 * the job can never be left `running`. The branch is kept on every failure.
 * @returns {Promise<{worktreeLeftoverDirty: string[], salvagePatch: string|null,
 *   worktreeIntegrationFailure: string|null, worktreeIntegrationDetail: object|null,
 *   mergeAutoResolved: string|null, mergeAutoResolvedPaths: string[]|null,
 *   uncommittedSnapshot: {sha: string, ref: string}|null}>}
 */
/**
 * Paths changed on `branch` since `forkSha` (or its merge-base with
 * `baseBranch` when forkSha is missing). execFile, no shell. Throws on git error.
 * @param {{ cwd: string, branch: string, forkSha?: string|null, baseBranch?: string|null }} a
 * @returns {Promise<string[]>}
 */
async function gitChangedPaths({ cwd, branch, forkSha, baseBranch }) {
  const run = (args) => new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
  let base = forkSha;
  if (!base) {
    if (!baseBranch) throw new Error('no forkSha or baseBranch');
    base = (await run(['merge-base', baseBranch, branch])).trim();
  }
  const out = await run(['diff', '--name-only', `${base}..${branch}`]);
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/**
 * spawnJob finalize decision for a fix plan whose branch the auto-fix guard
 * refused for widening the job sandbox: park needs_review, no recovery rung,
 * no auto-promote. Non-empty paths only; otherwise the input is unchanged.
 * @param {{ sandboxWidenPaths: string[]|null|undefined, effectiveStatus: string, unavailable?: string|null }} a
 */
function sandboxWidenFinalizeDecision({ sandboxWidenPaths, effectiveStatus, unavailable = null }) {
  if ((Array.isArray(sandboxWidenPaths) && sandboxWidenPaths.length) || unavailable) {
    return { effectiveStatus: 'needs_review', skipRecovery: true, skipAutoPromote: true };
  }
  return { effectiveStatus, skipRecovery: false, skipAutoPromote: false };
}

/**
 * The original a completed fix plan may auto-promote, or null. A sandbox-widen
 * park is never auto-promoted — only an architect reset releases it.
 * @param {string} fixSlug @param {any[]} jobs @param {string} source
 */
function autoPromoteTargetForFix(fixSlug, jobs, source) {
  const orig = healTargetForFix(fixSlug, jobs);
  if (!orig) return null;
  if (reviewLadder.isSandboxWidenPark(orig)) {
    console.log(`[scheduler] ${source}: skip ${orig.slug} via ${fixSlug} — sandbox-widen park, needs a reset by the Epic's lead session`);
    return null;
  }
  return orig;
}

/**
 * Fix-plan landing guard: sandbox environment paths a fix-plan job's branch
 * changed since forkSha. Non-fix job → { paths: [], unavailable: false }. A git
 * error → { paths: [], unavailable: true, error } (logged + audit
 * `sandbox_widen_check_unavailable`); callers park exactly as for a hit, since
 * a sandbox change is a security decision and "could not inspect" never lands.
 * Shared by finalizeJobWorktree and the reap PASS-landing path.
 * @param {{ job: { slug: string, isFixPlan?: boolean }, cwd: string, branch: string, forkSha?: string|null, baseBranch?: string|null, changedPaths?: Function, source?: string }} a
 * @returns {Promise<{ paths: string[], unavailable: boolean, error?: string }>}
 */
async function fixBranchSandboxWidenPaths({ job, cwd, branch, forkSha, baseBranch, changedPaths, source }) {
  if (!job || !resolveIsFixPlan(job.slug, job.isFixPlan)) return { paths: [], unavailable: false };
  const list = changedPaths || gitChangedPaths;
  try {
    return { paths: sandboxEnvironmentPaths(await list({ cwd, branch, forkSha: forkSha || null, baseBranch: baseBranch || null })), unavailable: false };
  } catch (e) {
    const error = String(/** @type {any} */ (e)?.message || e);
    console.error(`[scheduler] ${job.slug}: sandbox-widen guard could not list changed paths (${error}) — not integrating; parking`);
    appendAuditEvent('sandbox_widen_check_unavailable', { slug: job.slug, cwd, branch, error, ...(source ? { source } : {}) });
    return { paths: [], unavailable: true, error };
  }
}

/**
 * In-place fix-plan guard decision: which commits in the run's range to judge.
 * With a sibling in-place run overlapping, only this run's own attributed
 * commits (ownShas) are checked; with overlap but no ownShas, or no overlap,
 * the whole range (a false park is releasable; a missed widen is not). Each
 * checked commit's changed paths come from pathsForCommits(sha); a throw there
 * yields { unavailable: true, error } (park). Null for a non-fix job or no hit.
 * @param {{ isFixPlan: boolean, rangeCommits: Array<string|{sha?: string}>|null|undefined, ownShas?: string[]|null, siblingOverlap: boolean, pathsForCommits: (sha: string) => (string[]|Promise<string[]>) }} a
 * @returns {Promise<{ sandboxWidenPaths: string[], landedShas: string[], unavailable?: boolean, error?: string }|null>}
 */
async function inPlaceSandboxWidenDecision({ isFixPlan, rangeCommits, ownShas, siblingOverlap, pathsForCommits }) {
  if (!isFixPlan) return null;
  const range = (rangeCommits || []).map((c) => (typeof c === 'string' ? c : c?.sha)).filter(Boolean);
  const own = (ownShas || []).map((s) => String(s || '').toLowerCase()).filter((s) => /^[0-9a-f]{7,}$/.test(s));
  const matches = (/** @type {string} */ sha) => { const l = sha.toLowerCase(); return own.some((o) => l.startsWith(o) || o.startsWith(l)); };
  const ownInRange = siblingOverlap && own.length ? range.filter((sha) => matches(/** @type {string} */ (sha))) : [];
  const checked = ownInRange.length ? ownInRange : range;
  const paths = new Set();
  const landedShas = [];
  for (const sha of checked) {
    let changed;
    try { changed = await pathsForCommits(/** @type {string} */ (sha)); } catch (e) {
      return { sandboxWidenPaths: [], landedShas: [], unavailable: true, error: `${sha}: ${String(/** @type {any} */ (e)?.message || e)}` };
    }
    const hits = sandboxEnvironmentPaths(changed);
    if (hits.length) { landedShas.push(/** @type {string} */ (sha)); hits.forEach((h) => paths.add(h)); }
  }
  if (!landedShas.length) return null;
  return { sandboxWidenPaths: [...paths], landedShas };
}

/**
 * Shared fail-closed outcome for both in-place fix-plan guards (spawnJob and
 * reapDeadRunningJobs). Lists `headBefore..headNow` with the STRICT lister and
 * returns `{ unavailableError }` (park as unavailable) when: the range listing
 * rejects; headNow is null while headBefore is set; or headBefore is null
 * while the run is known to have committed (`committed` true — transcript
 * commit shas present, or HEAD moved per computeCommittedDuringRun), reason
 * `commit range unknown`. A null headBefore with no known commit is a no-op
 * (`{ decision: null }`). Otherwise `{ decision }` from inPlaceSandboxWidenDecision,
 * with a per-commit paths error mapped to `{ unavailableError }`.
 * @param {{ cwd: string, headBefore: string|null|undefined, headNow: string|null|undefined, committed: boolean, ownShas?: string[]|null, siblingOverlap: boolean, pathsForCommits: (sha: string) => (string[]|Promise<string[]>) }} a
 * @returns {Promise<{ decision: { sandboxWidenPaths: string[], landedShas: string[] }|null, unavailableError?: undefined }|{ unavailableError: string, decision?: undefined }>}
 */
async function inPlaceFixGuardOutcome({ cwd, headBefore, headNow, committed, ownShas, siblingOverlap, pathsForCommits }) {
  try {
    if (!headBefore) return committed ? { unavailableError: 'commit range unknown' } : { decision: null };
    if (!headNow) return { unavailableError: 'HEAD unreadable after run' };
    const rangeCommits = headNow === headBefore ? [] : await gitTreeGuard.gitRangeCommitsStrict(cwd, headBefore, headNow);
    const decision = await module.exports.inPlaceSandboxWidenDecision({ isFixPlan: true, rangeCommits, ownShas, siblingOverlap, pathsForCommits });
    if (decision && decision.unavailable) return { unavailableError: decision.error || 'unknown error' };
    return { decision };
  } catch (e) {
    return { unavailableError: String(/** @type {any} */ (e)?.message || e) };
  }
}

/**
 * Turn an inPlaceFixGuardOutcome result into the decision object both in-place
 * guards (spawnJob + reaper) act on: unavailable → a parking decision, else the
 * outcome's decision (null = nothing to park).
 * @param {{ decision?: any, unavailableError?: string }} outcome
 */
function guardOutcomeToDecision(outcome) {
  return outcome.unavailableError
    ? { sandboxWidenPaths: [], landedShas: [], unavailable: true, error: outcome.unavailableError }
    : (outcome.decision ?? null);
}

/**
 * True when another job in the same cwd ran (or is running) during
 * [startIso, endMs] — the in-place sibling-overlap signal shared by the
 * fix-plan guard and commit attribution.
 * @param {any[]} jobs @param {{ slug: string, cwd: string, defaultCwd: string, startIso: string|null, endMs: number }} a
 */
function inPlaceSiblingOverlap(jobs, { slug, cwd, defaultCwd, startIso, endMs }) {
  const myStart = Date.parse(startIso || "") || 0;
  return (jobs || []).some((j) => {
    if (j.slug === slug || (j.cwd || defaultCwd) !== cwd) return false;
    if (j.status === 'running') return true;
    const jStart = Date.parse(j.startedAt);
    const jEnd = Date.parse(j.finishedAt);
    if (!Number.isFinite(jStart) && !Number.isFinite(jEnd)) return false;
    const s0 = Number.isFinite(jStart) ? jStart : jEnd;
    const e0 = Number.isFinite(jEnd) ? jEnd : jStart;
    return s0 <= endMs && e0 >= myStart;
  });
}

/**
 * A fix plan's diff touched a sandbox environment file: park the fix row
 * needs_review with an environmentLimit (stops the review ladder auto-fixing
 * the fix) and park the original job it heals with a review notice naming
 * the proposed change. Mutates in place; returns the original row or null.
 * opts.unavailable (the git error) = the check could not run: parked the same
 * way, evidence `sandbox check unavailable: <error>`.
 * @param {any} fixRow @param {any[]} jobs @param {string[]} paths @param {number} [now] @param {{ unavailable?: string|null }} [opts]
 */
function applySandboxWidenRefusal(fixRow, jobs, paths, now = Date.now(), opts = {}) {
  const list = Array.isArray(paths) ? paths : [];
  const unavailable = opts && opts.unavailable ? String(opts.unavailable) : null;
  const evidence = unavailable ? `sandbox check unavailable: ${unavailable}` : list.join(', ');
  const message = unavailable ? `fix plan sandbox check unavailable (${unavailable}) — not landed; needs the Epic's lead session` : describeSandboxWiden(list);
  const limit = { kind: 'sandbox-widen', evidence };
  if (fixRow.status !== 'needs_review') transitionJob(fixRow, 'needs_review', { reason: message, source: 'spawnJob:sandbox-widen-refused', allowAnyFrom: true });
  fixRow.environmentLimit = { ...limit };
  fixRow.error = message;
  const orig = healTargetForFix(fixRow.slug, jobs);
  if (!orig) return null;
  const reason = unavailable
    ? `fix plan ${fixRow.slug} could not be checked for a sandbox environment change (${evidence}) — not landed; needs the Epic's lead session`
    : `fix plan ${fixRow.slug} proposed a sandbox environment change (${list.join(', ')}) — not landed; needs the Epic's lead session`;
  if (orig.status !== 'needs_review') transitionJob(orig, 'needs_review', { reason, source: 'spawnJob:sandbox-widen-refused', allowAnyFrom: true });
  orig.environmentLimit = { ...limit };
  orig.error = reason;
  orig.reviewNotice = buildReviewNotice({ job: orig, report: null, epicId: orig.sourcePromptId ?? null, now });
  return orig;
}

/** `land: false` (a mission that has no result to land) keeps the branch and integrates nothing. */
async function finalizeJobWorktree({ job, runId = null, runDir, worktree, guardCwd, carriedPaths, land = true, deps = {} }) {
  const jw = deps.jobWorktree || jobWorktree;
  const uncommitted = deps.uncommittedChanges || gitTreeGuard.uncommittedChanges;
  const report = deps.reportSchedulerError || reportSchedulerError;
  const runCancelled = deps.isRunCancelled || isRunCancelled;
  let worktreeLeftoverDirty = [];
  let salvagePatch = null;
  let worktreeIntegrationFailure = null;
  let worktreeIntegrationDetail = null;
  let mergeAutoResolved = null;
  let mergeAutoResolvedPaths = null;
  let integratedSha = null;
  /** @type {string[]|null} */
  let sandboxWidenPaths = null;
  /** @type {string|null} */
  let sandboxWidenUnavailable = null;
  const changedPaths = deps.changedPaths || gitChangedPaths;
  // The removal pins any uncommitted work as refs/sm-uncommitted/... before
  // deleting the checkout (PRD 2891); surfaced so spawnJob stamps it (PRD 2893).
  let uncommittedSnapshot = null;
  const cleanup = async (args) => {
    const res = await jw.cleanupJobWorktree(args);
    const snap = res && res.snapshot;
    if (snap && snap.sha && snap.ref) uncommittedSnapshot = { sha: snap.sha, ref: snap.ref };
    return res;
  };
  const worktreeHead = { action: 'unknown', finalHead: null, stranded: [] };
  const addStranded = (list) => {
    for (const c of Array.isArray(list) ? list : []) {
      if (c && c.sha && !worktreeHead.stranded.some((x) => x.sha === c.sha)) worktreeHead.stranded.push({ sha: c.sha, ref: c.ref || null });
    }
  };
  const pinUnlanded = async () => {
    if (typeof jw.pinUnlandedWorktreeCommits !== 'function') return;
    addStranded(await jw.pinUnlandedWorktreeCommits({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, key: job.slug }));
  };
  try {
    worktreeLeftoverDirty = (await uncommitted(worktree.dir)) || [];
    // Salvage the worktree's full diff (tracked + untracked) to the run
    // dir BEFORE the checkout is removed below — otherwise a job killed
    // before its finish-protocol commit loses that work outright, with
    // no branch, no stash, no patch anywhere. Best-effort: never blocks
    // integration/cleanup and never changes the job's verdict.
    if (worktreeLeftoverDirty.length) {
      const salvagePath = path.join(runDir, `${job.slug}.uncommitted.patch`);
      const salvage = await jw.salvageJobWorktreeDiff({ dir: worktree.dir, outFile: salvagePath });
      if (salvage && salvage.ok) {
        salvagePatch = salvagePath;
        console.log(`[scheduler] ${job.slug}: salvaged ${salvage.bytes} byte(s) of uncommitted worktree diff to ${salvagePath}`);
      }
    }
    // Carried base WIP the job left byte-identical to the base is not the job's
    // dirt. Filtered AFTER the salvage so the patch still holds the full diff.
    if (worktreeLeftoverDirty.length && Array.isArray(carriedPaths) && carriedPaths.length && typeof jw.unchangedCarriedPaths === 'function') {
      const same = new Set(await jw.unchangedCarriedPaths({ cwd: guardCwd, dir: worktree.dir, paths: carriedPaths }));
      if (same.size) worktreeLeftoverDirty = worktreeLeftoverDirty.filter((p) => !same.has(p));
    }
    // Where did HEAD end up? A commit on a detached HEAD must end on the job
    // branch (fast-forward) or be pinned (diverged) before the checkout goes.
    if (typeof jw.reconcileWorktreeHead === 'function') {
      const rec = await jw.reconcileWorktreeHead({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, key: job.slug });
      worktreeHead.action = rec?.action || 'unknown';
      worktreeHead.finalHead = rec?.finalHead || null;
      if (rec?.pinnedRef && rec.finalHead) addStranded([{ sha: rec.finalHead, ref: rec.pinnedRef }]);
    }
    if (await runCancelled(job.slug, runId)) {
      // Cancelled mid-run: keep the commit on the job branch only.
      appendAuditEvent('job_cancel_integration_skipped', { slug: job.slug, runId, branch: worktree.branch });
      await pinUnlanded();
      await cleanup({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
      // An interrupted run is continued later in the same session: record
      // what it left uncommitted so the continue prompt can name it.
      await recordInterruptLeftovers(job.slug, runId, { dirtyPaths: worktreeLeftoverDirty, salvagePatch });
      return { worktreeLeftoverDirty, salvagePatch, worktreeIntegrationFailure, worktreeIntegrationDetail, mergeAutoResolved, mergeAutoResolvedPaths, integratedSha: null, cancelled: true, worktreeHead, uncommittedSnapshot, sandboxWidenPaths, sandboxWidenUnavailable };
    }
    if (!land) {
      appendAuditEvent('mission_integration_skipped', { slug: job.slug, runId, branch: worktree.branch });
      await pinUnlanded();
      await cleanup({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
      return { worktreeLeftoverDirty, salvagePatch, worktreeIntegrationFailure, worktreeIntegrationDetail, mergeAutoResolved, mergeAutoResolvedPaths, integratedSha: null, cancelled: false, worktreeHead, uncommittedSnapshot, sandboxWidenPaths, sandboxWidenUnavailable };
    }
    if (worktreeHead.action === 'diverged') {
      console.error(`[scheduler] ${job.slug}: worktree HEAD diverged from ${worktree.branch} — not integrating; commit pinned`);
      await pinUnlanded();
      await cleanup({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
      return { worktreeLeftoverDirty, salvagePatch, worktreeIntegrationFailure, worktreeIntegrationDetail, mergeAutoResolved, mergeAutoResolvedPaths, integratedSha: null, cancelled: false, worktreeHead, uncommittedSnapshot, sandboxWidenPaths, sandboxWidenUnavailable };
    }
    // Fix-plan landing guard: an auto-fix may never create or widen a job
    // sandbox environment. Its commits stay pinned on the job branch.
    {
      const check = await fixBranchSandboxWidenPaths({ job, cwd: guardCwd, branch: worktree.branch, forkSha: worktree.forkSha || null, baseBranch: worktree.baseBranch || null, changedPaths });
      const hits = check.paths;
      if (hits.length || check.unavailable) {
        worktreeIntegrationFailure = 'sandbox-widen-refused';
        if (check.unavailable) {
          sandboxWidenUnavailable = check.error || 'unknown error';
          console.error(`[scheduler] ${job.slug}: fix plan sandbox check unavailable — not integrating; branch ${worktree.branch} kept`);
        } else {
          sandboxWidenPaths = hits;
          console.error(`[scheduler] ${job.slug}: fix plan changes sandbox environment ${hits.join(', ')} — not integrating; branch ${worktree.branch} kept`);
          appendAuditEvent('fix_plan_sandbox_widen_refused', { slug: job.slug, cwd: guardCwd, branch: worktree.branch, paths: hits });
        }
        await pinUnlanded();
        await cleanup({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
        return { worktreeLeftoverDirty, salvagePatch, worktreeIntegrationFailure, worktreeIntegrationDetail, mergeAutoResolved, mergeAutoResolvedPaths, integratedSha: null, cancelled: false, worktreeHead, uncommittedSnapshot, sandboxWidenPaths, sandboxWidenUnavailable };
      }
    }
    const integration = await jw.integrateJobBranch({ cwd: guardCwd, branch: worktree.branch, slug: job.slug, carriedPaths, baseBranch: worktree.baseBranch, forkSha: worktree.forkSha || null });
    if (integration.ok && integration.reason === 'carried-wip-only') {
      console.log(`[scheduler] ${job.slug}: worktree branch ${worktree.branch} touched only carried base WIP paths — skipping merge (carried-wip-only)`);
    }
    if (!integration.ok) {
      worktreeIntegrationFailure = integration.reason;
      worktreeIntegrationDetail = integration;
      console.error(`[scheduler] ${job.slug}: worktree branch integration FAILED (${integration.reason}) — branch ${worktree.branch} preserved in ${guardCwd} for manual recovery`);
    } else if (integration.integrated) {
      integratedSha = integration.sha || null;
      console.log(`[scheduler] ${job.slug}: worktree branch ${worktree.branch} integrated into ${guardCwd}${integration.linear ? ' (linear replay)' : integration.mergeCommit ? ' (merge commit)' : ' (fast-forward)'}`);
      if (integration.autoResolved) {
        mergeAutoResolved = integration.autoResolved;
        mergeAutoResolvedPaths = integration.resolvedPaths || [];
        console.log(`[scheduler] ${job.slug}: merge auto-resolved (${integration.autoResolved}) — discarded ${mergeAutoResolvedPaths.length} identical working-tree duplicate(s): ${mergeAutoResolvedPaths.join(', ')}`);
      }
    }
    if (!integration.ok || !integration.integrated) await pinUnlanded();
    await cleanup({
      cwd: guardCwd,
      dir: worktree.dir,
      branch: worktree.branch,
      keepBranch: !integration.ok,
    });
  } catch (e) {
    worktreeIntegrationFailure = e?.message || String(e);
    report('spawnJob worktree finalize failed', job.slug, e);
    // Best-effort: release the checkout + worktree-cap slot, keep the branch.
    try {
      await cleanup({ cwd: guardCwd, dir: worktree.dir, branch: worktree.branch, keepBranch: true });
    } catch { /* already reported above */ }
  }
  return { worktreeLeftoverDirty, salvagePatch, worktreeIntegrationFailure, worktreeIntegrationDetail, mergeAutoResolved, mergeAutoResolvedPaths, integratedSha, cancelled: false, worktreeHead, uncommittedSnapshot, sandboxWidenPaths, sandboxWidenUnavailable };
}

/**
 * True when the queue row for `slug` carries a durable cancel stamp for this
 * exact run (`cancelledAt` + matching `cancelledRunId`). Incident 2026-10-19
 * (git-viewer): a cancelled running PRD's commit still landed on main because
 * finalizeJobWorktree integrated unconditionally. A read error returns false so
 * a flaky read never strands every normal run's work. Known residual: a cancel
 * arriving after integrateJobBranch already completed cannot un-land the commit.
 */
async function isRunCancelled(slug, runId) {
  try {
    const state = await readQueue();
    const row = state.jobs.find((j) => j.slug === slug);
    if (!row) return false;
    if (row.cancelledAt && (row.cancelledRunId ?? null) === (runId ?? null)) return true;
    // A human interrupt (remote.interruptJob) stops the run without ending
    // the job: its work stays on the job branch, never integrated, until
    // remote.continueJob resumes the same session.
    return !!(row.interrupted && (row.interrupted.runId ?? null) === (runId ?? null));
  } catch {
    return false;
  }
}

/**
 * Map a worktree integration failure onto the verifier verdict spawnJob stamps
 * (pure). Null failure -> null (no override). Always downgrades to needs_review.
 */
function worktreeIntegrationVerdict({ failure, detail, slug }) {
  if (!failure) return null;
  return {
    verdict: 'worktree_integration_failed',
    reason: detail && detail.failureKind === 'content_conflict'
      ? `Integration blocked by a content conflict in ${(detail.conflictedPaths || []).join(', ') || 'unknown paths'} — branch ${jobWorktree.branchNameFor(slug)} preserved; needs a manual merge.`
      : `worktree branch integration failed: ${failure} — branch preserved for manual merge`,
    downgradeTo: 'needs_review',
  };
}

/**
 * Run one interval tick; a throw is reported and swallowed so the interval
 * keeps firing.
 */
function guardedTick(fn, label) {
  try {
    fn();
  } catch (e) {
    reportSchedulerError(label, null, e);
  }
}

/**
 * Pending rows whose preflight hold is not yet due → Map<slug, heldReason>,
 * in the same shape computeLaunchHolds returns, so the picker skips them
 * (and they never shadow a pickable sibling) while a dependent of a held
 * row still sees it as a blocking dep.
 */
/**
 * Pending rows stopped by a human interrupt (remote.interruptJob) → Map<slug,
 * heldReason>. They wait for remote.continueJob and are never auto-dispatched
 * (a fresh dispatch would mint a new session instead of resuming).
 * @param {any[]} jobs
 * @returns {Map<string, string>}
 */
function computeInterruptHolds(jobs) {
  const held = new Map();
  for (const j of jobs || []) {
    if (!j || j.status !== 'pending' || !j.interrupted) continue;
    held.set(j.slug, j.heldReason || 'interrupted by a human — waiting for continue');
  }
  return held;
}

/**
 * Stamps an interrupted run's leftovers onto its row's `interrupted` record.
 * Only for the same run that was interrupted; never throws.
 * @param {string} slug
 * @param {string | null} runId
 * @param {{ dirtyPaths?: string[], salvagePatch?: string | null }} leftovers
 */
async function recordInterruptLeftovers(slug, runId, { dirtyPaths, salvagePatch }) {
  try {
    await mutate((s) => {
      const row = s.jobs.find((x) => x.slug === slug);
      if (!row || !row.interrupted || (row.interrupted.runId ?? null) !== (runId ?? null)) return;
      row.interrupted.dirtyPaths = Array.isArray(dirtyPaths) ? dirtyPaths.slice(0, 200) : [];
      row.interrupted.salvagePatch = salvagePatch || null;
    });
  } catch (e) {
    console.warn(`[scheduler] ${slug}: could not record interrupt leftovers`, e?.message);
  }
}

const PLAN_REVIEW_HELD_PREFIX = 'held: plan-review';
const USAGE_HELD_PREFIX = 'held: usage';

/** Plan key a usage-hold release is recorded under: the row's planId, else its slug. */
function usageReleasePlanKey(j) {
  return j && typeof j.planId === 'string' && j.planId ? j.planId : j?.slug;
}

/** Drop releases that no longer apply: no utilization hold, its resetsAt passed, a
 * different window, or the plan has no pending/running rows. Mutates `releases`.
 * @returns {boolean} whether anything was dropped */
function pruneUsageHoldReleases(releases, jobs, hold, now = Date.now()) {
  if (!releases || typeof releases !== 'object') return false;
  const live = new Set();
  for (const j of jobs || []) if (j && (j.status === 'pending' || j.status === 'running')) live.add(usageReleasePlanKey(j));
  let dropped = false;
  for (const [planId, r] of Object.entries(releases)) {
    const resetMs = Date.parse(r?.resetsAt ?? '');
    const keep = hold?.reason === 'utilization-held'
      && live.has(planId)
      && (!r?.window || r.window === hold.window)
      && !(Number.isFinite(resetMs) && resetMs <= now);
    if (!keep) { delete releases[planId]; dropped = true; }
  }
  return dropped;
}

/** Row reason for a utilization auto-dispatch hold: names the lane and what
 * releases it. Prefix stays byte-identical (Self scripts + starvation.cjs match it).
 * @param {{window?: string|null, percent?: number|null, threshold?: number|null, resetsAt?: string|null, lane?: string|null}} hold
 * @returns {string} */
function usageHoldRowReason(hold) {
  const t = Number(hold?.threshold);
  const thr = Number.isFinite(t) ? String(Math.round(t * 10) / 10) : '?';
  const lane = hold?.lane || 'queue';
  return `${USAGE_HELD_PREFIX} — ${lane} lane: ${hold?.window ?? 'unknown'} at ${hold?.percent ?? '?'}%, pause above ${thr}%, resets ${hold?.resetsAt ?? 'unknown'}; Run now releases the plans it starts`;
}

/** Preflight and interrupt holds own their row reason; the usage stamp never overwrites them. */
const USAGE_STAMP_SKIP_PREFIXES = ['waiting on precondition', 'interrupted by a human'];

/** Per-row decision for the usage-hold stamp: the reason the row should carry,
 * or null when it should be left alone. Only pending rows not running get stamped.
 * @param {any} row @param {string} reason @param {Set<string>} running
 * @returns {string|null} */
function usageHoldRowStamp(row, reason, running) {
  if (!row || row.status !== 'pending' || running.has(row.slug)) return null;
  if (typeof row.heldReason === 'string' && USAGE_STAMP_SKIP_PREFIXES.some((p) => row.heldReason.startsWith(p))) return null;
  return row.heldReason === reason ? null : reason;
}

/** Whether a row's reason is a leftover usage stamp the unheld tick should clear.
 * @param {any} row @returns {boolean} */
function isStaleUsageHoldReason(row) {
  return !!row && typeof row.heldReason === 'string' && row.heldReason.startsWith(USAGE_HELD_PREFIX);
}

/** Whether `job`'s persona model is a local (ollama:) model. A throw or a missing persona = not local.
 * @param {any} job @param {(job: any) => (string|null)} modelOf @returns {boolean} */
function isLocalJob(job, modelOf) {
  try { return isLocalModel(modelOf(job)); } catch { return false; }
}

/** Per-tick memoised job -> spawn model lookup (sync). A row pinned to an
 * AgentSnapshot (job.agentSnapshotId) is judged by the snapshot's model, like
 * resolveJobAgentSnapshot: missing snapshot -> null (not local); a re-pin
 * (snapshot name != agentType) -> persona model. Unpinned -> persona model.
 * Never calls resolvePrdPersonaForSpawn.
 * @param {(agentType: string, deps: object) => (string|null)} [read]
 * @param {(cwd: string, id: string) => any} [readSnap] */
function makeJobModelLookup(read = agentModelResolve.readPersonaModel, readSnap = agentSnapshot.readAgentSnapshotSync) {
  const memo = new Map();
  return (job) => {
    const agentType = (job && job.agentType) || DEFAULT_PRD_AGENT_TYPE;
    const cwd = (job && job.cwd) || '';
    const snapId = job && typeof job.agentSnapshotId === 'string' ? job.agentSnapshotId : '';
    const key = `${cwd}\u0000${agentType}\u0000${snapId}`;
    if (!memo.has(key)) {
      let m = null;
      try {
        let usePersona = true;
        if (snapId) {
          const snap = readSnap(cwd, snapId);
          if (!snap) usePersona = false;
          else if (!(snap.name && snap.name !== agentType)) { usePersona = false; m = snap.model || agentModelResolve.FALLBACK_MODEL; }
        }
        if (usePersona) m = read(agentType, { cwd }) || null;
      } catch { m = null; }
      memo.set(key, m);
    }
    return memo.get(key);
  };
}

/** The tick's usage-hold release computation (pure). Under a utilization hold:
 * pending, non-running rows of released plans plus local-model rows dispatch;
 * every other pending row is held. Under any other hold or none: nothing.
 * @param {{ jobs: any[], hold: any, releasedPlans: Set<string>, running: Set<string>, modelOf: (job: any) => (string|null) }} a
 * @returns {{ releasedPendingSlugs: string[], localSlugs: string[], heldSlugs: Map<string, string>, logLine: string|null }} */
function usageReleaseDispatch({ jobs, hold, releasedPlans, running, modelOf }) {
  const rows = jobs || [];
  const plans = releasedPlans || new Set();
  const run = running || new Set();
  /** @type {string[]} */ const releasedPendingSlugs = [];
  /** @type {string[]} */ const localSlugs = [];
  const heldSlugs = new Map();
  if (hold?.reason !== 'utilization-held') return { releasedPendingSlugs, localSlugs, heldSlugs, logLine: null };
  if (plans.size > 0) {
    for (const j of rows) if (j.status === 'pending' && !run.has(j.slug) && plans.has(usageReleasePlanKey(j))) releasedPendingSlugs.push(j.slug);
  }
  const have = new Set(releasedPendingSlugs);
  for (const slug of localJobsUnderHold(rows, hold, modelOf, run)) {
    if (!have.has(slug)) { releasedPendingSlugs.push(slug); localSlugs.push(slug); have.add(slug); }
  }
  if (releasedPendingSlugs.length > 0) {
    for (const j of rows) if (j.status === 'pending' && !have.has(j.slug)) heldSlugs.set(j.slug, usageHoldRowReason(hold));
  }
  const logParts = [];
  if (plans.size > 0) logParts.push(`released plan(s) [${[...plans].join(', ')}]`);
  if (localSlugs.length > 0) logParts.push(`local-model job(s) [${localSlugs.join(', ')}]`);
  const logLine = releasedPendingSlugs.length > 0 && logParts.length > 0
    ? `[scheduler] ${hold.reason}: dispatching ${logParts.join(' / ')}`
    : null;
  return { releasedPendingSlugs, localSlugs, heldSlugs, logLine };
}

/** Pending, non-running slugs whose persona runs on a local model: a utilization
 * hold protects the Claude subscription, which they never spend. Any other hold
 * (manual fire policy) or none -> []. Pure.
 * @param {any[]} jobs @param {any} hold @param {(job: any) => (string|null)} modelOf @param {Set<string>} [running]
 * @returns {string[]} */
function localJobsUnderHold(jobs, hold, modelOf, running = new Set()) {
  if (hold?.reason !== 'utilization-held') return [];
  return (jobs || []).filter((j) => j && j.status === 'pending' && !running.has(j.slug) && isLocalJob(j, modelOf)).map((j) => j.slug);
}

/** The per-tick usage-hold row changes: a utilization hold stamps pending,
 * non-running rows (never preflight/interrupt rows); any other hold or none
 * clears leftover usage stamps. Returns only rows that would change.
 * @param {any[]} jobs @param {any} hold @param {Set<string>} running
 * @returns {{slug: string, heldReason: string|null}[]} */
function usageHoldRowUpdates(jobs, hold, running, modelOf = null) {
  const out = [];
  if (hold?.reason === 'utilization-held') {
    for (const j of jobs || []) {
      if (modelOf && isLocalJob(j, modelOf)) {
        if (isStaleUsageHoldReason(j)) out.push({ slug: j.slug, heldReason: null });
        continue;
      }
      const reason = usageHoldRowReason(hold);
      if (usageHoldRowStamp(j, reason, running) != null) out.push({ slug: j.slug, heldReason: reason });
    }
  } else {
    for (const j of jobs || []) if (isStaleUsageHoldReason(j)) out.push({ slug: j.slug, heldReason: null });
  }
  return out;
}

/** Apply usageHoldRowUpdates output to rows in place. */
function applyUsageHoldRowUpdates(jobs, updates) {
  const bySlug = new Map(updates.map((u) => [u.slug, u.heldReason]));
  for (const j of jobs) {
    if (!bySlug.has(j.slug)) continue;
    const r = bySlug.get(j.slug);
    if (r == null) delete j.heldReason; else j.heldReason = r;
  }
}
const planReviewTimeoutNoticesSent = new Set();

/** Parse one member PRD's text into the shape buildPlanReviewInput expects. */
function planReviewMemberFromPrd(row, text, prdPath) {
  let fm = {};
  let body = String(text || '');
  try { const p = parsePrdFile(body); fm = p.frontmatter || {}; body = p.body || ''; } catch { /* keep raw */ }
  const section = (name) => {
    const m = body.match(new RegExp(`^#{1,3}\\s*${name}[^\\n]*\\n([\\s\\S]*?)(?=^#{1,3}\\s|(?![\\s\\S]))`, 'im'));
    return m ? m[1] : '';
  };
  const bullets = (txt) => txt.split('\n').map((l) => l.match(/^\s*(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/)?.[1]).filter(Boolean);
  const gateTxt = section('Gate');
  const gate = (gateTxt.match(/```[^\n]*\n([\s\S]*?)```/)?.[1] || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return {
    slug: row.slug,
    title: fm.title || row.title || '',
    prdPath: prdPath || `${row.slug}.md`,
    goal: section('Goal').trim().split('\n')[0] || '',
    acceptanceCriteria: bullets(section('Acceptance criteria')),
    files: bullets(section('Files')).map((f) => f.replace(/^`|`$/g, '')),
    gate,
    dependsOn: Array.isArray(row.dependsOn) ? row.dependsOn : [],
  };
}

/**
 * Per-tick plan-review orchestration. Merges computePlanReviewHolds into the
 * returned held Map, creates each missing plan-review PRD once (idempotent by
 * slug), and releases + notifies on timeout. Pending member rows carry
 * `heldReason` ('held: plan-review …') so epic settle and starvation see a known
 * wait; the field is cleared when the hold ends. Never throws.
 * deps.blockedSlugs (Set or Map): rows that cannot start now, so a pending
 * reviewer among them does not stop the hold clock.
 * deps: { now, holdMs, blockedSlugs, readReview, createPrd, recordRelease, notify, gitHead, readPrdTexts, audit, mutateRows }
 */
async function applyPlanReviewHolds(state, deps = {}) {
  const held = new Map();
  try {
    const rows = state.jobs || [];
    const now = deps.now ?? Date.now();
    const holdMs = deps.holdMs ?? planReviewHold.holdMsFromEnv();
    const readReview = deps.readReview || ((cwd, epicId, slug) => planReviewStore.readPlanReview(cwd, epicId, slug));
    const createPrd = deps.createPrd || ((input) => prdCreate.createPrd(input, remote, { internalMint: true }));
    const recordRelease = deps.recordRelease || ((a) => planReviewStore.recordPlanRelease(a));
    const notify = deps.notify || ((cwd, epicId, text, extra) => appendResponseEventIfKnown(cwd, epicId, text, extra));
    const gitHead = deps.gitHead || (async (cwd) => { try { return String(await execGitAt(cwd, ['rev-parse', 'HEAD'])).trim() || null; } catch { return null; } });
    const readPrdFiles = deps.readPrdFiles || ((cwd, epicId, slugs) => prdPaths.readEpicPrdFiles(cwd, epicId, slugs));
    const readPrdTexts = deps.readPrdTexts || (async (cwd, epicId, slugs) => {
      const files = await readPrdFiles(cwd, epicId, slugs);
      return new Map([...files].map(([k, v]) => [k, v.text]));
    });
    const audit = deps.audit || ((k, d) => { try { auditLogModule.appendAuditEvent(k, d); } catch { /* audit never breaks dispatch */ } });
    const readEpicGoal = deps.readEpicGoal || ((cwd, epicId) => readEpicGoalForPlanReview(cwd, epicId));
    const resolvePrdPath = deps.resolvePrdPath || (async (m, cwd, epicId) => {
      try {
        const files = await readPrdFiles(m.cwd || cwd, m.epicId || epicId, [m.slug]);
        const hit = files.get(m.slug);
        if (hit && hit.path) return path.resolve(hit.path);
      } catch { /* fall through */ }
      return opsPath(cwd, 'scheduler', 'epics', epicId, 'prds', `${m.slug}.md`);
    });
    const markCreateRefused = deps.markCreateRefused || ((cwd, epicId, slug, round) => planReviewStore.markCreateRefused(cwd, epicId, slug, round));
    const heldReasons = new Map();
    const notifyCreateFailed = async (v, epicId, vslug, err) => {
      try {
        await notify(v.cwd, epicId, `PLAN REVIEW NOT STARTED — the independent review job for plan ${bareSlug(vslug)} could not be created: ${err}. Its PRDs stay held until the review lands, you release it with scheduler_release_plan, or the hold times out.`, { prdSlug: v.slug, notice: 'plan-review-create-failed', allowInactive: true });
      } catch { /* notice never breaks the tick */ }
    };

    const reviews = {};
    const validators = rows.filter((r) => r && r.status === 'pending' && r.agentType === 'validator' && r.planReview === 'required');
    for (const v of validators) {
      const epicId = v.sourcePromptId || v.epicId;
      if (!epicId || !v.cwd) continue;
      const rec = readReview(v.cwd, epicId, v.slug);
      if (rec) reviews[v.slug] = rec;
    }
    const { held: holds, needsReview, expired } = planReviewHold.computePlanReviewHolds(rows, reviews, { now, holdMs, blockedSlugs: deps.blockedSlugs });
    const expiredSet = new Set(expired);
    const byVSlug = new Map(validators.map((v) => [v.slug, v]));

    // Expired plans release by timeout; their members are not held this tick.
    const releasedMembers = new Set();
    for (const vslug of expired) {
      const v = byVSlug.get(vslug);
      if (!v) continue;
      const epicId = v.sourcePromptId || v.epicId;
      const members = planReviewHold.planMembers(v, rows);
      try {
        const out = await recordRelease({ cwd: v.cwd, epicId, validateSlug: v.slug, by: 'timeout' });
        for (const m of members) releasedMembers.add(m.slug);
        if (!out || !out.alreadyReleased) {
          audit('plan_review_timeout', { validateSlug: v.slug, epicId, holdMs });
          const key = `${epicId}:${v.slug}`;
          if (!planReviewTimeoutNoticesSent.has(key)) {
            planReviewTimeoutNoticesSent.add(key);
            const plan = bareSlug(v.slug);
            const minutes = Math.round(holdMs / 60000);
            const reviewer = planReviewHold.reviewerRowFor(v, rows);
            const which = reviewer && reviewer.round > 1 ? `round ${reviewer.round} review` : 'review';
            const why = planReviewHold.landedReview(reviews[v.slug], reviewer)
              ? `released without a planner decision. Plan ${plan}'s review landed, but the planner did not release the plan within ${minutes} minutes`
              : `released without review. No ${which} landed for plan ${plan} within the ${minutes}-minute limit`;
            await notify(v.cwd, epicId, `PLAN REVIEW TIMED OUT — ${why}; its PRDs are now free to dispatch.`, { prdSlug: v.slug, validation: 'unvalidated', notice: 'plan-review-timeout', allowInactive: true });
          }
        }
      } catch (e) {
        console.error('[scheduler] plan review timeout release failed', vslug, e?.message || e);
      }
    }
    for (const [slug, why] of holds) {
      if (releasedMembers.has(slug)) continue;
      held.set(slug, why);
      heldReasons.set(slug, why);
    }

    // Create the review PRD for plans that have none yet (round 1), and r2 on request.
    const wanted = [];
    for (const vslug of needsReview) if (!expiredSet.has(vslug)) wanted.push({ vslug, round: 1 });
    for (const v of validators) {
      const rec = reviews[v.slug];
      if (rec && rec.rereviewRequested === true && !rec.release && !expiredSet.has(v.slug)) wanted.push({ vslug: v.slug, round: 2 });
    }
    for (const { vslug, round } of wanted) {
      const v = byVSlug.get(vslug);
      if (!v) continue;
      const epicId = v.sourcePromptId || v.epicId;
      const reviewSlug = `plan-review-${bareSlug(vslug)}${round >= 2 ? `-r${round}` : ''}`;
      if (planReviewHold.reviewerRowsFor(v, rows).some((r) => r.round === round)) continue;
      try {
        const memberRows = planReviewHold.planMembers(v, rows);
        const texts = await readPrdTexts(v.cwd, epicId, memberRows.map((m) => m.slug));
        const members = [];
        for (const m of memberRows) members.push(planReviewMemberFromPrd(m, texts.get(m.slug), await resolvePrdPath(m, v.cwd, epicId)));
        const epicGoal = String((await readEpicGoal(v.cwd, epicId)) || '');
        const baseSha = await gitHead(v.cwd);
        const input = buildPlanReviewInput({ epicId, cwd: v.cwd, epicGoal, validateSlug: v.slug, members, baseSha, round });
        const res = await createPrd(input);
        if (res && res.ok === false) {
          const err = String(res.error || res.reason || '');
          console.warn('[scheduler] plan review PRD not created', reviewSlug, err);
          if (await markCreateRefused(v.cwd, epicId, v.slug, round)) {
            audit('plan_review_create_refused', { validateSlug: vslug, round, error: err });
            await notifyCreateFailed(v, epicId, vslug, err);
          }
        }
      } catch (e) {
        console.error('[scheduler] plan review PRD create failed', reviewSlug, e?.message || e);
        try {
          const err = String(e?.message || e);
          if (await markCreateRefused(v.cwd, epicId, v.slug, round)) {
            audit('plan_review_create_refused', { validateSlug: vslug, round, error: err });
            await notifyCreateFailed(v, epicId, vslug, err);
          }
        } catch { /* never breaks the tick */ }
      }
    }

    // Stamp / clear heldReason on pending rows so settle + starvation see a known wait.
    const mutateRows = deps.mutateRows || ((fn) => mutate((s) => fn(s.jobs)));
    const stampSlugs = new Set();
    const clockUpdates = new Map();
    for (const v of validators) {
      if (expiredSet.has(v.slug)) continue;
      if (!needsReview.includes(v.slug) && !planReviewHold.planMembers(v, rows).some((m) => held.has(m.slug))) continue;
      if (!v.planReviewHeldAt) stampSlugs.add(v.slug);
      const reviewer = planReviewHold.reviewerRowFor(v, rows);
      const blocked = !!reviewer && !!deps.blockedSlugs?.has(reviewer.row.slug);
      const clockAt = planReviewHold.planReviewClockUpdate(v, reviewer, { now, blocked });
      if (clockAt) clockUpdates.set(v.slug, clockAt);
    }
    const dirty = stampSlugs.size > 0 || clockUpdates.size > 0 || rows.some((r) => r && r.status === 'pending' && (
      (heldReasons.has(r.slug) && !r.preflightHold && r.heldReason !== heldReasons.get(r.slug))
      || (!heldReasons.has(r.slug) && typeof r.heldReason === 'string' && r.heldReason.startsWith(PLAN_REVIEW_HELD_PREFIX))));
    if (dirty) {
      await mutateRows((list) => {
        for (const r of list) {
          if (!r || r.status !== 'pending') continue;
          if (stampSlugs.has(r.slug) && !r.planReviewHeldAt) r.planReviewHeldAt = new Date(now).toISOString();
          if (clockUpdates.has(r.slug)) r.planReviewClockAt = clockUpdates.get(r.slug);
          if (heldReasons.has(r.slug) && !r.preflightHold) r.heldReason = heldReasons.get(r.slug);
          else if (typeof r.heldReason === 'string' && r.heldReason.startsWith(PLAN_REVIEW_HELD_PREFIX)) delete r.heldReason;
        }
      });
    }
  } catch (e) {
    console.error('[scheduler] applyPlanReviewHolds error', e?.message || e);
  }
  return held;
}

function computePreflightHolds(jobs, now = Date.now()) {
  const held = new Map();
  for (const j of jobs || []) {
    if (!j || j.status !== 'pending' || !j.preflightHold) continue;
    const next = Date.parse(j.preflightHold.nextAt ?? '');
    if (Number.isFinite(next) && next > now) {
      held.set(j.slug, j.heldReason || `waiting on precondition: ${j.preflight} — re-check at ${j.preflightHold.nextAt}`);
    }
  }
  return held;
}

// Preflight checks running now, by project + slug. Dispatch and the settle run
// can reach the same row together; the second caller joins the first check.
const preflightChecksInFlight = new Map();
const preflightCheckKey = (job, defaultCwd) => `${job.cwd || defaultCwd}::${job.slug}`;

/**
 * Run job.preflight (cwd = the job's project cwd, no shell) and record the
 * outcome on the queue row. Returns 'held' when the job must not launch
 * (check failed, or the hold is not yet due), else 'pass'. The first hold also
 * schedules a settle run for the row's Epic: it may be the last thing the Epic
 * was waiting to learn.
 */
function runPreflightGate(job, defaultCwd, opts = {}) {
  const key = preflightCheckKey(job, defaultCwd);
  const running = preflightChecksInFlight.get(key);
  if (running) return running;
  const check = runPreflightGateOnce(job, defaultCwd, opts)
    .finally(() => { preflightChecksInFlight.delete(key); });
  preflightChecksInFlight.set(key, check);
  return check;
}

/**
 * The settle run's preflight check for one untried row: the dispatch gate, but
 * only for a row dispatch could still pick. A row that has moved on, is being
 * launched, or waits on its plan review is left alone.
 */
async function settlePreflightCheck(row, cwd) {
  const projectCwd = row.cwd || cwd;
  const fresh = (await readQueue()).jobs.find((j) => j.slug === row.slug && (j.cwd || cwd) === projectCwd);
  if (!fresh || fresh.status !== 'pending' || typeof fresh.preflight !== 'string' || !fresh.preflight.trim()) return 'held';
  if (isPlanReviewHeldRow(fresh)) return 'held';
  if (runningSet.has(fresh.slug) && !preflightChecksInFlight.has(preflightCheckKey(fresh, cwd))) return 'held';
  return runPreflightGate(fresh, cwd);
}

async function runPreflightGateOnce(job, defaultCwd, { now = Date.now, scheduleSettle = defaultScheduleSettle } = {}) {
  const command = job.preflight.trim();
  // Dispatch may carry a row read before the settle run set its hold.
  const prevHold = job.preflightHold
    || (await readQueue()).jobs.find((x) => x.slug === job.slug)?.preflightHold
    || null;
  const dueAt = prevHold ? Date.parse(prevHold.nextAt ?? '') : NaN;
  if (Number.isFinite(dueAt) && dueAt > now()) return 'held';
  const result = await preflightCheck.runPreflight({ command, cwd: job.cwd || defaultCwd });
  if (result.ok) {
    const attempts = prevHold && Number.isFinite(prevHold.attempts) ? prevHold.attempts : 0;
    await mutate((s) => {
      const row = s.jobs.find((x) => x.slug === job.slug);
      if (!row) return;
      delete row.preflightHold;
      delete row.heldReason;
    });
    delete job.preflightHold;
    delete job.heldReason;
    try { appendAuditEvent('preflight_pass', { slug: job.slug, attempts }); } catch { /* audit must not break dispatch */ }
    return 'pass';
  }
  const heldAt = now();
  let hold = null;
  let projectRows = [];
  await mutate((s) => {
    const row = s.jobs.find((x) => x.slug === job.slug);
    hold = armPreflightHoldOnRow(row, prevHold, result, command, heldAt, `make \`${command}\` exit 0`);
    projectRows = snapshotProjectRows(s.jobs, row || job);
  });
  job.preflightHold = hold;
  auditPreflightHold(job.slug, command, result, hold);
  await broadcast({ flush: true });
  await sendPreflightHoldNotice(job, hold, projectRows);
  if (hold.attempts === 1) startSettleAfterPreflightHold(job, defaultCwd, scheduleSettle);
  return 'held';
}

/**
 * Start the Epic settle run after a preflight hold was saved: a held row no
 * longer runs, so it may be the last thing the Epic was waiting on. Shared by
 * the dispatch gate and the sentinel_fail park reroute. Never throws.
 */
function startSettleAfterPreflightHold(job, defaultCwd, scheduleSettle = defaultScheduleSettle) {
  const epicId = job.epicId || job.sourcePromptId;
  const cwd = job.cwd || defaultCwd;
  if (!epicId || !cwd) return;
  try {
    scheduleSettle({ cwd, epicId });
  } catch (e) {
    console.error('[scheduler] settle after preflight hold failed', job.slug, e);
  }
}

/** Shallow copies of `job`'s project rows (for heldSlugs) — safe outside mutate(). */
function snapshotProjectRows(jobs, job) {
  const cwd = job?.cwd || DEFAULT_PROJECT_CWD;
  return projectRowsFor(jobs, cwd).map((j) => ({ ...j }));
}

// Preflight hold notices already sent this process, by preflightHoldNoticeKey.
const preflightHoldNoticesSent = new Set();
let preflightHoldNoticeSender = null;
function _setPreflightHoldNoticeSenderForTests(fn) { preflightHoldNoticeSender = fn || null; }
function _resetPreflightHoldNoticesForTests() { preflightHoldNoticesSent.clear(); }

/**
 * sendPreflightHoldNotice(job, hold, projectRows) → Promise<boolean>
 *
 * The ONE informational Epic notice for a preflight hold, sent the moment it
 * first arms (hold.attempts === 1) — not behind SM_REVIEW_NOTICE_HOLD_MINUTES.
 * Same Epic delivery as the grouped needs_review notice
 * (appendResponseEventWithReason, allowInactive), tagged notice:
 * 'preflight-hold' with no outcome, so it never asks for input. Deduped by
 * preflightHoldNoticeKey(slug, hold.since); a re-check failure (attempts > 1)
 * sends nothing. heldSlugs = the row itself plus every pending row whose root
 * blocker it is. Never throws.
 */
async function sendPreflightHoldNotice(job, hold, projectRows = []) {
  try {
    if (!job || !hold || hold.attempts !== 1) return false;
    const key = preflightHoldNoticeKey(job.slug, hold.since);
    if (preflightHoldNoticesSent.has(key)) return false;
    preflightHoldNoticesSent.add(key);
    const cwd = job.cwd || DEFAULT_PROJECT_CWD;
    const epicId = job.sourcePromptId || job.epicId || null;
    if (!epicId || !cwd) {
      console.log(`[scheduler] ${job.slug}: preflight hold notice — no authoring Epic, report only`);
      return false;
    }
    const roots = starvation.rootBlockersForProject(Array.isArray(projectRows) ? projectRows : []);
    const mine = roots.find((r) => r.slug === job.slug);
    const heldSlugs = [job.slug, ...(mine ? mine.heldSlugs.filter((x) => x !== job.slug) : [])];
    const text = buildPreflightHoldNotice({
      slug: job.slug,
      failText: hold.failText,
      preflight: typeof job.preflight === 'string' ? job.preflight.trim() : '',
      heldSlugs,
      nextAt: hold.nextAt,
    });
    const send = preflightHoldNoticeSender || appendResponseEventWithReason;
    const result = await send(cwd, epicId, text, {
      prdSlug: job.slug,
      validation: 'unvalidated',
      notice: 'preflight-hold',
      digestKey: key,
      allowInactive: true,
    });
    const ok = typeof result === 'boolean' ? result : !!result?.ok;
    if (!ok) console.warn(`[scheduler] ${job.slug}: preflight hold notice not delivered (${result?.reason ?? 'refused'})`);
    return ok;
  } catch (e) {
    console.error('[scheduler] sendPreflightHoldNotice error', job?.slug, e);
    return false;
  }
}

/**
 * Arm (or climb) the preflight hold on a queue row from a red runPreflight
 * result. Sync — call inside mutate(). Shared by the dispatch gate and the
 * sentinel_fail park reroute so both write the same hold + heldReason shape.
 * Returns the hold (also when `row` is null, from `prevHold`).
 */
function armPreflightHoldOnRow(row, prevHold, result, command, heldAt, failText) {
  const code = result.exitCode ?? (result.timedOut ? 'timeout' : 'null');
  const base = row ? (row.preflightHold || null) : (prevHold || null);
  const hold = preflightCheck.armPreflightHold(base, result, heldAt, failText);
  if (row) {
    row.preflightHold = hold;
    row.heldReason = `waiting on precondition: ${command} exited ${code} — re-check at ${hold.nextAt}`;
  }
  return hold;
}

function auditPreflightHold(slug, command, result, hold, extra = {}) {
  const code = result.exitCode ?? (result.timedOut ? 'timeout' : 'null');
  console.log(`[scheduler] ${slug}: preflight hold — ${command} exited ${code}; re-check at ${hold.nextAt}`);
  try {
    appendAuditEvent('preflight_hold', { slug, attempts: hold.attempts, nextAt: hold.nextAt, exitCode: result.exitCode, ...extra });
  } catch { /* audit must not break dispatch */ }
}

// In-flight launch tracker: every spawnJob / spawnResumeRecovery / spawnInvestigation
// run is registered here until it settles, so whenIdle() is a deterministic
// "nothing this module launched is still running" signal (no polling, no clock).
const inFlightLaunches = new Set();
function trackInFlight(promise) {
  inFlightLaunches.add(promise);
  const done = () => { inFlightLaunches.delete(promise); };
  promise.then(done, done);
  return promise;
}

/** Resolves once every tracked launch has settled, including launches that a
 *  settling launch's own finally-tick started. Never rejects. */
async function whenIdle() {
  while (inFlightLaunches.size > 0) {
    await Promise.allSettled([...inFlightLaunches]);
  }
}

function spawnJob(...args) { return trackInFlight(spawnJobUntracked(...args)); }

// Missions whose worktree could not be made: slug → { reason, until }. Holds the
// picker off for a while, since a finished dispatch ticks the queue at once.
const MISSION_WORKTREE_RETRY_MS = 60_000;
const missionWorktreeHolds = new Map();

// Missions whose loop runs in this process right now. Empty after a restart.
const missionsInFlight = new Set();
// Those of them a person reset meanwhile: the loop must end and write nothing more.
const missionsReset = new Set();

/** @returns {Map<string, string>} slug → heldReason, for holds that are not yet due. */
function computeMissionWorktreeHolds(now = Date.now()) {
  const held = new Map();
  for (const [slug, h] of missionWorktreeHolds) if (h.until > now) held.set(slug, h.reason);
  return held;
}

async function holdMissionWithoutWorktree(job, why) {
  const reason = `mission not started: it needs its own worktree and could not get one (${why || 'unknown reason'})`;
  console.log(`[scheduler] ${job.slug}: deferring — ${reason}`);
  missionWorktreeHolds.set(job.slug, { reason, until: Date.now() + MISSION_WORKTREE_RETRY_MS });
  await mutate((s) => {
    const row = s.jobs.find((x) => x.slug === job.slug);
    if (row) row.heldReason = reason;
  });
  await broadcast({ flush: true });
}

/**
 * The branch sweep lands any leftover sm-job branch of an ended row. A mission's
 * branch may only be landed by its own loop, so the sweep is told to leave it.
 */
async function keepMissionBranchFromSweep(cwd, branch, slug) {
  const file = branchSweepBackoffFile(cwd);
  const state = file ? await loadBranchSweepBackoff(file) : (branchSweepBackoffFallback.get(cwd) ?? emptyBranchSweepBackoffState());
  state.branches[branch] = { failures: 0, gaveUp: true, gaveUpAt: Date.now(), gaveUpReason: 'mission-branch', slug, reported: true };
  if (file) await saveBranchSweepBackoff(file, state);
  else branchSweepBackoffFallback.set(cwd, state);
}

/** The queue row's view of a mission record (numbers only; see ScheduleJobMissionProgressSchema). */
function missionProgressFrom(record, { maxRounds, round, status = record.status }) {
  return {
    status,
    round,
    maxRounds,
    bestRound: record.bestRound ?? null,
    stopReason: record.stopReason ?? null,
    rounds: record.rounds.map((r) => (r.status === 'scored' ? { n: r.n, total: r.total, passed: Boolean(r.passed), scores: r.scores } : { n: r.n })),
  };
}

/** Git steps of a mission, all in its worktree. */
function missionGit({ worktree, projectCwd, carriedPaths }) {
  const run = (args) => execGitAt(worktree.dir, args, { timeout: 60_000 });
  const ok = (args) => run(args).then(() => true, () => false);
  return {
    hasCommit: (sha) => ok(['cat-file', '-e', `${sha}^{commit}`]),
    /**
     * The commit on the base branch that shows `sha` has landed, or null. The new
     * worktree forks from the base tip. A landing on a base that moved replays the
     * commits, so equal patches count too.
     */
    landedAs: async (sha) => {
      const base = worktree.forkSha;
      if (!base) return null;
      if (await ok(['merge-base', '--is-ancestor', sha, base])) return sha;
      const marks = String(await run(['cherry', base, sha]).catch(() => '')).split('\n').filter(Boolean);
      return marks.length > 0 && marks.every((l) => l.startsWith('-')) ? base : null;
    },
    head: async () => String(await run(['rev-parse', 'HEAD'])).trim(),
    pin: (ref, sha) => run(['update-ref', ref, sha]),
    // Carried base WIP the maker did not touch is not the maker's work.
    isClean: async () => {
      const dirty = await gitTreeGuard.uncommittedChanges(worktree.dir);
      if (!dirty) return false;
      const same = new Set(dirty.length && carriedPaths.length
        ? await jobWorktree.unchangedCarriedPaths({ cwd: projectCwd, dir: worktree.dir, paths: carriedPaths }) : []);
      return dirty.every((p) => same.has(p));
    },
    // The branch is what gets integrated, so it follows even a detached HEAD.
    resetTo: async (sha) => {
      await run(['reset', '--hard', sha]);
      await run(['checkout', '-q', '-B', worktree.branch]);
    },
  };
}

/**
 * Makes <slug>.log and <slug>.meta.json those of the best round, so verifyRun and
 * every later reader of the run judge the work that landed. The last round's
 * files move to <slug>.round-<last>.*, the best round's own copies stay. After a
 * restart the best round may have run in an earlier dispatch's run folder; when
 * that log is gone, a line that names the stored result takes its place.
 */
function showBestMissionRound(runDir, slug, best, last) {
  const runId = path.basename(runDir);
  if (best.runId === runId && best.n === last) return;
  const fromDir = best.runId ? path.join(path.dirname(runDir), path.basename(best.runId)) : runDir;
  const names = [`${slug}.round-${best.n}`, ...(best.runId && best.runId !== runId ? [slug] : [])];
  const name = names.find((f) => fs.existsSync(path.join(fromDir, `${f}.log`)));
  fs.mkdirSync(runDir, { recursive: true });
  rotateMissionRoundFiles(runDir, slug, last);
  if (!name) {
    const result = `Mission: round ${best.n} is the best round; its own log is no longer on disk.\nSCHEDULER_VERDICT: PASS`;
    fs.writeFileSync(path.join(runDir, `${slug}.log`), `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result })}\n`);
    return;
  }
  for (const ext of ['.log', '.meta.json']) {
    const from = path.join(fromDir, name + ext);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(runDir, slug + ext));
  }
}

/** Deletes a landed mission's pins: its best round is on the base branch now. */
async function dropMissionPins(cwd, slug) {
  try {
    const refs = String(await execGitAt(cwd, ['for-each-ref', '--format=%(refname)', `refs/sm-mission/${slug}/`], { timeout: 10_000 })).split('\n').filter(Boolean);
    for (const ref of refs) await execGitAt(cwd, ['update-ref', '-d', ref], { timeout: 10_000 });
  } catch (e) { console.warn(`[scheduler] ${slug}: mission pins not deleted: ${e?.message ?? e}`); }
}

/** True when the CLI ended at once because it no longer has the session it was told to resume. */
function isLostSession(run, logPath) {
  if (!run?.exitCode || run.rateLimited || launchFailure.resultShowsRealTurn(run.resultStats)) return false;
  try { return /No conversation found with session ID/i.test(readTail(logPath, 65536)); } catch { return false; }
}

/**
 * What a stored record means for this dispatch. Null = start at round 1.
 * `ended`: no maker may run; `best` (if any) is the result, `landedAs` its commit on
 * the base branch when it is there already. Else go on: `standOn` = the round whose
 * commit the worktree gets (none: no stored round ever had one). `startOver`: every
 * stored commit is gone.
 */
async function planMissionRestart({ stored, git, landedCommit }) {
  const ended = ['passed', 'stopped', 'failed'].includes(stored?.status);
  const old = Array.isArray(stored?.rounds) ? stored.rounds : [];
  if (!stored || (!ended && !old.length)) return null;
  const rounds = [];
  for (const r of old) rounds.push(r.sha && !await git.hasCommit(r.sha) ? { ...r, status: 'commit-missing' } : { ...r });
  const alive = (r) => Boolean(r?.sha) && r.status !== 'commit-missing';

  const storedBest = bestMissionRound(old);
  let landedAs = null;
  if (storedBest) {
    const kept = rounds.find((r) => r.n === storedBest.n);
    if (alive(kept)) landedAs = await git.landedAs(storedBest.sha);
    // Its pins go once it has landed, so its own commit may be gone by now.
    else if (ended && landedCommit) landedAs = await git.landedAs(landedCommit);
  }
  if (landedAs) return { ended: true, rounds: old, best: storedBest, landedAs };
  if (ended) return { ended: true, rounds, best: bestMissionRound(rounds), landedAs: null };
  const standOn = rounds.filter(alive).at(-1) ?? null;
  if (!standOn && rounds.some((r) => r.sha)) return { startOver: true };
  return { rounds, standOn };
}

/**
 * The run result the rest of spawnJob sees for a mission. The last maker run
 * speaks for the mission only when it was rate limited; its own exit code,
 * watchdog kill or refusal says nothing about the round that is kept.
 */
function missionRunResult(result, lastRun, { cancelled, halted }) {
  const run = lastRun || {};
  const base = {
    exitCode: 1, durationMs: run.durationMs ?? 0, sessionId: run.sessionId, resultStats: run.resultStats ?? null,
    leakedDescendants: run.leakedDescendants ?? [], sandboxLimit: run.sandboxLimit ?? null,
  };
  if (cancelled || halted) return { ...base, error: cancelled ? 'cancelled' : 'queue halted' };
  if (result.stopReason === 'rate-limited') return { ...base, exitCode: run.exitCode || 1, rateLimited: true };
  if (result.ok) return { ...base, exitCode: 0, sandboxLimit: null };
  return { ...base, error: result.error || 'mission failed', networkError: run.networkError === true };
}

/**
 * Runs a mission in the job's worktree: maker, judge, maker again, until the loop
 * ends it. Holds no slot of its own: the maker has ended while a judge runs, so
 * the job's one slot covers both. Never throws.
 *
 * A record from an earlier dispatch decides where it starts (planMissionRestart).
 * @returns {Promise<{ res: any, land: boolean, halted: boolean, landedAs?: string|null }>} `land` =
 *   the branch stands on the best round and may be integrated; `landedAs` = the
 *   best round is on the base branch already, as this commit.
 */
async function runMissionRounds({ job, runId, runDir, projectCwd, worktree, carriedPaths = [], launchRun }) {
  const { slug, epicId } = job;
  const log = (m) => console.log(`[scheduler] ${slug}: mission: ${m}`);
  const git = missionGit({ worktree, projectCwd, carriedPaths });
  const missionFiles = path.join(worktree.dir, '.sm-mission');
  const isCancelled = async () => missionsReset.has(slug) || isRunCancelled(slug, runId);
  let record = { status: 'running', stopReason: null, bestRound: null, rounds: [] };
  let maxRounds = 0;
  let round = 0;
  /** @type {any} */
  let lastRun = null;
  let landedAs = null;
  // A run of this dispatch that never got a turn; the ordinary paths handle it.
  let notStarted = null;
  let hadTurn = false;

  const stampProgress = async (status) => {
    const progress = missionProgressFrom(record, { maxRounds, round, status });
    await mutate((s) => {
      const row = s.jobs.find((x) => x.slug === slug);
      if (row && (row.runId ?? null) === (runId ?? null)) row.missionProgress = progress;
    });
    await broadcast({ flush: true });
  };
  const launch = async (n, target) => {
    round = n;
    await stampProgress();
    try {
      lastRun = await launchRun(target);
    } finally {
      // The round is judged from here on, so it no longer has a running time.
      await mutate((s) => {
        const row = s.jobs.find((x) => x.slug === slug);
        if (!row?.runtime || (row.runId ?? null) !== (runId ?? null)) return;
        delete row.runtime.roundStartedAt;
        delete row.overrun;
      });
    }
    return lastRun;
  };
  // The branch now descends from the first dispatch's fork, so diffs and the landing count from there.
  const useForkSha = async (sha) => {
    if (!sha) return;
    worktree.forkSha = sha;
    await mutate((s) => {
      const row = s.jobs.find((x) => x.slug === slug);
      if (row && (row.runId ?? null) === (runId ?? null)) row.worktreeForkSha = sha;
    });
  };
  const pinRounds = async () => {
    if (missionsReset.has(slug)) return;
    for (const r of record.rounds) if (r.sha && r.status !== 'commit-missing') await git.pin(`refs/sm-mission/${slug}/round-${r.n}`, r.sha);
    const head = await git.head();
    if (head !== worktree.forkSha && !record.rounds.some((r) => r.sha === head)) await git.pin(`refs/sm-mission/${slug}/head`, head);
  };

  let result;
  try {
    const normalized = normalizeMissionBrief(job.mission);
    if (!normalized.ok) throw new Error(`mission brief not valid: ${normalized.error}`);
    const brief = { ...normalized.value, text: renderMissionBrief(normalized.value) };
    maxRounds = brief.maxRounds;
    const dir = missionDir(projectCwd, epicId, slug);
    await keepMissionBranchFromSweep(projectCwd, worktree.branch, slug);
    const store = {
      ...missionStore,
      writeMission: (cwd, rec) => {
        if (missionsReset.has(slug)) return null;
        record = rec;
        return missionStore.writeMission(cwd, rec);
      },
    };
    const stored = missionStore.readMission(projectCwd, epicId, slug);
    const plan = await planMissionRestart({ stored, git, landedCommit: job.landedCommit ?? null });
    const evidenceDir = path.join(missionFiles, 'evidence');

    if (plan?.ended) {
      const { best } = plan;
      const lastRound = plan.rounds.at(-1);
      round = lastRound?.n ?? 0;
      landedAs = plan.landedAs;
      const reason = (stored.status !== 'running' && stored.stopReason) || 'already-landed';
      log(`${best ? `round ${best.n} is the result` : 'no result'} (${reason})${landedAs ? `, on the base branch as ${landedAs}` : ''}; no maker runs`);
      if (best && !landedAs) {
        await git.resetTo(best.sha);
        await useForkSha(stored.forkSha);
      }
      const status = best ? (best.passed ? 'passed' : 'stopped') : 'failed';
      store.writeMission(projectCwd, { ...stored, rounds: plan.rounds, status, stopReason: reason, bestRound: best?.n ?? null });
      result = {
        ok: Boolean(best), status, stopReason: reason, bestRound: best, land: Boolean(best),
        error: best ? undefined : `mission ended with no result to land (${reason})${lastRound?.error ? `: ${lastRound.error}` : ''}`,
      };
    } else {
      let state;
      let lead = '';
      if (plan && !plan.startOver) {
        state = { brief, sessionId: stored.sessionId ?? null, forkSha: stored.forkSha, rounds: plan.rounds, note: stored.note };
        round = plan.rounds.at(-1).n;
        if (plan.standOn) {
          await git.resetTo(plan.standOn.sha);
          await useForkSha(stored.forkSha);
        } else state.forkSha = worktree.forkSha;
        const gone = plan.rounds.filter((r) => r.status === 'commit-missing').map((r) => r.n);
        if (gone.length) lead = `Note: the commit of round ${gone.join(', ')} no longer exists. Your work tree stands on round ${plan.standOn.n}.\n\n`;
        log(`going on after round ${round}${plan.standOn ? `, on the commit of round ${plan.standOn.n}` : ''}`);
      } else {
        // An earlier dispatch's evidence must not reach this one's judge.
        const oldRounds = path.join(dir, 'rounds');
        if (fs.existsSync(oldRounds)) fs.renameSync(oldRounds, path.join(dir, `rounds-before-${Date.now()}`));
        const note = plan?.startOver ? `started over at ${new Date().toISOString()}: no commit of the ${stored.rounds.length} stored round(s) exists any more` : stored?.note;
        if (plan?.startOver) log(note);
        state = { brief, sessionId: null, forkSha: worktree.forkSha || await git.head(), rounds: [], note };
      }
      store.writeMission(projectCwd, { slug, epicId, ...state, status: 'running', stopReason: null, bestRound: bestMissionRound(state.rounds)?.n ?? null });
      // Copied before round 1 and kept, so a restart does not need the originals.
      if (!state.rounds.length) {
        const refs = missionStore.copyReferences({ cwd: projectCwd, epicId, slug, references: brief.references });
        if (refs.error) throw new Error(refs.error);
      }

      const makeRound = async (n, rounds, best) => {
        if (!rounds.length) return launch(n, null);
        const parts = {
          brief: normalized.value,
          rounds: rounds.map((r) => ({ ...r, round: r.n, scores: r.status === 'scored' ? r.scores : null })),
          best: best ? { total: best.total, round: best.n } : null,
          evidenceDir,
        };
        const sessionId = lastRun?.sessionId ?? state.sessionId;
        if (sessionId) {
          const run = await launch(n, { missionRound: n, sessionId, prompt: lead + buildNextRoundPrompt(parts) });
          if (!isLostSession(run, path.join(runDir, `${slug}.log`)) || await isCancelled()) return run;
          log(`session ${sessionId} is gone; round ${n} starts a new one`);
          rotateMissionRoundFiles(runDir, slug, `${n}-lost-session`);
        }
        const notes = missionStore.readNotes({ cwd: projectCwd, epicId, slug });
        return launch(n, { missionRestart: true, missionRound: n, prompt: lead + buildRestartPrompt({ ...parts, notes, craft: loadMissionCraft(normalized.value, projectCwd, log) }) });
      };

      result = await runMissionLoop({
        job, brief, projectCwd, state, store, git, log, isCancelled, evidenceDir,
        runId: path.basename(runDir),
        notesPath: path.join(missionFiles, 'notes.md'),
        onProgress: () => stampProgress(),
        runMaker: async ({ round: n, rounds, best }) => {
          const run = await makeRound(n, rounds, best);
          // The PRD left the queue: with rounds done, the mission ends on its best one.
          if (run.skipped && rounds.length) return { ...run, exitCode: 1, error: run.note || 'the PRD is no longer there' };
          if (!hadTurn && (run.personaRefusal || run.launchFailure || run.skipped)) {
            notStarted = run;
            return { ...run, notStarted: true };
          }
          hadTurn = true;
          return run;
        },
        judge: ({ n }) => runMissionJudge({ brief, judgeDir: path.join(dir, 'rounds', String(n), 'judge'), projectCwd }),
        compare: ({ n, newRound, bestRound, order }) => {
          const [roundX, roundY] = order.map((o) => (o === 'new' ? newRound : bestRound));
          const compareDir = missionStore.buildCompareDir({ cwd: projectCwd, epicId, slug, brief, n, roundX, roundY });
          return runMissionCompare({ brief, compareDir, projectCwd, order });
        },
      });
      if (notStarted) {
        await pinRounds().catch((e) => log(`rounds not pinned: ${e?.message ?? e}`));
        return { res: notStarted, land: false, halted: false };
      }
    }
    if (result.ok) showBestMissionRound(runDir, slug, result.bestRound, round);
  } catch (e) {
    log(`failed: ${e?.stack || e}`);
    result = { ok: false, status: 'failed', stopReason: 'error', error: `mission loop failed: ${e?.message ?? e}`, land: false };
  }

  const cancelled = await isCancelled();
  const queue = await readQueue().catch(() => null);
  const halted = !cancelled && queue?.paused?.reason === 'rate_limit';
  const land = result.land === true && !cancelled && !halted;
  try {
    await stampProgress(result.status);
  } catch (e) { log(`progress not stamped: ${e?.message ?? e}`); }
  if (!land) {
    try { await pinRounds(); } catch (e) { log(`rounds not pinned: ${e?.message ?? e}`); }
  }
  return { res: missionRunResult(result, lastRun, { cancelled, halted }), land, halted, landedAs: land ? landedAs : null };
}

async function spawnJobUntracked(job, runId, runDir, defaultCwd, resumeTarget = null, siblingJobs = null) {
  // PRD 1408: the queue rows in scope at dispatch (tickQueue's own
  // state.jobs, threaded straight down — never re-read here or inside
  // executeJob) decide whether this job's own finish protocol still needs to
  // run /code-review + /security-review inline, or can defer to a downstream
  // `validator` job that will re-review this diff once the plan finishes.
  // A caller with no rows in scope (spawnResumeRecovery) reads them itself,
  // once, before delegating to spawnJob — still never inside executeJob.
  const reviewInRun = !hasDownstreamValidator(job, siblingJobs || []);
  // Session-Manager owns the machine-wide `claude -p` pool (sessionSlots.cjs)
  // — the scheduler REQUESTS capacity, it doesn't own a private cap. A miss
  // leaves the job pending; the next tick retries when a slot frees up.
  const slotToken = sessionSlots.acquire(`scheduler:${job.slug}`, { claimedAt: Date.now(), lane: 'job' });
  if (!slotToken) {
    console.log(`[scheduler] no session slot free for ${job.slug} — deferring (${JSON.stringify(sessionSlots.snapshot().holders.map((h) => h.owner))})`);
    return;
  }
  runningSet.add(job.slug);
  // Exclusive quiet-machine lease (PRD 1107) — acquired here, in the same
  // slot-acquire/dispatch step as sessionSlots, and released in this
  // function's own finally below alongside sessionSlots.release, so every
  // exit path (normal exit, timeout, SIGTERM, crash) that already frees the
  // session slot also frees the lease. pickNextBatch only ever hands this
  // function a quietMachine job when the lease was free at pick time, so
  // acquire() here should never fail in practice — but check anyway rather
  // than assume, since a lease held by a stale slug would otherwise wedge
  // silently.
  const quietLeaseAcquired = job.quietMachine === true && quietMachineLease.acquire(job.slug);
  try {
    // Preflight hold (preflightCheck.cjs): a PRD whose work needs an external
    // precondition a person controls declares one cheap command. Checked
    // BEFORE the worktree is created and before the 'running' transition, so
    // a red precondition costs no claude -p run and no checkout — the row
    // stays 'pending' with a preflightHold and is re-checked on the
    // 10/20/40/60-min-then-hourly backoff. Exit 0 clears the hold and
    // dispatch continues unchanged, so dependents flow with no manual reset.
    if (!resumeTarget && typeof job.preflight === 'string' && job.preflight.trim()) {
      const gate = await runPreflightGate(job, defaultCwd);
      if (gate === 'held') return;
    }
    // Worktree isolation cap check (PRD 1112) — probed BEFORE the job is
    // marked 'running', so a job that can't get isolation right now is a
    // DEFERRAL, not a fallback: it stays 'pending' and is retried on the
    // next dispatch pass, exactly like the sessionSlots miss above, instead
    // of degrading into an in-place run in a tree a sibling job may be
    // actively writing to (the shared-tree collision this cap exists to
    // prevent). Every OTHER worktree.ok===false reason (not a git repo,
    // disabled, carry-over failure) keeps the existing in-place fallback —
    // only the cap-reached reason is a deferral, checked here via
    // createJobWorktree's own reason string so the two paths never
    // silently drift out of sync with gitWorktree.cjs's actual wording.
    const preflightWorktree = resumeTarget
      ? { ok: false, reason: 'resume-recovery: running in place to reuse the session\'s prior working tree' }
      : await jobWorktree.createJobWorktree({ cwd: job.cwd || defaultCwd, slug: job.slug });
    if (!preflightWorktree.ok && /^worktree cap reached\b/.test(preflightWorktree.reason || '')) {
      console.log(`[scheduler] ${job.slug}: deferring — ${preflightWorktree.reason}`);
      // A leaked worktree cap count used to strand a job silently — nothing
      // but this console.log + a heldReason field the human had to go
      // looking for (see gitWorktree.cjs's reserveWorktreeSlot: the cap
      // itself now self-heals, but a GENUINE block, while it lasts, must
      // still reach a durable, visible channel). Fired only the first time
      // THIS slug gets held on this exact reason — a job stuck for hours
      // must not flood opsErrorLog with one line per dispatch attempt.
      const wasAlreadyFlaggedForThisReason = await mutate((s) => {
        const idx = s.jobs.findIndex((x) => x.slug === job.slug);
        const already = idx >= 0 && s.jobs[idx].heldReason === preflightWorktree.reason;
        if (idx >= 0) s.jobs[idx].heldReason = preflightWorktree.reason;
        return already;
      });
      if (!wasAlreadyFlaggedForThisReason) {
        try {
          appendError({
            cwd: job.cwd || defaultCwd,
            scope: 'scheduler',
            level: 'error',
            message: `${job.slug}: dispatch blocked — ${preflightWorktree.reason}`,
            meta: { slug: job.slug, reason: preflightWorktree.reason },
          });
        } catch { /* durable logging must never break the queue */ }
      }
      await broadcast({ flush: true });
      return;
    }
    // A mission commits, resets and resumes in its own checkout, so it never
    // falls back to the shared folder.
    if (job.mission && !preflightWorktree.ok) {
      await holdMissionWithoutWorktree(job, preflightWorktree.reason);
      return;
    }
    missionWorktreeHolds.delete(job.slug);
    // Early returns after the preflight worktree exists must not leak the
    // checkout or its cap count (retries would also re-run the whole setup).
    const releasePreflightWorktree = async () => {
      if (!preflightWorktree.ok) return;
      try {
        await jobWorktree.cleanupJobWorktree({
          cwd: job.cwd || defaultCwd,
          dir: preflightWorktree.dir,
          branch: preflightWorktree.branch,
          keepBranch: false,
        });
      } catch (err) {
        try {
          reportSchedulerError("preflight worktree cleanup failed", job.slug, err);
        } catch { /* reporting must never throw out of spawnJob */ }
      }
    };
    // Launch circuit breaker (lib/scheduler/launchFailure.cjs, issue #11). Re-evaluated
    // here, not just in tickQueue, because the block can change between the
    // pick and this dispatch (another job's probe just failed). 'blocked' →
    // hold the row; 'probe' → this job is the single half-open probe and is
    // stamped as such so no sibling probes the same broken persona at once.
    const launchKey = launchFailure.launchBlockKeyFor(job);
    const claudeVersionNow = await probeClaudeVersion();
    let launchEnv = null;
    let launchProbe = false;
    const launchGate = await mutate((s) => {
      s.launchBlocks = s.launchBlocks || {};
      s.launchMitigations = s.launchMitigations || {};
      const mitigation = s.launchMitigations[launchKey];
      if (mitigation && claudeVersionNow && mitigation.claudeVersion && mitigation.claudeVersion !== claudeVersionNow) {
        console.log(`[scheduler] launch gate: CLI version changed (${mitigation.claudeVersion} → ${claudeVersionNow}) — dropping ${launchKey} mitigation to retry a clean launch`);
        delete s.launchMitigations[launchKey];
      }
      const block = s.launchBlocks[launchKey];
      const gate = launchFailure.evaluateLaunchGate(block, { now: Date.now(), claudeVersion: claudeVersionNow });
      if (gate.state === 'open' && block) {
        console.log(`[scheduler] launch gate: clearing ${launchKey} block (${gate.reason})`);
        delete s.launchBlocks[launchKey];
      }
      if (gate.state === 'blocked') {
        const idx = s.jobs.findIndex((x) => x.slug === job.slug);
        if (idx >= 0) s.jobs[idx].heldReason = gate.reason;
        return gate;
      }
      if (gate.state === 'probe') {
        block.probing = { slug: job.slug, at: new Date().toISOString() };
        launchProbe = true;
        launchEnv = block.mitigationEnv || null;
      } else if (s.launchMitigations[launchKey]?.env) {
        launchEnv = { ...s.launchMitigations[launchKey].env };
      }
      return gate;
    });
    if (launchGate.state === 'blocked') {
      console.log(`[scheduler] ${job.slug}: deferring — ${launchGate.reason}`);
      await releasePreflightWorktree();
      await broadcast({ flush: true });
      return;
    }
    if (launchProbe) {
      console.log(`[scheduler] ${job.slug}: dispatching as launch probe for '${launchKey}'${launchEnv ? ` with mitigation ${JSON.stringify(launchEnv)}` : ''}`);
    }

    // Captured here (not read back off `job`, a pre-dispatch snapshot that
    // mutate()'s fresh-from-disk read never touches) so the rate-limited
    // branch below has this run's OWN start time — the freshness check
    // (isCooldownSuppressed) needs to know whether this specific dispatch
    // started after the manual clear, not whatever startedAt this row
    // carried from a prior run. The same stamped start (ISO form, below)
    // also feeds verifyRun's queueEntry so artifact-only PRDs get a real window.
    let dispatchStartedAtMs = null;
    let dispatchStartedAt = null;
    let dispatchSkippedAlreadyCompleted = false;
    await mutate((s) => {
      const idx = s.jobs.findIndex((x) => x.slug === job.slug);
      if (idx >= 0) {
        // Anti-resurrection guard for an EXISTING pending row (the gap left
        // by reconcile()'s own guard, which only ever sees a slug BEFORE it
        // first lands in s.jobs — 2026-09-06 incident: a finalize dropped
        // silently three times over left this same slug 'pending' and the
        // dispatcher re-fired it three more times against work that had
        // already shipped). Skipped for a resume-recovery dispatch (that
        // targets a specific prior session on purpose) and for anything not
        // currently 'pending' (e.g. a needs_review->running recovery row).
        if (!resumeTarget && s.jobs[idx].status === 'pending') {
          const outcome = latestTerminalOutcomeForSlug(job.slug, { runsDir: schedulerPaths.runsDir() });
          const reconcileDecision = gitTreeGuard.evaluateDispatchSidecarReconcile({
            rowStatus: s.jobs[idx].status,
            rowRunId: s.jobs[idx].runId ?? null,
            statusHistory: s.jobs[idx].statusHistory,
            queuedAt: s.jobs[idx].queuedAt ?? null,
            outcome,
          });
          if (reconcileDecision.skip) {
            const sidecar = readRunOutcomeSidecars(path.join(schedulerPaths.runsDir(), reconcileDecision.runId), job.slug);
            transitionJob(s.jobs[idx], 'completed', {
              reason: `prior run ${reconcileDecision.runId} already completed this slug (sidecar-reconciled)`,
              source: 'spawnJob:dispatch-sidecar-reconcile',
            });
            s.jobs[idx].runId = reconcileDecision.runId;
            s.jobs[idx].finishedAt = reconcileDecision.finishedAt;
            s.jobs[idx].exitCode = 0;
            if (sidecar.outcome?.landedCommit) {
              s.jobs[idx].landedCommit = sidecar.outcome.landedCommit;
            }
            appendAuditEvent('job_dispatch_skipped_already_completed', {
              slug: job.slug,
              priorRunId: reconcileDecision.runId,
              cwd: job.cwd || defaultCwd,
            });
            console.warn(
              `[scheduler] ${job.slug}: dispatch skipped — prior run ${reconcileDecision.runId} already `
              + 'completed this slug (sidecar-reconciled)',
            );
            dispatchSkippedAlreadyCompleted = true;
            return;
          }
          // Belt-and-braces (PRD fix-plan step 3): a row about to dispatch
          // with no landedCommit of its own, whose newest sidecar for this
          // slug DOES record one, gets it backfilled before spawn so
          // verifyRun receives a real priorLandedCommit and the
          // pass_no_commit_prior_run_verified exemption can fire on this
          // run if it turns out to be another no-op re-verification.
          if (!s.jobs[idx].landedCommit && outcome?.runId) {
            const sidecar = readRunOutcomeSidecars(path.join(schedulerPaths.runsDir(), outcome.runId), job.slug);
            if (sidecar.outcome?.landedCommit) {
              s.jobs[idx].landedCommit = sidecar.outcome.landedCommit;
            }
          }
        }
        transitionJob(s.jobs[idx], 'running', {
          reason: resumeTarget ? 'dispatched for resume-recovery' : 'dispatched for execution',
          source: 'spawnJob:dispatch',
        });
        delete s.jobs[idx].heldReason;
        // A fresh dispatch means any gateShadow, looksDone,
        // evidenceScannedAt, or artifactEvidence on this row was computed for
        // an earlier runId/startedAt — never let any of them linger and read
        // as this run's result (looksDone stale here would let rung 6
        // complete this run on the PREVIOUS run's evidence; a running row
        // must never carry another run's artifactEvidence).
        delete s.jobs[idx].gateShadow;
        delete s.jobs[idx].looksDone;
        delete s.jobs[idx].evidenceScannedAt;
        delete s.jobs[idx].artifactEvidence;
        s.jobs[idx].runId = runId;
        s.jobs[idx].startedAt = new Date().toISOString();
        // Dispatch-phase breadcrumb (PRD: dispatch-region diagnostic
        // breadcrumb) — a transient marker of how far THIS dispatch got,
        // exactly like heldReason: stamped at each step of the
        // running-transition → executeJob → onPid region and deleted at
        // finalize (see the two finalize mutates below) so a
        // completed/failed row never carries a stale one.
        s.jobs[idx].dispatchPhase = 'running-stamped';
        s.jobs[idx].dispatchPhaseAt = s.jobs[idx].startedAt;
        dispatchStartedAtMs = Date.parse(s.jobs[idx].startedAt);
        dispatchStartedAt = s.jobs[idx].startedAt;
        if (job.quietMachine === true) {
          s.jobs[idx].quietMachine = true;
          s.jobs[idx].quietLeaseDegraded = job.quietLeaseDegraded === true;
        }
        // Stamp the bounded one-attempt marker BEFORE the resume spawn, in
        // the SAME mutate as the 'running' transition, so an app crash
        // between here and the child actually spawning still leaves this
        // job un-retriable (selectResumeRecoveryTarget returns null once
        // this is true) rather than silently re-firing forever.
        if (resumeTarget) {
          s.jobs[idx].resumeRecoveryAttempted = true;
        }
      }
    });
    await broadcast({ flush: true });
    if (dispatchSkippedAlreadyCompleted) {
      await releasePreflightWorktree();
      return;
    }

    await mutate((s) => {
      const idx = s.jobs.findIndex((x) => x.slug === job.slug);
      if (idx >= 0) {
        s.jobs[idx].dispatchPhase = 'pre-run-git-snapshot';
        s.jobs[idx].dispatchPhaseAt = new Date().toISOString();
      }
    });

    // Commit-guard baseline: snapshot the working tree BEFORE the run so the
    // post-run check flags only paths THIS job left dirty, not pre-existing WIP.
    // Captured once, with status codes, so the shared-tree guard below can
    // tell "was untracked" apart from "was tracked-and-modified" (2026-09-12
    // incident) without a second `git status` call; every other consumer of
    // `guardBaseline` still gets the plain path-string array it always did.
    const guardCwd = job.cwd || defaultCwd;
    const guardBaselineEntries = await gitTreeGuard.uncommittedChangesWithStatus(guardCwd);
    const guardBaseline = guardBaselineEntries ? guardBaselineEntries.map((e) => e.path) : guardBaselineEntries;
    const guardHeadBefore = await gitTreeGuard.gitHead(guardCwd);
    // Shared-tree stash guard baseline (incident 2026-09-01): captured
    // unconditionally, before worktree isolation is even attempted, so an
    // in-place run always has a true pre-run snapshot to diff against. See
    // checkSharedTreeGuard below, gated to in-place runs only.
    const stashBaseline = await gitTreeGuard.stashList(guardCwd);

    // Persist the pre-run baseline onto the row itself (not just the local
    // variable) so a finalizer that never reaches the rest of THIS function
    // — namely reapDeadRunningJobs, when the process vanishes mid-run — can
    // still compute a truthful newly-dirty delta instead of having no
    // baseline at all. `runtime` (unlike this) is deleted on finalize; this
    // survives until the finalize mutate below explicitly clears it.
    //
    // preRunDirtyPaths is the SAME snapshot, capped and reworked into the
    // executor-facing manifest (buildForeignWipSection) telling the job which
    // paths it does not own — unlike guardBaseline/guardHeadBefore, it is
    // deliberately left on the row through to history.jsonl (not deleted at
    // finalize) so a post-hoc reader can tell whether a completed job ran
    // against foreign WIP.
    const preRunDirtyPaths = capDirtyPaths(guardBaseline);
    await mutate((s) => {
      const idx = s.jobs.findIndex((x) => x.slug === job.slug);
      if (idx >= 0) {
        s.jobs[idx].guardBaseline = guardBaseline || [];
        s.jobs[idx].guardHeadBefore = guardHeadBefore || null;
        if (preRunDirtyPaths.length) s.jobs[idx].preRunDirtyPaths = preRunDirtyPaths;
        else delete s.jobs[idx].preRunDirtyPaths;
        s.jobs[idx].dispatchPhase = 'baseline-persisted';
        s.jobs[idx].dispatchPhaseAt = new Date().toISOString();
      }
    });

    // Worktree isolation (PRD 994): give this job its own linked `git worktree`
    // checkout so its edits/tests/commit never collide with a sibling job or
    // an interactive session in the SAME repo. `worktree.ok` is false (with a
    // logged reason) for a non-git cwd, a dirty base tree, or
    // SM_JOB_WORKTREE_DISABLE=1 — every case falls back to running in place,
    // never a hard failure. (The cap-reached reason was already handled above
    // as a pre-dispatch DEFERRAL — a job never reaches this point with that
    // reason.) See jobWorktree.cjs's header comment for why job.cwd
    // (guardCwd) itself is NEVER repointed at the worktree dir. Reuses
    // `preflightWorktree` computed above the 'running' transition — it
    // already IS this job's worktree attempt (or already-created checkout),
    // so calling createJobWorktree a second time here would double-create
    // (or double-count the cap) for the exact same job.
    const worktree = preflightWorktree;
    if (worktree.ok) {
      console.log(`[scheduler] ${job.slug}: isolated in worktree ${worktree.dir} (branch ${worktree.branch})`);
      if (worktree.setup && !isWorktreeSetupSettled(worktree.setup)) {
        try {
          const cmds = (Array.isArray(worktree.setup.commands) ? worktree.setup.commands : [])
            .map((c) => `${c && c.cmd}: exit ${c && c.code} in ${(c && c.ms) || 0}ms`);
          appendError({
            cwd: job.cwd || defaultCwd,
            scope: 'scheduler',
            level: 'warn',
            message: `${job.slug}: worktree setup did not pass (${worktree.setup.reason})${cmds.length ? ' — ' + cmds.join('; ') : ''}`,
            meta: { slug: job.slug, cwd: job.cwd || defaultCwd, reason: worktree.setup.reason, commands: (worktree.setup.commands || []).map((c) => ({ cmd: c && c.cmd, code: c && c.code, ms: c && c.ms })) },
          });
        } catch { /* durable logging must never break dispatch */ }
      }
    } else {
      console.log(`[scheduler] ${job.slug}: running in main tree (worktree not used: ${worktree.reason})`);
      // A job losing worktree isolation must never be a silent downgrade
      // discoverable only by reading queue.json afterwards — every genuine
      // fallback (never the deliberate SM_JOB_WORKTREE_DISABLE opt-out) is
      // logged at warn in the durable ops error log, with the job slug, cwd,
      // and specific reason attached.
      if (!jobWorktree.isWorktreeDisabled()) {
        try {
          appendError({
            cwd: job.cwd || defaultCwd,
            scope: 'scheduler',
            level: 'warn',
            message: `${job.slug}: worktree isolation fell back to the SHARED working tree — ${worktree.reason}`,
            meta: { slug: job.slug, cwd: job.cwd || defaultCwd, reason: worktree.reason },
          });
        } catch { /* durable logging must never break dispatch */ }
      }
    }
    // dispatchPhase stamp folded into a single unconditional mutate covering
    // both branches above — the degraded-isolation fallback flag (skipped
    // for the deliberate env-disable opt-out) rides along in the SAME
    // mutate rather than a second one.
    await mutate((s) => {
      const idx = s.jobs.findIndex((x) => x.slug === job.slug);
      if (idx >= 0) {
        s.jobs[idx].dispatchPhase = 'worktree-resolved';
        s.jobs[idx].dispatchPhaseAt = new Date().toISOString();
        if (!worktree.ok && !jobWorktree.isWorktreeDisabled()) {
          s.jobs[idx].worktreeFallbackReason = worktree.reason;
        }
      }
    });
    // Base-tree WIP carried into the worktree (createWorktree, PRD 1094) —
    // recorded on the job row so integration can exclude these paths from
    // the branch diff below, and so it's queryable from the queue.
    const carriedPaths = (worktree.ok && Array.isArray(worktree.carriedPaths)) ? worktree.carriedPaths : [];
    // baseBranch (createWorktree, this PRD) — the branch `cwd` was actually on
    // when the worktree forked, threaded onto the job row so a later mechanical
    // recovery retries integration against the SAME target, not whatever `cwd`
    // happens to sit on by then.
    const worktreeBaseBranch = (worktree.ok && typeof worktree.baseBranch === 'string' && worktree.baseBranch) ? worktree.baseBranch : null;
    // forkSha (createWorktree) — the exact commit the checkout forked from, so
    // a later mechanical recovery can land only the job's own commits after the
    // base branch was rewritten (rebased) while it ran.
    const worktreeForkSha = (worktree.ok && typeof worktree.forkSha === 'string' && worktree.forkSha) ? worktree.forkSha : null;
    await mutate((s) => {
      const idx = s.jobs.findIndex((x) => x.slug === job.slug);
      if (idx < 0) return;
      if (carriedPaths.length) s.jobs[idx].carriedPaths = carriedPaths;
      if (worktreeBaseBranch) s.jobs[idx].worktreeBaseBranch = worktreeBaseBranch;
      else delete s.jobs[idx].worktreeBaseBranch;
      if (worktreeForkSha) s.jobs[idx].worktreeForkSha = worktreeForkSha;
      else delete s.jobs[idx].worktreeForkSha;
    });

    // Integrate the job's branch back into guardCwd's own HEAD, THEN tear the
    // worktree checkout down — both must happen BEFORE any git read below
    // (verify/commit-guard/sigterm check all read guardCwd), so a commit made
    // inside the worktree is a real commit on the main tree by the time those
    // checks run, exactly like an in-place commit would be. A leftover
    // uncommitted file in the worktree would otherwise vanish unnoticed when
    // the checkout is removed — captured here (worktreeLeftoverDirty) and
    // folded into the commit-guard's dirty-file list further down.
    //
    // Wrapped in try/finally (not straight-line) so an unexpected throw from
    // executeJob itself still runs integration+cleanup — otherwise a bug
    // elsewhere in executeJob would leak the worktree checkout (and its
    // activeWorktreeCount slot) for the rest of this process's life.
    let res;
    let worktreeLeftoverDirty = [];
    let worktreeIntegrationFailure = null;
    let worktreeIntegrationDetail = null;
    // Set only when integrateJobBranch's stderr-parsing auto-resolve fired
    // (PRD 1125) — surfaced on the job row so the Queue UI can say the merge
    // self-healed rather than silently looking like an ordinary merge.
    let mergeAutoResolved = null;
    let mergeAutoResolvedPaths = null;
    let integratedSha = null;
    /** @type {string[]|null} */
    let sandboxWidenPaths = null;
    /** @type {string[]|null} */
    let inPlaceWidenShas = null;
    /** @type {string|null} */
    let sandboxWidenUnavailable = null;
    let worktreeHead = null;
    // A job's uncommitted-work patch, whichever isolation mode produced it —
    // set by EITHER branch below, never both (worktree.ok picks exactly one
    // shape for the whole run). Named generically (not "worktree...") because
    // an in-place run salvages one too (PRD 1098).
    let salvagePatch = null;
    // Artifact evidence for a declared artifact-only PRD, captured while the
    // job worktree still exists (finalizeJobWorktree deletes it before
    // verifyRun runs). Null for in-place runs and undeclared PRDs.
    let artifactEvidence = null;
    let uncommittedSnapshot = null;
    // Which foreign-WIP shape applies to THIS run: an isolated worktree only
    // ever needs to disclose carriedPaths (its checkout starts clean apart
    // from those carried paths); an in-place/shared-tree run discloses the
    // raw pre-run dirty snapshot instead. Never both — see
    // buildForeignWipSection.
    const foreignWip = worktree.ok ? { carriedPaths } : { preRunDirtyPaths };
    // Where the child is launched: the project's own subfolder of the checkout,
    // else its top. Every git, cleanup and salvage step keeps worktree.dir.
    const launchDir = worktree.ok ? worktreeSpawnDir(worktree) : undefined;
    // A mission's branch lands only on its loop's word; an unexpected throw lands nothing.
    let missionLand = false;
    let missionHalted = false;
    let missionLandedAs = null;
    try {
      const launchRun = (target) => executeJob(job, runDir, defaultCwd, async (pid, sessionId, cwd) => {
        sessionSlots.stampPid(slotToken, pid);
        await mutate((s) => {
          const idx = s.jobs.findIndex((x) => x.slug === job.slug);
          // A mission cancelled while its next round was starting has ended.
          if (idx >= 0 && !(job.mission && s.jobs[idx].status !== 'running')) {
            s.jobs[idx].sessionId = sessionId;
            if (job.agentSnapshotId) s.jobs[idx].agentSnapshotId = job.agentSnapshotId;
            if (job.validatorCriteriaExpected) s.jobs[idx].validatorCriteriaExpected = job.validatorCriteriaExpected;
            if (job.criteriaChecks) s.jobs[idx].criteriaChecks = job.criteriaChecks;
            s.jobs[idx].runtime = { pid, runId, startedAt: s.jobs[idx].startedAt, sessionId, cwd };
            if (job.mission) s.jobs[idx].runtime.roundStartedAt = new Date().toISOString();
            s.jobs[idx].dispatchPhase = 'spawned';
            s.jobs[idx].dispatchPhaseAt = new Date().toISOString();
          }
        });
        // That cancel saw no live process to stop, so the round is stopped here.
        if (job.mission && await isRunCancelled(job.slug, runId)) killOrphanClaudePid(pid);
        await broadcast({ flush: true });
      }, launchDir, target, foreignWip, launchEnv, async (phase) => {
        await mutate((s) => {
          const idx = s.jobs.findIndex((x) => x.slug === job.slug);
          if (idx >= 0) {
            s.jobs[idx].dispatchPhase = phase;
            s.jobs[idx].dispatchPhaseAt = new Date().toISOString();
          }
        });
      }, reviewInRun, worktree.ok ? worktree.setup : { ran: false, ok: false, reason: 'in-place', waitedMs: 0, ms: 0, commands: [] }, worktree.ok ? worktree.dir : undefined);
      if (job.mission) {
        missionsInFlight.add(job.slug);
        try {
          ({ res, land: missionLand, halted: missionHalted, landedAs: missionLandedAs = null } = await runMissionRounds({ job, runId, runDir, projectCwd: guardCwd, worktree, carriedPaths, launchRun }));
        } finally {
          missionsInFlight.delete(job.slug);
          missionsReset.delete(job.slug);
        }
      } else {
        res = await launchRun(resumeTarget);
      }
    } finally {
      if (worktree.ok) {
        // Plan records are written in the worktree and never committed; copy
        // them to the main checkout before verify and before the checkout is
        // removed. Never throws (planRecordHarvest.cjs).
        await harvestJobPlanRecords(job, worktree.dir, job.cwd || defaultCwd, launchDir);
        // Capture artifact evidence before the worktree is removed: a
        // git-ignored artifact may live only here. Never breaks teardown.
        try {
          const evidencePrdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
          artifactEvidence = captureArtifactEvidence({
            prdPath: evidencePrdPath,
            roots: [...new Set([job.cwd || defaultCwd, launchDir, worktree.dir])],
            startedAt: dispatchStartedAt,
          });
        } catch {
          artifactEvidence = null;
        }
        // Same point for the Artifacts store: declared artifactPaths + the
        // job's SM_ARTIFACTS_DIR staging folder. Never throws.
        await harvestJobArtifacts(job, worktree.dir, job.cwd || defaultCwd, { runId, launchDir });
        ({ worktreeLeftoverDirty, salvagePatch, worktreeIntegrationFailure, worktreeIntegrationDetail, mergeAutoResolved, mergeAutoResolvedPaths, integratedSha, worktreeHead, uncommittedSnapshot, sandboxWidenPaths, sandboxWidenUnavailable } =
          await finalizeJobWorktree({ job, runId, runDir, worktree, guardCwd, carriedPaths, land: !job.mission || missionLand }));
        if (missionLand && !worktreeIntegrationFailure) {
          // The best round was on the base branch before this run: that is its landing.
          integratedSha = integratedSha || missionLandedAs;
          if (integratedSha) await dropMissionPins(guardCwd, job.slug);
        }
      } else {
        // In-place run (non-git cwd, cap reached, env-disabled, or a carry-over
        // failure) — there is no throwaway checkout to diff, so salvage only
        // the DELTA this job itself dirtied: paths in guardBaseline are a
        // human's or a sibling job's pre-existing WIP and must never appear in
        // this job's patch. Runs for every exit code (finally always fires
        // once `res` resolves, success or not) including signal deaths and the
        // rate-limited/halt path — a killed in-place run is exactly the case
        // this exists to cover. Never mutates guardCwd's index or stashes:
        // salvageDirtyDelta is read-only (git status + git diff only).
        try {
          const after = await gitTreeGuard.uncommittedChanges(guardCwd);
          if (after) {
            const baseSet = new Set(guardBaseline || []);
            const deltaPaths = after.filter((p) => !baseSet.has(p));
            if (deltaPaths.length) {
              const salvagePath = path.join(runDir, `${job.slug}.uncommitted.patch`);
              const salvage = await jobWorktree.salvageJobDirtyDelta({ cwd: guardCwd, paths: deltaPaths, outFile: salvagePath });
              if (salvage && salvage.ok) {
                salvagePatch = salvagePath;
                console.log(`[scheduler] ${job.slug}: salvaged ${salvage.bytes} byte(s) of uncommitted in-place diff (${deltaPaths.length} path(s)) to ${salvagePath}`);
              }
            }
          }
        } catch (e) {
          console.error(`[scheduler] ${job.slug}: in-place salvage failed`, e);
        }
        // Fix-plan landing guard, in-place flavour: the commits already
        // landed in the checkout, so park for the architect (never rewrite).
        if (resolveIsFixPlan(job.slug, job.isFixPlan)) {
          try {
            const headNow = await gitTreeGuard.gitHead(guardCwd);
            const parsedGuardLog = parseLog(path.join(runDir, `${job.slug}.log`));
            const ownShas = [...new Set([...(parsedGuardLog.transcriptCommitShas || []), ...(parsedGuardLog.transcriptCommitOutputShas || [])])];
            const guardState = await readQueue().catch(() => ({ jobs: [] }));
            const overlapNow = inPlaceSiblingOverlap(guardState.jobs, { slug: job.slug, cwd: guardCwd, defaultCwd, startIso: dispatchStartedAt, endMs: Date.now() });
            const committedNow = !guardHeadBefore && (ownShas.length > 0
              || await gitTreeGuard.computeCommittedDuringRun(guardCwd, guardHeadBefore, headNow, dispatchStartedAt, new Date().toISOString()));
            const outcome = await module.exports.inPlaceFixGuardOutcome({
              cwd: guardCwd,
              headBefore: guardHeadBefore,
              headNow,
              committed: !!committedNow,
              ownShas,
              siblingOverlap: overlapNow,
              pathsForCommits: (sha) => gitChangedPaths({ cwd: guardCwd, branch: sha, forkSha: `${sha}^` }),
            });
            const decision = guardOutcomeToDecision(outcome);
            if (decision && decision.unavailable) {
              sandboxWidenUnavailable = decision.error || 'unknown error';
              console.error(`[scheduler] ${job.slug}: in-place sandbox-widen check unavailable (${sandboxWidenUnavailable}) — parking`);
              appendAuditEvent('sandbox_widen_check_unavailable', { slug: job.slug, cwd: guardCwd, error: sandboxWidenUnavailable, source: 'in-place' });
            } else if (decision) {
              const hits = decision.sandboxWidenPaths;
              const shas = decision.landedShas;
              sandboxWidenPaths = hits;
              inPlaceWidenShas = shas;
              console.error(`[scheduler] ${job.slug}: in-place fix plan landed sandbox environment change ${hits.join(', ')} at ${shas.join(', ')} — parking`);
              appendAuditEvent('fix_plan_sandbox_widen_landed_in_place', { slug: job.slug, cwd: guardCwd, shas, paths: hits, siblingOverlap: overlapNow });
            }
          } catch (e) {
            sandboxWidenUnavailable = String(/** @type {any} */ (e)?.message || e);
            console.error(`[scheduler] ${job.slug}: in-place sandbox-widen check failed — parking`, e);
            appendAuditEvent('sandbox_widen_check_unavailable', { slug: job.slug, cwd: guardCwd, error: sandboxWidenUnavailable, source: 'in-place' });
          }
        }
      }
    }

    // Newly-dirty leftover computation — hoisted OUT of the exit===0 branch
    // (below) so it runs for every terminal outcome: exit 0, any non-zero
    // exit including 137/143, and the rate-limited/halt path alike. This is
    // the exact same shape the exit=0 commit-guard and the transient-failure
    // classifier each used to compute independently (guardCwd's own
    // baseline-delta UNION worktreeLeftoverDirty, which is already
    // inherently-new since it came from a fresh worktree checkout with no
    // baseline to diff against) — computed once here and reused by both
    // below, plus by the terminal-finalize mutate for leftoverPaths/
    // leftoverCount. null only when git-status itself is unavailable
    // (non-git cwd / git errored) — NEVER treated as "left nothing", exactly
    // like every other best-effort git-state check in this function.
    const afterGuardCwd = await gitTreeGuard.uncommittedChanges(guardCwd);
    // stripAppOwnedChurn: the app writes session-manager-operations/ (queue.json,
    // history.jsonl, active-index.json, transcripts) DURING this job's own guard
    // window, so those land in the delta and get blamed on the job. A job can
    // never be responsible for them — see jobDirtFilter.cjs. Applied here, at
    // the single place the delta is computed, so the commit guard, the
    // transient-retry dirty check and leftoverPaths all agree.
    const newlyDirtyAll = afterGuardCwd === null
      ? null
      : stripAppOwnedChurn([...new Set([
          ...afterGuardCwd.filter((p) => !new Set(guardBaseline || []).has(p)),
          ...worktreeLeftoverDirty,
        ])]);

    // The dirt the commit guard judges: a worktree run is judged on its own
    // worktree's real dirt only (main-checkout changes belong to the owner or
    // a sibling); an in-place run on the baseline delta.
    const jobDirt = worktree.ok ? stripAppOwnedChurn(worktreeLeftoverDirty) : newlyDirtyAll;

    // Persona refusal (persona_missing / persona_invalid): executeJob never
    // spawned. Park needs_review with '<code>: <detail>' — running ->
    // needs_review is a legal edge — instead of the old silent
    // 'no persona + sonnet' fallback.
    if (res.personaRefusal) {
      await parkPersonaRefusal(job, res.personaRefusal);
      return;
    }
    if (res.launchFailure) {
      await handleLaunchFailure({ job, res, runId, runDir, launchKey, launchEnv, claudeVersion: claudeVersionNow });
      return;
    }
    if (launchFailure.resultShowsRealTurn(res.resultStats)) {
      // The launch worked (whatever happens to the run next) — close the
      // breaker for this persona. If the probe only got through thanks to a
      // mitigation env, keep applying that env to every later launch of the
      // persona until the CLI version changes; otherwise the very next job
      // would fail the same way and re-arm the block (a flap per job).
      await mutate((s) => {
        const block = s.launchBlocks?.[launchKey];
        if (!block) return;
        delete s.launchBlocks[launchKey];
        if (launchEnv && Object.keys(launchEnv).length) {
          s.launchMitigations = s.launchMitigations || {};
          s.launchMitigations[launchKey] = {
            kind: block.kind,
            env: { ...launchEnv },
            since: new Date().toISOString(),
            claudeVersion: claudeVersionNow ?? block.claudeVersion ?? null,
            hint: launchFailure.launchFailureHint(block.kind, { claudeVersion: claudeVersionNow ?? block.claudeVersion }),
          };
          console.log(`[scheduler] launch gate: ${launchKey} recovered via mitigation ${JSON.stringify(launchEnv)} — kept in force until the CLI version changes`);
        } else {
          console.log(`[scheduler] launch gate: ${launchKey} recovered — block cleared after ${block.attempts} failed probe(s)`);
        }
      });
    }

    if (res.rateLimited) {
      // The executor itself observed a 429 — open the shared circuit even if
      // the billing poller has been reporting 'ok' all along (AC3: a
      // different window can 429 the executor than the one binding the
      // poller's own reads).
      billing.usageCircuit.recordFailure('executor_429');
      const logPath = path.join(runDir, `${job.slug}.log`);
      const billingReading = await billingReadingForPause();
      const billingResetIso = billingReading.resetsAt;
      const pauseState = await readQueue().catch(() => null);
      const pauseThreshold = bindingWindowPauseThreshold(pauseState?.config?.utilizationThreshold, billingReading, Date.now(), pauseState?.config?.utilizationProRate === true);
      const resetIso = resolveRateLimitPauseReset(logPath, billingResetIso, Date.now(), { billingUtilization: cachedUtilization, threshold: pauseThreshold });
      if (resetIso == null) logBillingResetRejected(billingResetIso, cachedUtilization, pauseThreshold);
      const observedAt = dispatchStartedAtMs;
      const prevCount = consecutiveRapidRateLimitsBySlug.get(job.slug) || 0;
      const nextCount = nextRapidRateLimitCount(prevCount, { rateLimited: true, durationMs: res.durationMs });
      consecutiveRapidRateLimitsBySlug.set(job.slug, nextCount);
      const forceHardPause = nextCount >= CONSECUTIVE_RAPID_RATE_LIMIT_THRESHOLD;
      if (forceHardPause) {
        console.log(`[scheduler] ${job.slug}: ${nextCount} consecutive rate-limited dispatches under ${RAPID_RATE_LIMIT_WINDOW_MS / 1000}s each — engaging hard pause`);
      }
      await setPaused('rate_limit', resetIso, { observedAt, force: forceHardPause });
    } else {
      consecutiveRapidRateLimitsBySlug.delete(job.slug);
    }

    // Stale queue entry: the PRD was archived (already shipped) or is gone
    // from disk entirely (deleted before dispatch). Both are retire-not-fail
    // results from prdArchivedSkipResult with exitCode 0 and no transcript —
    // no verify pass, no commit guard, no RCA feedback item — but only
    // 'prd-archived' actually means the work shipped (archivedTwinExists
    // found the file under a prds-archived/ dir). 'prd-missing' means no
    // executor ever ran at all, so it must NOT land on the same 'completed'
    // status a genuine successful run produces — that conflation is what let
    // 20 never-executed sigma PRDs read as shipped (2026-08-30 incident).
    if (res.skipped) {
      const targetStatus = res.skipped === 'prd-missing' ? 'skipped' : 'completed';
      /** @type {string[]} */
      let blockedDependents = [];
      await mutate((s) => {
        const idx = s.jobs.findIndex((x) => x.slug === job.slug);
        if (idx >= 0) {
          transitionJob(s.jobs[idx], targetStatus, { reason: res.note ?? 'PRD archived or missing — treated as already-shipped', source: 'spawnJob:skip-archived' });
          s.jobs[idx].finishedAt = new Date().toISOString();
          s.jobs[idx].exitCode = 0;
          s.jobs[idx].error = null;
          delete s.jobs[idx].runtime;
          if (res.skipped === 'prd-missing') {
            // Dependents wait on this slug forever once it is skipped; record
            // them so the Epic can be told what is blocked.
            blockedDependents = s.jobs
              .filter((x) => x.slug !== job.slug
                && x.cwd === job.cwd
                && Array.isArray(x.dependsOn) && x.dependsOn.includes(job.slug)
                && (x.status == null || x.status === 'pending' || x.status === 'needs_review'))
              .map((x) => x.slug);
            s.jobs[idx].blockedDependents = blockedDependents;
          }
        }
      });
      await broadcast({ flush: true });
      if (res.skipped === 'prd-missing' && blockedDependents.length > 0) {
        notifyOriginatingTab({ ...job, status: 'skipped', blockedDependents }).catch((e) => {
          console.error('[scheduler] notifyOriginatingTab error', job.slug, e);
        });
      }
      return;
    }

    // Post-run verification: for exit=0 runs, scan the transcript and check
    // dependency prerequisites before stamping 'completed'. This catches the
    // false-positive class where an agent exits cleanly while leaving failures
    // in its tool output (see incidents: PRD 39, 44, 56 on 2026-05-23→24).
    // Called outside mutate() so the queue lock is not held during I/O.
    let verifyResult = null;
    // Persisted onto the job row (see the mutate() block below) whenever
    // this run's own HEAD advances, so a LATER re-fire of the same slug can
    // pass it back into verifyRun as priorLandedCommit (see the
    // pass_no_commit_prior_run_verified exemption in runVerify.cjs).
    let jobLandedCommitThisRun = null;
    let sharedTreeGuard = null;
    if (res.exitCode === 0 && !res.rateLimited) {
      // Detect whether the job self-committed by comparing HEAD before/after.
      // Used by the sentinel override: SCHEDULER_VERDICT: PASS + a landed
      // commit together override incidental transcript noise verdicts.
      const headAtExit = await gitTreeGuard.gitHead(guardCwd);
      // Worktree runs: attribution comes only from this run's own integration
      // (a concurrent job's commit moving shared HEAD must not count).
      const committedInWindow = worktree.ok
        ? false
        : await gitTreeGuard.computeCommittedDuringRun(
          guardCwd,
          guardHeadBefore,
          headAtExit,
          dispatchStartedAt,
          new Date().toISOString(),
        );
      let rangeCommits = [];
      let transcriptCommitShas = [];
      let siblingOverlap = false;
      if (!worktree.ok) {
        rangeCommits = await gitTreeGuard.gitRangeCommits(guardCwd, guardHeadBefore, headAtExit);
        // One parseLog call: harness-reported shas plus shas git printed for the run's own
        // `git commit` Bash call. Both are claims; resolveRunCommitAttribution only credits one inside rangeCommits.
        const parsedRunLog = parseLog(path.join(runDir, `${job.slug}.log`));
        transcriptCommitShas = [...new Set([
          ...(parsedRunLog.transcriptCommitShas || []),
          ...(parsedRunLog.transcriptCommitOutputShas || []),
        ])];
        const overlapState = await readQueue().catch(() => ({ jobs: [] }));
        siblingOverlap = inPlaceSiblingOverlap(overlapState.jobs, { slug: job.slug, cwd: guardCwd, defaultCwd, startIso: dispatchStartedAt, endMs: Date.now() });
      }
      const attribution = gitTreeGuard.resolveRunCommitAttribution({
        ranInWorktree: Boolean(worktree.ok),
        integratedSha,
        headBefore: guardHeadBefore,
        headAtExit,
        committedInWindow,
        rangeCommits,
        transcriptCommitShas,
        siblingOverlap,
      });
      const committedDuringRun = attribution.committedDuringRun;
      if (attribution.landedCommit) {
        jobLandedCommitThisRun = attribution.landedCommit;
      }

      const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
      const stateForDeps = await readQueue();
      // priorLandedCommit: the commit a PREVIOUS run of this same slug landed,
      // if any — prefer the live jobs[] row (survives a resetJob, see
      // resetJobFields), fall back to history.jsonl for a slug that already
      // left jobs[]. Never the commit THIS run just made (committedDuringRun
      // already covers that case).
      const liveRow = stateForDeps.jobs.find((j) => j.slug === job.slug);
      let priorLandedCommit = liveRow?.landedCommit ?? null;
      if (!priorLandedCommit) {
        const hist = await queueHistory.historyTerminalBySlug().catch(() => null);
        priorLandedCommit = hist?.get(job.slug)?.landedCommit ?? null;
      }
      verifyResult = await verifyRun({
        runDir,
        prdPath,
        queueEntry: { ...job, startedAt: dispatchStartedAt, finishedAt: null },
        allJobs: stateForDeps.jobs,
        committedDuringRun,
        priorLandedCommit,
        jobLandedCommitThisRun,
        exitCode: res.exitCode,
        artifactEvidence,
      }).catch((e) => ({
        verdict: 'verify_unavailable',
        reason: `verifier threw: ${e?.message ?? String(e)}`,
        downgradeTo: 'needs_review',
      }));
      if (verifyResult.verdict !== 'clean') {
        console.log(
          `[scheduler] verifier: ${job.slug} verdict=${verifyResult.verdict}` +
          ` → ${verifyResult.downgradeTo ?? 'completed'}: ${verifyResult.reason}`,
        );
      }
    }

    // Commit guard: a clean exit that landed no commit means the finish
    // protocol's COMMIT step did not run. Surface it as needs_review instead
    // of letting it masquerade as 'completed' (the PRD 03/04 left-uncommitted
    // incident, and PRD 972's zero-edit variant of the same failure). Runs
    // for BOTH shapes — newly-dirty files left behind, AND an already-clean
    // tree with no commit at all — since a clean exit that commits nothing
    // and dirties nothing is the strongest possible silent-no-op signal, not
    // proof the guard has nothing to check. commitGuardVerdict's own doc
    // comment (above) covers all four false-positive defenses that apply to
    // both shapes: baseline DELTA (below), sibling skip, self-commit skip,
    // legitimate-no-op skip, and (zero-edit only) the fix-plan exemption.
    // Non-git cwds resolve to null and are skipped (the guard is best-effort).
    //
    // Runs even when a transcript-pattern verdict already fired: the commit-guard
    // is a MATERIALLY-CHECKABLE signal (real git state) and outranks pattern hits.
    // Skipped only when the job is about to re-fire (HALT / deps_unmet → pending),
    // where working-tree state is irrelevant. When both fire, the uncommitted
    // verdict owns the needs_review reason and the pattern hit is demoted to an
    // annotation, so a real "finish protocol incomplete" is distinguishable from
    // transcript noise in the queue (feedback 2026-06-10 addendum).
    // The skip decision is one pure function (gitTreeGuard.commitGuardSkipped):
    // re-fire, run_commit_not_landed, and completed-equivalent verdicts skip,
    // except a worktree pass_no_commit_* run that left newly dirty files.
    const guardArtifactVerified = verifyResult?.verdict === 'pass_no_commit_artifact_verified';
    if (res.exitCode === 0 && !res.rateLimited && !gitTreeGuard.commitGuardSkipped({
      verifyResult,
      ranInWorktree: Boolean(worktree.ok),
      newlyDirty: jobDirt,
      landedCommit: jobLandedCommitThisRun,
    })) {
      // afterGuardCwd === null means non-git cwd (or git errored) —
      // best-effort skip, same as always; only a git-status result (even an
      // empty one) counts as evidence for the zero-edit path. newlyDirtyAll
      // was computed once, above, right after the try/finally.
      if (afterGuardCwd !== null) {
        const newlyDirty = jobDirt || [];
        const guardState = await readQueue().catch(() => ({ jobs: [] }));
        const siblingRunning = (guardState.jobs || []).some(
          (j) => j.slug !== job.slug && j.status === 'running' && (j.cwd || defaultCwd) === guardCwd,
        );
        const guardHeadAfter = await gitTreeGuard.gitHead(guardCwd);
        const jobSelfCommitted = worktree.ok
          ? Boolean(jobLandedCommitThisRun)
          : guardHeadBefore && guardHeadAfter && guardHeadAfter !== guardHeadBefore;
        const guardVerdict = commitGuardVerdict({
          newlyDirty,
          siblingRunning,
          ranInWorktree: worktree.ok,
          jobSelfCommitted,
          legitimateNoOp: false,
          isFixPlanJob: resolveIsFixPlan(job.slug, job.isFixPlan),
          artifactVerified: guardArtifactVerified,
          verifyResult,
          salvagePatch,
        });
        if (guardVerdict) {
          // Already-satisfied-on-main exemption (PRD 1136): resolveCommitGuardOutcome
          // only ever touches the clean-tree/no-commit shape ('silent_no_op') —
          // a job that left dirty files behind is a genuine finish-protocol
          // violation regardless of what already landed on main, so it is
          // never routed through this check (see that function's own doc).
          const satisfyingCommits = guardVerdict.verdict === 'silent_no_op'
            ? await findSatisfyingCommitOnMain(job)
            : [];
          const finalVerdict = resolveCommitGuardOutcome(guardVerdict, satisfyingCommits, { slug: job.slug, jobs: satisfyingCommits.length ? (await readQueue()).jobs : [] });
          verifyResult = finalVerdict;
          if (finalVerdict.verdict === 'already_satisfied_on_main') {
            console.log(`[scheduler] already-satisfied-on-main: ${job.slug} → completed (${finalVerdict.satisfyingSha})`);
          } else {
            const what = newlyDirty.length > 0 ? `left ${newlyDirty.length} files uncommitted` : 'made no commit on an already-clean tree';
            console.log(`[scheduler] commit-guard: ${job.slug} ${what} → needs_review`);
          }
        }
      }
    }

    // Worktree branch integration failure is a materially-checkable git-state
    // signal exactly like the commit-guard above, and takes the same priority:
    // a job whose commit could not be merged back into the main tree is NOT a
    // success, whatever its exit code or verifier verdict said — the commit
    // guard AC explicitly requires this failure be surfaced as an explicit job
    // outcome, never silently dropped alongside the branch it's stranded on.
    if (worktreeIntegrationFailure) {
      verifyResult = worktreeIntegrationVerdict({ failure: worktreeIntegrationFailure, detail: worktreeIntegrationDetail, slug: job.slug });
    }

    // A commit that was pinned instead of landed (detached HEAD, diverged
    // branch, cancelled) is never a success, even over already_satisfied_on_main.
    if (res.exitCode === 0 && !res.rateLimited && !worktreeIntegrationFailure) {
      const stranded = gitTreeGuard.strandedCommitVerdict({ worktreeHead, landedCommit: jobLandedCommitThisRun });
      if (stranded) {
        verifyResult = stranded;
        console.log(`[scheduler] ${job.slug}: ${stranded.reason} → needs_review`);
      }
    }

    // Shared-tree stash guard (incident 2026-09-01): only meaningful for an
    // IN-PLACE run — worktree.ok isolates the job's git state into its own
    // checkout, so nothing there can leak into guardCwd. Best-effort and run
    // regardless of exit code: a job can discard shared state on its way to
    // a non-zero exit just as easily as on a clean one.
    if (!worktree.ok) {
      sharedTreeGuard = await gitTreeGuard.checkSharedTreeGuard({
        cwd: guardCwd,
        stashBaseline,
        dirtyBaseline: guardBaselineEntries,
        headBefore: guardHeadBefore,
        slug: job.slug,
        landedCommit: jobLandedCommitThisRun,
      });
      // A restored stash alone isn't silence — it's logged loudly above and
      // surfaced on the job row below — but a path that's still missing
      // (restore failed, or two-plus stashes we refused to guess between, or
      // a revert with no stash to restore at all) must not finish green.
      if (sharedTreeGuard && (sharedTreeGuard.restoreFailed || sharedTreeGuard.ambiguousStashes || sharedTreeGuard.reverted)) {
        verifyResult = {
          verdict: 'shared_tree_reverted',
          reason: sharedTreeGuard.reverted
            ? `job discarded pre-existing state in the shared tree: ${sharedTreeGuard.reverted.length} path(s) reverted with no commit to explain it (${sharedTreeGuard.reverted.slice(0, 3).join(', ')})`
            : sharedTreeGuard.restoreFailed
              ? `job stashed the shared tree and the stash could not be auto-restored: ${sharedTreeGuard.restoreFailed}`
              : `job created ${sharedTreeGuard.ambiguousStashes.length} stashes in the shared tree — ambiguous, not auto-restored (${sharedTreeGuard.ambiguousStashes.join(', ')})`,
          downgradeTo: 'needs_review',
        };
      }
    }

    // SIGTERM commit check: reuse the same commit-window scan the exit=0
    // guard uses above (one commit-detection path, not two) to see whether a
    // 143 (SIGTERM) run still landed a deliverable before it died. Scoped
    // narrowly to exit 143 — never applied to other non-zero exit codes or to
    // rateLimited (already handled separately, above).
    let sigtermCommitFound = false;
    // Verified SHA twin of sigtermCommitFound's boolean — only the budget-kill
    // path (below) threads this onto the row's landedCommit; classifySigtermWithCommit's
    // own needs_review branch is unchanged and keeps using the boolean alone.
    let sigtermLandedCommitEvidence = null;
    if (res.exitCode === 143 && !res.rateLimited) {
      const guardHeadAtSigterm = await gitTreeGuard.gitHead(guardCwd);
      sigtermCommitFound = await gitTreeGuard.computeCommittedDuringRun(
        guardCwd,
        guardHeadBefore,
        guardHeadAtSigterm,
        dispatchStartedAt,
        new Date().toISOString(),
      );
      if (guardHeadBefore && guardHeadAtSigterm && guardHeadAtSigterm !== guardHeadBefore) {
        const verified = await resolveLandedCommitEvidence(guardCwd, guardHeadAtSigterm, dispatchStartedAt);
        if (verified) sigtermLandedCommitEvidence = guardHeadAtSigterm;
      }
    }

    // BLOCKED_BY_FOREIGN_WIP claim scan: the executor exits non-zero for this
    // outcome (same as FAIL — see FINISH_PROTOCOL), so it is never seen by the
    // exit=0-only verifyRun call above; scanned here, against THIS run's own
    // log, before the generic non-zero-exit -> 'failed' classification below.
    // Read outside mutate() (I/O); actual manifest validation happens inside
    // mutate(), against the LIVE row's preRunDirtyPaths/carriedPaths, so a
    // stale local `job` snapshot can never be the source of truth for it.
    let foreignWipClaimedPaths = null;
    if (res.exitCode !== 0 && !res.rateLimited && !job.mission) {
      try {
        const { resultEvent, events } = parseLog(path.join(runDir, `${job.slug}.log`));
        if (scanSentinel(resultEvent, events) === 'blocked_by_foreign_wip') {
          foreignWipClaimedPaths = scanForeignWipPathsClaim(resultEvent, events);
        }
      } catch (e) {
        console.warn(`[scheduler] ${job.slug}: foreign-WIP verdict scan failed, falling through to ordinary failed classification`, e?.message);
      }
    }

    // Evidence gate for a PLAIN non-zero exit — not SIGTERM-with-commit
    // (classifySigtermWithCommit above already routes exit 143 to
    // needs_review when a commit landed) and not rate-limited (handled
    // separately). A process that dies non-zero for any OTHER reason
    // (crash during post-commit cleanup, an overrun watchdog's SIGKILL) is
    // observed directly by THIS exit handler — it never reaches
    // reapDeadRunningJobs' own git-verified landedCommit evidence gate, so
    // without this check the exact bug that gate exists to prevent (job
    // 1192: a landedCommit non-empty is not proof by itself, but discarding
    // proof of real landed work with no evidence check at all is worse)
    // recurs here, one call site over. Computed outside mutate() (I/O) like
    // every other pre-finalize git check above.
    let plainExitLandedCommitEvidence = null;
    // A mission that failed landed nothing: a moved HEAD is another job's.
    if (res.exitCode !== 0 && res.exitCode !== 143 && !res.rateLimited && !job.mission) {
      const headAtPlainExit = await gitTreeGuard.gitHead(guardCwd);
      if (guardHeadBefore && headAtPlainExit && headAtPlainExit !== guardHeadBefore) {
        const verified = await resolveLandedCommitEvidence(guardCwd, headAtPlainExit, dispatchStartedAt);
        if (verified) plainExitLandedCommitEvidence = headAtPlainExit;
      }
    }

    // Budget-kill context (PRD 2888): did the kill land inside the
    // finish-protocol review Skill call, and what had already landed/run?
    // IO here (bounded log tail + bounded git log); the parse is pure in
    // budget.describeBudgetKillContext. Any failure → null → today's reason.
    let budgetKillContext = null;
    if (res.killedByWatchdog === 'budget') {
      try {
        const tail = readTail(path.join(runDir, `${job.slug}.log`), BUDGET_KILL_LOG_TAIL_BYTES);
        budgetKillContext = tail ? budget.describeBudgetKillContext(tail) : null;
      } catch {
        budgetKillContext = null;
      }
      const landedForContext = sigtermLandedCommitEvidence || plainExitLandedCommitEvidence;
      if (budgetKillContext && budgetKillContext.inFinishReview && landedForContext && guardHeadBefore) {
        try {
          const out = await execGitAt(guardCwd, ['log', '-n', '5', '--format=%H %s', `${guardHeadBefore}..${landedForContext}`], { timeout: 10_000 });
          budgetKillContext.commits = String(out).split('\n').filter(Boolean).map((l) => {
            const sp = l.indexOf(' ');
            return sp < 0 ? { sha: l, subject: '' } : { sha: l.slice(0, sp), subject: l.slice(sp + 1) };
          });
        } catch {
          budgetKillContext.commits = null; // classifyBudgetKill falls back to the landed sha alone
        }
      }
    }

    // Preflight park reroute: a run with a `preflight` that ended in an
    // executor SCHEDULER_VERDICT: FAIL re-checks its precondition once. Red →
    // the precondition is the cause; the row goes back to pending with a
    // preflightHold (below, inside mutate) and spends nothing on the model
    // ladder. Green or check error → the ordinary park runs unchanged.
    // I/O here, outside mutate(), like every other pre-finalize check.
    let preflightRerouteResult = null;
    const preflightRerouteCmd = typeof job.preflight === 'string' ? job.preflight.trim() : '';
    if (preflightRerouteCmd && res.exitCode === 0 && !res.rateLimited && verifyResult?.verdict === 'sentinel_fail') {
      try {
        const r = await preflightCheck.runPreflight({ command: preflightRerouteCmd, cwd: job.cwd || defaultCwd });
        if (r && r.ok === false) preflightRerouteResult = r;
      } catch (e) {
        reportSchedulerError('preflight park re-check failed', job.slug, e);
      }
    }
    let preflightRerouteHold = null;
    let preflightRerouteRows = [];

    let actuallyFailed = false;
    let failedJobSnapshot = null;
    let needsInvestigationNow = false;
    let investigationJobSnapshot = null;
    let investigationDeadChildSnapshot = null;
    let needsReviewRcaSnapshot = null;
    let outcomeRecordSnapshot = null; // every completed/failed/needs_review finalize (prdOutcomeRecord.cjs)
    let resumeRecoveryJob = null;
    let resumeRecoveryTarget = null;
    let quarantineJob = null;
    let quarantinePaths = null;
    let mechanicalRecoveryJob = null;
    let mechanicalRecoveryTarget = null;
    let terminalNotifySnapshot = null;
    const newlyCompletedPrds = [];
    // Base HEAD for the mechanical-recovery futility check — read here, never inside mutate() (no I/O).
    const finalizeHeadSha = worktreeIntegrationDetail && reviewLadder.isHeadSensitiveFailureKind(worktreeIntegrationDetail.failureKind)
      ? await gitTreeGuard.gitHead(guardCwd) : null;
    await mutate((s) => {
      const i2 = s.jobs.findIndex((x) => x.slug === job.slug);
      // A job already moved off 'running' by someone else (namely
      // remote.cancelJob, PRD 1024 — it SIGTERMs the process then finalizes
      // the row to 'failed' before this exit handler necessarily runs) is
      // not this run's to finalize: doing so anyway could re-legalize the
      // row via a legal failed->completed/needs_review edge (see
      // scheduleJobTransitions.cjs's LEGAL_TRANSITIONS) and silently
      // undo the cancellation. Skip — the row already reflects its real
      // terminal state.
      const finalizeDrop = gitTreeGuard.evaluateFinalizeDrop({
        rowExists: i2 >= 0,
        rowStatus: i2 >= 0 ? s.jobs[i2].status : null,
        rowRunId: i2 >= 0 ? (s.jobs[i2].runId ?? null) : null,
        rowLandedCommit: i2 >= 0 ? (s.jobs[i2].landedCommit ?? null) : null,
        runId,
        landedCommit: jobLandedCommitThisRun ?? null,
      });
      if (finalizeDrop.drop) {
        // Never silent (2026-09-06 incident: a bare early-return here dropped
        // three legitimate no-op verifications of an already-shipped PRD with
        // no trace at all, leaving the row stuck 'pending' so the dispatcher
        // re-fired it three more times). 'row-not-running' covers a job
        // already moved off 'running' by someone else (namely
        // remote.cancelJob, PRD 1024) — re-finalizing anyway could
        // re-legalize the row via a legal failed->completed/needs_review edge
        // and silently undo the cancellation, so the STATUS change is still
        // skipped; only a genuinely-landed commit is stamped as a fact.
        const logFn = finalizeDrop.reason === 'row-missing' ? console.error : console.warn;
        logFn(
          `[scheduler] finalize dropped: slug=${job.slug} runId=${runId} reason=${finalizeDrop.reason} `
          + `actualStatus=${i2 >= 0 ? s.jobs[i2].status : '(row-missing)'} `
          + `rowRunId=${i2 >= 0 ? (s.jobs[i2].runId ?? '(none)') : '(none)'}`,
        );
        appendAuditEvent('job_finalize_dropped', {
          slug: job.slug,
          runId,
          reason: finalizeDrop.reason,
          actualStatus: i2 >= 0 ? s.jobs[i2].status : null,
          rowRunId: i2 >= 0 ? (s.jobs[i2].runId ?? null) : null,
          landedCommit: jobLandedCommitThisRun ?? null,
          exitCode: res.exitCode,
        });
        if (finalizeDrop.stampLandedCommit) {
          s.jobs[i2].landedCommit = finalizeDrop.stampLandedCommit;
        }
        return;
      }
      if (i2 >= 0) {
        // A landed mission is finished even if the queue halted meanwhile: re-queuing would start it over.
        const treatAsPending = res.rateLimited || missionHalted || (s.paused && s.paused.reason === 'rate_limit' && !missionLand);
        if (treatAsPending) {
          resetJobFields(s.jobs[i2], res.rateLimited ? 'paused: rate limit' : 'paused: queue halted', { source: 'spawnJob:halt-reset' });
        } else {
          // Determine effective status, applying the verifier verdict for exit=0 runs.
          let effectiveStatus;
          let sigtermOverrideReason = null;
          let capParkVerdict = null; // set only when the re-fire cap parks the job
          // Wall-clock budget kill — checked FIRST and unconditionally wins:
          // never 'failed', never silently 'completed', and (via
          // sigtermLandedCommitEvidence/plainExitLandedCommitEvidence, whichever
          // this exit code populated) still adjudicated on git evidence rather
          // than discarded. See classifyBudgetKill's own header.
          const budgetKill = budget.classifyBudgetKill(res, sigtermLandedCommitEvidence || plainExitLandedCommitEvidence, budgetKillContext);
          delete s.jobs[i2].budgetKillPhase;
          const sigtermOverride = (!budgetKill && res.exitCode !== 0)
            ? gitTreeGuard.classifySigtermWithCommit(res.exitCode, sigtermCommitFound)
            : null;
          // Validated against the LIVE row's own foreign-WIP manifest — never
          // the stale outer `job` snapshot — so an unlisted path cannot
          // launder a real regression into a block (PRD: give the executor a
          // first-class verdict for "the gate failed on a sibling's in-flight
          // file", but VALIDATE the claim rather than trust it).
          const foreignWipValidation = (!budgetKill && !sigtermOverride && foreignWipClaimedPaths !== null)
            ? validateForeignWipBlockClaim(foreignWipClaimedPaths, s.jobs[i2])
            : null;
          // Consecutive-block streak: cleared by default on every outcome and
          // only re-established below inside the validated-block branch —
          // so a completed run, an ordinary failure, or any other outcome
          // between two blocks always resets "in a row" back to zero.
          const priorForeignWipBlockCount = s.jobs[i2].foreignWipBlockCount ?? 0;
          delete s.jobs[i2].foreignWipBlockCount;
          if (budgetKill) {
            effectiveStatus = budgetKill.status;
            sigtermOverrideReason = budgetKill.reason;
            s.jobs[i2].verifierVerdict = 'budget_exceeded';
            if (budgetKillContext && budgetKillContext.inFinishReview) s.jobs[i2].budgetKillPhase = 'finish-review';
            if (budgetKill.landedCommit) jobLandedCommitThisRun = budgetKill.landedCommit;
          } else if (sigtermOverride) {
            effectiveStatus = sigtermOverride.status;
            sigtermOverrideReason = sigtermOverride.reason;
          } else if (foreignWipValidation && foreignWipValidation.ok) {
            const blockCount = priorForeignWipBlockCount + 1;
            s.jobs[i2].foreignWipBlockCount = blockCount;
            s.jobs[i2].blockedByForeignWip = true;
            s.jobs[i2].foreignWipBlockedPaths = foreignWipValidation.validPaths;
            if (blockCount >= FOREIGN_WIP_BLOCK_STREAK_LIMIT) {
              // Blocked FOREIGN_WIP_BLOCK_STREAK_LIMIT times in a row on the
              // same tree: auto-requeuing again would spin forever against
              // paths that never go clean. Park for a human instead — never
              // routed through the auto-fix chain (selectAutoFixTargets
              // excludes any job.blockedByForeignWip row), since there is no
              // fix-plan to author against another job's WIP.
              effectiveStatus = 'needs_review';
              s.jobs[i2].verifierVerdict = 'blocked_by_foreign_wip_streak';
              sigtermOverrideReason = `blocked by foreign WIP ${blockCount} times in a row on persistently-dirty path(s): ${foreignWipValidation.validPaths.join(', ')} — auto-requeue exhausted, parked for human review`;
            } else {
              // Terminal-but-retryable, same shape as the existing 'skipped'
              // status (never counts as failed, never enters the auto-fix
              // chain, reconcile()'s requeueForeignWipBlockedJobs promotes it
              // straight back to 'pending' once these exact paths go clean).
              effectiveStatus = 'skipped';
              sigtermOverrideReason = `blocked by foreign WIP (attempt ${blockCount}/${FOREIGN_WIP_BLOCK_STREAK_LIMIT}): ${foreignWipValidation.validPaths.join(', ')} — will auto-requeue once these path(s) are no longer dirty`;
            }
          } else if (foreignWipValidation && !foreignWipValidation.ok) {
            // Claimed BLOCKED_BY_FOREIGN_WIP but named a path outside this
            // job's own disclosed manifest (or named none at all) — downgrade
            // to an ordinary failure and log the offending paths loudly so the
            // rejection is never silent.
            console.warn(`[scheduler] ${job.slug}: SCHEDULER_VERDICT: BLOCKED_BY_FOREIGN_WIP downgraded to FAIL — claimed path(s) not in this job's foreign-WIP manifest: ${foreignWipValidation.invalidPaths.join(', ') || '(no FOREIGN_WIP_PATHS line)'}`);
            effectiveStatus = 'failed';
            sigtermOverrideReason = `SCHEDULER_VERDICT: BLOCKED_BY_FOREIGN_WIP rejected — unlisted path(s) not in the disclosed foreign-WIP manifest: ${foreignWipValidation.invalidPaths.join(', ') || '(no FOREIGN_WIP_PATHS line)'}`;
          } else if (res.exitCode !== 0) {
            if (plainExitLandedCommitEvidence) {
              // Same conservative posture as the SIGTERM+commit case above:
              // a landed commit doesn't prove every AC line passed, so this
              // still routes to needs_review for a human/reverify pass,
              // never silently to completed.
              effectiveStatus = 'needs_review';
              sigtermOverrideReason = `exited ${res.exitCode} after landing a git-verified commit — verify AC before treating as done`;
              jobLandedCommitThisRun = plainExitLandedCommitEvidence;
            } else {
              effectiveStatus = 'failed';
            }
          } else if (
            !verifyResult
            || COMPLETED_EQUIVALENT_VERDICTS.has(verifyResult.verdict)
            // Already-satisfied-on-main (PRD 1136): a second, independently-
            // evidenced route to 'completed' alongside COMPLETED_EQUIVALENT_
            // VERDICTS above — kept as its own explicit check rather than
            // folded into that shared Set so it can never leak into
            // reverifyNeedsReview's or runVerify.cjs's unrelated healing
            // decisions, which consult that Set for a different purpose.
            || verifyResult.verdict === 'already_satisfied_on_main'
            // A mission that stopped below a pass mark: its loop kept and landed the
            // best round, so that maker's own FAIL line does not park it. The plan's
            // validator judges it, with the scores in missionProgress.
            || (missionLand && s.jobs[i2].missionProgress?.status === 'stopped' && verifyResult.verdict === 'sentinel_fail')
          ) {
            effectiveStatus = 'completed';
          } else if (verifyResult.downgradeTo === 'pending') {
            // HALT or deps_unmet: re-fire, bounded by decideVerifyDowngrade.
            const downgrade = decideVerifyDowngrade(s.jobs[i2], verifyResult);
            if (downgrade.action === 'refire') {
              if (resetJobFields(s.jobs[i2], verifyResult.reason, { source: 'spawnJob:verify-downgrade' })) {
                s.jobs[i2].verifyRefireCount = downgrade.nextCount;
              }
              return; // job already mutated by resetJobFields; skip the rest
            }
            // Cap hit: park through the existing needs_review stamping path.
            effectiveStatus = 'needs_review';
            capParkVerdict = downgrade.verdict;
            sigtermOverrideReason = downgrade.reason;
          } else {
            // transcript_errors or verify_unavailable: escalate to needs_review.
            effectiveStatus = 'needs_review';
          }

          if (
            preflightRerouteResult
            && effectiveStatus === 'needs_review'
            && !sigtermOverrideReason
            && !capParkVerdict
            && verifyResult?.verdict === 'sentinel_fail'
          ) {
            const row = s.jobs[i2];
            const failText = String(verifyResult.reason || '').replace(/^executor reported\s+/, '') || 'SCHEDULER_VERDICT: FAIL';
            if (jobLandedCommitThisRun) row.landedCommit = jobLandedCommitThisRun;
            if (resetJobFields(row, `preflight red after SCHEDULER_VERDICT: FAIL — ${failText}`, { source: 'scheduler:preflight-hold' })) {
              preflightRerouteHold = armPreflightHoldOnRow(row, null, preflightRerouteResult, preflightRerouteCmd, Date.now(), failText);
              preflightRerouteRows = snapshotProjectRows(s.jobs, row);
              return; // row is pending + held; no park, no ladder
            }
          }

          // already_satisfied_on_main names the satisfying sha in its own
          // reason — surface that on the completed row's statusHistory
          // instead of the generic "run finished with exit 0" every other
          // completed run gets.
          const widenDecision = sandboxWidenFinalizeDecision({ sandboxWidenPaths, effectiveStatus, unavailable: sandboxWidenUnavailable });
          effectiveStatus = widenDecision.effectiveStatus;
          const finalizeReason = finalizeReasonFor({ effectiveStatus, verifyResult, sigtermOverrideReason, exitCode: res.exitCode });
          // error/verifierVerdict are stamped BEFORE transitionJob() below —
          // needsReviewLedger's buildNeedsReviewEntryLine reads job.
          // verifierVerdict/heldReason/error synchronously off `job` the
          // instant transitionJob() runs (it's called inside transitionJob,
          // not deferred), so setting these after that call fed the durable
          // needs_review ledger stale/leftover values from before this run,
          // defeating its whole `byReason` rollup for the two escalation
          // paths that land here.
          s.jobs[i2].error = capParkVerdict
            ? sigtermOverrideReason
            : (effectiveStatus === 'needs_review' || s.jobs[i2].blockedByForeignWip === true)
            ? (verifyResult?.reason ?? sigtermOverrideReason ?? null)
            // A failed job (non-zero exit) never consults verifyResult above,
            // but a worktree integration failure is still worth surfacing on
            // the row so the stranded branch isn't silently invisible —
            // concatenated (not `||`), so it's never dropped when res.error
            // is ALSO set (e.g. a real exit failure whose branch also failed
            // to integrate must show both, not just the first one).
            : [res.error, worktreeIntegrationFailure ? verifyResult.reason : null].filter(Boolean).join('; ') || null;
          // A scope OOM kill names the cap on every non-completed outcome
          // (failed rows already carry it via res.error above).
          if (res.memoryCapReason && effectiveStatus !== 'completed' && !String(s.jobs[i2].error || '').includes(res.memoryCapReason)) {
            s.jobs[i2].error = [res.memoryCapReason, s.jobs[i2].error].filter(Boolean).join('; ');
          }
          // Persist the commit THIS run landed (if HEAD advanced) so a later
          // re-fire of the same slug can prove its own no-op re-run is
          // truthful via the pass_no_commit_prior_run_verified exemption.
          // Survives resetJobFields — see that function's comment.
          if (jobLandedCommitThisRun) {
            s.jobs[i2].landedCommit = jobLandedCommitThisRun;
          }
          // Persist the verifier's verdict string so the renderer can show it.
          // 'blocked_by_foreign_wip_streak'/'budget_exceeded' are set above
          // from the sigterm/exit-code path, never from verifyResult (which
          // stays null on a non-zero exit) — never clobber either here.
          if (capParkVerdict) {
            s.jobs[i2].verifierVerdict = capParkVerdict;
          } else if (verifyResult?.verdict && verifyResult.verdict !== 'clean') {
            s.jobs[i2].verifierVerdict = verifyResult.verdict;
          } else if (!['blocked_by_foreign_wip_streak', 'budget_exceeded'].includes(s.jobs[i2].verifierVerdict)) {
            delete s.jobs[i2].verifierVerdict;
          }
          // Only a downgrade-to-pending (which returned above) keeps the count;
          // every other finalize outcome, including the cap park, clears it.
          delete s.jobs[i2].verifyRefireCount;
          if (verifyResult?.verdict === 'needs_human') {
            s.jobs[i2].humanQuestion = verifyResult.humanQuestion || '';
          } else {
            delete s.jobs[i2].humanQuestion;
          }
          stampIntegrationFailure(s.jobs[i2], worktreeIntegrationFailure ? worktreeIntegrationDetail : null);
          transitionJob(s.jobs[i2], effectiveStatus, { reason: finalizeReason, source: 'spawnJob:finalize' });
          s.jobs[i2].finishedAt = new Date().toISOString();
          s.jobs[i2].exitCode = res.exitCode;
          s.jobs[i2].leakedDescendants = res.leakedDescendants ?? [];
          if (salvagePatch) {
            s.jobs[i2].salvagePatch = salvagePatch;
          } else {
            delete s.jobs[i2].salvagePatch;
          }
          if (uncommittedSnapshot) {
            s.jobs[i2].uncommittedSnapshot = uncommittedSnapshot;
          } else {
            delete s.jobs[i2].uncommittedSnapshot;
          }
          // Persist this run's artifact evidence, bound to its runId, so the
          // stale needs_review rescan (reverifyNeedsReview) can verify a
          // worktree-only artifact after the worktree is gone. Cleared when
          // this run captured none so an older run's evidence never leaks.
          if (artifactEvidence) {
            s.jobs[i2].artifactEvidence = {
              runId,
              ok: artifactEvidence.ok,
              verified: artifactEvidence.verified,
              paths: artifactEvidence.paths,
              capturedAt: artifactEvidence.capturedAt,
            };
          } else {
            delete s.jobs[i2].artifactEvidence;
          }
          // Closed-set outcome taxonomy (issue #11 list A2) so a queue row
          // says WHY it ended without anyone opening the transcript.
          s.jobs[i2].terminalReason = launchFailure.deriveTerminalReason({
            effectiveStatus, exitCode: res.exitCode, verifyResult, sigtermOverride, worktreeIntegrationFailure,
            budgetKill: !!budgetKill, launchError: res.launchError,
          });
          delete s.jobs[i2].launchFailure;
          delete s.jobs[i2].heldReason;
          // Persist the commit-guard's exact dirty-path list (verdict
          // 'uncommitted_changes' only) so a later resume-recovery attempt
          // (selectResumeRecoveryTarget) can name these paths without
          // re-running `git status` against a tree that may have moved on.
          if (verifyResult?.verdict === 'uncommitted_changes' && Array.isArray(verifyResult.dirtyPaths)) {
            // Capped the same way preRunDirtyPaths/leftoverPaths are — an
            // uncapped list here would let a pathologically dirty tree bloat
            // queue.json/history.jsonl and the resume-recovery prompt built
            // from it (buildResumeRecoveryPreamble/selectResumeRecoveryTarget).
            s.jobs[i2].uncommittedPaths = capDirtyPaths(verifyResult.dirtyPaths);
          } else {
            delete s.jobs[i2].uncommittedPaths;
          }
          // Worktree merge self-healed (PRD 1125) — every blocking path was
          // proven byte-identical to the branch, so the duplicate was
          // discarded and the merge retried once, successfully. Surfaced so
          // the Queue UI shows a self-heal instead of an ordinary merge.
          if (mergeAutoResolved) {
            s.jobs[i2].mergeAutoResolved = mergeAutoResolved;
            s.jobs[i2].mergeAutoResolvedPaths = capDirtyPaths(mergeAutoResolvedPaths);
          } else {
            delete s.jobs[i2].mergeAutoResolved;
            delete s.jobs[i2].mergeAutoResolvedPaths;
          }
          // Non-blocking notes (e.g. a recovered missing-dependency probe, or a
          // pattern hit demoted because a materially-checkable verdict outranked
          // it) — surfaced even on completed jobs so the signal isn't lost.
          if (verifyResult?.annotations && verifyResult.annotations.length) {
            s.jobs[i2].verifierAnnotations = verifyResult.annotations.map(
              (a) => `${a.verdict}: ${a.reason}`,
            );
          } else {
            delete s.jobs[i2].verifierAnnotations;
          }
          // Shared-tree guard outcome (restored stash / unresolved revert /
          // ambiguous stashes) — visible on the row even when a restored
          // stash left the run otherwise green, so it's never silent.
          if (sharedTreeGuard) {
            s.jobs[i2].sharedTreeGuard = sharedTreeGuard;
          } else {
            delete s.jobs[i2].sharedTreeGuard;
          }
          delete s.jobs[i2].runtime;
          // Dispatch-phase breadcrumb was only ever meant to cover THIS
          // dispatch's pre-spawn/spawn region — a terminal row must not
          // carry a stale one into its next dispatch (unlike guardBaseline's
          // preRunDirtyPaths sibling, which deliberately survives to
          // history.jsonl — this has no such carry-forward use).
          delete s.jobs[i2].dispatchPhase;
          delete s.jobs[i2].dispatchPhaseAt;
          // A completed/failed/needs_review row is no longer running — its
          // overrun badge (if any) was this run's outcome and must not
          // linger onto whatever the next dispatch of this slug does.
          delete s.jobs[i2].overrun;
          // Pre-run baseline no longer needed once this run has finalized —
          // its whole purpose (letting THIS finalize compute a truthful
          // delta) is done; a fresh one is captured at the next dispatch.
          delete s.jobs[i2].guardBaseline;
          delete s.jobs[i2].guardHeadBefore;
          // Leftover-attribution fields (PRD: capture+surface uncommitted
          // work on every terminal path, not just exit=0) — set for EVERY
          // terminal outcome above (completed/failed/needs_review alike),
          // not just the exit=0 commit-guard branch, so a bare `failed` row
          // is visually distinguishable from one that quietly left work
          // behind. newlyDirtyAll is null when git-status was unavailable
          // (non-git cwd) — applyLeftoverFields treats null like "nothing to
          // attribute" via its Array.isArray guard, same as an empty array.
          applyLeftoverFields(s.jobs[i2], newlyDirtyAll);

          const envStamp = environmentLimitStamp(res.sandboxLimit, effectiveStatus);
          if (envStamp.environmentLimit) {
            s.jobs[i2].environmentLimit = envStamp.environmentLimit;
            s.jobs[i2].error = envStamp.error;
          } else {
            delete s.jobs[i2].environmentLimit;
          }
          if (widenDecision.skipRecovery) {
            const widenOrig = applySandboxWidenRefusal(s.jobs[i2], s.jobs, sandboxWidenPaths || [], Date.now(), { unavailable: sandboxWidenUnavailable });
            if (inPlaceWidenShas && inPlaceWidenShas.length) {
              const tail = ` — landed in place at ${inPlaceWidenShas.map((x) => String(x).slice(0, 7)).join(', ')} — revert or approve`;
              s.jobs[i2].error = `${s.jobs[i2].error || ''}${tail}`;
              if (widenOrig) {
                widenOrig.error = `${widenOrig.error || ''}${tail}`;
                widenOrig.reviewNotice = buildReviewNotice({ job: widenOrig, report: null, epicId: widenOrig.sourcePromptId ?? null, now: Date.now() });
              }
            }
          }
          if (effectiveStatus === 'completed' || effectiveStatus === 'failed' || effectiveStatus === 'needs_review') {
            outcomeRecordSnapshot = { ...s.jobs[i2] };
          }
          if (isNotifiableTerminalStatus(effectiveStatus)) {
            terminalNotifySnapshot = { ...s.jobs[i2] };
          }
          if (effectiveStatus === 'completed') {
            newlyCompletedPrds.push({ slug: s.jobs[i2].slug, cwd: s.jobs[i2].cwd });
          }
          if (effectiveStatus === 'failed') {
            actuallyFailed = true;
            failedJobSnapshot = { ...s.jobs[i2] };
          } else if (effectiveStatus === 'needs_review') {
            // Snapshot for the RCA feedback hook (fired outside mutate(), below).
            // Every needs_review transition gets an RCA — including uncommitted_changes,
            // the least self-healing verdict — but never a rate-limit pause (that
            // takes the treatAsPending branch above and never reaches here).
            needsReviewRcaSnapshot = { ...s.jobs[i2] };

            // Mechanical recovery (PRD 1130): evaluated FIRST, ahead of both
            // resume-first recovery and auto-fix — a job parked with a
            // mechanically-resolvable verdict (see
            // selectMechanicalRecoveryTarget) needs no model, no plan, and no
            // depth-cap check, so it must never fall through to either.
            // Snapshot only (no I/O inside mutate()); the actual git retry
            // happens outside mutate(), below.
            const mTarget = widenDecision.skipRecovery ? null : reviewLadder.selectMechanicalRecoveryTarget(s.jobs[i2], finalizeHeadSha);
            if (mTarget) {
              mechanicalRecoveryJob = { ...s.jobs[i2] };
              mechanicalRecoveryTarget = mTarget;
            } else {
            // Resume-first recovery (PRD 1111): evaluated BEFORE the auto-fix
            // eligibility check below — a job whose verdict is
            // 'uncommitted_changes' with a live sessionId gets one bounded
            // `--resume` dispatch instead of a cold-read fix-plan
            // investigation. Snapshot only (no I/O inside mutate()); the
            // actual dispatch happens outside mutate(), below. Never sets
            // needsInvestigationNow — the two are mutually exclusive for the
            // same tick, mirroring the `else if` used outside mutate().
            const target = widenDecision.skipRecovery ? null : reviewLadder.selectResumeRecoveryTarget(s.jobs[i2]);
            if (target) {
              resumeRecoveryJob = { ...s.jobs[i2] };
              resumeRecoveryTarget = target;
            } else {
            // Leftover quarantine (PRD 1128): resume recovery is spent
            // (resumeRecoveryAttempted already true) and this run STILL parked
            // needs_review with uncommitted_changes — the leftovers are about
            // to sit dirty in the shared tree forever, poisoning every later
            // worktree merge for this cwd. Stamp the one-attempt marker HERE,
            // synchronously in the same mutate as this decision (mirrors
            // resumeRecoveryAttempted's own stamp-before-acting rule above),
            // so a concurrent reverifyNeedsReview pass can never double-fire
            // this. The actual git work is async and runs outside mutate(),
            // below (performLeftoverQuarantine).
            const quarantineTarget = budget.selectLeftoverQuarantineTarget(s.jobs[i2]);
            if (quarantineTarget) {
              s.jobs[i2].leftoverQuarantineAttempted = true;
              quarantineJob = { ...s.jobs[i2] };
              quarantinePaths = quarantineTarget.paths;
            }
            // Same-tick auto-fix (feedback 2026-07-12): rather than waiting up to
            // 10 min for reverifyNeedsReview()'s periodic pass, check right here
            // whether this job qualifies for auto-fix (same eligibility rule
            // reverifyNeedsReview uses via selectAutoFixTargets) and, if so, spawn
            // the investigation immediately. Stamp autoFixAttempted BEFORE the
            // investigation fires (mirrors reverifyNeedsReview's auto-fix section)
            // so the periodic pass 10 min later sees it already attempted and
            // does not spawn a duplicate.
            const fixSlugExists = (slug) => prdPaths.candidatePrdsDirs().some((dir) => fs.existsSync(path.join(dir, `${slug}.md`)));
            if (
              process.env.SM_AUTOFIX_DISABLE !== '1' &&
              reviewLadder.isEligibleForImmediateAutoFix(s.jobs[i2], s.jobs, fixSlugExists) &&
              // Under the auto-dispatch hold: stamp nothing, leave the row
              // eligible for the periodic auto-fix pass once the hold clears.
              !investigationHold(s.jobs[i2].slug, s.config)
            ) {
              const isRetryAttempt = s.jobs[i2].autoFixAttempted === true;
              const isDeadFixPlanReopen = reviewLadder.isFixPlanDead(s.jobs[i2], s.jobs);
              if (isDeadFixPlanReopen) {
                investigationDeadChildSnapshot = s.jobs.find((x) => x.slug === reviewLadder.fixSlugFor(s.jobs[i2])) || null;
              }
              s.jobs[i2].autoFixAttempted = true;
              if (!s.jobs[i2].runId) s.jobs[i2].runId = runId;
              if (isDeadFixPlanReopen) s.jobs[i2].autoFixReopened = true;
              if (isRetryAttempt) {
                s.jobs[i2].autoFixRetries = (s.jobs[i2].autoFixRetries ?? 0) + 1;
                delete s.jobs[i2].autoFixOutcome;
              }
              needsInvestigationNow = true;
              investigationJobSnapshot = { ...s.jobs[i2] };
            }
            }
            }
          }
          // Auto-promote: when a fix-* PRD completes successfully, the original
          // failed PRD's work is logically done. Flip its status to 'completed'
          // so the cross-group failure gate in pickNextBatch releases. Without
          // this, the queue stalls indefinitely behind a stale failure even
          // though the auto-recovery did its job.
          if (effectiveStatus === 'completed' && !widenDecision.skipAutoPromote && resolveIsFixPlan(job.slug, job.isFixPlan)) {
            const orig = autoPromoteTargetForFix(job.slug, s.jobs, 'spawnJob:auto-promote');
            if (orig) {
              const priorStatus = orig.status;
              const outcome = applyFixSuccessToOriginal(orig, job.slug, {
                promoteReason: `auto-promoted: fix plan ${job.slug} succeeded`,
                promoteSource: 'spawnJob:auto-promote',
                requeueSource: 'spawnJob:auto-promote',
              });
              console.log(`[scheduler] auto-promote: ${orig.slug} (${priorStatus}) → ${outcome} because ${job.slug} succeeded`);
              if (outcome === 'completed') {
                if (priorStatus === 'needs_review') {
                  delete orig.verifierVerdict;
                }
                newlyCompletedPrds.push({ slug: orig.slug, cwd: orig.cwd });
              }
            }
          }
        }
      }
    });
    for (const { slug, cwd } of newlyCompletedPrds) {
      await prdPaths.archiveCompletedPrd(slug, cwd);
    }
    if (preflightRerouteHold) auditPreflightHold(job.slug, preflightRerouteCmd, preflightRerouteResult, preflightRerouteHold, { after: 'sentinel_fail' });
    await broadcast({ flush: true });
    if (preflightRerouteHold) {
      await sendPreflightHoldNotice(job, preflightRerouteHold, preflightRerouteRows);
      // Every reroute ends a real run, so no first-attempt check here.
      startSettleAfterPreflightHold(job, defaultCwd);
    }

    // Per-run outcome sidecar (issue #11 list B5): turns/tokens/verdict in one
    // small JSON next to the log so fleet health never needs a transcript parse.
    launchFailure.writeOutcomeSidecar(runDir, job.slug, {
      runId,
      exitCode: res.exitCode,
      durationMs: res.durationMs ?? null,
      numTurns: res.resultStats?.numTurns ?? null,
      outputTokens: res.resultStats?.outputTokens ?? null,
      totalCostUsd: res.resultStats?.totalCostUsd ?? null,
      verdict: verifyResult?.verdict ?? (res.exitCode === 0 ? 'clean' : null),
      status: terminalNotifySnapshot?.status ?? failedJobSnapshot?.status ?? null,
      terminalReason: terminalNotifySnapshot?.terminalReason ?? failedJobSnapshot?.terminalReason ?? null,
      launchFailure: null,
      launchEnvApplied: launchEnv ? Object.keys(launchEnv) : [],
      filesChanged: Array.isArray(newlyDirtyAll) ? newlyDirtyAll.length : null,
      landedCommit: jobLandedCommitThisRun ?? null,
      worktreeFinalHead: worktreeHead?.finalHead ?? null,
      worktreeHeadAction: worktreeHead?.action ?? null,
      strandedCommits: (worktreeHead?.stranded || []).map((c) => c.sha),
    });

    // Structured per-PRD outcome record + outcome.recorded Epic event
    // (prdOutcomeRecord.cjs). Never blocks or fails the finalize.
    if (outcomeRecordSnapshot) {
      await writeJobOutcomeRecord(outcomeRecordSnapshot, {
        verifyResult,
        landedCommit: jobLandedCommitThisRun ?? null,
        strandedCommits: (worktreeHead?.stranded || []).map((c) => c.sha),
        fallbackCwd: defaultCwd,
      });
    }

    if (terminalNotifySnapshot) {
      notifyOriginatingTab(terminalNotifySnapshot).catch((e) => {
        console.error('[scheduler] notifyOriginatingTab error', job.slug, e);
      });
    }

    if (needsReviewRcaSnapshot) armSettleAfterValidatorBudgetKill(needsReviewRcaSnapshot);

    if (needsReviewRcaSnapshot) {
      // Fire-and-forget, mirroring the DoD drain hook: never blocks the status
      // transition, never throws to this caller.
      writeRcaReport({
        job: needsReviewRcaSnapshot,
        runDir,
        verdict: needsReviewRcaSnapshot.verifierVerdict,
        annotations: needsReviewRcaSnapshot.verifierAnnotations,
      })
        .then(async (report) => {
          // Resolve the authoring Epic (sourcePromptId, else the job epicId) —
          // the review notice needs the same epicId so flushDueReviewNotices
          // can route the eventual grouped message to the right place.
          let epicId = null;
          try {
            const prd = await resolveNotifyPrd(needsReviewRcaSnapshot, prdParser.parsePrdRaw);
            epicId = prd?.sourcePromptId || needsReviewRcaSnapshot.epicId || null;
          } catch {
            epicId = null;
          }
          // Persist the RCA classification AND the review notice onto the
          // parked job row in the SAME mutate — the scheduler routes on the
          // classification (e.g. selectAutoFixTargets excluding 'archive')
          // and flushDueReviewNotices routes on the notice, neither re-parsing
          // the RCA markdown nor losing the notice to a lost race.
          await mutate((s) => {
            const j = s.jobs.find((x) => x.slug === needsReviewRcaSnapshot.slug);
            applyRcaClassification(j, report);
            // Write the notice only while the row is still the SAME
            // needs_review episode this RCA was filed for — a row a human
            // already reset, or that moved on before this async write
            // lands, must not get a stale notice grafted back onto it.
            if (j && j.status === 'needs_review') {
              j.reviewNotice = buildReviewNotice({ job: j, report, epicId, now: new Date().toISOString(), prior: j.reviewNotice });
            }
          }).catch((e) => {
            console.error('[scheduler] writeRcaReport reviewNotice mutate error', needsReviewRcaSnapshot.slug, e);
          });
          // Quiet by default: the notice recorded above waits for
          // flushDueReviewNotices to send it, grouped, once the ladder gives
          // up or the hold time passes.
        })
        .catch((e) => {
          console.error('[scheduler] writeRcaReport error', job.slug, e);
        });
    }

    if (mechanicalRecoveryJob && mechanicalRecoveryTarget) {
      console.log(`[scheduler] needs_review ${job.slug} → mechanical-recovery (re-integrating ${mechanicalRecoveryTarget.branch})`);
      performMechanicalRecovery(mechanicalRecoveryJob, mechanicalRecoveryTarget).catch((e) => {
        console.error('[scheduler] performMechanicalRecovery error', job.slug, e);
      });
    }

    if (resumeRecoveryJob && resumeRecoveryTarget) {
      console.log(`[scheduler] needs_review ${job.slug} → resume-recovery (session ${resumeRecoveryTarget.sessionId}, ${resumeRecoveryTarget.dirtyPaths.length} dirty path(s))`);
      spawnResumeRecovery(resumeRecoveryJob, resumeRecoveryTarget).catch((e) => {
        console.error('[scheduler] spawnResumeRecovery error', job.slug, e);
      });
    }

    if (quarantineJob && quarantinePaths) {
      console.log(`[scheduler] needs_review ${job.slug} → quarantining ${quarantinePaths.length} leftover path(s) (resume recovery already spent)`);
      performLeftoverQuarantine(quarantineJob, quarantinePaths, guardHeadBefore).catch((e) => {
        console.error('[scheduler] performLeftoverQuarantine error', job.slug, e);
      });
    }

    if (actuallyFailed && failedJobSnapshot) {
      // Transient-failure detector. A 143/137 exit is ALWAYS a signal kill — the
      // agent never self-exits with those — so the only question is WHO killed it.
      // The scheduler's own intentional kills before the idle watchdog are the
      // result-tail post-success kill (which maps back to exit 0, so it never
      // reaches here) and the rare supervisor kill-agent. The idle-output
      // watchdog only fires at IDLE_OUTPUT_KILL_MS (20 min) of stalled output,
      // and the deadman at 4 h. THEREFORE any 143/137 with a run shorter than the
      // idle threshold is an EXTERNAL/transient kill — an app restart (incl. our
      // own self-restart on publish/HMR — see feedback 2026-06-15-01), an
      // OOM-kill, or a manual kill — not a real failure. Re-queue it (bounded)
      // instead of marking it failed + spawning a spurious fix-plan. (Was 45 s,
      // which wrongly hard-failed externally-killed jobs like 115 SIGTERM'd at
      // 67 s.) Genuine watchdog kills (idle ≥20 min, deadman 4 h) run longer than
      // the threshold and still fall through to investigation.
      const ec = failedJobSnapshot.exitCode;
      const retries = failedJobSnapshot.transientRetries ?? 0;
      const maybeTransient = (ec === 143 || ec === 137) || res.networkError === true;
      // newlyDirtyAll was computed once, above, right after the try/finally —
      // reused here rather than re-querying git status a third time.
      const newlyDirtyCount = maybeTransient ? (newlyDirtyAll || []).length : 0;
      const dirtySample = maybeTransient ? (newlyDirtyAll || []).slice(0, 3).join(', ') : '';
      const decision = classifyFailureOutcome({
        exitCode: ec,
        networkError: res.networkError,
        durationMs: res.durationMs,
        transientRetries: retries,
        newlyDirtyCount,
        launchError: res.launchError,
        environmentLimit: failedJobSnapshot.environmentLimit,
      });

      if (decision.action === 'fail-launch') {
        console.log(`[scheduler] launch failure (${decision.launchError}) for ${job.slug} — run never started; no investigation`);
        await mutate((s) => {
          const i = s.jobs.findIndex((x) => x.slug === job.slug);
          if (i >= 0) {
            s.jobs[i].error = `launch failure (${decision.launchError}): ${res.error}; the run never started, so no investigation was spawned`;
          }
        });
        await broadcast({ flush: true });
      } else if (decision.action === 'fail-environment') {
        console.log(`[scheduler] environment limit (${decision.environmentLimit.kind}) for ${job.slug} — no investigation`);
        await mutate((s) => {
          const i = s.jobs.findIndex((x) => x.slug === job.slug);
          if (i >= 0) s.jobs[i].error = environmentLimitMessage(decision.environmentLimit.kind, decision.environmentLimit.evidence);
        });
        await broadcast({ flush: true });
      } else if (decision.action === 'retry') {
        console.log(`[scheduler] transient failure (${decision.transientKind} dur=${res.durationMs}ms) — auto-retry ${decision.retries + 1}/${TRANSIENT_RETRY_CAP} for ${job.slug}`);
        await mutate((s) => {
          const i = s.jobs.findIndex((x) => x.slug === job.slug);
          if (i >= 0) {
            resetJobFields(s.jobs[i], null, { source: 'spawnJob:transient-retry' });
            s.jobs[i].transientRetries = decision.retries + 1;
          }
        });
        await broadcast({ flush: true });
      } else if (decision.action === 'fail-dirty') {
        const salvageNote = salvagePatch ? ` — recoverable from salvage patch ${salvagePatch}` : '';
        console.log(`[scheduler] transient failure (${decision.transientKind}) for ${job.slug} left ${newlyDirtyCount} uncommitted file(s) (e.g. ${dirtySample})${salvageNote} — not auto-requeuing`);
        await mutate((s) => {
          const i = s.jobs.findIndex((x) => x.slug === job.slug);
          if (i >= 0) {
            transitionJob(s.jobs[i], 'failed', { reason: `transient failure (${decision.transientKind}) left uncommitted work — not auto-requeued`, source: 'spawnJob:fail-dirty' });
            s.jobs[i].error = `transient failure (${decision.transientKind}) left ${newlyDirtyCount} uncommitted file(s) in working tree (e.g. ${dirtySample})${salvageNote} — not auto-requeued to avoid overwriting partial work; review and commit or discard manually`;
          }
        });
        await broadcast({ flush: true });
        // No auto-fix investigation: this isn't a code defect, and the
        // dirty tree needs a human, not a diagnosis run.
      } else if (decision.action === 'fail-cap') {
        // Retry cap exhausted: fail terminally, but a transient classification
        // never spawns an auto-fix investigation — there is no code defect to
        // diagnose, only a recurring outage.
        console.log(`[scheduler] transient failure (${decision.transientKind}) for ${job.slug} exhausted retry cap (${decision.retries}/${TRANSIENT_RETRY_CAP}) — failing without auto-fix`);
        await mutate((s) => {
          const i = s.jobs.findIndex((x) => x.slug === job.slug);
          if (i >= 0) {
            s.jobs[i].error = `transient failure (${decision.transientKind}) exhausted retry cap (${decision.retries}/${TRANSIENT_RETRY_CAP}) — marking failed without auto-fix investigation`;
          }
        });
        await broadcast({ flush: true });
      } else {
        spawnInvestigation(failedJobSnapshot, runDir).catch((e) => {
          console.error('[scheduler] spawnInvestigation error', job.slug, e);
        });
      }
    } else if (needsInvestigationNow && investigationJobSnapshot) {
      console.log(`[scheduler] needs_review ${job.slug} → immediate auto-fix investigation (not waiting for periodic reverify)`);
      spawnInvestigation(investigationJobSnapshot, runDir, { deadChild: investigationDeadChildSnapshot }).catch((e) => {
        console.error('[scheduler] spawnInvestigation error', job.slug, e);
      });
    }
  } catch (e) {
    console.error('[scheduler] spawnJob error', job.slug, e);
    reportSchedulerError('spawnJob error', job.slug, e);
  } finally {
    runningSet.delete(job.slug);
    // Slot release notifies subscribed pumps (chat lane) machine-wide.
    sessionSlots.release(slotToken);
    // Release the exclusive quiet-machine lease on EVERY exit path this
    // finally covers (normal exit, timeout, SIGTERM, crash) — see the
    // acquire-site comment above. Bounded: a lease this function never
    // acquired is simply a no-op release.
    if (quietLeaseAcquired) quietMachineLease.release(job.slug);
    // Each job completion is a signal to advance the queue.
    tickQueue().catch(() => {});
  }
}

// Throttle for reclaimTerminalJobOrphansThrottled below — a `git worktree
// list` + per-candidate `status`/`merge-base` call per known project cwd is
// cheap once, but tickQueue can fire every few seconds; there is no value in
// re-running this on every single tick.
const TERMINAL_ORPHAN_RECLAIM_INTERVAL_MS = 10 * 60_000; // 10 minutes
let lastTerminalOrphanReclaimAt = 0;

/**
 * Fire-and-forget, throttled sweep for job-kind worktrees whose owning queue
 * row has already resolved (completed/failed/skipped) but whose checkout is
 * still on disk — see gitWorktree.cjs's reclaimTerminalJobOrphans header for
 * the two independent safety proofs it requires before deleting anything,
 * and jobWorktreeTerminalOrphanLive.cjs for the liveness gate checked BEFORE
 * those proofs (PRD 1163: neither proof is itself a liveness check, so a
 * still-running executor behind a prematurely-terminal row could otherwise
 * satisfy both).
 *
 * Runs once per TERMINAL_ORPHAN_RECLAIM_INTERVAL_MS across every project cwd
 * this tick's queue state knows about. The `/proc` holder scan
 * (`listCwdHolders`) is computed ONCE per sweep here and reused for every
 * candidate across every cwd, rather than re-scanning `/proc` per candidate.
 * Never throws (each per-cwd call is itself never-throws; this wrapper is
 * just the throttle + fan-out + queue-row stamping).
 */
async function reclaimTerminalJobOrphansThrottled(state) {
  const now = Date.now();
  if (now - lastTerminalOrphanReclaimAt < TERMINAL_ORPHAN_RECLAIM_INTERVAL_MS) return;
  lastTerminalOrphanReclaimAt = now;

  const terminalJobsByCwd = new Map();
  for (const j of state.jobs || []) {
    if (j.status !== 'completed' && j.status !== 'failed' && j.status !== 'skipped') continue;
    const cwd = j.cwd || DEFAULT_PROJECT_CWD;
    if (!terminalJobsByCwd.has(cwd)) terminalJobsByCwd.set(cwd, []);
    terminalJobsByCwd.get(cwd).push(j);
  }

  const cwdHolders = gitWorktree.listCwdHolders();
  // { slug -> reason }, collected across every cwd this sweep touches, so a
  // single mutate() at the end can stamp every blocked-live row at once.
  const blockedLive = new Map();

  for (const [cwd, terminalJobs] of terminalJobsByCwd) {
    const terminalSlugs = new Set(terminalJobs.map((j) => j.slug));
    const isLive = buildTerminalOrphanIsLive({
      terminalJobs,
      claudePidAlive,
      hasLiveHolder: gitWorktree.hasLiveHolder,
      cwdHolders,
      onLive: (slug, reason) => blockedLive.set(slug, reason),
    });
    const reclaimed = await jobWorktree.reclaimTerminalJobOrphans({ cwd, terminalSlugs, isLive });
    if (reclaimed.length) {
      console.log(`[scheduler] reclaimed ${reclaimed.length} terminal job-worktree orphan(s) in ${cwd}: ${reclaimed.join(', ')}`);
    }
  }

  if (blockedLive.size > 0) {
    const stampedAt = new Date().toISOString();
    await mutate((s) => {
      for (const j of s.jobs || []) {
        if (!blockedLive.has(j.slug)) continue;
        j.worktreeReclaimBlockedLive = true;
        j.worktreeReclaimBlockedLiveAt = stampedAt;
        j.worktreeReclaimBlockedLiveReason = blockedLive.get(j.slug);
      }
    }).catch((e) => {
      console.warn('[scheduler] failed to stamp worktreeReclaimBlockedLive', e?.message);
    });
  }
}

/**
 * Dispatch a resume-recovery attempt (PRD 1111) for a job already found
 * eligible by selectResumeRecoveryTarget. Thin wrapper around spawnJob —
 * reuses its entire slot-acquire/worktree/verify/commit-guard/finalize
 * machinery unchanged, so a resume run that itself parks or fails falls
 * through to the SAME spawnInvestigation fallback any other run would, with
 * zero special-casing. `job` and `resumeTarget` must be snapshots taken
 * BEFORE this call (this function does no eligibility re-check — spawnJob's
 * own dispatch mutate is what stamps resumeRecoveryAttempted, atomically
 * with the 'running' transition).
 */
function spawnResumeRecovery(job, resumeTarget) { return trackInFlight(spawnResumeRecoveryUntracked(job, resumeTarget)); }

async function spawnResumeRecoveryUntracked(job, resumeTarget) {
  // A resume runs in place, where a mission may never run. Still one attempt per park.
  if (isUnfinishedMission(job)) {
    await requeueMission(job, 'mission left uncommitted work, re-queued', 'spawnResumeRecovery:mission', (row) => { row.resumeRecoveryAttempted = true; });
    return;
  }
  // No queue rows in scope here (unlike tickQueue's own dispatch loop) — read
  // once, before delegating to spawnJob, so hasDownstreamValidator still
  // never runs inside executeJob itself. Its config also feeds the hold below.
  const state = await readQueue().catch(() => ({ jobs: [], config: undefined }));
  // A `--resume` run is an automatic `claude -p` that never passes through
  // tickBody, so it obeys the same auto-dispatch hold itself. A deferral
  // stamps nothing (spawnJob stamps resumeRecoveryAttempted only when it
  // runs): the row stays needs_review and the periodic reverifyNeedsReview
  // pass (selectResumeRecoveryBatch) resumes it once the hold clears.
  // One 'resume_recovery_held' line per row per hold (resumeRecoveryHeldKeys).
  const hold = currentAutoDispatchHold(state.config);
  if (hold) {
    if (noteHeldOnce(resumeRecoveryHeldKeys, job.slug, hold)) {
      console.log(`[scheduler] resume-recovery held for ${job.slug}: ${hold.reason} — ${hold.detail ?? ''}`);
      appendAuditEvent('resume_recovery_held', { slug: job.slug, reason: hold.reason });
    }
    return;
  }
  resumeRecoveryHeldKeys.delete(job.slug);
  const { runId, dir: runDir } = pickRunDir();
  const siblingJobs = state.jobs || [];
  await dispatchSpawnJob(job, runId, runDir, job.cwd || DEFAULT_PROJECT_CWD, resumeTarget, siblingJobs);
}

const CONFIRM_APPROVE = 'Approve';
const CONFIRM_BUSY = new Set(['running', 'investigating']);
// record key -> hold key (autoDispatchHoldKey) under which its
// 'tool_confirmation_resume_held' audit event was already appended (one event
// per record per hold). Pruned to the pending records every pass and cleared
// when no hold is in force (processToolConfirmationAnswers).
const toolConfirmationHeldKeys = new Map();
// slug -> hold key under which its 'investigation_held' / 'resume_recovery_held'
// audit event was already appended (one event per row per hold). A row's key
// is removed when no hold is in force for it (it launches), so a later hold
// audits it once again; every tick also clears both Maps when no hold is in
// force and drops slugs no longer in the queue (pruneRowHeldKeys).
const investigationHeldKeys = new Map();
const resumeRecoveryHeldKeys = new Map();

/**
 * Identity of one auto-dispatch hold: reason + window + reset rounded to the
 * minute (utilizationHold.holdIdentityKey — the usage API jitters resets_at
 * by about ±0.5 s from fetch to fetch).
 */
function autoDispatchHoldKey(hold) {
  return autoDispatchHold.holdIdentityKey(hold);
}

/** The audited fields of one auto-dispatch hold (null when none is in force). */
function holdAuditFields(hold) {
  if (!hold) return null;
  return {
    reason: hold.reason,
    window: hold.window ?? null,
    percent: hold.percent ?? null,
    threshold: hold.threshold ?? null,
    baseThreshold: hold.baseThreshold ?? null,
    resetsAt: hold.resetsAt ?? null,
    holdKey: openAutoDispatchHold && continuesOpenHold(openAutoDispatchHold, hold)
      ? openAutoDispatchHold.holdKey
      : autoDispatchHold.holdIdentityKey(hold),
  };
}

/**
 * One 'scheduler_human_press' audit event for a Run now / Fire next batch now
 * press, naming the auto-dispatch hold in force at press time (null = none),
 * so a human launch under a usage hold is told apart from a leak. Never throws.
 * @param {'run-now' | 'force-tick'} press
 */
async function auditHumanPress(press) {
  try {
    // lastSeenConfig is refreshed by every queue read/write; only a press before
    // the first read pays for a queue read just to audit itself.
    let config = lastSeenConfig;
    if (config == null) {
      try { config = (await readQueue()).config; } catch { /* DEFAULT_CONFIG applies */ }
    }
    appendAuditEvent('scheduler_human_press', { press, hold: holdAuditFields(currentAutoDispatchHold(config)) });
  } catch (e) {
    console.error('[scheduler] human press audit failed', e?.message ?? String(e));
  }
}

/** Record the plans of a human-bypassed batch as released under `hold` + audit it. Never throws on audit. */
async function recordUsageHoldPlanRelease(hold, batch) {
  const planIds = [...new Set((batch || []).map(usageReleasePlanKey).filter(Boolean))];
  if (planIds.length === 0) return;
  const releasedAt = new Date().toISOString();
  await mutate((s) => {
    const r = s.usageHoldReleases && typeof s.usageHoldReleases === 'object' ? s.usageHoldReleases : {};
    for (const planId of planIds) r[planId] = { window: hold.window ?? null, resetsAt: hold.resetsAt ?? null, releasedAt };
    s.usageHoldReleases = r;
  });
  try {
    appendAuditEvent('usage_hold_plan_released', {
      planIds, window: hold.window ?? null, percent: hold.percent ?? null, threshold: hold.threshold ?? null, resetsAt: hold.resetsAt ?? null,
    });
  } catch (e) {
    console.error('[scheduler] plan release audit failed', e?.message ?? String(e));
  }
}

/**
 * One 'auto_dispatch_hold_bypassed' audit event for a human tick that passed
 * through `hold`, naming the slugs of the batch it launches. Never throws.
 */
function auditHoldBypassed(hold, batch) {
  try {
    appendAuditEvent('auto_dispatch_hold_bypassed', {
      ...holdAuditFields(hold),
      dispatched: (batch || []).map((j) => j.slug),
    });
  } catch (e) {
    console.error('[scheduler] hold bypass audit failed', e?.message ?? String(e));
  }
}

/**
 * Tick-level bound on the per-row held-key Maps. No hold in force → clear
 * both (a later hold audits every row once again); a hold in force → drop
 * slugs that are no longer a queue row (cancelled or archived while held).
 * `rawHold` is the tick's own hold decision, before any human bypass.
 * @param {any[] | undefined} jobs
 * @param {any} rawHold
 */
function pruneRowHeldKeys(jobs, rawHold) {
  if (!rawHold) {
    investigationHeldKeys.clear();
    resumeRecoveryHeldKeys.clear();
    return;
  }
  const liveSlugs = new Set((jobs || []).map((j) => j.slug));
  for (const keys of [investigationHeldKeys, resumeRecoveryHeldKeys]) {
    for (const slug of keys.keys()) {
      if (!liveSlugs.has(slug)) keys.delete(slug);
    }
  }
}

/**
 * Record `hold` as `slug`'s current hold in `keys`. true = this is a new hold
 * for the row (audit it); false = already audited under this same hold.
 */
function noteHeldOnce(keys, slug, hold) {
  const key = autoDispatchHoldKey(hold);
  if (keys.get(slug) === key) return false;
  keys.set(slug, key);
  return true;
}

/**
 * Apply answered tool-risk confirmation items (needsYouStore app 'tool-risk')
 * to the jobs that asked, via toolClearance.answerConfirmation:
 *  - Approve → human.tool_confirmation { approved: true }, one clearance bound
 *    to the args digest, and the job is re-dispatched with
 *    `--resume <the same session id>` (in place, like resume recovery).
 *  - Deny (or a withdrawn item) → human.tool_confirmation { approved: false },
 *    the row is parked needs_review with verifierVerdict 'confirmation_denied'.
 * A record whose job is still running is left for a later tick; a request
 * recorded after the item was answered is never auto-applied (it waits for a
 * fresh item). Never throws.
 * Under the auto-dispatch hold (automatic ticks only) an approval is left
 * pending — one 'tool_confirmation_resume_held' audit event per record per hold.
 * @param {{ jobs?: any[], config?: any }} state
 * @param {{ human?: boolean }} [opts] the running tick's `human` flag
 */
async function processToolConfirmationAnswers(state, { human = false } = {}) {
  try {
    const pending = toolClearance.listPendingConfirmations();
    // Bound the Map by construction: a record that vanished without a take
    // (deleted, or unreadable so the list skips it) drops its key here.
    const liveKeys = new Set(pending.map((rec) => rec.key));
    for (const key of toolConfirmationHeldKeys.keys()) {
      if (!liveKeys.has(key)) toolConfirmationHeldKeys.delete(key);
    }
    // No hold in force: a later hold audits every record once again. A human
    // tick that bypasses a hold in force does not count as the hold clearing.
    // Pro-rated (not paced): an approved confirmation resumes a run a human
    // already answered, so queue pacing does not delay it.
    const rawHold = currentProRatedHold(state.config);
    if (!rawHold) toolConfirmationHeldKeys.clear();
    // Same bound for the per-row investigation / resume-recovery held keys
    // (those obey the paced queue-lane hold).
    pruneRowHeldKeys(state.jobs, currentAutoDispatchHold(state.config));
    if (!pending.length) return;
    // Same hold decision as the tick running this pass: an approval starts a
    // `claude -p --resume`, so an automatic tick under the hold leaves it
    // pending for a later tick. A denial starts nothing and is applied anyway.
    const hold = human ? null : rawHold;
    toolClearance.pruneExpired();
    const items = await needsYouStore.listNeedsYou({ app: needsYouStore.CONFIRM_APP });
    const rowOf = (slug) => (state.jobs || []).find((j) => j.slug === slug) || null;
    for (const rec of pending) {
      const item = items.find((it) => it.id === needsYouStore.confirmationItemId(rec.tool, rec.argsDigest));
      if (!item || item.status === 'open') continue;
      const answeredAtMs = Date.parse(item.answeredAt || item.updatedAt || '') || 0;
      if (rec.requests.some((r) => CONFIRM_BUSY.has(rowOf(r.jobSlug)?.status) || runningSet.has(r.jobSlug))) continue;
      const approved = item.status === 'answered' && item.answer === CONFIRM_APPROVE;
      if (approved && hold) {
        if (noteHeldOnce(toolConfirmationHeldKeys, rec.key, hold)) {
          for (const r of rec.requests) appendAuditEvent('tool_confirmation_resume_held', { slug: r.jobSlug, reason: hold.reason });
        }
        continue;
      }
      if (approved && rec.requests.some((r) => (r.requestedAt || 0) <= answeredAtMs) && sessionSlots.availableFor('job') < 1) continue;
      const taken = toolClearance.takePendingConfirmation(rec.key);
      if (!taken) continue;
      toolConfirmationHeldKeys.delete(rec.key);
      for (const request of taken.requests) {
        if ((request.requestedAt || 0) > answeredAtMs) {
          console.warn(`[scheduler] ${request.jobSlug}: confirmation request for ${request.tool} postdates the answer — not applied`);
          continue;
        }
        await applyToolConfirmationAnswer(request, approved, rowOf(request.jobSlug));
      }
    }
  } catch (e) {
    console.warn('[scheduler] tool confirmation answers failed', e?.message);
  }
}

/** One job's answer: emit, then resume (approve) or park (deny). */
async function applyToolConfirmationAnswer(request, approved, row) {
  if (!row) {
    console.warn(`[scheduler] ${request.jobSlug}: confirmation answered but the job row is gone`);
    return;
  }
  const req = { ...request, sessionId: request.sessionId || row.sessionId || null };
  const eventTarget = { slug: row.slug, epicId: row.epicId || row.sourcePromptId || req.epicId, cwd: row.cwd || req.cwd };
  let resume = null;
  let park = null;
  toolClearance.answerConfirmation({ request: req, approved }, {
    emit: (event) => {
      emitJobEvent(eventTarget, event);
      appendAuditEvent('tool_confirmation_answered', { slug: row.slug, tool: event.tool, argsDigest: event.argsDigest, approved: event.approved });
    },
    resume: (r) => { resume = r; },
    park: (p) => { park = p; },
  });
  if (park) {
    await mutate((s) => {
      const j = (s.jobs || []).find((x) => x.slug === row.slug);
      if (!j) return;
      j.confirmationDenied = { tool: req.tool, argsDigest: req.argsDigest, at: new Date().toISOString(), reason: park.reason };
      if (j.status === 'failed' || j.status === 'needs_review') {
        transitionJob(j, 'needs_review', { reason: park.reason, source: 'processToolConfirmationAnswers' });
        j.verifierVerdict = park.reason;
      }
    });
    await broadcast({ flush: true });
    return;
  }
  if (!resume) return;
  if (row.mission) {
    // Never resumed in place. An ended mission stays ended.
    if (isUnfinishedMission(row)) await requeueMission(row, 'tool confirmation approved, mission re-queued', 'processToolConfirmationAnswers:mission');
    return;
  }
  const priorStatus = row.status;
  // needs_review and pending dispatch straight to 'running'; a finished row
  // takes the legal edge back to 'pending' first.
  if (priorStatus === 'completed' || priorStatus === 'failed' || priorStatus === 'skipped') {
    await mutate((s) => {
      const j = (s.jobs || []).find((x) => x.slug === row.slug);
      if (j) transitionJob(j, 'pending', { reason: 'tool confirmation approved: resuming the same session', source: 'processToolConfirmationAnswers' });
    });
  }
  const target = { sessionId: resume.sessionId, confirmation: { tool: req.tool, summary: req.summary || null, argsDigest: req.argsDigest } };
  const { runId, dir: runDir } = pickRunDir();
  const siblingJobs = (await readQueue().catch(() => ({ jobs: [] }))).jobs || [];
  const fresh = siblingJobs.find((x) => x.slug === row.slug) || row;
  // Not awaited: spawnJob runs the whole job. Its synchronous prefix takes
  // the session slot and adds the slug to runningSet before returning.
  Promise.resolve(dispatchSpawnJob(fresh, runId, runDir, fresh.cwd || DEFAULT_PROJECT_CWD, target, siblingJobs))
    .catch((e) => reportSchedulerError('tool confirmation resume failed', row.slug, e));
  if (!runningSet.has(row.slug)) {
    // No slot after all: restore the row and keep the request for a later tick.
    if (priorStatus === 'completed' || priorStatus === 'failed' || priorStatus === 'skipped') {
      const back = priorStatus;
      await mutate((s) => {
        const j = (s.jobs || []).find((x) => x.slug === row.slug);
        if (j && j.status === 'pending') transitionJob(j, back, { reason: 'tool confirmation resume deferred: no session slot', source: 'processToolConfirmationAnswers' });
      });
    }
    toolClearance.recordPendingConfirmation(request, { now: request.requestedAt || 0 });
  }
}

// Serialized ticker: prevents two concurrent tickQueue() calls from racing
// on the same pending jobs. A simple promise tail suffices since pickNextBatch
// is synchronous and spawnJob is fire-and-forget.
let tickTail = Promise.resolve();

// Tick watchdog. The tick BODY (not enqueue-to-settle) is bounded: a body
// that never settles (hung reconcile / git walk) is declared wedged, the
// chain is reset, and `tickGeneration` is bumped so the abandoned body —
// which may resume much later — fails its generation re-check after every
// await and returns without spawning or mutating. mutateTail is NOT touched.
let tickGeneration = 0;
let tickWedgeLatched = false;
function tickWatchdogMs() {
  const raw = process.env.SM_TICK_WATCHDOG_MS;
  if (raw === undefined || raw === '') return 120_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 120_000;
}

// `bypassLoadGate` is set by the human run-now / force-tick paths (via
// runDueJobs) and by the starvation watchdog. `lastResort` marks the watchdog:
// on a saturated CPU its bypassed tick sends one job; a human run-now keeps
// the whole batch. Every other automatic caller leaves both false.
/**
 * Fail-CLOSED expiry of runtime reservations (slot tokens, quiet-machine
 * lease, investigation set, worktree accounting) whose owner is provably
 * dead. `now` is the pass start: reservations claimed after it are never
 * expired. Accounting only — never signals or removes anything.
 */
function runReservationExpiryPass(jobs, now = Date.now()) {
  try {
    const liveSlugs = new Set(runningSet);
    const terminal = new Set();
    for (const j of jobs || []) {
      if (j.status === 'running' || j.status === 'investigating') liveSlugs.add(j.slug);
      else if (j.status === 'completed' || j.status === 'failed' || j.status === 'skipped') terminal.add(j.slug);
    }
    const pidAlive = (pid) => claudePidAlive(pid);
    sessionSlots.expireDead({ liveSlugs, pidAlive, now });
    quietMachineLease.expireDead({ liveSlugs, now });
    runtimeState.expireDeadInvestigations({ liveSlugs, pidAlive, now });
    gitWorktree.expireDeadWorktreeRegistrations({
      isTerminalBranch: (branch) => {
        const key = gitWorktree.keyFromBranch('job', branch);
        return !!key && !liveSlugs.has(key) && terminal.has(key);
      },
    });
  } catch (e) {
    console.warn('[scheduler] reservation expiry pass failed', e?.message);
  }
}

// `human` is set only by the 'schedule:force-tick' and 'schedule:run-now' IPC
// handlers (via runDueJobs): those ticks bypass the auto-dispatch hold. Every
// automatic tick — the starvation watchdog included — honors it.
function tickQueue({ bypassLoadGate = false, lastResort = false, human = false } = {}) {
  const budgetMs = tickWatchdogMs();
  const next = tickTail.then(() => {
    const gen = tickGeneration;
    return withTimeout(() => tickBody(gen, { bypassLoadGate, lastResort, human }), budgetMs, () => {
      tickGeneration++; // fence the abandoned body
      console.warn(`[scheduler] TICK WEDGED: tick body exceeded ${budgetMs}ms — resetting tick chain`);
      if (!tickWedgeLatched) {
        tickWedgeLatched = true;
        appendAuditEvent('tick_wedged', { budgetMs });
      }
      // CAS: only reset if nothing has queued behind this wedged link.
      if (tickTail === tail) tickTail = Promise.resolve();
      return recordTick({ fired: false, reason: 'wedged' }, { detail: `tick body exceeded ${budgetMs}ms` });
    }).then((r) => {
      if (r?.reason !== 'wedged') tickWedgeLatched = false;
      return r;
    });
  });
  const tail = next.catch(() => {});
  tickTail = tail;
  return next;
}

// The stale sentinel a fenced body returns: never recorded, never acted on.
const STALE_TICK = Object.freeze({ fired: false, reason: 'stale-generation' });

async function tickBody(gen, { bypassLoadGate, lastResort, human = false }) {
  const tickStartedAt = Date.now();
  // evaluate() only runs once slots and memory admit a batch, so the CPU sampler
  // needs every tick to keep a reference reading about a minute old.
  // Leftover chat/aux tool processes (their turn's claude gone) drop to nice 19
  // first, so the sample sees them as idle-priority load (PRD 4022). Never throws.
  if (process.platform === 'linux') reniceLeftovers();
  loadGate.observe();
  {
    const stale = () => gen !== tickGeneration;
    const state = await readQueue();
    if (stale()) return STALE_TICK;
    // Never reconcile against an unreadable queue: reconcile() would see zero
    // job rows for every PRD on disk and resurrect the lot as 'pending'.
    if (state.unreadable) {
      console.error('[scheduler] tickQueue skipped: queue.json unreadable');
      return { fired: false, reason: 'unreadable' };
    }
    // Supervision of an adopted executor is independent of dispatch: it runs
    // even while paused, before any early return below.
    await superviseAdoptedRunsPass(state.jobs);
    if (stale()) return STALE_TICK;
    // Owner usage-hold alert (script lane) — before the paused/drain returns.
    trackScriptLaneAlert(state.jobs.filter((j) => j.status === 'pending' && !runningSet.has(j.slug)).length);
    // endHold() at the paused, drain and empty-batch returns: nothing is waiting
    // on the load gate at these points, so a stale hold clock must not carry over.
    if (state.paused) {
      loadGate.endHold();
      console.log('[scheduler] tickQueue skipped: paused');
      return recordTick({ fired: false, reason: 'paused' }, { detail: 'scheduler paused' });
    }
    // Upgrade drain (lib/scheduler/upgradeDrain.cjs): a separate field from `paused`, so a
    // rate-limit pause can't overwrite it. Nothing new dispatches; running and
    // investigating rows finish.
    if (state.drain?.active) {
      loadGate.endHold();
      return recordTick({ fired: false, reason: 'draining' }, { detail: 'draining for restart' });
    }
    if (cancelToken.cancelled) return { fired: false, reason: 'cancelled' };

    // Stamped here — the moment tickQueue actually reaches the picker,
    // regardless of whether this pass ends in a launch — so
    // classifyQueueStarvation can tell "the engine keeps evaluating the
    // queue" apart from "nothing has invoked tickQueue in a long time".
    // Distinct from `lastRunAt` below (a batch actually launched): this one
    // means only "the loop is alive" (heartbeat/health) and must NEVER feed
    // the idle clock — see dispatchIdleMs.
    await mutate((s) => { s.lastDispatchAttemptAt = new Date().toISOString(); });
    if (stale()) return STALE_TICK;

    // The retired-flat-dir sweep now lives inside reconcile() itself (see its
    // own comment) so every caller of reconcile — not just this tick — gets
    // the guarantee.
    await reconcile(state);
    if (stale()) return STALE_TICK;
    // Reclaim any job-kind worktree whose owning row already resolved
    // (completed/failed/skipped) without the run ever reaching
    // cleanupWorktree — a leaked checkout that would otherwise sit until the
    // stale-age sweep (default 24h) or the next app restart
    // (reconcileWorktreesOnBoot only runs once, at boot). Throttled to once
    // per interval (not every tick) since it's a `git worktree list` +
    // per-candidate git call per known project cwd. Best-effort and
    // fire-and-forget: must never hold up dispatch.
    reclaimTerminalJobOrphansThrottled(state).catch((e) => {
      console.warn('[scheduler] terminal job-worktree orphan reclaim failed', e?.message);
    });
    // Owner answers to tool-risk 'confirm' requests: approve resumes the SAME
    // session with a single-use clearance, deny parks confirmation_denied.
    // Awaited (not fire-and-forget) so a resumed row is in runningSet before
    // the picker below runs; never throws.
    await processToolConfirmationAnswers(state, { human });
    if (stale()) return STALE_TICK;
    // Session-Manager's machine-wide slot pool is the ONLY concurrency limit
    // the picker answers to (plus the memory gate below). The scheduler used
    // to also carry a private `concurrencyCap` of 3 — the exact per-consumer
    // cap that sessionSlots.cjs was written to replace — which silently
    // ceilinged the queue at 3 while the pool the user configured said 5.
    // While the usage meter is degraded (degradedConcurrencyCapValue set by
    // pollLoop — circuit open, or a poll otherwise failed), a picker-side
    // hold narrows this SAME freeSlots figure instead of standing up a
    // second pool: the row count admitted this tick simply can't exceed the
    // degraded cap minus what's already running.
    runReservationExpiryPass(state.jobs, tickStartedAt);
    // Auto-dispatch hold (scheduler/utilizationHold.cjs): every automatic
    // tick — job finish, 30 s loop, freed slot, reaper, billing poll,
    // watchdog, boot/resume runDueJobs — holds at or above the threshold on
    // ANY live window of the last real reading, and under firePolicy
    // 'manual'. Only a human Run now / Fire next batch now passes through.
    // bypassedHold = the hold a human tick passed through (audited after the picker).
    let bypassedHold = null;
    // Automatic tick under a utilization hold that still dispatches released plans.
    let releasedUnderHold = null;
    /** @type {string[]} */
    let releasedPendingSlugs = [];
    /** @type {Map<string, string>} */
    let releaseHeldSlugs = new Map();
    let releaseLogLine = '';
    {
      const hold = currentAutoDispatchHold(state.config);
      const nextHold = hold && hold.reason === 'utilization-held'
        ? { window: hold.window, percent: hold.percent, threshold: hold.threshold, baseThreshold: hold.baseThreshold ?? null, resetsAt: hold.resetsAt }
        : null;
      const holdKey = hold ? `${hold.reason}|${hold.window ?? ''}|${String(hold.percent)}` : null;
      const holdChanged = holdKey !== lastAutoDispatchHoldKey;
      utilizationHold = nextHold;
      lastAutoDispatchHoldKey = holdKey;
      const pendingCount = hold || openAutoDispatchHold
        ? state.jobs.filter((j) => j.status === 'pending' && !runningSet.has(j.slug)).length
        : 0;
      const startObserved = previousTickUnheld;
      previousTickUnheld = hold == null;
      if (hold || openAutoDispatchHold) trackAutoDispatchHoldAudit(hold, pendingCount, startObserved);
      // True for ANY hold (utilization or manual) on a human tick: a hold change alone
      // does not broadcast then. Row stamping is skipped only for utilization holds (below).
      const humanTickUnderAnyHold = !!(hold && human);
      let rowsChanged = false;
      // Plan releases (a human press under a utilization hold releases its plans):
      // pruned every tick; persisted in machine state so they survive a restart.
      const releases = { ...(state.usageHoldReleases || {}) };
      if (pruneUsageHoldReleases(releases, state.jobs, hold)) {
        await mutate((s) => { pruneUsageHoldReleases(s.usageHoldReleases || (s.usageHoldReleases = {}), s.jobs, hold); });
        if (stale()) return STALE_TICK;
        state.usageHoldReleases = releases;
      }
      const releasedPlans = new Set(hold?.reason === 'utilization-held' ? Object.keys(releases) : []);
      const isReleasedRow = (j) => releasedPlans.has(usageReleasePlanKey(j));
      // Local-model (ollama:) PRD jobs spend no subscription: a utilization hold lets them through.
      const jobModelOf = module.exports.jobModelLookupFactory();
      const dispatch = human ? null : usageReleaseDispatch({ jobs: state.jobs, hold, releasedPlans, running: runningSet, modelOf: jobModelOf });
      if (dispatch) { releasedPendingSlugs = dispatch.releasedPendingSlugs; releaseHeldSlugs = dispatch.heldSlugs; releaseLogLine = dispatch.logLine || ""; }
      const rowUpdates = (jobs) => {
        const unreleased = jobs.filter((j) => !isReleasedRow(j));
        const out = usageHoldRowUpdates(unreleased, hold, runningSet, jobModelOf);
        for (const j of jobs) if (isReleasedRow(j) && isStaleUsageHoldReason(j)) out.push({ slug: j.slug, heldReason: null });
        return out;
      };
      if (!(human && hold?.reason === 'utilization-held') && rowUpdates(state.jobs).length) {
        await mutate((s) => { applyUsageHoldRowUpdates(s.jobs, rowUpdates(s.jobs)); });
        if (stale()) return STALE_TICK;
        rowsChanged = true;
      }
      if (hold && holdChanged && !human) console.log(`[scheduler] ${hold.reason}: ${hold.detail} — holding ${pendingCount} pending job(s)`);
      if (rowsChanged || (holdChanged && !humanTickUnderAnyHold)) {
        // Via module.exports: the seam tests spy on to count one broadcast per tick.
        await module.exports.broadcast();
        if (stale()) return STALE_TICK;
      }
      if (hold) {
        if (human) {
          bypassedHold = hold;
          console.log(`[scheduler] ${hold.reason}: ${hold.detail} — human run bypassed the hold`);
        } else if (releasedPendingSlugs.length > 0) {
          releasedUnderHold = hold;
          console.log(releaseLogLine);
        } else {
          loadGate.endHold();
          return recordTick({ fired: false, reason: hold.reason, deferredCount: pendingCount }, { detail: hold.detail });
        }
      }
    }
    const freeSlots = degradedConcurrencyCapValue != null
      ? Math.max(0, Math.min(sessionSlots.availableFor('job'), degradedConcurrencyCapValue - runningSet.size))
      : sessionSlots.availableFor('job');
    const heldSlugs = await computeLaunchHolds(state);
    for (const [slug, why] of computePreflightHolds(state.jobs)) if (!heldSlugs.has(slug)) heldSlugs.set(slug, why);
    for (const [slug, why] of computeInterruptHolds(state.jobs)) if (!heldSlugs.has(slug)) heldSlugs.set(slug, why);
    for (const [slug, why] of computeMissionWorktreeHolds()) if (!heldSlugs.has(slug)) heldSlugs.set(slug, why);
    if (planReviewHold.planReviewEnabled()) {
      const prHeld = await applyPlanReviewHolds(state, { blockedSlugs: heldSlugs });
      for (const [slug, why] of prHeld) if (!heldSlugs.has(slug)) heldSlugs.set(slug, why);
    }
    if (releasedUnderHold) {
      for (const [slug, why] of releaseHeldSlugs) if (!heldSlugs.has(slug)) heldSlugs.set(slug, why);
    }
    if (stale()) return STALE_TICK;
    const satisfiedSlugsByCwd = await budget.computeDepHistorySatisfaction(state);
    lastSatisfiedSlugsByCwd = satisfiedSlugsByCwd;
    if (stale()) return STALE_TICK;
    const { batch, reason: holdReason, holds } = pickNextBatch(state.jobs, runningSet, freeSlots, {
      leaseHeld: quietMachineLease.isHeld(),
      machineInUse: sessionSlots.inUse(),
      now: Date.now(),
      heldSlugs,
      satisfiedSlugsByCwd,
    });
    if (bypassedHold) {
      auditHoldBypassed(bypassedHold, batch);
      if (bypassedHold.reason === 'utilization-held' && batch.length > 0) {
        await recordUsageHoldPlanRelease(bypassedHold, batch);
        if (stale()) return STALE_TICK;
      }
    }
    if (releasedUnderHold && batch.length === 0 && freeSlots > 0) {
      // Released plans exist but none can start (e.g. dependsOn-blocked): the tick is still a usage hold.
      loadGate.endHold();
      const pendingCount = state.jobs.filter((j) => j.status === 'pending' && !runningSet.has(j.slug)).length;
      return recordTick({ fired: false, reason: releasedUnderHold.reason, deferredCount: pendingCount }, { detail: releasedUnderHold.detail, holds });
    }
    if (batch.length === 0 && freeSlots === 0) {
      const snap = sessionSlots.snapshot();
      const pendingCount = state.jobs.filter((j) => j.status === 'pending').length;
      const hold = budget.describeSlotHold({
        total: snap.total,
        inUse: snap.inUse,
        holders: snap.holders,
        degradedCap: degradedConcurrencyCapValue,
        running: runningSet.size,
        deferredCount: pendingCount,
      });
      console.log(`[scheduler] slot gate: ${hold.reason} — ${hold.detail} — deferring ${pendingCount} pending job(s)`);
      return recordTick(
        { fired: false, reason: hold.reason, deferredCount: pendingCount, holders: snap.holders },
        { detail: hold.detail, holds },
      );
    }
    if (batch.length === 0) {
      loadGate.endHold();
      // Queue drained — run the definition-of-done gate fire-and-forget.
      // Non-blocking: does not hold the mutate lock; errors are logged, not thrown.
      // resolvePrdPath mirrors every other verify call site in this file (e.g.
      // computeLooksDone, runGateShadow): try the live Epic-scoped dir first,
      // then the archived twin — never the retired flat dir.
      runDefinitionOfDoneOnDrain(state, {
        cancelToken,
        resolvePrdPath: async (job) => (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job),
      }).catch((err) => {
        console.log(`[scheduler] dod-drain: ${err?.message ?? String(err)}`);
      });
      if (holdReason) return recordTick({ fired: false, reason: 'held', detail: holdReason }, { holds });
      // Distinguish "genuinely nothing to do" from "the batch was already
      // fired by a concurrent tickQueue() call" (e.g. the periodic
      // when-available poll winning a race against a manual force-tick —
      // pickNextBatch correctly returns reason:null in both cases since
      // neither is a hold; the caller-facing message needs to tell them
      // apart so "No pending jobs" doesn't read as wrong next to a job
      // that is visibly running).
      const runningCount = Math.max(
        runningSet.size,
        state.jobs.filter((j) => j.status === 'running').length,
      );
      if (runningCount > 0) {
        return recordTick({ fired: false, reason: 'already-running', runningCount }, { holds });
      }
      return recordTick({ fired: false, reason: 'drained' }, { holds });
    }

    const memInfo = readMemInfo();
    const availableMb = memInfo.availableMb;
    // Reserve a fixed slice for the Electron host before the per-job gate, so a
    // job is never started into the host's own headroom (that path OOM-kills
    // Electron and SIGHUPs every pty — 2026-06-16 incident).
    const jobBudgetMb = availableForJobs(availableMb, RESERVED_HOST_MB);
    // The slot pool already bounded `batch` (it was passed as freeSlots to
    // pickNextBatch above), so only the memory gate can narrow it further.
    // Measured reservations (PRD 4019, loadGate.measuredMemoryGate): each running
    // job keeps only max(0, its agentType's p50 peak − its current RSS) — its RSS
    // is already out of MemAvailable — each new job reserves its agentType's p75,
    // plus one shared spike buffer. Too few samples = the old flat 2.5 GB/job rule.
    // Unknown pid / 0 MB read = no RSS credit.
    const runningForGate = [];
    if (availableMb !== Infinity) {
      for (const j of state.jobs) {
        if (!runningSet.has(j.slug)) continue;
        const pid = j.runtime?.pid ?? j.pid;
        const rssMb = Number.isInteger(pid) && pid > 0 ? processGroupRssMb(pid) : 0;
        runningForGate.push({ agentType: j.agentType, rssMb });
      }
      // A running slug without a queue row still holds memory: count it at 0 RSS.
      for (let k = runningForGate.length; k < runningSet.size; k++) runningForGate.push({ agentType: null, rssMb: 0 });
    }
    const memGate = measuredMemoryGate({ jobBudgetMb, running: runningForGate, batch, stats: jobMemoryStats });
    const allowed = memGate.allowed;
    const consumedMb = memGate.consumedMb;
    const memGateTerms = {
      reservationMb: memGate.reservationMb,
      spikeBufferMb: memGate.spikeBufferMb,
      runningGrowthMb: memGate.growthMb,
      measured: memGate.measured,
    };
    if (allowed === 0) {
      const threshold = RESERVED_HOST_MB + memGate.needMb;
      const detail = formatMemoryGateDetail({ availableMb, threshold, reservedHostMb: RESERVED_HOST_MB, gate: memGate });
      console.log(`[scheduler] ${detail} — deferring ${batch.length} job(s) (${runningSet.size} running)`);
      lastMemGate = { availableMb, threshold, consumedMb, ...memGateTerms, deferred: true, at: new Date().toISOString() };
      return recordTick(
        { fired: false, reason: 'memory-deferred', deferredCount: batch.length, availableMb, threshold, consumedMb, ...memGateTerms },
        { detail, holds },
      );
    }
    const swapAllowed = swapLimitedBatchSize(memInfo, runningSet.size, allowed);
    if (swapAllowed < allowed) {
      if (!swapGateLogged) {
        swapGateLogged = true;
        console.log(`[scheduler] memory gate: swap nearly exhausted (swapFree=${memInfo.swapFreeMb} MB of ${memInfo.swapTotalMb} MB, available=${availableMb} MB) — limiting to 1 running job (running=${runningSet.size}, batch ${allowed} → ${swapAllowed})`);
      }
    } else {
      swapGateLogged = false;
    }
    if (swapAllowed === 0) {
      return recordTick(
        { fired: false, reason: 'memory-deferred', deferredCount: batch.length, availableMb, swapFreeMb: memInfo.swapFreeMb, swapTotalMb: memInfo.swapTotalMb },
        { detail: `memory gate: swap nearly exhausted (${memInfo.swapFreeMb}/${memInfo.swapTotalMb} MB free), ${runningSet.size} job(s) running`, holds },
      );
    }
    const gatedBatch = batch.slice(0, swapAllowed);
    if (gatedBatch.length < batch.length) {
      const threshold = RESERVED_HOST_MB + memGate.needMb;
      console.log(`[scheduler] memory gate: available=${availableMb} MB — clamped batch ${batch.length} → ${gatedBatch.length} (${formatMemoryGateDetail({ availableMb, threshold, reservedHostMb: RESERVED_HOST_MB, gate: memGate })})`);
      lastMemGate = { availableMb, threshold, consumedMb, ...memGateTerms, deferred: false, clamped: true, at: new Date().toISOString() };
    } else {
      // Ungated full batch: clear stale gate snapshot so status doesn't show
      // a stale deferral from a previous tick.
      lastMemGate = null;
    }

    // Load gate (PRD 1085) — the INNERMOST launch predicate, evaluated only
    // once every outer gate (sessionSlots pool → per-project cap inside
    // pickNextBatch → memory above) has already admitted `gatedBatch`. It
    // never touches running jobs and never becomes a second pool: it only
    // withholds this tick's launches while the 1-minute loadavg per core is
    // over LOAD_GATE_PER_CORE AND a real CPU sample does not show the CPU mostly
    // idle (then it stands down and the batch launches). An explicit human Run now bypasses it.
    let launchBatch = gatedBatch;
    let top = [];
    const load = loadGate.evaluate({ bypass: bypassLoadGate });
    if (load.bypassed) {
      const clampToOne = !!lastResort && load.saturated;
      if (clampToOne) launchBatch = gatedBatch.slice(0, 1);
      console.log(`[scheduler] load gate: BYPASSED by ${lastResort ? 'starvation watchdog' : 'run-now'} (loadavg1=${load.loadavg1} cores=${load.cores} ratio=${load.ratio} > ${load.threshold})${clampToOne ? ', saturated CPU: one job' : ''}`);
    } else if (load.gated) {
      const line = `[scheduler] load gate: loadavg1=${load.loadavg1} cores=${load.cores} ratio=${load.ratio} > ${load.threshold} — holding ${gatedBatch.length} eligible job(s)`;
      console.log(line);
      if (load.shouldAudit) {
        appendAuditEvent('launch_load_gated', {
          ...loadGateAuditFields(load),
          held: gatedBatch.map((j) => j.slug),
        });
      }
      if (load.escalated) {
        const escTop = topCpuConsumers(3);
        const escMins = Math.round(load.heldMs / 60_000);
        console.warn(`[scheduler] load gate: CPU saturated, held ${gatedBatch.length} job(s) for ${escMins}m — nothing launched; top CPU: ${escTop.length ? escTop.join(' | ') : 'n/a'}`);
        appendAuditEvent('load_gate_escalated', {
          ...loadGateAuditFields(load),
          held: gatedBatch.map((j) => j.slug),
          top: escTop,
        });
        sendIfAlive(mainWindow, 'schedule:stall', loadGateStallEvent(
          load, gatedBatch,
          `CPU saturated: load gate has held ${gatedBatch.length} job(s) for ${escMins}m with slots and memory free; nothing launched.`,
        ));
      }
      return recordTick(
        { fired: false, reason: 'load-deferred', deferredCount: gatedBatch.length, ratio: load.ratio, threshold: load.threshold },
        { detail: formatLoadGateDetail(load), holds },
      );
    } else if (load.yielded) {
      // The gate held this batch for the whole yield window with slots and
      // memory free and the CPU not saturated (or no sample): let ONE job through.
      launchBatch = gatedBatch.slice(0, 1);
      top = topCpuConsumers(3);
      const mins = Math.round(load.heldMs / 60_000);
      console.warn(`[scheduler] load gate: held ${gatedBatch.length} job(s) for ${mins}m with slots and memory free — letting ${launchBatch[0].slug} through; top CPU: ${top.length ? top.join(' | ') : 'n/a'}`);
    } else if (load.standDown) {
      console.log(`[scheduler] load gate: stood down — loadavg1=${load.loadavg1} cores=${load.cores} ratio=${load.ratio} > ${load.threshold} but CPU ${Math.round(load.cpuBusy * 100)}% busy net of this app (${Math.round((load.cpuBusyRaw ?? load.cpuBusy) * 100)}% raw) over ${Math.round(load.cpuWindowMs / 1000)}s`);
      if (load.shouldAuditStandDown) {
        appendAuditEvent('load_gate_stood_down', loadGateAuditFields(load));
      }
    }

    await mutate((s) => {
      const nowIso = new Date().toISOString();
      s.lastRunAt = nowIso;
      if (!s.lastDispatchAtByCwd || typeof s.lastDispatchAtByCwd !== 'object' || Array.isArray(s.lastDispatchAtByCwd)) s.lastDispatchAtByCwd = {};
      for (const job of launchBatch) s.lastDispatchAtByCwd[job.cwd || DEFAULT_PROJECT_CWD] = nowIso;
    });
    if (stale()) return STALE_TICK;
    await broadcast();
    if (stale()) return STALE_TICK;

    const { runId, dir: runDir } = pickRunDir();
    let issued = 0;
    for (const job of launchBatch) {
      if (cancelToken.cancelled || stale()) break;
      // spawnJob is fire-and-forget; it calls tickQueue() on completion.
      // state.jobs is the queue's rows in scope at THIS dispatch (PRD 1408) —
      // threaded straight through so spawnJob's hasDownstreamValidator check
      // never re-reads the queue itself.
      dispatchSpawnJob(job, runId, runDir, state.config.defaultCwd, null, state.jobs).catch((e) => reportSchedulerError('spawnJob dispatch rejected', job.slug, e));
      issued += 1;
    }
    if (issued > 0) {
      loadGate.endHold();
      if (load.bypassed && lastResort && load.saturated) {
        appendAuditEvent('load_gate_last_resort', {
          ...loadGateAuditFields(load),
          launched: launchBatch[0].slug, stillHeld: gatedBatch.slice(1).map((j) => j.slug),
        });
      }
      if (load.yielded) {
        const mins = Math.round(load.heldMs / 60_000);
        appendAuditEvent('load_gate_yielded', {
          ...loadGateAuditFields(load),
          launched: launchBatch[0].slug, stillHeld: gatedBatch.slice(1).map((j) => j.slug), top,
        });
        sendIfAlive(mainWindow, 'schedule:stall', loadGateStallEvent(
          load, gatedBatch,
          `CPU load gate held ${gatedBatch.length} job(s) for ${mins}m with slots and memory free; letting one through.`,
        ));
      }
    }
    return recordTick({ fired: true, count: launchBatch.length, group: launchBatch[0]?.parallelGroup }, { holds });
  }
}

// Translates a tickQueue()/runDueJobs() outcome descriptor into a renderer-facing
// ActionOutcome for the schedule:force-tick IPC handler.
function forceTickOutcome(result) {
  if (!result) return { ok: true, kind: 'info', message: 'No pending jobs' };
  if (result.fired) {
    const groupSuffix = result.group !== undefined ? ` (group g${result.group})` : '';
    return { ok: true, kind: 'info', message: `Fired ${result.count} job(s)${groupSuffix}` };
  }
  switch (result.reason) {
    case 'drained':
      return { ok: true, kind: 'info', message: 'No pending jobs' };
    case 'already-running':
      return { ok: true, kind: 'info', message: `Already running — ${result.runningCount} job(s) in flight` };
    case 'paused':
      return { ok: true, kind: 'warn', message: 'Scheduler is paused' };
    case 'unreadable':
      return { ok: false, kind: 'error', message: 'queue.json is unreadable — scheduling halted; a .corrupt-<ts> copy was saved next to it' };
    case 'cancelled':
      return { ok: true, kind: 'warn', message: 'Batch cancelled — try again' };
    case 'memory-deferred':
      return { ok: true, kind: 'warn', message: `Deferred ${result.deferredCount} job(s) — low memory (${result.availableMb} MB available, need ${result.threshold} MB)` };
    case 'slots-exhausted':
      return { ok: true, kind: 'warn', message: `Deferred ${result.deferredCount} job(s) — all session slots in use (${(result.holders ?? []).map((h) => h.owner).join(', ')})` };
    case 'usage-meter-degraded':
      return { ok: true, kind: 'warn', message: `Deferred ${result.deferredCount} job(s) — usage meter cap held them (${stripTickDetailPrefix(result.detail) || 'meter degraded'})` };
    case 'held': {
      const detail = stripTickDetailPrefix(result.detail);
      return { ok: true, kind: 'warn', message: detail || 'Batch held' };
    }
    default:
      return { ok: true, kind: 'info', message: 'No pending jobs' };
  }
}

async function runDueJobs({ bypassLoadGate = false, human = false } = {}) {
  const state = await readQueue();
  if (state.unreadable) {
    console.error('[scheduler] runDueJobs skipped: queue.json unreadable');
    return { fired: false, reason: 'unreadable' };
  }
  if (state.paused) {
    console.log('[scheduler] runDueJobs skipped: paused');
    return { fired: false, reason: 'paused' };
  }
  cancelToken = { cancelled: false };
  const result = await tickQueue({ bypassLoadGate, human });
  await broadcast();
  return result;
}

// ---------- when-available launch logic ----------

// The utilization hold lives in tickBody (autoDispatchHold), so this ticks
// and the tick itself holds — the same rule for every automatic caller.
async function maybeLaunchWhenAvailable(state) {
  if (state.config.firePolicy !== 'when-available') return;
  if (state.paused) return;
  const pending = state.jobs.filter((j) => j.status === 'pending' && !runningSet.has(j.slug));
  if (pending.length === 0) return;
  if (cachedUtilization === null || cachedUtilization === undefined) return;
  console.log(`[scheduler] when-available: util=${cachedUtilization}%, ${pending.length} pending, ${runningSet.size} running — ticking`);
  tickQueue().catch((e) => console.error('[scheduler] tickQueue error', e));
}

// Per-cwd latch for runQueueStarvationWatchdog: cwd → { kind, at, running }.
const starvationLatch = new Map();

/**
 * The watchdog half: acts on classifyQueueStarvationByProject. Called from
 * the heartbeat, which already runs on its own timer independent of the
 * billing poll loop — so a wedged or never-succeeding poll (the
 * /api/oauth/usage endpoint was itself 429ing all of 2026-09-05) can no
 * longer leave a queue with ready work idle indefinitely.
 *
 * Logs and audits one event PER starved/blocked cwd (each carrying that
 * cwd), but still forces at most one machine-wide tickQueue() per pass —
 * the tick itself is machine-wide (it drives whatever the picker finds
 * across every project), only the DETECTION is per-project.
 */
async function runQueueStarvationWatchdog(state, {
  now = Date.now(), thresholdMs = starvation.QUEUE_STARVATION_MS,
  bootedAtMs = Date.parse(SCHEDULER_BOOTED_AT), pauseClearedAtMs = lastPauseClearedAt,
} = {}) {
  // Under the auto-dispatch hold an idle queue is the intended outcome, not
  // starvation: no warning, no audit, no forced tick.
  if (currentAutoDispatchHold(state?.config)) return null;
  // The idle clock is launch-keyed (dispatchIdleMs): NOT lastDispatchAttemptAt,
  // which tickQueue stamps before every gate — a queue whose 30 s loop ticks
  // and launches nothing would refresh it forever and the watchdog would
  // never fire. Rows held by an open launch breaker or the quietMachine lease
  // can't launch however often we tick, so they're passed in as `heldSlugs`
  // and read as 'blocked' (needs a human) rather than a false 'starved'.
  const heldSlugs = new Set([...(await computeLaunchHolds(state)).keys(), ...computeMissionWorktreeHolds().keys()]);
  if (quietMachineLease.isHeld()) {
    for (const j of state?.jobs ?? []) if (j?.status === 'pending' && j.quietMachine === true) heldSlugs.add(j.slug);
  }
  const verdicts = starvation.classifyQueueStarvationByProject({
    jobs: state?.jobs,
    paused: upgradeDrain.effectivePaused(state),
    runningSet,
    lastRunAtMs: Date.parse(state?.lastRunAt ?? ''),
    lastPauseClearedAtMs: pauseClearedAtMs,
    schedulerBootedAtMs: bootedAtMs,
    heldSlugs,
    now,
    thresholdMs,
  });
  // Latch: one episode per (cwd, kind) — re-arms only once QUEUE_STARVATION_MS
  // has elapsed again or the project's running count changes; forgotten the
  // moment the cwd stops having a verdict at all.
  const activeKeys = new Set(verdicts.map((v) => v.cwd));
  for (const cwd of [...starvationLatch.keys()]) if (!activeKeys.has(cwd)) starvationLatch.delete(cwd);
  if (verdicts.length === 0) return null;

  let anyStarved = false;
  let primary = null;
  for (const verdict of verdicts) {
    const mins = Math.round(verdict.idleMs / 60_000);
    const running = (state?.jobs ?? []).filter((j) => j?.cwd === verdict.cwd && (j.status === 'running' || runningSet.has(j.slug))).length;
    const latched = starvationLatch.get(verdict.cwd);
    const suppressed = !!latched && latched.kind === verdict.kind && latched.running === running && now - latched.at < starvation.QUEUE_STARVATION_MS;
    if (!primary) primary = verdict;
    if (suppressed) continue;
    starvationLatch.set(verdict.cwd, { kind: verdict.kind, at: now, running });
    if (verdict.kind === 'blocked') {
      console.warn(
        `[scheduler] QUEUE BLOCKED (${verdict.cwd}): ${verdict.pending} pending job(s), 0 running, idle ${mins}m — every ready row is behind a `
        + `terminal or parked dependency, an open launch breaker, or the quietMachine lease, so ticking cannot help. Blockers: `
        + verdict.blockedChains.map((c) => `${c.cwd} [${c.blockedBy.join(', ')}]`).join(' · '),
      );
      appendAuditEvent('queue_blocked_stall', { cwd: verdict.cwd, pending: verdict.pending, idleMs: verdict.idleMs, chains: verdict.blockedChains });
      continue;
    }

    console.warn(
      `[scheduler] QUEUE STARVED (${verdict.cwd}): ${verdict.dispatchable} dispatchable job(s) of ${verdict.pending} pending, 0 running, `
      + `idle ${mins}m (>= ${Math.round(thresholdMs / 60_000)}m) — forcing a tick`,
    );
    appendAuditEvent('queue_starvation_forced_tick', { cwd: verdict.cwd, pending: verdict.pending, dispatchable: verdict.dispatchable, idleMs: verdict.idleMs });
    anyStarved = true;
    primary = verdict;
  }

  if (!anyStarved) return primary;

  // A never-populated utilization reading is itself one of the ways the
  // when-available path silently never fires (maybeLaunchWhenAvailable
  // returns early on null). Absence of information, not a green light: fall
  // back to the same conservative degraded budget the poll loop itself uses
  // rather than a blind cachedUtilization=0.
  if (cachedUtilization === null || cachedUtilization === undefined) {
    applyDegradedBudget();
  }
  // The in-process cancelToken is only ever reset by runDueJobs() (force-tick
  // / run-now / resume-timer) — every other path that clears a pause
  // (clearPause(), the poll loop's own auto-recovery) leaves it untouched
  // (see applyPauseCleared's header for the 2026-07-14 incident this caused).
  // A watchdog that fires but doesn't clear a stuck cancelToken would forever
  // hit tickQueue's very first guard and report a forced tick that never
  // actually ticked. The watchdog is the last line of defence against a
  // wedged dispatcher, so it must be able to un-wedge this too.
  cancelToken.cancelled = false;
  // A forced tick is machine-wide by construction (the picker considers
  // every project's rows) — one call here services every starved cwd found
  // this pass, not one call per cwd.
  //
  // bypassLoadGate: TRUE. The watchdog only reaches here on a 'starved'
  // verdict: pending + dispatchable rows, ZERO running, idle >= 10 min. That
  // is exactly the state where the CPU load gate (scheduler.cjs's INNERMOST
  // launch predicate) is a false positive — a box whose loadavg is high while
  // *this* scheduler runs nothing is being loaded by something else, and the
  // load gate would then hold the last-resort tick behind the very saturation
  // it can't influence, freezing the queue for hours (observed 2026-09-23:
  // 3 dispatchable, 0 running, lastTickReason 'load-deferred' unbroken from
  // 07:00→13:06). The gate is advisory headroom ("leave one core free"), not
  // a resource guard; starting ONE batch cannot OOM the host (on a saturated CPU the batch is one job: lastResort). The slot pool
  // and memory gate — which DO guard real exhaustion — are unaffected by this
  // flag and still bound the batch. The watchdog is the automated equivalent
  // of a human Run-now, the other caller that legitimately bypasses load
  // (§2/§3, scheduler-operations.md). Latched to one forced tick per
  // QUEUE_STARVATION_MS per cwd, so this cannot thrash. Routed via
  // module.exports so tests can assert the bypass without driving real load.
  await module.exports.tickQueue({ bypassLoadGate: true, lastResort: true }).catch((e) => console.error('[scheduler] starvation tick error', e));
  return primary;
}

// One-shot latch, keyed per cwd, for the starve-escalation consequence below —
// never escalate the same starve stretch twice. Cleared the moment that cwd
// stops appearing in findStarvedProjects at all (dispatched, or the machine
// went idle/paused), mirroring the heartbeat's stallSince/stallToasted pair.
const starveEscalated = new Set();

/**
 * runStarveEscalationSweep(starvedProjects) — acts on selectStarveEscalations'
 * verdict: audits a DISTINCT 'project_starve_escalated' event (once per starve
 * stretch, per cwd) and pushes the same toast-channel error the heartbeat's
 * stall detector already uses ('schedule:stall' → renderer toast.error), so a
 * starve that has gone on long enough to matter is visible without grepping
 * the audit log. The hold reason is read from `lastTick` (recordTick's own
 * last-computed outcome) — never re-evaluated here, so this can never
 * disagree with what actually happened on the last tick.
 *
 * Escalation only: never mutates a job, never dispatches, never bypasses a
 * gate. Exported for direct unit testing (attach a fake window via
 * attachWindow() first to assert the toast send).
 */
function projectRowsFor(jobs, cwd) {
  return (Array.isArray(jobs) ? jobs : []).filter((j) => j && (j.cwd || DEFAULT_PROJECT_CWD) === cwd);
}

/**
 * starveRootFor(projectRows, oldestPendingSlug) → { root, knownWait }
 *
 * `root`: the root blocker (starvation.rootBlockersForProject) holding the
 * oldest pending row, else the first one found, else null. `knownWait`: every
 * pending row is either itself preflight-held or waits on a preflight-held
 * root — the scheduler re-checks those on its own backoff, so the project is
 * waiting on a precondition, not starved.
 */
function isPlanReviewHeldRow(j) {
  return !!j && j.status === 'pending' && typeof j.heldReason === 'string' && j.heldReason.startsWith(PLAN_REVIEW_HELD_PREFIX);
}

function starveRootFor(projectRows, oldestPendingSlug = null) {
  const roots = starvation.rootBlockersForProject(projectRows);
  const root = roots.find((r) => r.heldSlugs.includes(oldestPendingSlug)) ?? roots[0] ?? null;
  let knownWait = false;
  if (roots.length > 0 && roots.every((r) => r.preflightHeld)) {
    const waiting = new Set(roots.flatMap((r) => r.heldSlugs));
    for (const r of roots) waiting.add(r.slug);
    knownWait = projectRows.every((j) => j.status !== 'pending' || waiting.has(j.slug) || (j.preflightHold && typeof j.preflightHold === 'object') || isPlanReviewHeldRow(j));
  }
  // Every pending row is waiting on an independent plan review (or behind one that is).
  if (!knownWait) {
    const pending = projectRows.filter((j) => j.status === 'pending');
    if (pending.some(isPlanReviewHeldRow)) {
      const waiting = new Set(roots.flatMap((r) => [r.slug, ...r.heldSlugs]));
      knownWait = roots.every((r) => r.preflightHeld || isPlanReviewHeldRow(projectRows.find((j) => j.slug === r.slug)))
        && pending.every((j) => isPlanReviewHeldRow(j) || waiting.has(j.slug) || (j.preflightHold && typeof j.preflightHold === 'object'));
    }
  }
  return { root, knownWait };
}

function rootBlockingFields(root) {
  return {
    rootBlockingSlug: root?.slug ?? null,
    rootBlockingStatus: root?.status ?? null,
    rootBlockingReason: root?.reason ?? null,
  };
}

/** Toast/log phrase naming the root blocker, or '' when there is none. */
function rootBlockerPhrase(root) {
  if (!root) return '';
  return ` Waiting on ${root.slug} (${root.status}${root.reason ? `: ${root.reason}` : ''}).`;
}

/**
 * reportStarvedProjects(starvedProjects, jobs, launchBlocks) — the per-sweep
 * project_starved WARN + audit (each naming the root blocker), then the
 * bounded escalation. A known wait (starveRootFor) is skipped by both.
 */
function reportStarvedProjects(starvedProjects, jobs = [], launchBlocks = {}, config = undefined) {
  for (const sp of starvedProjects) {
    const { root, knownWait } = starveRootFor(projectRowsFor(jobs, sp.cwd), sp.oldestPendingSlug);
    if (knownWait) continue;
    console.warn(
      `[scheduler] PROJECT STARVED: project=${sp.cwd} pending=${sp.pendingCount} oldest=${sp.oldestPendingSlug} `
      + `waiting=${Math.round(sp.ageMs / 60_000)}m (>= ${Math.round(STARVATION_ESCALATE_MS / 60_000)}m threshold) `
      + `while other projects are running${root ? ` — root blocker ${root.slug} (${root.status}${root.reason ? `: ${root.reason}` : ''})` : ' — check the cross-project fairness rule in pickNextBatch'}`,
    );
    appendAuditEvent('project_starved', {
      cwd: sp.cwd, pendingCount: sp.pendingCount, oldestPendingSlug: sp.oldestPendingSlug, ageMs: sp.ageMs, ...rootBlockingFields(root),
    });
  }
  // Bounded, automated consequence for a starve that outlives the WARN
  // above (PRD: the 2026-09-12 19h Bilko starve had ~115 identical
  // project_starved rows and zero consequence). STARVE_ESCALATION_MS is
  // strictly later than STARVATION_ESCALATE_MS, so this only ever fires on
  // a subset of the rows already reported above — same verdict, no
  // re-derivation.
  runStarveEscalationSweep(starvedProjects, jobs, launchBlocks, config);
}

function runStarveEscalationSweep(starvedProjects, jobs = [], launchBlocks = {}, config = undefined) {
  // The auto-dispatch hold is why nothing dispatches — not a starve to escalate.
  if (currentAutoDispatchHold(config)) return;
  const rootByCwd = new Map();
  const reportable = starvedProjects.filter((sp) => {
    const r = starveRootFor(projectRowsFor(jobs, sp.cwd), sp.oldestPendingSlug);
    rootByCwd.set(sp.cwd, r.root);
    return !r.knownWait;
  });
  const { toEscalate, toClear } = starvation.selectStarveEscalations(reportable, starveEscalated, STARVE_ESCALATION_MS);
  for (const cwd of toClear) starveEscalated.delete(cwd);
  for (const sp of toEscalate) {
    starveEscalated.add(sp.cwd);
    const projectRows = projectRowsFor(jobs, sp.cwd);
    const root = rootByCwd.get(sp.cwd) ?? null;
    const holdReason = starvation.describeStarveHold({ projectRows, launchBlocks, lastTick, lastHoldTick });
    const mins = Math.round(sp.ageMs / 60_000);
    console.error(
      `[scheduler] PROJECT STARVE ESCALATED: project=${sp.cwd} pending=${sp.pendingCount} oldest=${sp.oldestPendingSlug} `
      + `waiting=${mins}m (>= ${Math.round(STARVE_ESCALATION_MS / 60_000)}m escalation threshold), hold reason=${holdReason} — `
      + 'a bounded escalation only; nothing was auto-reset, cancelled, or dispatched',
    );
    appendAuditEvent('project_starve_escalated', {
      cwd: sp.cwd, pendingCount: sp.pendingCount, oldestPendingSlug: sp.oldestPendingSlug, ageMs: sp.ageMs, holdReason, ...rootBlockingFields(root),
    });
    sendIfAlive(mainWindow, 'schedule:stall', {
      message: `Project starved: ${sp.cwd} has ${sp.pendingCount} pending PRD(s), no dispatch for ~${mins}m `
        + `(hold reason: ${holdReason}).${rootBlockerPhrase(root)} Check the Scheduler tab.`,
      total: sp.pendingCount,
      byProject: { [sp.cwd]: { starved: sp.pendingCount } },
    });
  }
}

// ---------- dead-process reaper ----------

// Queue-health sweep cadence: hangs off reapDeadRunningJobs's own cycle
// counter (it already runs once per poll tick) rather than a second timer,
// so its cadence can never drift from the poll cadence or double-fire
// across a backoff reset.
let queueHealthSweepCycle = 0;
const QUEUE_HEALTH_SWEEP_EVERY_N_CYCLES = 20;

// Leftover sweep: stops processes that outlived a finished job (setsid escapees,
// jobs ended across an app restart, no-scope / no-systemd runs). Time-based so
// poll backoff cannot stretch it.
const JOB_LEFTOVER_SWEEP_INTERVAL_MS = 5 * 60_000;
let lastJobLeftoverSweepAt = 0;

/**
 * Order matters: scan /proc BEFORE reading the queue — a process seen in the
 * scan spawned before the read, so the row read afterwards is running or later.
 */
async function runJobLeftoverSweep(deps = {}) {
  const {
    now = Date.now(),
    platform = process.platform,
    scan = () => jobLeftovers.scanJobProcesses(),
    readState = readQueue,
    stop = (procs) => jobLeftovers.stopLeftovers(procs),
  } = deps;
  if (now - lastJobLeftoverSweepAt < JOB_LEFTOVER_SWEEP_INTERVAL_MS) return [];
  if (platform !== 'linux' || process.env.SM_E2E === '1') return [];
  // Fail closed under vitest: the queue is a sandbox with no rows, so every
  // marked process on the real machine would read as ended and get killed.
  // Same rule as assertNotLiveRoot in lib/scheduler/schedulerPaths.cjs.
  if (process.env.VITEST && !deps.scan) return [];
  lastJobLeftoverSweepAt = now;
  const scanned = scan();
  const state = await readState();
  if (!state || state.unreadable || !Array.isArray(state.jobs) || quarantinedCwdSet(state).size > 0) return [];
  const leftovers = jobLeftovers.selectLeftovers({
    scan: scanned, rows: state.jobs, runningSlugs: runningSet, now, selfPid: process.pid,
  });
  for (const { slug, procs } of leftovers) {
    const pids = stop(procs) ?? procs.map((p) => p.pid);
    const comms = [...new Set(procs.map((p) => p.comm))];
    const oldestEtimes = Math.max(...procs.map((p) => p.etimes || 0));
    appendAuditEvent('job_leftovers_stopped', { slug, pids, comms, etimes: oldestEtimes });
    console.log(`[scheduler] job leftovers stopped: ${slug} pids=${pids.join(',')} comms=${comms.join(',')} oldest=${Math.round(oldestEtimes)}s`);
  }
  return leftovers;
}

/**
 * runQueueHealthSweep(jobs) — read-only reporting pass over the queue
 * snapshot reapDeadRunningJobs already read this cycle. Never transitions a
 * job, never archives a PRD, never spawns anything; only logs and appends
 * an audit event for any project with drift worth a human glance.
 */
function runQueueHealthSweep(jobs) {
  try {
    for (const { cwd, neverRan, looksDone, stuck } of computeQueueHealth(jobs)) {
      console.log(`[scheduler] queue-health ${cwd}: ${neverRan} never_ran, ${looksDone} looks-done, ${stuck} stuck`);
      appendAuditEvent('scheduler_queue_health', { cwd, neverRan, looksDone, stuck });
    }
  } catch (e) {
    console.warn('[scheduler] queue-health sweep error', e?.message);
  }
}

// Cross-cycle "already attempted" memory for the branch sweep (PRD 1135) —
// in-memory only, keyed `"<cwd>::<branch>"`: at most one attempt per branch
// per process lifetime. Durability across restarts is the persisted backoff
// state below (PRD 3494), not this set.
const branchSweepAttempted = new Set();
// Fallback backoff state for a project whose ops root cannot be written
// (ephemeral/unprovable cwd) — keyed by cwd, lives for the process only.
const branchSweepBackoffFallback = new Map();
const BRANCH_SWEEP_NEEDS_YOU_APP = 'session-manager';
const BRANCH_SWEEP_BACKOFF_FILE = 'branch-sweep-backoff.json';

/** Persisted backoff file for `cwd` (scheduler namespace), or null when unwritable. */
function branchSweepBackoffFile(cwd) {
  try {
    const file = opsPath(cwd, 'scheduler', BRANCH_SWEEP_BACKOFF_FILE);
    assertOpsWrite(file, 'scheduler');
    return file;
  } catch {
    return null;
  }
}

/**
 * Recover any `sm-job/*` branch left stranded (unmerged, owning row terminal
 * or gone) across every known project — the other half of PRD 1135's
 * invariant alongside the reaper's liveness check above: that check stops
 * NEW stranding, this sweep recovers anything stranded before it (or by a
 * crash the liveness check can't cover). At most one bounded integrateBranch
 * attempt per branch per process lifetime (branchSweepAttempted), gated by a
 * persisted per-(cwd, branch) failure count with exponential backoff
 * (PRD 3494): after BRANCH_SWEEP_MAX_FAILURES failures, or once the owning
 * PRD is skipped/superseded, the branch is given up on — one
 * branch_sweep_gave_up audit row per branch, then one cleanup summary (audit
 * row + Needs-you notice) for the pass that stopped any, never one per boot.
 * Never forces anything, never deletes a branch. Never throws.
 */
async function runBranchSweep(jobs, deps = {}) {
  if (process.env.SM_BRANCH_SWEEP_DISABLE === '1') return;
  const audit = deps.audit ?? appendAuditEvent;
  const store = deps.store ?? needsYouStore;
  const now = deps.now ?? Date.now();
  const stopped = [];
  try {
    for (const cwd of (deps.cwds ?? allProjectCwds())) {
      const file = branchSweepBackoffFile(cwd);
      let state;
      try {
        state = file
          ? await loadBranchSweepBackoff(file)
          : (branchSweepBackoffFallback.get(cwd) ?? emptyBranchSweepBackoffState());
      } catch {
        state = emptyBranchSweepBackoffState();
      }
      let sweep;
      try {
        sweep = await sweepStrandedJobBranches({
          cwd, jobs, attemptedBranches: branchSweepAttempted, backoff: { state, now },
        });
      } catch (e) {
        console.warn(`[scheduler] branch sweep error for ${cwd}`, e?.message);
        continue;
      }
      for (const r of sweep.results) {
        if (r.action === 'integrated') {
          console.log(`[scheduler] branch-sweep: merged stranded branch ${r.branch} into ${cwd} HEAD`);
          audit('branch_sweep_integrated', { cwd, branch: r.branch, slug: r.slug });
        } else if (r.action === 'conflict') {
          console.warn(`[scheduler] branch-sweep: ${r.branch} could not be integrated (failure ${r.failures}): ${r.integration?.reason}`);
          audit('branch_sweep_conflict', {
            cwd, branch: r.branch, slug: r.slug, reason: r.integration?.reason, failures: r.failures,
          });
          if (r.slug) {
            await mutate((s) => {
              const j = s.jobs.find((x) => x.slug === r.slug);
              if (j) j.strandedBranch = r.branch;
            });
          }
        }
      }
      const gaveUp = takeUnreportedGiveUps(state);
      for (const g of gaveUp) {
        console.warn(`[scheduler] branch-sweep: gave up on ${g.branch} in ${cwd} (${g.reason}); branch left in place`);
        audit('branch_sweep_gave_up', { cwd, branch: g.branch, slug: g.slug, reason: g.reason, failures: g.failures });
        stopped.push({ cwd, ...g });
      }
      if (sweep.changed || gaveUp.length) {
        if (file) {
          try {
            await saveBranchSweepBackoff(file, state);
          } catch (e) {
            console.warn(`[scheduler] branch sweep backoff save failed for ${cwd}`, e?.message);
          }
        } else {
          branchSweepBackoffFallback.set(cwd, state);
        }
      }
    }
    if (stopped.length) await reportBranchSweepGaveUp(stopped, { audit, store, now });
  } catch (e) {
    console.warn('[scheduler] branch sweep error', e?.message);
  }
}

/**
 * One cleanup summary for the branches a sweep pass stopped retrying: a
 * branch_sweep_cleanup_summary audit row plus one Needs-you notice. Only
 * called for a pass that newly gave up on something, so a reboot with nothing
 * new reports nothing.
 */
async function reportBranchSweepGaveUp(stopped, { audit, store, now }) {
  const lines = stopped.map((s) => `${s.cwd}: ${s.branch} (${s.reason})`);
  audit('branch_sweep_cleanup_summary', {
    count: stopped.length,
    branches: stopped.map((s) => ({ cwd: s.cwd, branch: s.branch, slug: s.slug, reason: s.reason })),
  });
  const head = 'Stopped retrying these sm-job branches (conflicted 3 times or their PRD was skipped/superseded). '
    + 'Nothing was deleted — merge or delete each by hand:\n';
  let why = head + lines.join('\n');
  if (why.length > 1000) why = `${why.slice(0, 980)}\n… (${stopped.length} total)`;
  try {
    const result = await store.postNeedsYou({
      app: BRANCH_SWEEP_NEEDS_YOU_APP,
      id: `branch-sweep-gave-up-${now}`,
      title: `Branch sweep gave up on ${stopped.length} stranded branch${stopped.length === 1 ? '' : 'es'}`,
      why,
    });
    if (result?.changed && mainWindow) sendIfAlive(mainWindow, 'needsYou:changed', {});
  } catch (e) {
    console.error('[scheduler] branch-sweep cleanup Needs-you post failed', e?.message ?? e);
  }
}

/**
 * Scan running jobs, identify those whose claude process is provably dead OR
 * whose spawn never got far enough to record a runtime.pid in the first
 * place, and finalize them to completed/failed by reading the run log.
 * Called once per poll cycle. A job whose pid is alive (claudePidAlive) is
 * always skipped. A pidless job younger than PIDLESS_SPAWN_GRACE_MS is
 * skipped too (spawn may still be mid-flight) — see selectReapableJobs for
 * the full predicate. Exported so unit tests can invoke it directly.
 */
// Adopted-run supervision (see lib/scheduler/adoptedRunSupervisor.cjs). In-memory by
// design: the supervisors die with this process, and the next boot re-arms.
const adoptedSupervisors = new Map();

/** Pid of a boot-time running row via the same ladder isBootRowAlive uses:
 * supervisor record → runtime.pid → pid spawned per the run log. */
function bootRowPid(j, logPathOf) {
  const runDir = j.runId ? path.join(schedulerPaths.runsDir(), j.runId) : null;
  const record = runDir ? supervisorRecord.readSupervisorRecord(runDir, j.slug) : null;
  return record?.pid || j.runtime?.pid || readSpawnedPidFromLog(logPathOf(j)) || null;
}

function signalAdoptedGroup(pgid, signal, pid) {
  if (!killTree(pgid, signal)) killTree(pid, signal);
}

async function superviseAdoptedRunsPass(jobs) {
  try {
    const rows = jobs || (await readQueue()).jobs;
    const runDirOf = (j) => (j.runId ? path.join(schedulerPaths.runsDir(), j.runId) : null);
    return await adoptedRunSupervisor.superviseAdoptedRuns(rows, {
      registry: adoptedSupervisors,
      runDir: runDirOf,
      readRecord: supervisorRecord.readSupervisorRecord,
      lease: quietMachineLease,
      markSupervised: async (row) => {
        await mutate((s) => {
          const j = s.jobs.find((x) => x.slug === row.slug);
          if (j && j.status === 'running' && (j.runId ?? null) === (row.runId ?? null)) j.supervisedAt = new Date().toISOString();
        });
      },
      makeDeps: (row, record) => {
        const logPath = path.join(runDirOf(row), `${row.slug}.log`);
        return {
          logPath,
          statLogMtimeMs: readLogMtimeMs,
          pidAlive: claudePidAlive,
          identityOf: procIdentityOf,
          isDifferentProcess,
          killGroup: signalAdoptedGroup,
          // Stamped BEFORE the signal so reapDeadRunningJobs, which finalizes
          // the row once the process is gone, always sees why it died.
          stampKill: async (kind, reason) => {
            await mutate((s) => {
              const j = s.jobs.find((x) => x.slug === row.slug);
              if (j && j.status === 'running' && (j.runId ?? null) === (row.runId ?? null)) {
                j.adoptedKill = { watchdog: kind, reason, at: new Date().toISOString() };
              }
            });
            try { fs.appendFileSync(logPath, `\n[scheduler] adopted-run ${kind} watchdog: ${reason}\n`); } catch { /* best-effort */ }
          },
          log: (msg) => console.log(`[scheduler] ${row.slug}: ${msg}`),
          checkIntervalMs: IDLE_CHECK_INTERVAL_MS,
          sigkillAfterMs: POST_RESULT_KILL_MS,
          defaultMaxDurationMs: MAX_JOB_DURATION_MS,
        };
      },
    });
  } catch (e) {
    console.warn('[scheduler] adopted-run supervision pass failed', e?.message);
    return [];
  }
}

// A dead-pid row whose spawnJob() is still in flight (slug in runningSet) is
// mid-finalize: integrating its sm-job branch, then writing the terminal row.
// Reaping it races that merge (family-frame 137, 2026-10-10). The bound keeps
// a wedged spawnJob from shielding its row forever — past it, reap as before.
const FINALIZE_OWNERSHIP_MAX_MS = 30 * 60_000;
const finalizeOwnedSince = new Map();
function spawnJobStillFinalizing(slug, now) {
  if (!runningSet.has(slug)) return false;
  if (!finalizeOwnedSince.has(slug)) finalizeOwnedSince.set(slug, now);
  return now - finalizeOwnedSince.get(slug) < FINALIZE_OWNERSHIP_MAX_MS;
}

async function reapDeadRunningJobs() {
  try {
    // Do NOT gate on runningSet: spawnJob()'s finally block unconditionally
    // deletes a job's slug from runningSet even when the preceding completion
    // mutate() threw and was swallowed, leaving queue.json stuck at
    // status:"running" with no slug left in runningSet to trigger reconciliation.
    // queue.json is the source of truth for which jobs are actually running.
    const state = await readQueue();
    // A quarantined shard's rows never loaded; the filter is defence in depth
    // so a reap can never terminalize a row of a project we cannot persist.
    const reapSkip = quarantinedCwdSet(state);
    if (reapSkip.size > 0) state.jobs = state.jobs.filter((j) => !reapSkip.has(j.cwd));
    // Shared by the log-evidence injections below and the reapable-processing
    // loop further down — same `j.runId` → run log path formula either way.
    const logPathForJob = (j) => (j?.runId ? path.join(schedulerPaths.runsDir(), j.runId, `${j.slug}.log`) : null);
    const { reapable, warnings, recovered } = selectReapableJobs(state.jobs, Date.now(), {
      pidAlive: claudePidAlive,
      grace: PIDLESS_SPAWN_GRACE_MS,
      findLiveProcess: (j) => findLiveProcessForJob(j, {
        worktreeDir: jobWorktree.worktreeDirFor(j.cwd || state.config?.defaultCwd || DEFAULT_PROJECT_CWD, j.slug),
      }),
      getLogPid: (j) => readSpawnedPidFromLog(logPathForJob(j)),
      getLogMtimeMs: (j) => readLogMtimeMs(logPathForJob(j)),
      logFreshWindowMs: IDLE_OUTPUT_KILL_MS,
      finalizeOwned: (j) => spawnJobStillFinalizing(j.slug, Date.now()),
      loopInFlight: (j) => missionsInFlight.has(j.slug),
    });
    for (const slug of finalizeOwnedSince.keys()) {
      if (!runningSet.has(slug)) finalizeOwnedSince.delete(slug);
    }
    for (const w of warnings) {
      console.warn(`[scheduler] reapDeadRunningJobs: ${w.reason} slug=${w.slug} — leaving row alone`);
    }

    // A pidless row whose process was proven alive by the /proc liveness
    // scan must never be terminalized (2026-09-06 incident — see
    // findLiveProcessForJob's header). Re-stamp the recovered pid so future
    // cycles see it as an ordinary live-pid row, and stop here for it.
    if (recovered.length) {
      await mutate(async (s) => {
        for (const r of recovered) {
          const idx = s.jobs.findIndex((x) => x.slug === r.slug);
          if (idx < 0 || s.jobs[idx].status !== 'running') continue;
          s.jobs[idx].runtime = { ...(s.jobs[idx].runtime || {}), pid: r.pid };
        }
      });
      for (const r of recovered) {
        console.log(`[scheduler] reapDeadRunningJobs: pid=${r.pid} recovered by /proc liveness scan for slug=${r.slug} — row stays running`);
        appendAuditEvent('job_pid_recovered_by_liveness_scan', { slug: r.slug, pid: r.pid });
      }
    }

    const dead = [];
    const deadMissions = [];
    for (const { slug, pid, pidless, reason, failureOverride } of reapable) {
      const j = state.jobs.find((x) => x.slug === slug);
      const logPath = logPathForJob(j);
      // Absent/empty run dir → classifyRunOutcome finds no result event →
      // 'no_result' → non-success below → filed as failed, never completed.
      const outcome = logPath ? classifyRunOutcome(logPath) : 'unknown';
      // A rate-limited maker takes the path below: it pauses the queue, then resets the row.
      if (isUnfinishedMission(j) && outcome !== 'rate_limited') {
        deadMissions.push({ slug, runId: j.runId ?? null, outcome });
        continue;
      }
      // A pidless reap means the spawn never got far enough to record a
      // pid — the gate could not possibly have run. But `never_ran` is only
      // a true claim when the run dir produced no log output at all; a log
      // with real content proves the job DID run (see
      // resolvePidlessGateOutcome's header).
      // A pidless row was stamped with the runId of whatever batch dir
      // tickQueue handed its dispatch (pickRunDir's header: "tickQueue hands
      // ONE shared batch dir to every spawnJob in the batch") BEFORE the
      // spawn that never completed — so that dir may hold nothing of this
      // slug's own, or only a sibling's `<other-slug>.log` from the same
      // batch. logHasOutput's own existsSync+size check is exactly "does
      // THIS slug have any artifact in there" — reused rather than
      // re-derived so a phantom link never survives the reap.
      const hasOwnArtifact = pidless ? logHasOutput(logPath) : true;
      const gateOutcome = pidless ? resolvePidlessGateOutcome(outcome, hasOwnArtifact) : resolveReapGateOutcome(outcome, extractResultTextFromLog(logPath));
      dead.push({ slug, pid, outcome, gateOutcome, pidless, reason, logPath, noOwnArtifact: pidless && !hasOwnArtifact, failureOverride });
    }

    queueHealthSweepCycle += 1;
    if (queueHealthSweepCycle % QUEUE_HEALTH_SWEEP_EVERY_N_CYCLES === 0) {
      runQueueHealthSweep(state.jobs);
      await runBranchSweep(state.jobs);
    }

    runJobLeftoverSweep().catch((e) => console.warn('[scheduler] job leftover sweep error', e?.message));

    if (deadMissions.length) {
      await mutate((s) => {
        for (const { slug, runId, outcome } of deadMissions) {
          const row = s.jobs.find((x) => x.slug === slug);
          if (!row || row.status !== 'running' || (row.runId ?? null) !== runId) continue;
          if (!requeueMissionRow(row, `reaped: the mission's maker is gone (outcome=${outcome}), re-queued`, 'reapDeadRunningJobs:mission')) continue;
          runningSet.delete(slug);
          if (row.quietMachine === true) quietMachineLease.release(slug);
          console.log(`[scheduler] reaped mission slug=${slug} outcome=${outcome} — back to pending, nothing landed`);
          appendAuditEvent('mission_requeued_by_reaper', { slug, cwd: row.cwd ?? null, outcome });
        }
      });
      if (dead.length === 0) {
        await broadcast({ flush: true });
        tickQueue().catch(() => {});
      }
    }

    if (dead.length === 0) return;

    // A rate-limited death is retryable, not terminal — mirror spawnJob's own
    // live-process handling (PRD 1117) exactly: engage the SAME setPaused
    // pause here too. Skipping this would reset the row to 'pending' but
    // leave dispatch unpaused, so the next tick immediately re-fires it into
    // the same still-active rate limit — the spin loop this PRD exists to
    // stop. Done once, outside mutate(), before finalizing any row below.
    if (dead.some((d) => d.outcome === 'rate_limited')) {
      // Same rationale as spawnJob's own rateLimited branch: a dead-process
      // reap that classifies as rate-limited is just as much an executor-
      // observed 429 as a live one, and must open the same shared circuit.
      billing.usageCircuit.recordFailure('executor_429');
      const triggering = dead.find((d) => d.outcome === 'rate_limited');
      const billingReading = await billingReadingForPause();
      const billingResetIso = billingReading.resetsAt;
      const pauseThreshold = bindingWindowPauseThreshold(state.config?.utilizationThreshold, billingReading, Date.now(), state.config?.utilizationProRate === true);
      const resetIso = resolveRateLimitPauseReset(triggering.logPath, billingResetIso, Date.now(), { billingUtilization: cachedUtilization, threshold: pauseThreshold });
      if (resetIso == null) logBillingResetRejected(billingResetIso, cachedUtilization, pauseThreshold);
      const triggeringRow = triggering ? state.jobs.find((x) => x.slug === triggering.slug) : null;
      const observedAtMs = triggeringRow?.startedAt ? Date.parse(triggeringRow.startedAt) : null;
      // Same rapid-repeat circuit breaker spawnJob's own res.rateLimited
      // branch drives (see consecutiveRapidRateLimitsBySlug above) — a
      // process that gets rate-limited and then dies without spawnJob's own
      // branch ever running is reconciled HERE instead, and must feed the
      // same counter or a stale/wrong resumeAt could keep re-clearing this
      // path's "fresh" pause every reap cycle with no hard cap ever engaging.
      const durationMs = Number.isFinite(observedAtMs) ? Date.now() - observedAtMs : Infinity;
      const prevCount = consecutiveRapidRateLimitsBySlug.get(triggering.slug) || 0;
      const nextCount = nextRapidRateLimitCount(prevCount, { rateLimited: true, durationMs });
      consecutiveRapidRateLimitsBySlug.set(triggering.slug, nextCount);
      const forceHardPause = nextCount >= CONSECUTIVE_RAPID_RATE_LIMIT_THRESHOLD;
      if (forceHardPause) {
        console.log(`[scheduler] ${triggering.slug}: ${nextCount} consecutive rate-limited dispatches under ${RAPID_RATE_LIMIT_WINDOW_MS / 1000}s each (reaped) — engaging hard pause`);
      }
      await setPaused('rate_limit', resetIso, { observedAt: observedAtMs, force: forceHardPause });
    }

    // Prove integration BEFORE entering mutate() (PRD 1133): the check below
    // shells out to git — including a full `git fetch --all --prune` (up to
    // 20s) via computeCommittedDuringRun's committedInWindow, plus up to two
    // 2s retry sleeps when nothing landed — for every dead job that needs the
    // in-place fallback. mutate() serializes through ONE global mutateTail
    // promise chain shared by every project's dispatch/admin/cancel mutation,
    // same reason the rate-limit handling above already runs outside it — so
    // doing this git work inside the mutate() callback would stall the whole
    // scheduler's queue writes for the sum of these calls across every dead
    // job in the batch (e.g. an app-restart reap that dead-letters several
    // running jobs at once).
    const integrationResults = new Map();
    for (const d of dead) {
      if (d.outcome !== 'success') continue;
      const row = state.jobs.find((x) => x.slug === d.slug);
      if (!row) continue;
      const rowCwd = row.cwd || state.config?.defaultCwd || DEFAULT_PROJECT_CWD;
      if (!gitTreeGuard.isGitRepoSync(rowCwd)) continue;
      const branch = jobWorktree.branchNameFor(d.slug);
      // Reconcile the worktree's real HEAD into the branch first: a detached
      // commit would otherwise leave the branch unmoved and read as integrated.
      let headReconcile = null;
      const wtDir = row.runtime?.cwd;
      if (typeof wtDir === 'string' && wtDir && wtDir !== rowCwd && fs.existsSync(wtDir)) {
        try {
          headReconcile = await jobWorktree.reconcileWorktreeHead({ cwd: rowCwd, dir: wtDir, branch, key: d.slug });
        } catch { headReconcile = null; }
      }
      // The branch's fork point bounds the landed-content proof (and the
      // integration below) to the job's own commits, so a base rebased while
      // the run was adopted never reads the base's rewritten commits as work.
      const forkSha = await jobWorktree.resolveForkSha({ cwd: rowCwd, branch, recorded: row.worktreeForkSha || null });
      const integrated = await gitTreeGuard.isBranchAlreadyIntegrated(rowCwd, branch, forkSha);
      const headNow = await gitTreeGuard.gitHead(rowCwd);
      const guardHeadBeforeVal = row.guardHeadBefore || null;
      let landedCommit = null;
      let notLandedInfo = null;
      let effectiveSuccess = true;
      let integrationDetail = null;
      // The boot sweep runs before this reaper and removes the worktree, pinning
      // its unique commits; the branch then sits at the fork point and reads as
      // integrated. Consult the job's own pins so that case parks instead.
      const startedMs = Date.parse(row.startedAt);
      let strandedPins = [];
      try {
        strandedPins = await jobWorktree.listStrandedPins({
          cwd: rowCwd, key: d.slug, sinceMs: Number.isFinite(startedMs) ? startedMs : 0,
        });
      } catch { strandedPins = []; }
      // Commit-guard evidence for a worktree run (PRD 2892): an sm-job branch
      // that never left its base reads as integrated, so a zero-commit run
      // with real uncommitted work (Bilko 1685) would otherwise complete.
      // Mirrors finalizeJobWorktree: salvage first, then drop carried WIP the
      // run left byte-identical, then pin the work before the checkout goes.
      let dirt = null;
      let salvagePatch = null;
      let uncommittedSnapshot = null;
      let runMadeCommit = null;
      const hasCheckout = integrated !== null && typeof wtDir === 'string' && wtDir && wtDir !== rowCwd && fs.existsSync(wtDir);
      if (hasCheckout) {
        try {
          const raw = await gitTreeGuard.uncommittedChanges(wtDir);
          if (Array.isArray(raw)) {
            dirt = stripAppOwnedChurn(raw);
            if (dirt.length && Array.isArray(row.carriedPaths) && row.carriedPaths.length) {
              const same = new Set(await jobWorktree.unchangedCarriedPaths({ cwd: rowCwd, dir: wtDir, paths: row.carriedPaths }));
              if (same.size) dirt = dirt.filter((p) => !same.has(p));
            }
          }
          if (dirt && dirt.length) {
            if (row.runId) {
              const salvagePath = path.join(schedulerPaths.runsDir(), row.runId, `${d.slug}.uncommitted.patch`);
              const salvage = await jobWorktree.salvageJobWorktreeDiff({ dir: wtDir, outFile: salvagePath });
              if (salvage && salvage.ok) {
                salvagePatch = salvagePath;
                console.log(`[scheduler] reapDeadRunningJobs: salvaged ${salvage.bytes} byte(s) of uncommitted worktree diff for ${d.slug} to ${salvagePath}`);
              }
            }
            const snap = await jobWorktree.snapshotUncommittedWork({ cwd: rowCwd, dir: wtDir, key: d.slug });
            if (snap && snap.sha && snap.ref) uncommittedSnapshot = { sha: snap.sha, ref: snap.ref };
            else if (snap && snap.error) console.error(`[scheduler] reapDeadRunningJobs: uncommitted snapshot failed for ${d.slug}: ${snap.error}`);
          }
        } catch (e) {
          console.error(`[scheduler] reapDeadRunningJobs: worktree salvage failed for ${d.slug}`, e);
        }
        const commitCount = await jobWorktree.worktreeRunCommitCount({ dir: wtDir });
        if (commitCount >= 0) {
          runMadeCommit = commitCount > 0
            || headReconcile?.action === 'fast-forwarded'
            || headReconcile?.action === 'diverged'
            || strandedPins.length > 0;
        }
      }
      const pinVerdict = headReconcile?.action === 'diverged'
        ? null
        : gitTreeGuard.strandedCommitVerdict({ worktreeHead: { stranded: strandedPins }, landedCommit: null });
      if (headReconcile?.action === 'diverged') {
        effectiveSuccess = false;
        notLandedInfo = {
          verdict: 'run_commit_not_landed',
          reason: `worktree HEAD ${headReconcile.finalHead} diverged from ${branch}; commit pinned at ${headReconcile.pinnedRef || 'no ref'} — never landed`,
        };
      } else if (pinVerdict) {
        effectiveSuccess = false;
        notLandedInfo = { verdict: pinVerdict.verdict, reason: pinVerdict.reason };
      } else if (integrated === null) {
        // No sm-job/<slug> branch — an in-place run (or worktree isolation
        // disabled). Prove landing via the exact same HEAD-advance evidence
        // the live commit-guard already uses — reused, not re-derived.
        const committed = await gitTreeGuard.computeCommittedDuringRun(
          rowCwd, guardHeadBeforeVal, headNow, row.startedAt, new Date().toISOString(),
        );
        if (committed) {
          if (guardHeadBeforeVal && headNow && headNow !== guardHeadBeforeVal) landedCommit = headNow;
          // In-place fix-plan landing guard, reap flavour (same decision as
          // spawnJob's in-place branch): commits already landed, so park.
          if (resolveIsFixPlan(d.slug, row.isFixPlan)) {
            const outcome = await module.exports.inPlaceFixGuardOutcome({
              cwd: rowCwd,
              headBefore: guardHeadBeforeVal,
              headNow,
              committed: true,
              ownShas: [],
              siblingOverlap: false,
              pathsForCommits: (sha) => gitChangedPaths({ cwd: rowCwd, branch: sha, forkSha: `${sha}^` }),
            });
            const decision = guardOutcomeToDecision(outcome);
            if (decision) {
              const widenUnavailable = decision.unavailable ? (decision.error || 'unknown error') : null;
              const tail = decision.landedShas.length ? ` — landed in place at ${decision.landedShas.map((x) => String(x).slice(0, 7)).join(', ')} — revert or approve` : '';
              effectiveSuccess = false;
              notLandedInfo = { verdict: 'sandbox_widen_refused', reason: (widenUnavailable ? `sandbox check unavailable: ${widenUnavailable}` : describeSandboxWiden(decision.sandboxWidenPaths)) + tail };
              if (widenUnavailable) appendAuditEvent('sandbox_widen_check_unavailable', { slug: d.slug, cwd: rowCwd, error: widenUnavailable, source: 'reap-in-place' });
              else appendAuditEvent('fix_plan_sandbox_widen_landed_in_place', { slug: d.slug, cwd: rowCwd, shas: decision.landedShas, paths: decision.sandboxWidenPaths, source: 'reap' });
              integrationResults.set(d.slug, { effectiveSuccess, landedCommit, notLandedInfo, dirt, salvagePatch, uncommittedSnapshot, integrationDetail, sandboxWidenPaths: decision.sandboxWidenPaths, sandboxWidenUnavailable: widenUnavailable, inPlaceWidenShas: decision.landedShas });
              continue;
            }
          }
        } else {
          effectiveSuccess = false;
          notLandedInfo = {
            verdict: 'reaped_without_integration',
            reason: 'no commit landed during the run window — HEAD never advanced',
          };
        }
      } else if (integrated === true) {
        if (guardHeadBeforeVal && headNow && headNow !== guardHeadBeforeVal) landedCommit = headNow;
        // spawnJob's commit guard, applied to the adopted run (PRD 2892). A
        // -1 commit count or a missing checkout (runMadeCommit null) or an
        // unreadable status (dirt null) keeps the pre-guard behaviour.
        if (runMadeCommit !== null && dirt !== null) {
          const guardVerdict = commitGuardVerdict({
            newlyDirty: dirt,
            siblingRunning: false,
            ranInWorktree: true,
            jobSelfCommitted: runMadeCommit,
            legitimateNoOp: false,
            isFixPlanJob: resolveIsFixPlan(d.slug, row.isFixPlan),
            artifactVerified: isArtifactOnlyDeclaration(row),
            verifyResult: null,
            salvagePatch,
          });
          if (guardVerdict) {
            const satisfyingCommits = guardVerdict.verdict === 'silent_no_op'
              ? await findSatisfyingCommitOnMain(row)
              : [];
            const finalVerdict = resolveCommitGuardOutcome(guardVerdict, satisfyingCommits, { slug: row.slug, jobs: satisfyingCommits.length ? (await readQueue()).jobs : [] });
            if (finalVerdict.verdict !== 'already_satisfied_on_main') {
              effectiveSuccess = false;
              landedCommit = null;
              notLandedInfo = { verdict: finalVerdict.verdict, reason: finalVerdict.reason };
              console.log(`[scheduler] reapDeadRunningJobs commit-guard: ${d.slug} ${finalVerdict.verdict} → needs_review`);
            } else {
              console.log(`[scheduler] reapDeadRunningJobs already-satisfied-on-main: ${d.slug} → completed (${finalVerdict.satisfyingSha})`);
            }
          }
        }
      } else if (d.gateOutcome === 'passed') {
        // Branch still holds work HEAD lacks, and the run printed its own
        // SCHEDULER_VERDICT: PASS line (resolveReapGateOutcome): land it now,
        // fork-bounded, exactly as finalizeJobWorktree would have (Bilko PRD
        // 1716 committed, passed, and was parked only because its scheduler
        // restarted). Git work stays here, outside mutate(). Dirt was already
        // salvaged/snapshotted above. A fix plan's sandbox-widen change is
        // never landed here either (same guard as finalizeJobWorktree).
        const widenCheck = await fixBranchSandboxWidenPaths({ job: { slug: d.slug, isFixPlan: row.isFixPlan }, cwd: rowCwd, branch, forkSha, baseBranch: row.worktreeBaseBranch || null, source: 'reap' });
        const widenHits = widenCheck.paths;
        if (widenHits.length || widenCheck.unavailable) {
          effectiveSuccess = false;
          landedCommit = null;
          const widenUnavailable = widenCheck.unavailable ? (widenCheck.error || 'unknown error') : null;
          notLandedInfo = { verdict: 'sandbox_widen_refused', reason: widenUnavailable ? `sandbox check unavailable: ${widenUnavailable}` : describeSandboxWiden(widenHits) };
          if (!widenUnavailable) {
            console.error(`[scheduler] reapDeadRunningJobs: fix plan ${d.slug} changes sandbox environment ${widenHits.join(', ')} — not integrating; branch ${branch} kept`);
            appendAuditEvent('fix_plan_sandbox_widen_refused', { slug: d.slug, cwd: rowCwd, branch, paths: widenHits, source: 'reap' });
          }
          integrationResults.set(d.slug, { effectiveSuccess, landedCommit, notLandedInfo, dirt, salvagePatch, uncommittedSnapshot, integrationDetail, sandboxWidenPaths: widenHits, sandboxWidenUnavailable: widenUnavailable });
          continue;
        }
        const integration = await jobWorktree.integrateJobBranch({
          cwd: rowCwd,
          branch,
          slug: d.slug,
          carriedPaths: row.carriedPaths || [],
          baseBranch: row.worktreeBaseBranch || undefined,
          forkSha,
        });
        integrationDetail = integration;
        if (integration && integration.ok) {
          landedCommit = integration.sha || (await gitTreeGuard.gitHead(rowCwd)) || null;
          notLandedInfo = null;
          effectiveSuccess = true;
          const checkoutDir = typeof wtDir === 'string' && wtDir && wtDir !== rowCwd && fs.existsSync(wtDir) ? wtDir : undefined;
          await jobWorktree.cleanupJobWorktree({ cwd: rowCwd, dir: checkoutDir, branch, keepBranch: false });
          console.log(`[scheduler] reapDeadRunningJobs: integrated ${branch} for PASS run ${d.slug} → ${landedCommit || 'HEAD'}`);
        } else {
          effectiveSuccess = false;
          const failure = (integration && integration.reason) || 'integration failed';
          notLandedInfo = {
            verdict: 'worktree_integration_failed',
            reason: worktreeIntegrationVerdict({ failure, detail: integration, slug: d.slug }).reason,
          };
          console.log(`[scheduler] reapDeadRunningJobs: integration of ${branch} failed for ${d.slug}: ${failure}`);
        }
      } else {
        // Branch still holds commits never merged into rowCwd's HEAD and the
        // run printed no PASS line of its own — the PRD 1118 shape. Land only
        // on the run's own PASS line (above); otherwise park for review,
        // naming the branch so the work is easy to find and land by hand or
        // via mechanical recovery.
        effectiveSuccess = false;
        notLandedInfo = {
          verdict: 'reaped_without_integration',
          reason: `worktree branch ${branch} still holds unintegrated work — never merged into ${rowCwd}`,
        };
      }
      integrationResults.set(d.slug, { effectiveSuccess, landedCommit, notLandedInfo, dirt, salvagePatch, uncommittedSnapshot, integrationDetail });
    }

    // Evidence-before-failure guard for a row about to be stamped 'failed'
    // (this PRD — job 1192 shipped a real 3-file commit and was still
    // reaped 'failed' because this check did not exist): a `landedCommit`
    // already recorded on the row is only ever stamped from an actual HEAD
    // advance or a proven branch-integration (jobLandedCommitThisRun / the
    // dead-pid integration proof above / the dispatch-time sidecar
    // backfill) — never speculative — but it can still be STALE by the time
    // this row is reaped (the branch it named could have been force-pushed
    // over, or the row could be carrying a sidecar-backfilled sha from a
    // run that was later discarded). git-resolving it here is what turns
    // "the field is non-empty" into "this sha is a real commit in this
    // repo right now". Computed OUTSIDE mutate() for the same reason
    // integrationResults is above: git spawn work must never run inside
    // mutate()'s single global serialization chain.
    //
    // Scoped to exactly the rows that would otherwise fall through to
    // 'failed' below: a 'success' outcome is already resolved by
    // integrationResults above (never reaches 'failed'), a rate-limited
    // death is retryable and never terminal, and a pidless row that already
    // carries a `failureOverride` (PRD 1173) is already diverted to
    // needs_review — this gate must never re-litigate either of those.
    const landedCommitEvidence = new Map();
    // Each row's evidence check is an independent read-only `git cat-file`/
    // `git log` pair with no shared mutable state between iterations, so
    // this runs the whole dead-job batch concurrently rather than one
    // dispatch's git-spawn latency at a time.
    await Promise.all(dead.map(async (d) => {
      const row = state.jobs.find((x) => x.slug === d.slug);
      const adoptedBudgetKill = row?.adoptedKill?.watchdog === 'budget';
      if (d.outcome === 'rate_limited' || (d.outcome === 'success' && !adoptedBudgetKill)) return;
      if (d.pidless && d.failureOverride) return;
      if (!row?.landedCommit) return;
      const rowCwd = row.cwd || state.config?.defaultCwd || DEFAULT_PROJECT_CWD;
      const resolved = await resolveLandedCommitEvidence(rowCwd, row.landedCommit, row.startedAt);
      if (resolved) landedCommitEvidence.set(d.slug, row.landedCommit);
    }));

    const budgetKillSettleSnapshots = [];
    await mutate(async (s) => {
      for (const { slug, pid, outcome, gateOutcome, pidless, reason, noOwnArtifact, failureOverride } of dead) {
        const idx = s.jobs.findIndex((x) => x.slug === slug);
        if (idx < 0 || s.jobs[idx].status !== 'running') continue; // race guard
        const rateLimited = outcome === 'rate_limited';
        const success = outcome === 'success';
        if (!rateLimited) consecutiveRapidRateLimitsBySlug.delete(slug);

        // Best-effort in-place leftover computation: a job whose owning
        // process vanished without spawnJob()'s own finally block ever
        // running (the exact case this reaper exists for) never got that
        // block's salvage OR leftover-attribution pass either. Only
        // attempted when the row carries a persisted pre-run baseline
        // (guardBaseline, persisted by spawnJob at dispatch — see there).
        // With no baseline there is no safe way to tell this job's own dirt
        // from a human's or a sibling's pre-existing WIP, so this skips
        // rather than ever dumping/attributing the whole tree.
        let deltaPaths = null;
        if (Array.isArray(s.jobs[idx].guardBaseline) && s.jobs[idx].runId) {
          try {
            const rowCwd = s.jobs[idx].cwd || s.config?.defaultCwd || DEFAULT_PROJECT_CWD;
            const after = await gitTreeGuard.uncommittedChanges(rowCwd);
            if (after) {
              const baseSet = new Set(s.jobs[idx].guardBaseline);
              deltaPaths = after.filter((p) => !baseSet.has(p));
              if (deltaPaths.length) {
                const salvagePath = path.join(schedulerPaths.runsDir(), s.jobs[idx].runId, `${slug}.uncommitted.patch`);
                const salvage = await jobWorktree.salvageJobDirtyDelta({ cwd: rowCwd, paths: deltaPaths, outFile: salvagePath });
                if (salvage && salvage.ok) {
                  s.jobs[idx].salvagePatch = salvagePath;
                  console.log(`[scheduler] reapDeadRunningJobs: salvaged ${salvage.bytes} byte(s) of uncommitted in-place diff for ${slug} to ${salvagePath}`);
                }
              }
            }
          } catch (e) {
            console.error(`[scheduler] reapDeadRunningJobs: in-place salvage failed for ${slug}`, e);
          }
        }
        // Prove integration before this reap is allowed to say 'completed'
        // (PRD 1133): a reaped job's owning process vanished before
        // spawnJob's own post-run integration/commit-guard ever ran, so
        // 'outcome=success' alone (a clean result event in the log) is not
        // proof anything actually landed — the two live incidents this PRD
        // exists for (1118, starry-night-ships 224) both had exactly that
        // shape. Only evaluated for a genuinely successful, non-rate-limited
        // outcome; a non-git cwd (isGitRepoSync false) skips this entirely,
        // preserving today's behaviour exactly. The actual git work already
        // ran ABOVE, before this mutate() call, into integrationResults — see
        // that block's own header comment for why it must not run in here.
        let effectiveSuccess = success;
        let landedCommit = null;
        let notLandedInfo = null;
        if (success && !rateLimited) {
          const ir = integrationResults.get(slug);
          if (ir) {
            effectiveSuccess = ir.effectiveSuccess;
            landedCommit = ir.landedCommit;
            notLandedInfo = ir.notLandedInfo;
          }
        }
        // Evidence-before-failure guard for the pidless-reap path (PRD 1173):
        // a pidless reap about to stamp 'failed' purely because runtime.pid
        // was never recorded must first check whether this row already
        // carries a landedCommit from an earlier dispatch of the same slug
        // (landedCommit survives a reset — see the comment near
        // resetJobFields). Diverted to needs_review, never silently
        // 'completed' — see resolvePidlessFailureOverride's header in
        // reaperHelpers.cjs for why needs_review is the correct destination.
        // Scoped strictly to the pidless branch: dead-pid and rate-limited
        // rows are untouched, and a pidless row that already resolved to
        // effectiveSuccess/notLandedInfo above is left alone too.
        if (pidless && !effectiveSuccess && !rateLimited && !notLandedInfo && failureOverride) {
          notLandedInfo = { verdict: failureOverride.verdict, reason: failureOverride.reason };
        }
        // An adopted run the budget watchdog killed (adoptedKill, stamped
        // before the signal) parks exactly like a native budget kill: the
        // shared classifyBudgetKill decides, and it wins over success/failure.
        const adoptedBudgetKill = rateLimited ? null : budget.classifyBudgetKill({
          killedByWatchdog: s.jobs[idx].adoptedKill?.watchdog,
          budgetKillReason: s.jobs[idx].adoptedKill?.reason,
        }, landedCommitEvidence.get(slug) || null);
        if (adoptedBudgetKill) {
          effectiveSuccess = false;
          notLandedInfo = { verdict: 'budget_exceeded', reason: adoptedBudgetKill.reason };
        }

        const leftoverSuffix = deltaPaths && deltaPaths.length
          ? ` — left ${deltaPaths.length} files uncommitted`
          : '';
        const baseReason = notLandedInfo
          ? `reaped: ${notLandedInfo.reason}`
          : (pidless ? reason : `reaped: process gone (outcome=${outcome})`);
        // Evidence gate (this PRD): a row that would otherwise fall through
        // to 'failed' below, but whose landedCommit was proven to resolve
        // via git cat-file BEFORE this mutate() ran (see landedCommitEvidence
        // above), gets promoted to 'completed' instead — the row already
        // shipped real work, so a bookkeeping gap (no runtime.pid recorded)
        // must never override git-verified evidence with a false failure.
        const confirmedLandedCommit = (!effectiveSuccess && !notLandedInfo && !rateLimited)
          ? (landedCommitEvidence.get(slug) || null)
          : null;
        const transitionReason = rateLimited
          ? `reaped: rate limit detected — reset to pending, not failed (outcome=${outcome})${leftoverSuffix}`
          : confirmedLandedCommit
            ? `${baseReason}, but landedCommit ${confirmedLandedCommit} resolves — completed on evidence${leftoverSuffix}`
            : baseReason + leftoverSuffix;

        if (rateLimited) {
          // Retryable, never terminal (PRD 1117) — same resetJobFields path
          // spawnJob's own rateLimited branch uses (see ~4797's
          // treatAsPending), so the row comes back exactly like any other
          // paused-for-rate-limit reset: fresh runId/startedAt/exitCode.
          resetJobFields(s.jobs[idx], transitionReason, { source: 'reapDeadRunningJobs:rate-limit' });
        } else {
          const landed = effectiveSuccess || Boolean(confirmedLandedCommit);
          const targetStatus = effectiveSuccess
            ? 'completed'
            : (notLandedInfo ? 'needs_review' : (confirmedLandedCommit ? 'completed' : 'failed'));
          const source = confirmedLandedCommit ? 'reapDeadRunningJobs:landed' : 'reapDeadRunningJobs';
          // error/verifierVerdict are stamped BEFORE transitionJob() below —
          // see the identical ordering fix (and its rationale) in spawnJob's
          // finalize path: transitionJob's needs_review ledger entry reads
          // these fields off `job` synchronously the instant it runs, so
          // setting them after fed the ledger a stale/leftover reason.
          s.jobs[idx].error = landed ? null : `${transitionReason} (outcome=${outcome})`;
          if (notLandedInfo) {
            s.jobs[idx].verifierVerdict = notLandedInfo.verdict;
          } else {
            delete s.jobs[idx].verifierVerdict;
          }
          // A PASS run whose reap-time integration failed (above) carries the
          // failure subtype + conflicted paths, so mechanical recovery can
          // retry once HEAD moves.
          const reapIntegration = integrationResults.get(slug)?.integrationDetail || null;
          if (reapIntegration && notLandedInfo?.verdict === 'worktree_integration_failed') {
            stampIntegrationFailure(s.jobs[idx], reapIntegration);
          }
          transitionJob(s.jobs[idx], targetStatus, { reason: transitionReason, source });
          const reapWiden = integrationResults.get(slug)?.sandboxWidenPaths;
          const reapWidenUnavailable = integrationResults.get(slug)?.sandboxWidenUnavailable || null;
          if (((Array.isArray(reapWiden) && reapWiden.length) || reapWidenUnavailable) && notLandedInfo?.verdict === 'sandbox_widen_refused') {
            const reapWidenOrig = applySandboxWidenRefusal(s.jobs[idx], s.jobs, reapWiden || [], Date.now(), { unavailable: reapWidenUnavailable });
            const reapWidenShas = integrationResults.get(slug)?.inPlaceWidenShas;
            if (Array.isArray(reapWidenShas) && reapWidenShas.length) {
              const tail = ` — landed in place at ${reapWidenShas.map((x) => String(x).slice(0, 7)).join(', ')} — revert or approve`;
              s.jobs[idx].error = `${s.jobs[idx].error || ''}${tail}`;
              s.jobs[idx].sandboxWidenLandedShas = [...reapWidenShas];
              if (reapWidenOrig) {
                reapWidenOrig.error = `${reapWidenOrig.error || ''}${tail}`;
                reapWidenOrig.reviewNotice = buildReviewNotice({ job: reapWidenOrig, report: null, epicId: reapWidenOrig.sourcePromptId ?? null, now: Date.now() });
              }
            }
          }
          s.jobs[idx].exitCode = landed ? 0 : (s.jobs[idx].exitCode ?? 1);
          s.jobs[idx].finishedAt = new Date().toISOString();
          s.jobs[idx].gateOutcome = gateOutcome;
          if (confirmedLandedCommit) s.jobs[idx].landedCommit = confirmedLandedCommit;
          if (landedCommit) s.jobs[idx].landedCommit = landedCommit;
          if (adoptedBudgetKill?.landedCommit) s.jobs[idx].landedCommit = adoptedBudgetKill.landedCommit;
          if (adoptedBudgetKill) budgetKillSettleSnapshots.push({ ...s.jobs[idx], verifierVerdict: 'budget_exceeded' });
        }
        // A pidless spawn that never wrote its own '<slug>.log' into the
        // batch runId dir it was stamped with must not keep that runId —
        // it points at a directory with no artifacts for THIS slug (at best
        // empty, at worst only a sibling's log from the same batch — see the
        // 'dead' push above). resolveRunId's own backfill scan
        // (existsSync-per-dir on '<slug>.log') would find nothing here
        // either, so clearing this makes job.runId and resolveRunId(job)
        // agree: both null, rather than one falsely pointing at a run this
        // slug never produced.
        if (!rateLimited && noOwnArtifact) {
          s.jobs[idx].runId = null;
        }
        delete s.jobs[idx].runtime;
        delete s.jobs[idx].adoptedKill;
        delete s.jobs[idx].dispatchPhase;
        delete s.jobs[idx].dispatchPhaseAt;
        delete s.jobs[idx].overrun;
        delete s.jobs[idx].guardBaseline;
        delete s.jobs[idx].guardHeadBefore;
        // A worktree run's checkout dirt (PRD 2892) wins over the in-place
        // baseline delta, which only ever sees the main tree.
        const wtEvidence = success && !rateLimited ? integrationResults.get(slug) : null;
        if (wtEvidence && Array.isArray(wtEvidence.dirt) && wtEvidence.dirt.length) {
          if (wtEvidence.salvagePatch) s.jobs[idx].salvagePatch = wtEvidence.salvagePatch;
          if (wtEvidence.uncommittedSnapshot) s.jobs[idx].uncommittedSnapshot = wtEvidence.uncommittedSnapshot;
          applyLeftoverFields(s.jobs[idx], wtEvidence.dirt);
        } else {
          applyLeftoverFields(s.jobs[idx], deltaPaths);
        }
        runningSet.delete(slug);
        // A dead job reaped here never reached spawnJob's own finally block
        // (that's this reaper's whole reason to exist — see its header
        // comment) — so if it held the quiet-machine lease, spawnJob never
        // got the chance to release it. Release it here too, or a
        // quietMachine job whose process silently vanished (OOM, a crash
        // with no exit event) wedges the lease held forever and stalls
        // dispatch for every project until the app restarts.
        if (s.jobs[idx].quietMachine === true) quietMachineLease.release(slug);
        if (rateLimited) {
          console.log(`[scheduler] reaped rate-limited job slug=${slug} — reset to pending, pause engaged`);
          appendAuditEvent('job_reaped_rate_limited', { slug, cwd: s.jobs[idx].cwd ?? null });
        } else if (pidless) {
          console.log(`[scheduler] reaped pidless zombie job slug=${slug} outcome=${outcome}`);
          appendAuditEvent('job_reaped_pidless', {
            slug,
            cwd: s.jobs[idx].cwd ?? null,
            outcome,
            graceMs: PIDLESS_SPAWN_GRACE_MS,
            landedCommit: s.jobs[idx].landedCommit ?? null,
            verifierVerdict: s.jobs[idx].verifierVerdict ?? null,
          });
        } else {
          console.log(`[scheduler] reaped dead job slug=${slug} pid=${pid} outcome=${outcome}`);
        }
      }
    });

    for (const snap of budgetKillSettleSnapshots) armSettleAfterValidatorBudgetKill(snap);

    await broadcast({ flush: true });
    tickQueue().catch(() => {});
  } catch (e) {
    console.warn('[scheduler] reapDeadRunningJobs error', e?.message);
  }
}

// ---------- poll loop with exponential backoff ----------

/**
 * Pure: given the current pause reason and whether a reset timestamp is cached,
 * return which clearPause source to pass after a successful billing poll, or null.
 * Exported for unit testing.
 */
function pollRecoveryClearSource(pauseReason, hasCachedReset) {
  if (pauseReason === 'network') return 'network-recovered';
  if (pauseReason === 'auth') return 'auth-recovered';
  if (pauseReason === 'reset_failure' && hasCachedReset) return 'reset-recovered';
  return null;
}

async function pollLoop() {
  try {
    await reapDeadRunningJobs().catch(() => {});

    // Enterprise auth (Bedrock / Vertex / API-key / corporate gateway): there is
    // no consumer 5-hour usage meter to poll. Don't hit an endpoint that will
    // 404/time-out and eventually pause the queue on 'network' — treat usage as
    // wide-open and fire on pending + memory alone. (Blackrock-style machines.)
    if (!billing.usageMeterApplicable()) {
      // Close the shared circuit if a PRIOR consumer-auth session left it
      // open/half_open — this process has stopped polling the meter
      // entirely, so nothing else will ever call recordSuccess() to clear
      // it, and health.cjs would otherwise read a stale open circuit as
      // YELLOW/RED forever even though nothing is actually degraded.
      if (billing.usageCircuit.state() !== 'closed') billing.usageCircuit.recordSuccess({});
      cachedUtilization = NO_METER_UTILIZATION;
      cachedUtilizationKnown = true;
      // A reading left from an earlier consumer login must never hold a
      // machine that has no meter.
      lastGoodUsagePayload = null;
      restoredUsageWindows = null;
      degradedConcurrencyCapValue = null;
      consecutiveFailures = 0;
      backoffMs = 0;
      backoffNextAt = null;
      firstFailureAt = null;
      firstNon429FailureAt = null;
      lastFailureKind = null;
      resetFailureStreak();
      lastPollAt = Date.now();
      lastPollOk = true;
      persistSchedulerState();
      let cur = await readQueue();
      // Clear a stale auth/network pause inherited from a prior consumer-auth
      // session so the queue isn't wedged. Never clears rate_limit/manual.
      if (cur.paused && (cur.paused.reason === 'auth' || cur.paused.reason === 'network')) {
        await clearPause('enterprise-auth');
        cur = await readQueue(); // re-read so the cleared pause is visible to launch THIS cycle
      }
      await maybeLaunchWhenAvailable(cur);
      await broadcast();
      return; // finally re-arms the timer
    }

    // Shared breaker over the meter (AC1): while it is OPEN, no request is
    // made except the half-open probe below (billing.fetchUsage() is only
    // ever reached, further down, from the closed/half_open paths). "Meter
    // down" reads as absence of information, not a green light — the
    // conservative degraded budget stands in for both the utilization-
    // threshold gate (maybeLaunchWhenAvailable) and the concurrency cap
    // (tickQueue's freeSlots), never a blind cachedUtilization=0.
    if (billing.usageCircuit.state() === 'open') {
      applyDegradedBudget();
      lastPollAt = Date.now();
      lastPollOk = false;
      warnFailureStreakIfNeeded();
      persistSchedulerState();
      const cur = await readQueue();
      await maybeLaunchWhenAvailable(cur);
      await broadcast();
      return;
    }

    const r = await billing.fetchUsage();

    if (r.kind === 'ok' && !Number.isFinite(bindingWindow(r.data?.usage).utilization)) {
      // Successful fetch but no finite percent: a meter/contract problem, not a
      // reading. Report it truthfully instead of leaving a stale number that
      // looks live; carry the conservative degraded budget forward.
      billing.usageCircuit.recordFailure('no_utilization');
      applyDegradedBudget();
      lastPollAt = Date.now();
      lastPollOk = false;
      persistSchedulerState();
      const cur = await readQueue();
      await maybeLaunchWhenAvailable(cur);
      await broadcast();
      return;
    }

    if (r.kind === 'ok') {
      const window = bindingWindow(r.data?.usage);
      recordObservedReset(window.resets_at ?? null);
      cachedUtilization = window.utilization;
      cachedBindingWindowName = window.name;
      cachedUtilizationKnown = true;
      lastGoodUsagePayload = r.data?.usage ?? lastGoodUsagePayload;
      degradedConcurrencyCapValue = null;
      consecutiveFailures = 0;
      backoffMs = 0;
      backoffNextAt = null;
      firstFailureAt = null;
      firstNon429FailureAt = null;
      lastFailureKind = null;
      resetFailureStreak();
      lastPollAt = Date.now();
      lastPollOk = true;
      persistSchedulerState();

      // Clear any pause that was waiting for a successful billing read.
      let cur = await readQueue();
      const clearSrc = pollRecoveryClearSource(cur.paused?.reason ?? null, !!cachedNextReset);
      if (clearSrc) {
        await clearPause(clearSrc);
        cur = await readQueue(); // re-read so the cleared pause launches work THIS cycle
      }

      await maybeLaunchWhenAvailable(cur);
      await broadcast();
    } else if (r.kind === 'meter_rate_limited') {
      // Billing meter is itself being rate-limited — absence of information,
      // not a green light. Still back off the POLL cadence itself (same
      // curve/cap as the transient branch) and persist state every cycle —
      // without this, a sustained 429 streak hammered the already-rate-
      // limited endpoint every POLL_INTERVAL_MS forever AND never wrote
      // lastPollAt/consecutiveFailures back to scheduler-state.json, so the
      // sidecar froze stale while the loop kept failing silently underneath
      // it (the 57-consecutive-failure incident).
      lastPollAt = Date.now();
      lastPollOk = false;
      consecutiveFailures++;
      lastFailureKind = 'meter_rate_limited';
      // Don't update firstNon429FailureAt — 429s don't count toward the 30-min network-pause threshold.
      backoffMs = budget.nextBackoffMs(backoffMs);
      backoffNextAt = Date.now() + backoffMs;
      const cachedBudget = meterFailureBudget({ cachedPayload: r.cached, staleSinceMs: r.staleSince, now: Date.now() });
      if (cachedBudget) {
        // Meter 429 ≠ account limit: trust the recent cached reading, full slot pool.
        lastGoodUsagePayload = r.cached;
        cachedUtilization = cachedBudget.utilization;
        cachedBindingWindowName = cachedBudget.name;
        cachedUtilizationKnown = true;
        degradedConcurrencyCapValue = null;
      } else {
        // A stale cache is still the last real reading: carry it (cap 2)
        // rather than the 100% placeholder.
        if (r.cached) lastGoodUsagePayload = r.cached;
        applyDegradedBudget();
      }
      console.log(`[scheduler] billing meter rate-limited (HTTP 429) — firing on ${cachedBudget ? 'cached' : 'degraded'} budget (util=${cachedUtilization}%, cap=${degradedConcurrencyCapValue}) (failure #${consecutiveFailures}); retry in ${backoffMs / 1000}s`);
      warnFailureStreakIfNeeded();
      persistSchedulerState();
      const cur = await readQueue();
      await maybeLaunchWhenAvailable(cur);
      await broadcast();
    } else {
      lastPollAt = Date.now();
      lastPollOk = false;
      consecutiveFailures++;
      if (!firstFailureAt) firstFailureAt = Date.now();

      if (r.kind === 'auth') {
        lastFailureKind = 'auth';
        console.error(`[scheduler] auth failure (HTTP ${r.httpStatus}): ${r.message}`);
        await setPaused('auth', null);
      } else {
        // transient or config — apply exponential backoff and count toward 30-min threshold.
        lastFailureKind = 'transient';
        if (!firstNon429FailureAt) firstNon429FailureAt = Date.now();
        backoffMs = budget.nextBackoffMs(backoffMs);
        const totalNon429FailureMs = Date.now() - firstNon429FailureAt;
        console.log(`[scheduler] transient failure #${consecutiveFailures}: ${r.kind} ${r.message ?? ''}; retry in ${backoffMs / 1000}s`);

        // After 30 minutes of consecutive non-429 failures, set 'network' pause.
        if (totalNon429FailureMs > 30 * 60_000) {
          const cur2 = await readQueue();
          if (!cur2.paused || cur2.paused.reason === 'network') {
            await setPaused('network', null);
          }
        }
      }

      backoffNextAt = Date.now() + backoffMs;
      warnFailureStreakIfNeeded();
      persistSchedulerState();
      // A failed billing poll must not silently stop dispatch — only the
      // 'ok' and 'meter_rate_limited' branches used to reach
      // maybeLaunchWhenAvailable, so auth/transient failures left ready
      // pending work untouched until either the queue-starvation watchdog's
      // 10-minute safety net fired or the poll itself recovered. Absence of
      // information, not a green light: fall back to the degraded budget
      // rather than a blind cachedUtilization=0. maybeLaunchWhenAvailable
      // itself still honors an 'auth'/'network' pause (state.paused), so
      // this is a no-op whenever setPaused() above actually engaged one.
      applyDegradedBudget();
      await maybeLaunchWhenAvailable(await readQueue());
      await broadcast();
    }
  } catch (e) {
    // Unexpected error (e.g., IPC transport failure)
    lastPollAt = Date.now();
    lastPollOk = false;
    consecutiveFailures++;
    lastFailureKind = 'transient';
    if (!firstFailureAt) firstFailureAt = Date.now();
    if (!firstNon429FailureAt) firstNon429FailureAt = Date.now();
    backoffMs = budget.nextBackoffMs(backoffMs);
    backoffNextAt = Date.now() + backoffMs;
    warnFailureStreakIfNeeded();
    persistSchedulerState();
    // Same rationale as the auth/transient branch above: the outer catch
    // must not be a silent dispatch dead-end either.
    try {
      applyDegradedBudget();
      await maybeLaunchWhenAvailable(await readQueue());
      await broadcast();
    } catch { /* best-effort — the poll loop must still re-arm below */ }
  } finally {
    const delay = backoffMs || POLL_INTERVAL_MS;
    pollLoopTimer = setTimeout(() => { pollLoop().catch(() => {}); }, delay);
    if (pollLoopTimer.unref) pollLoopTimer.unref();
  }
}

// ---------- IPC ----------

// Pure helper: filter to completed/failed, merge with archived history
// entries (now that terminal jobs age out of jobs[] into history.jsonl —
// see queueHistory.cjs), dedupe by slug+runId (jobs[] wins on overlap —
// it's the fresher copy in the append-before-drop crash window), sort
// newest-finished first, cap to limit clamped to [1, 500] (default 50).
// O(n log n) on queue+history size (small at any realistic scale).
// Exported for unit testing. `historyEntries` defaults to [] so existing
// callers/tests that only pass `jobs` are unaffected.
function selectHistoryJobs(jobs, limit, historyEntries = []) {
  const cap = Math.max(1, Math.min(500, Number.isFinite(limit) ? Math.floor(limit) : 50));
  const hot = (Array.isArray(jobs) ? jobs : []).filter((j) => j && (j.status === 'completed' || j.status === 'failed' || j.status === 'skipped'));
  const seen = new Set(hot.map((j) => `${j.slug}|${j.runId ?? ''}`));
  const archived = (Array.isArray(historyEntries) ? historyEntries : []).filter((j) => {
    if (!j) return false;
    // needs_review_entry/needs_review_resolution lines (needsReviewLedger.cjs)
    // share history.jsonl with terminal job rows but carry no `status` — the
    // History view (SchedulerHistoryView.tsx) renders ScheduleJob rows, so a
    // ledger line slipping through here would show up as a statusless,
    // meaningless row in that table.
    if (j.kind && j.kind !== 'terminal') return false;
    const key = `${j.slug}|${j.runId ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...hot, ...archived]
    .sort((a, b) => {
      const at = a.finishedAt ? Date.parse(a.finishedAt) : 0;
      const bt = b.finishedAt ? Date.parse(b.finishedAt) : 0;
      return bt - at;
    })
    .slice(0, cap);
}


/**
 * Applies the needs_review auto-resolve decision to a single job (mutates in
 * place; calls transitionJob + appendAuditEvent). Extracted from the
 * interval body so the three branches are unit-testable without going
 * through mutate()/queue.json IO. Order of decision:
 *   1. job.looksDone (the annotation reverifyNeedsReview writes when a
 *      later commit touches the PRD's declared paths) -> 'completed'.
 *   2. otherwise, one more bounded requeue -> 'pending', incrementing
 *      exhaustedResolveAttempts.
 *   3. once NEEDS_REVIEW_RESOLVE_CAP requeue attempts are spent -> 'skipped',
 *      with job.error naming the exhausted path so the Queue UI still shows
 *      why, and a marker (needsReviewAutoResolvedSkip) that findBlockingDep
 *      reads to stop treating this SPECIFIC skip as a permanent dependsOn
 *      block — unlike a generic "PRD source vanished" skip, this row was
 *      given every bounded chance to resolve itself.
 * Re-validates status/exhaustion/cap itself (same race-guard shape as the
 * failed-autoreset loop above) so a stale target computed before this
 * mutate() pass can never double-apply. Returns the outcome, or null if the
 * race guard rejected it.
 *
 * A row can reach here through either door (isEligibleForNeedsReviewAutoResolve):
 * auto-fix genuinely exhausted, or parked directly by a GUARD_VERDICT_EVIDENCE_
 * ELIGIBLE verdict with no auto-fix history at all. `originIsGuardParked` picks
 * which door this particular row came through, purely to make the requeue/skip
 * reason text (and the Queue UI's job.error) name the RIGHT evidence — a
 * guard-parked row was never "exhausted auto-fix" and must never claim to be.
 */
function applyNeedsReviewAutoResolve(j, jobsInProject = []) {
  if (!j || j.status !== 'needs_review' || isCancelledRow(j) || !reviewLadder.isEligibleForNeedsReviewAutoResolve(j, jobsInProject)) return null;
  if ((j.exhaustedResolveAttempts ?? 0) > reviewLadder.NEEDS_REVIEW_RESOLVE_CAP) return null;
  const originIsGuardParked = !reviewLadder.isExhaustedAutoFix(j) && reviewLadder.isGuardParkedWithoutAutoFix(j);

  // A looksDone stamped before PRD 4500 must never complete a FAIL row.
  if (j.looksDone && j.verifierVerdict !== 'sentinel_fail') {
    const attempt = j.exhaustedResolveAttempts ?? 0;
    const reason = originIsGuardParked
      ? `needs_review auto-resolve: guard verdict '${j.verifierVerdict}' with landed commit and looksDone evidence (${j.looksDone.rule}) — `
        + `${j.looksDone.commits.length} commit(s) attributable to this job's own run touch the PRD's declared paths, work landed`
      : `needs_review auto-resolve: verifier annotation shows work landed (${j.looksDone.rule} — ${j.looksDone.commits.length} commit(s) attributable to this job's own run touch the PRD's declared paths)`;
    transitionJob(j, 'completed', { reason, source: 'needsReviewAutoResolve' });
    appendAuditEvent('needs_review_auto_resolved', { slug: j.slug, cwd: j.cwd ?? null, outcome: 'completed', attempt });
    return 'completed';
  }

  const attemptsSoFar = j.exhaustedResolveAttempts ?? 0;
  if (attemptsSoFar < reviewLadder.NEEDS_REVIEW_RESOLVE_CAP) {
    const attempt = attemptsSoFar + 1;
    j.exhaustedResolveAttempts = attempt;
    const reason = originIsGuardParked
      ? `needs_review auto-resolve: guard verdict '${j.verifierVerdict}' with no completion evidence yet — `
        + `requeued for one more run (attempt ${attempt}/${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP})`
      : isUnfinishedMission(j)
      ? `needs_review auto-resolve: mission parked on '${j.verifierVerdict ?? 'unknown'}', no fix PRD — requeued for one more run (attempt ${attempt}/${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP})`
      : `needs_review auto-resolve: exhausted auto-fix, no completion evidence — requeued for one more run (attempt ${attempt}/${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP})`;
    transitionJob(j, 'pending', { reason, source: 'needsReviewAutoResolve' });
    appendAuditEvent('needs_review_auto_resolved', { slug: j.slug, cwd: j.cwd ?? null, outcome: 'requeued', attempt });
    return 'requeued';
  }

  j.needsReviewAutoResolvedSkip = true;
  j.error = originIsGuardParked
    ? `needs_review auto-resolve: guard verdict '${j.verifierVerdict}' with no completion evidence after `
      + `${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP} requeue attempt(s) — auto-skipped to unblock downstream dependsOn rows`
    : `needs_review auto-resolve: exhausted auto-fix path (autoFixOutcome=${j.autoFixOutcome ?? 'none'}, `
      + `autoFixRetries=${j.autoFixRetries ?? 0}) with no completion evidence after ${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP} `
      + `requeue attempt(s) — auto-skipped to unblock downstream dependsOn rows`;
  transitionJob(j, 'skipped', {
    reason: `needs_review auto-resolve: cap exhausted (${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP}/${reviewLadder.NEEDS_REVIEW_RESOLVE_CAP} requeue attempts) — auto-skipped`,
    source: 'needsReviewAutoResolve',
  });
  appendAuditEvent('needs_review_auto_resolved', { slug: j.slug, cwd: j.cwd ?? null, outcome: 'skipped', attempt: attemptsSoFar });
  return 'skipped';
}

/**
 * Terminal outcome for a failed row that used every FAILED_AUTORESET_CAP
 * auto-reset and sat past STUCK_FAILED_ESCALATE_MS: skip it (same marker and
 * grouped review notice as the rung-6 cap-exhausted skip) so dependents drain
 * and the Epic's automated turn queues the fix. Mutates in place; returns
 * 'skipped', or null when the race guard rejects it.
 */
function applyStuckFailedAutoSkip(j, ageMs = 0) {
  if (!j || j.status !== 'failed' || isCancelledRow(j)) return null;
  if ((j.failedAutoResetAttempts ?? 0) < reviewLadder.FAILED_AUTORESET_CAP) return null;
  const cap = reviewLadder.FAILED_AUTORESET_CAP;
  j.needsReviewAutoResolvedSkip = true;
  j.error = `failed auto-reset cap exhausted (${cap}/${cap} attempts) after ${Math.round(ageMs / 3_600_000)}h — auto-skipped to unblock downstream dependsOn rows`;
  j.reviewNotice = buildReviewNotice({
    job: j,
    report: null,
    epicId: j.epicId ?? j.sourcePromptId ?? null,
    now: new Date().toISOString(),
    prior: j.reviewNotice,
  });
  transitionJob(j, 'skipped', {
    reason: `failed auto-resets exhausted (${cap}/${cap}) — auto-skipped`,
    source: 'stuckFailedAutoSkip',
  });
  return 'skipped';
}

/**
 * Self-healing pass over needs_review jobs. The verifier runs in-process, so a
 * fix to runVerify.cjs only takes effect for jobs verified AFTER an app
 * restart — jobs flagged by the old (buggy) verifier stay stuck in needs_review
 * forever. On boot we re-run the CURRENT verifier over every transcript-scan
 * needs_review job and auto-complete the ones that now pass clean, so verifier
 * improvements retroactively clear their own false positives (2026-06-10:
 * anchored ImportError detectors + harness-tool-error exemption healed 8 jobs).
 *
 * @returns {Promise<{rescanned:number, healed:string[]}>}
 */
/**
 * Persist a writeRcaReport() result onto its job row — job.rcaFailureClass /
 * job.rcaRecoveryAction — so selectAutoFixTargets and future routing can read
 * the classification straight off the queue row instead of re-parsing the RCA
 * markdown. Pure mutation of the passed-in job object; no I/O. A no-op when
 * the job is missing, has moved off needs_review (e.g. resumed and completed
 * before this async write landed), or the report was never filed (disabled,
 * error, etc). Returns whether it applied, for callers/tests that want to
 * assert on it.
 */
function applyRcaClassification(job, report) {
  if (!job || job.status !== 'needs_review' || !report?.filed) return false;
  job.rcaFailureClass = report.failureClass;
  job.rcaRecoveryAction = report.recoveryAction;
  return true;
}


/**
 * attributeLandedCommits(job, pathCommits, cwd) → { commits, rule } | null
 *
 * Narrows a set of PATH-overlapping commits (computeLooksDone's
 * `landedSinceRun` result — any commit touching the PRD's declared paths,
 * regardless of who authored it) down to the subset actually attributable to
 * THIS job's own run. Path overlap alone is not attribution: inside one Epic,
 * sibling PRDs routinely declare the same hot file, so a sibling's commit is
 * indistinguishable from this job's own by path alone (the incident this
 * function exists to close — PRD 1204's parked row cited PRD 1205's commit
 * 5dadf3c as its own evidence).
 *
 * Three rules, tried strongest-first, first match wins:
 *
 *  1. 'landedCommit' — the row's own `job.landedCommit`, re-verified here via
 *     `resolveLandedCommitEvidence` against THIS job's `startedAt`. This is
 *     the strongest signal because it is not inferred from `git log` at all:
 *     it is the sha spawnJob's own finalize step observed THIS dispatch's
 *     worktree/branch landing (see resolveLandedCommitEvidence's own header
 *     for why it also guards against a stale sha surviving a reset). Trusted
 *     independent of whether it appears in `pathCommits` — it is definitionally
 *     this job's own work, not something discovered by scanning history.
 *  2. 'job branch' — a path-overlapping commit reachable from (an ancestor of
 *     or equal to) this job's own `sm-job/<slug>` branch tip, or a copy of
 *     one of that branch's commits that linear landing replayed onto the
 *     base: same author name, author email, author date and message as a
 *     commit in `git log <sha>..sm-job/<slug>`, at most 200 of them read
 *     (gitTreeGuard.commitsReplayedFromBranch). Still job-specific even
 *     though it IS a `git log` scan: a sibling's commit can never be an
 *     ancestor of THIS job's own branch ref, nor share all four of those
 *     fields with one of its commits. In practice this
 *     branch is deleted on successful integration (gitWorktree.cjs's
 *     `cleanupWorktree`), so this mainly fires when integration failed and
 *     the branch was deliberately kept for recovery, or reverify runs before
 *     cleanup — a narrower window than rule 1, hence checked second.
 *  3. 'slug trailer' — a path-overlapping commit whose message contains this
 *     job's slug verbatim. Weakest of the three (a coincidental substring
 *     match is possible, and nothing stamps this automatically today), so it
 *     is the last resort when the two structural signals above found
 *     nothing.
 *
 * Deliberately NOT a rule: raw path overlap by itself (the bug this function
 * fixes) and `committedInWindow`-style time-window-only evidence — a sibling
 * job running concurrently in the very same window is exactly as invisible to
 * a time bound as it is to a path filter, so neither narrows attribution.
 *
 * Never throws: a missing ref, an unresolvable sha, or any git failure for a
 * given commit/rule is treated as "that commit doesn't satisfy this rule",
 * never as a fabricated match.
 */
async function attributeLandedCommits(job, pathCommits, cwd) {
  if (job?.landedCommit && await resolveLandedCommitEvidence(cwd, job.landedCommit, job.startedAt)) {
    return { commits: [job.landedCommit], rule: 'landedCommit' };
  }

  const branch = `sm-job/${job?.slug}`;
  const ancestors = new Set();
  for (const sha of pathCommits) {
    try {
      await execGitAt(cwd, ['merge-base', '--is-ancestor', sha, branch], { timeout: 10_000 });
      ancestors.add(sha);
    } catch { /* not an ancestor of this job's own branch, or branch doesn't exist */ }
  }
  // Linear landing put this job's own commits on the base as replayed copies,
  // which are never ancestors of the branch.
  const replayed = await gitTreeGuard.commitsReplayedFromBranch(
    cwd, pathCommits.filter((sha) => !ancestors.has(sha)), branch,
  );
  const branchCommits = pathCommits.filter((sha) => ancestors.has(sha) || replayed.has(sha));
  if (branchCommits.length) return { commits: branchCommits, rule: 'job branch' };

  if (job?.slug) {
    const trailerCommits = [];
    for (const sha of pathCommits) {
      try {
        const msg = await execGitAt(cwd, ['log', '-1', '--format=%B', sha], { timeout: 10_000 });
        if (msg.includes(job.slug)) trailerCommits.push(sha);
      } catch { /* unresolvable sha */ }
    }
    if (trailerCommits.length) return { commits: trailerCommits, rule: 'slug trailer' };
  }

  return null;
}

/**
 * Resolve a commit this job's own transcript names that actually landed on HEAD
 * during its run. Rule: the transcript SHA resolves to a commit, is an ancestor
 * of HEAD, and its committer date is within [startedAt, finishedAt + 60s].
 * Fails closed per candidate and never throws.
 *
 * @param {{cwd?: string, logPath?: string, startedAt?: string, finishedAt?: string}} [opts]
 * @returns {Promise<string|null>}
 */
async function ownTranscriptCommitOnHead({ cwd, logPath, startedAt, finishedAt } = {}) {
  try {
    if (!cwd || !logPath) return null;
    const start = Date.parse(startedAt);
    const end = Date.parse(finishedAt);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    const parsed = parseLog(logPath);
    const candidates = [...new Set([
      ...(parsed.transcriptCommitShas || []),
      ...(parsed.transcriptCommitOutputShas || []),
    ])];
    for (const cand of candidates) {
      try {
        if (typeof cand !== 'string' || !/^[0-9a-f]{4,64}$/i.test(cand)) continue;
        const full = String(await execGitAt(cwd, ['rev-parse', '--verify', `${cand}^{commit}`])).trim();
        if (!/^[0-9a-f]{40,64}$/i.test(full)) continue;
        await execGitAt(cwd, ['merge-base', '--is-ancestor', full, 'HEAD']);
        const cIso = String(await execGitAt(cwd, ['show', '-s', '--format=%cI', full])).trim();
        const ct = Date.parse(cIso);
        if (!Number.isFinite(ct) || ct < start || ct > end + 60_000) continue;
        return full;
      } catch { /* this candidate fails closed */ }
    }
  } catch { /* never throws */ }
  return null;
}

/**
 * Widened evidence check (PRD 1102, narrowed to per-job attribution by a
 * later PRD): does at least one commit ATTRIBUTABLE TO THIS JOB land AFTER
 * its run window and touch a path the PRD itself declares? Scoped to the
 * PRD's own declared paths (never the whole repo) so a sibling job's
 * unrelated commit is never even considered — see healRefusalReason's own
 * rationale for why unscoped, repo-wide evidence is not attribution.
 *
 * Path overlap alone is NOT evidence (see attributeLandedCommits's header):
 * a sibling PRD in the same Epic routinely declares the same hot file, so
 * `landedSinceRun`'s raw result is only a candidate list — the returned
 * annotation is null unless `attributeLandedCommits` narrows it to at least
 * one commit this job can actually claim.
 *
 * Returns null (no annotation, never fabricated) when the PRD names no
 * paths, when no commit touches a declared path at all, or when
 * path-overlapping commits exist but none are attributable to this job — the
 * caller then has only the existing, already-computed committedInWindow
 * signal to go on, same as before this PRD.
 *
 * `fetchedCwds` (optional) lets a caller iterating many candidates in one
 * pass (reverifyNeedsReview) dedupe the `git fetch --all --prune` across
 * candidates that share a `cwd` — several `needs_review` rows for the same
 * project is the common case a backlog produces, and each fetch is up to
 * ~20s, so re-fetching the same repo once per row multiplies that pass's
 * wall-clock cost for zero new evidence. Omitted (or a fresh Set per call)
 * simply always fetches, unchanged from before this cache existed.
 *
 * @returns {Promise<{commits: string[], paths: string[], detectedAt: string, rule: string} | null>}
 */
async function computeLooksDone(job, fetchedCwds) {
  // An explicit executor FAIL is authoritative: the run said the work is not
  // done, so its own commits (often just a record of the blocker) are never
  // evidence that it is (PRD 4500; starry-night-2 863-fix, eac6e7e).
  if (job?.verifierVerdict === 'sentinel_fail') return null;
  const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
  const paths = declaredPathsForPrd(prdPath);
  if (!paths.length) return null;
  if (!fetchedCwds || !fetchedCwds.has(job.cwd)) {
    await gitTreeGuard.fetchAllRefs(job.cwd);
    if (fetchedCwds) fetchedCwds.add(job.cwd);
  }
  const commits = await landedSinceRun(job.cwd, job.startedAt, paths);
  if (!commits.length) return null;
  const attributed = await attributeLandedCommits(job, commits, job.cwd);
  if (!attributed) return null;
  return { commits: attributed.commits, paths, detectedAt: new Date().toISOString(), rule: attributed.rule };
}

// Dirty, non-ignored tracked+untracked paths at `cwd`, app-owned churn
// stripped (stripAppOwnedChurn) — null on any git failure, never thrown.
// runGateShadow calls this once before the gate and once after, so it can
// tell a tree that was clean throughout from one a foreign write (or the
// gate command itself) touched mid-gate. Deliberately no
// `--untracked-files=no`: an uncommitted new file left by a shared-tree job
// must count as dirty here (see decideGateAuthority's cleanOk).
async function gateTreeDirt(cwd) {
  try {
    return stripAppOwnedChurn(gitTreeGuard.parsePorcelain(await execGitAt(cwd, ['status', '--porcelain'])));
  } catch {
    return null;
  }
}

/**
 * Where the project at `cwd` sits inside a scratch worktree of its repo: the
 * scratch top for a repo-root project, its subfolder otherwise. Not ok when the
 * folder cannot be located in its repo, or the scratch's commit lacks it — a
 * gate run anywhere else would answer for the wrong folder.
 * @param {string} cwd
 * @param {string} scratch top folder of the scratch worktree
 * @returns {Promise<{ ok: true, dir: string } | { ok: false, reason: string }>}
 */
async function projectDirInScratch(cwd, scratch) {
  const folder = await gitWorktree.projectFolderInRepo(cwd);
  if (!folder.inRepo) return { ok: false, reason: 'project folder not found in its repo' };
  if (!folder.prefix) return { ok: true, dir: scratch };
  const dir = path.join(scratch, folder.prefix);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    return { ok: false, reason: `project folder not in the scratch checkout: ${folder.prefix}` };
  }
  return { ok: true, dir };
}

/**
 * Shadow gate: run a needs_review row's authored gate at the project's
 * current HEAD and record what it decided as `gateShadow`, on the verdicts
 * sidecar and the row. For every verdict this is observation only — status
 * never changes from it alone. For the three verdicts in
 * GATE_AUTHORITY_VERDICTS, with a landed commit that is git-verified evidence
 * from THIS dispatch (never an older run's stale sha — see
 * resolveLandedCommitEvidence) that is also an ancestor of HEAD recorded
 * before the gate ran, a green re-run against that EXACT tree (HEAD unmoved,
 * tracked+untracked tree clean, both before and after the gate ran) is gate
 * AUTHORITY: it completes the row with no human in the loop. Any other
 * result — stale/missing evidence, the commit not an ancestor, a dirty tree,
 * HEAD moving mid-gate, no gate, or a non-green outcome — leaves status
 * untouched.
 *
 * Takes no slot (not a claude -p run — runGateSequence keeps one shadow gate
 * in flight machine-wide). Never called from finalize: only the reverify
 * pass. `gateShadow.definitive` marks whether this result is settled: true
 * only for a clean-throughout, HEAD-unmoved run with a real pass/fail outcome
 * — the only shape worth trusting indefinitely. Anything else (a dirty tree,
 * a moved HEAD, or an unavailable outcome) is recorded but re-run on the very
 * next pick instead of being memoized as settled.
 *
 * Returns the recorded gateShadow, or null when nothing was recorded (HEAD
 * unreadable — there is no tree to bind the result to —, already recorded
 * definitively at this HEAD, PRD unreadable, or another shadow gate is
 * running).
 */
async function runGateShadow(job) {
  if (!job || !job.slug || !job.cwd) return null;
  const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
  let prdText;
  try { prdText = fs.readFileSync(prdPath, 'utf8'); } catch { return null; }
  const headBefore = await gitTreeGuard.gitHead(job.cwd);
  if (!headBefore) return null; // no tree to bind the result to
  if (job.gateShadow && job.gateShadow.head === headBefore && job.gateShadow.definitive === true) return null;
  const dirtBefore = await gateTreeDirt(job.cwd);
  const gate = resolveGate(prdText);
  let outcome;
  let mainDeps = null;
  let repaired = false;
  if (gate.source === 'none') outcome = { status: 'unavailable', reason: 'gate-opt-out', results: [] };
  else if (!gate.sequence.length) outcome = { status: 'unavailable', reason: 'no-parseable-gate', results: [] };
  else {
    let health = checkMainDependencyHealth(job.cwd);
    if (!health.ok) {
      const last = mainDepsRepairAt.get(job.cwd) ?? 0;
      if (Date.now() - last >= MAIN_DEPS_REPAIR_COOLDOWN_MS) {
        mainDepsRepairAt.set(job.cwd, Date.now());
        const rep = await repairMainDependencies(job.cwd);
        repaired = rep.ok;
        console.warn(`[scheduler] main deps broken in ${job.cwd}: ${health.reason} — repair ${rep.ok ? 'ok' : 'failed'}`);
        health = checkMainDependencyHealth(job.cwd);
      }
      mainDeps = { ok: health.ok, reason: health.reason ?? null, missing: health.missing ?? [], repaired };
    }
    if (!health.ok) {
      const names = health.missing && health.missing.length ? `: ${health.missing.join(', ')}` : '';
      outcome = { status: 'unavailable', reason: `main-deps-broken: ${health.reason}${names}`, results: [] };
    } else {
      const r = await runGateSequence(gate.sequence, { cwd: job.cwd });
      if (r.status === 'busy') return null;
      outcome = r;
    }
  }
  const headAfter = await gitTreeGuard.gitHead(job.cwd);
  const dirtAfter = await gateTreeDirt(job.cwd);
  const headStable = headAfter !== null && headAfter === headBefore;
  const cleanOk = Array.isArray(dirtBefore) && dirtBefore.length === 0
    && Array.isArray(dirtAfter) && dirtAfter.length === 0;
  // "A real pass or fail" — an unavailable outcome (opt-out, no parseable
  // gate) is never definitive even at a clean, unmoved tree: it says nothing
  // about done-ness, so it must stay eligible for retry once the PRD gains a
  // real gate. `busy` never reaches here (returns early above).
  const definitive = headStable && cleanOk && (outcome.status === 'green' || outcome.status === 'red');
  const gateShadow = { ...outcome, head: headBefore, source: gate.source, ranAt: new Date().toISOString(), definitive, ...(mainDeps ? { mainDeps } : {}) };

  // Structured criteria (prdCriteria.cjs): after the gate re-run, run each
  // criterion's mechanical check in the same tree and keep the observed
  // results for the run record and the validator. Runs after headAfter/
  // dirtAfter are taken so a check can never sway the gate's own judgement.
  let criteriaFm = null;
  try { criteriaFm = parsePrdFile(prdText).frontmatter.criteria; } catch { criteriaFm = null; }
  if (Array.isArray(criteriaFm) && criteriaFm.length) {
    try {
      // keepBody mirrors runDispatchCriteriaChecks: each http body goes to a
      // `<id>.park-rerun.txt` sidecar (never the dispatch `<id>.txt` the
      // validator judged), rows never carry `body`, and the dispatch row's
      // bodyPath is carried as dispatchBodyPath so buildOutcomeFromJob
      // (which prefers these rows) keeps the reference. No retry: a park
      // re-run is not a reload window.
      const rows = await runCriteriaChecks({ criteria: criteriaFm, cwd: job.cwd, keepBody: true });
      const epicId = job.epicId || job.sourcePromptId;
      const canWrite = typeof epicId === 'string' && isSafeEpicId(epicId);
      /** @type {Map<string, string>} */
      const priorBody = new Map();
      const priorRows = job.criteriaChecks && Array.isArray(job.criteriaChecks.results) ? job.criteriaChecks.results : [];
      for (const p of priorRows) {
        if (p && typeof p.id === 'string' && typeof p.bodyPath === 'string' && p.bodyPath) priorBody.set(p.id, p.bodyPath);
      }
      const ranAt = new Date().toISOString();
      const shadowRows = [];
      for (const r of rows) {
        const { body, ...rest } = r;
        /** @type {Record<string, unknown>} */
        const row = { ...rest, ranAt, stage: 'park-rerun' };
        if (typeof body === 'string' && canWrite) {
          const bodyPath = await prdOutcomeRecord.writeCheckBody({ cwd: job.cwd, epicId, slug: job.slug, id: `${r.id}.park-rerun`, body });
          if (bodyPath) row.bodyPath = bodyPath;
        }
        const dispatchBodyPath = priorBody.get(r.id);
        if (dispatchBodyPath) row.dispatchBodyPath = dispatchBodyPath;
        shadowRows.push(row);
      }
      gateShadow.criteriaChecks = shadowRows;
    } catch (e) {
      console.warn('[scheduler] criteria checks error', job.slug, e && e.message ? e.message : e);
    }
  }

  // Gate authority: a green re-run may complete the row outright, but only
  // for transcript-noise verdicts with a landed commit — every other park
  // (including no verdict at all) falls through to the plain observe-only
  // path above, unchanged. evidenceOk/ancestorOk/cleanOk/headStable are all
  // ground-truth git checks against job.startedAt and headBefore — never
  // trusted from anything the job itself reported.
  let decision = null;
  if (
    job.verifierVerdict
    && GATE_AUTHORITY_VERDICTS.includes(job.verifierVerdict)
    && typeof job.landedCommit === 'string'
    && job.landedCommit.length > 0
  ) {
    // resolveLandedCommitEvidence skips its own time check when sinceIso is
    // empty — so a missing/unparseable startedAt must refuse here, never
    // fall through to "no time bound at all".
    const startedAtMs = typeof job.startedAt === 'string' ? Date.parse(job.startedAt) : NaN;
    let evidenceOk = false;
    if (Number.isFinite(startedAtMs)) {
      try { evidenceOk = await resolveLandedCommitEvidence(job.cwd, job.landedCommit, job.startedAt); } catch { evidenceOk = false; }
    }
    let ancestorOk = false;
    try {
      await execGitAt(job.cwd, ['merge-base', '--is-ancestor', job.landedCommit, headBefore], { timeout: 10_000 });
      ancestorOk = true;
    } catch { ancestorOk = false; }
    decision = decideGateAuthority({ job, gate, outcome, evidenceOk, ancestorOk, cleanOk, headStable });
    gateShadow.authority = decision;
  }

  // Baseline authority: a sentinel_fail park whose gate is red at HEAD may
  // still complete when every HEAD failure already failed at the job's base
  // commit. The base run is memoized per HEAD on gateShadow.baseline.
  let baselineDecision = null;
  const runId = job.runId || reviewLadder.resolveRunId(job);
  const verdictsPath = runId ? path.join(schedulerPaths.runsDir(), runId, `${job.slug}.verdicts.json`) : null;
  if (
    job.verifierVerdict === 'sentinel_fail'
    && outcome.status === 'red' && definitive
    && typeof job.landedCommit === 'string' && job.landedCommit.length > 0
    && typeof job.guardHeadBefore === 'string' && job.guardHeadBefore.length > 0
    && process.env.SM_BASELINE_GATE_AUTHORITY_DISABLE !== '1'
  ) {
    const startedAtMs = typeof job.startedAt === 'string' ? Date.parse(job.startedAt) : NaN;
    let evidenceOk = false;
    if (Number.isFinite(startedAtMs)) {
      try { evidenceOk = await resolveLandedCommitEvidence(job.cwd, job.landedCommit, job.startedAt); } catch { evidenceOk = false; }
    }
    let ancestorOk = false;
    try {
      await execGitAt(job.cwd, ['merge-base', '--is-ancestor', job.landedCommit, headBefore], { timeout: 10_000 });
      ancestorOk = true;
    } catch { ancestorOk = false; }
    const memo = job.gateShadow?.baseline;
    let baseOutcome = memo && memo.head === headBefore && memo.outcome ? memo.outcome : null;
    let baseSetup = baseOutcome ? (memo.setup ?? null) : null;
    if (!baseOutcome) {
      const scratch = path.join(os.tmpdir(), `sm-baseline-gate-${process.pid}-${Date.now()}`);
      let added = false;
      try {
        await execGitAt(job.cwd, ['worktree', 'add', '--detach', scratch, job.guardHeadBefore], { timeout: 120_000 });
        added = true;
        const project = await projectDirInScratch(job.cwd, scratch);
        if (!project.ok) {
          baseOutcome = { status: 'unavailable', reason: project.reason, results: [] };
        } else {
          const deps = await linkDependencyDirs({ mainCwd: job.cwd, worktreeCwd: project.dir });
          baseSetup = deps && deps.setup ? deps.setup : null;
          if (!isWorktreeSetupSettled(baseSetup)) {
            // A declared setup that did not pass can leave a broken cache (cold Godot
            // import); a base gate failing for that reason must not excuse HEAD's failures.
            baseOutcome = { status: 'unavailable', reason: `base-setup-${baseSetup?.reason ?? 'error'}`, results: [] };
          } else {
            const r = await runGateSequence(gate.sequence, { cwd: project.dir });
            baseOutcome = r.status === 'busy' ? { status: 'unavailable', reason: 'busy', results: [] } : r;
          }
        }
      } catch (e) {
        baseOutcome = { status: 'unavailable', reason: `base-gate-error: ${e && e.message ? e.message : e}`, results: [] };
      } finally {
        if (added) {
          try { await execGitAt(job.cwd, ['worktree', 'remove', '--force', scratch], { timeout: 60_000 }); } catch { /* best-effort */ }
        }
        try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
        try { await execGitAt(job.cwd, ['worktree', 'prune'], { timeout: 30_000 }); } catch { /* best-effort */ }
      }
    }
    // The run's recorded FAIL reason (read-only; runVerify owns the sidecar).
    const sidecar = verdictsPath ? readJsonOrSync(verdictsPath, null) : null;
    const failReason = sidecar && typeof sidecar.reason === 'string' ? sidecar.reason : '';
    baselineDecision = decideBaselineAuthority({ job, headOutcome: outcome, baseOutcome, evidenceOk, ancestorOk, cleanOk, headStable, failReason });
    gateShadow.baseline = { head: headBefore, base: job.guardHeadBefore, outcome: baseOutcome, setup: baseSetup, ...baselineDecision };
  }

  // Read-merge (single-writer law: runVerify owns the sidecar's other keys).
  // Only merge into an existing run dir — never conjure one.
  if (verdictsPath && fs.existsSync(path.dirname(verdictsPath))) {
    const existing = readJsonOrSync(verdictsPath, {}) || {}; // absent/unparseable → fresh
    const criteriaRecord = gateShadow.criteriaChecks ? { criteriaChecks: { head: headBefore, ranAt: gateShadow.ranAt, results: gateShadow.criteriaChecks } } : {};
    try { config.writeJsonSync(verdictsPath, { ...existing, gateShadow, ...criteriaRecord }); } catch { /* best-effort */ }
  }

  const headShort = headBefore ? headBefore.slice(0, 7) : 'unknown';

  // Resolve inside the SAME mutate that records the shadow, re-checking the
  // live row still matches the snapshot `job` on status, verdict, runId AND
  // startedAt — a park can change underneath this async function (heal,
  // human reset, a fresh dispatch of the same slug) between the gate run and
  // this write landing, and any such change invalidates both the plain
  // observation and the authority decision alike, so the whole result is
  // dropped rather than written onto a row it was never computed for.
  let resolved = null;
  await mutate((s) => {
    for (const j of s.jobs) {
      if (j.slug !== job.slug) continue;
      const unchanged = j.status === 'needs_review'
        && j.verifierVerdict === job.verifierVerdict
        && j.runId === job.runId
        && j.startedAt === job.startedAt;
      if (!unchanged) {
        console.log(`[scheduler] gate authority: ${job.slug} result dropped — row changed under the gate`);
        continue;
      }
      j.gateShadow = gateShadow;
      if (baselineDecision?.complete) {
        const v = j.verifierVerdict;
        transitionJob(j, 'completed', {
          reason: `gate red at ${headShort} but identical to base ${String(job.guardHeadBefore).slice(0, 7)}; verdict ${v} overridden`,
          source: 'gateAuthority:baseline',
        });
        j.error = null;
        j.verifierVerdict = 'pass_preexisting_gate_red';
        j.preexistingGateFailures = baselineDecision.preexisting;
        delete j.looksDone;
        resolved = { slug: j.slug, cwd: j.cwd, verdict: v };
        continue;
      }
      if (!decision?.complete) continue;
      const v = j.verifierVerdict;
      transitionJob(j, 'completed', {
        reason: `gate re-run green at ${headShort}; verdict ${v} overridden`,
        source: 'gateAuthoritative',
      });
      j.error = null;
      delete j.verifierVerdict;
      delete j.looksDone;
      resolved = { slug: j.slug, cwd: j.cwd, verdict: v };
    }
  });
  if (resolved) {
    try { await prdPaths.archiveCompletedPrd(resolved.slug, resolved.cwd); } catch (e) {
      console.error('[scheduler] gate authority archive error', resolved.slug, e);
    }
    appendAuditEvent('needs_review_gate_resolved', { slug: resolved.slug, cwd: resolved.cwd, verdict: resolved.verdict, head: headBefore });
    console.log(`[scheduler] gate authority: ${resolved.slug} completed — gate re-run green at ${headShort}, verdict ${resolved.verdict} overridden`);
  }
  await broadcast();
  return gateShadow;
}

/**
 * Finish-review budget-kill heal: the one rung that may complete a
 * budget_exceeded park (reviewLadder.isFinishReviewKillHealEligible). The kill
 * hit inside the finish-protocol review after the run's commit landed, so
 * only the review and the verdict line are missing. Re-runs the PRD's own
 * gate — same resolveGate + runGateSequence the shadow gate uses — in a
 * scratch detached worktree at the main checkout's HEAD (contains the landed
 * commit, untouched by foreign WIP in the main tree). Never heals on
 * transcript evidence alone.
 *
 * One attempt: finishReviewHealAttemptedAt is stamped whatever the outcome
 * (green, red, unrunnable, not integrated); only a `busy` gate slot returns
 * without stamping, since nothing was attempted. Green → completed with a
 * reason naming the skipped review; anything else leaves the row
 * needs_review with its existing reason.
 */
async function runFinishReviewKillHeal(job) {
  if (!reviewLadder.isFinishReviewKillHealEligible(job) || !job.cwd) return null;
  const cwd = job.cwd;
  const landed7 = job.landedCommit.slice(0, 7);
  let gate = { source: 'none', sequence: [] };
  let outcome = { status: 'unavailable', reason: 'not-run', results: [] };
  let evidenceOk = false;
  let integratedOk = false;
  let setupOk = false;
  const head = await gitTreeGuard.gitHead(cwd);
  const startedAtMs = typeof job.startedAt === 'string' ? Date.parse(job.startedAt) : NaN;
  if (Number.isFinite(startedAtMs)) {
    try { evidenceOk = await resolveLandedCommitEvidence(cwd, job.landedCommit, job.startedAt); } catch { evidenceOk = false; }
  }
  if (head) {
    try {
      await execGitAt(cwd, ['merge-base', '--is-ancestor', job.landedCommit, head], { timeout: 10_000 });
      integratedOk = true;
    } catch { integratedOk = false; }
  }
  let prdText = null;
  try {
    const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
    prdText = fs.readFileSync(prdPath, 'utf8');
  } catch { prdText = null; }
  if (prdText !== null) gate = resolveGate(prdText);
  const pre = reviewLadder.decideFinishReviewKillHeal({ evidenceOk, integratedOk, gate, setupOk: true, outcome: { status: 'green' } });
  if (pre.complete) {
    const scratch = path.join(os.tmpdir(), `sm-finish-review-heal-${process.pid}-${Date.now()}`);
    let added = false;
    try {
      await execGitAt(cwd, ['worktree', 'add', '--detach', scratch, head], { timeout: 120_000 });
      added = true;
      const project = await projectDirInScratch(cwd, scratch);
      if (!project.ok) {
        setupOk = true; // no setup ran, so the decision must blame the gate, not the setup
        outcome = { status: 'unavailable', reason: project.reason, results: [] };
      } else {
        const deps = await linkDependencyDirs({ mainCwd: cwd, worktreeCwd: project.dir });
        const setup = deps && deps.setup ? deps.setup : null;
        setupOk = setup === null || isWorktreeSetupSettled(setup);
        if (setupOk) {
          const r = await runGateSequence(gate.sequence, { cwd: project.dir });
          if (r.status === 'busy') return null; // nothing attempted — leave the row eligible
          outcome = r;
        } else {
          outcome = { status: 'unavailable', reason: `setup-${setup?.reason ?? 'error'}`, results: [] };
        }
      }
    } catch (e) {
      outcome = { status: 'unavailable', reason: `gate-error: ${e && e.message ? e.message : e}`, results: [] };
    } finally {
      if (added) {
        try { await execGitAt(cwd, ['worktree', 'remove', '--force', scratch], { timeout: 60_000 }); } catch { /* best-effort */ }
      }
      try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
      try { await execGitAt(cwd, ['worktree', 'prune'], { timeout: 30_000 }); } catch { /* best-effort */ }
    }
  }
  const decision = reviewLadder.decideFinishReviewKillHeal({ evidenceOk, integratedOk, gate, setupOk, outcome });
  const record = {
    attemptedAt: new Date().toISOString(),
    head: head ?? null,
    landedCommit: job.landedCommit,
    gateStatus: outcome.status,
    gateReason: outcome.reason ?? null,
    complete: decision.complete,
    reason: decision.reason,
  };
  let resolved = null;
  await mutate((s) => {
    for (const j of s.jobs) {
      if (j.slug !== job.slug) continue;
      const unchanged = j.status === 'needs_review'
        && j.verifierVerdict === 'budget_exceeded'
        && j.budgetKillPhase === 'finish-review'
        && j.landedCommit === job.landedCommit
        && j.runId === job.runId
        && j.startedAt === job.startedAt;
      if (!unchanged) {
        console.log(`[scheduler] finish-review heal: ${job.slug} result dropped — row changed under the gate`);
        continue;
      }
      j.finishReviewHealAttemptedAt = record.attemptedAt;
      j.finishReviewHeal = record;
      if (!decision.complete) continue;
      transitionJob(j, 'completed', {
        reason: `finish-protocol review killed at budget; gate re-run green on ${landed7}; review skipped`,
        source: 'finishReviewKillHeal',
      });
      j.error = null;
      delete j.verifierVerdict;
      delete j.looksDone;
      resolved = { slug: j.slug, cwd: j.cwd };
    }
  });
  if (resolved) {
    try { await prdPaths.archiveCompletedPrd(resolved.slug, resolved.cwd); } catch (e) {
      console.error('[scheduler] finish-review heal archive error', resolved.slug, e);
    }
    appendAuditEvent('needs_review_finish_review_healed', { slug: resolved.slug, cwd: resolved.cwd, landedCommit: job.landedCommit, head });
    console.log(`[scheduler] finish-review heal: ${resolved.slug} completed — gate re-run green on ${landed7}, review skipped`);
  } else {
    console.log(`[scheduler] finish-review heal: ${job.slug} stays needs_review (${decision.reason})`);
  }
  await broadcast();
  return record;
}

// Tail of the last background shadow gate — lets tests (and only tests) await it.
let gateShadowPending = null;
// The slug the background shadow gate is currently deciding, from the pick
// below until that gate run finishes. Lets the auto-fix loop (and the
// deferred-investigation drain) skip this one row while the gate still has
// it — one row gets one recovery attempt at a time.
let gateShadowSlug = null;


// Boot-reverify park errors, keyed by the verifierVerdict they pair with.
// They state only what happened: the self-heal ladder may still reopen the
// job, so they must not claim a human has to act.
const PARK_ERRORS = Object.freeze({
  no_run_artifacts: 'no run artifacts — parked',
  autofix_no_plan: 'auto-fix investigation produced no fix plan after retry — parked',
  autofix_plan_unqueued: 'auto-fix investigation produced a fix plan that never reached the queue — parked',
});

/**
 * The artifact evidence persisted on a job row by spawnJob's finalize, but only
 * when it was captured for `runId` — the run the rescan is re-verifying.
 * Never throws.
 * @param {object} job
 * @param {string} runId
 * @returns {object|null}
 */
function rescanArtifactEvidence(job, runId) {
  try {
    const ev = job?.artifactEvidence;
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
    return ev.runId === runId ? ev : null;
  } catch {
    return null;
  }
}

async function reverifyNeedsReview() {
  const snap = await readQueue();
  // isGuardParkedWithoutAutoFix rows are NOT isRescanCandidate (their
  // verifierVerdict is a commit-guard/shared-tree-guard verdict, not a
  // RESCANNABLE_VERDICTS transcript-verifier one) — included here so this
  // pass also computes their looksDone evidence, the widened half of the
  // guard-verdict auto-resolve gap this PRD closes. Handled in its own
  // branch below (no transcript rescan — there is no transcript verdict to
  // rescan) rather than through the isRescanCandidate machinery.
  // A failed mission landed nothing, so no evidence scan may lift it towards completed.
  const candidates = snap.jobs.filter((j) => !(j.status === 'failed' && isUnfinishedMission(j))).filter((j) => reviewLadder.isRescanCandidate(j) || reviewLadder.isGuardParkedWithoutAutoFix(j) || reviewLadder.isStaleSharedTreeRevertedPark(j));
  const healed = [];
  const transcriptHealed = new Map();
  const leftForReview = [];
  const looksDoneUpdates = [];
  // Shared across every computeLooksDone call in this one pass — dedupes
  // the `git fetch --all --prune` per distinct cwd (see computeLooksDone's
  // header) rather than re-fetching the same repo once per candidate row.
  const fetchedCwds = new Set();
  const evidenceSlugs = new Set(reviewLadder.selectEvidenceScanTargets(snap.jobs).map((j) => j.slug));
  const evidenceScanned = [];
  for (const job of candidates) {
    if (reviewLadder.isStaleSharedTreeRevertedPark(job)) {
      // Re-apply the corrected shared-tree check: the row's own landedCommit
      // (this dispatch's, per resolveLandedCommitEvidence) still being an
      // ancestor of HEAD means the park was a false positive — heal it.
      const cwd = job.cwd || DEFAULT_PROJECT_CWD;
      if (await resolveLandedCommitEvidence(cwd, job.landedCommit, job.startedAt)
        && await gitTreeGuard.landedCommitIsAncestorOfHead(cwd, job.landedCommit)) {
        healed.push(job.slug);
        continue;
      }
      if (!reviewLadder.isRescanCandidate(job) && !reviewLadder.isGuardParkedWithoutAutoFix(job)) {
        leftForReview.push({ slug: job.slug, reason: 'shared_tree_reverted: landed commit not an ancestor of HEAD' });
        continue;
      }
    }
    if (job.status === 'needs_review' && !reviewLadder.isTranscriptRescannable(job)) {
      // Any needs_review row whose verdict is not a transcript-verifier one
      // (a guard verdict, a not-yet-invented verdict, a stranded auto-fix
      // park): only evidence gathering, never a transcript rescan (verifyRun
      // would call it clean) and never a direct heal —
      // applyNeedsReviewAutoResolve is the sole place that turns this
      // annotation into a status change. Bounded by selectEvidenceScanTargets.
      if (!evidenceSlugs.has(job.slug)) continue;
      evidenceScanned.push(job.slug);
      const looksDone = await computeLooksDone(job, fetchedCwds);
      if (looksDone) {
        looksDoneUpdates.push({ slug: job.slug, cwd: job.cwd, looksDone, fromFailed: false });
      }
      continue;
    }
    if (job.status === 'failed') {
      // A failed row never runs the transcript-verifier rescan below — that
      // machinery (verifyRun/COMPLETED_EQUIVALENT_VERDICTS) exists to
      // auto-COMPLETE a stale needs_review row, and a failed row must never
      // auto-complete through this pass (see the AC's conservative-in-the-
      // completing-direction constraint). The only thing a failed candidate
      // can gain here is a looksDone annotation + a failed → needs_review
      // transition, for a human to confirm.
      const looksDone = await computeLooksDone(job, fetchedCwds);
      if (looksDone) {
        looksDoneUpdates.push({ slug: job.slug, cwd: job.cwd, looksDone, fromFailed: true });
      } else {
        leftForReview.push({ slug: job.slug, reason: 'failed, unverified-shaped run — no post-window evidence on declared paths' });
      }
      continue;
    }
    const rescanRunId = job.runId || reviewLadder.resolveRunId(job);
    const runDir = path.join(schedulerPaths.runsDir(), rescanRunId);
    const prdPath = (await resolveVerifyPrdPath(job)) ?? prdPaths.archivedPrdPathForJob(job);
    // Derive committedDuringRun from the recorded run window. The live
    // commit-guard uses gitTreeGuard.gitHead() (before/after HEAD diff); here the run is
    // already over so we query git log filtered to [startedAt, finishedAt+60s].
    const committedDuringRun = await gitTreeGuard.committedInWindow(job.cwd, job.startedAt, job.finishedAt);
    // priorLandedCommit: same lookup as spawnJob's post-run verify — the live
    // jobs[] row first (survives a resetJob), else history.jsonl.
    let priorLandedCommit = job.landedCommit ?? null;
    if (!priorLandedCommit) {
      const hist = await queueHistory.historyTerminalBySlug().catch(() => null);
      priorLandedCommit = hist?.get(job.slug)?.landedCommit ?? null;
    }
    const transcriptOwn = !job.landedCommit && reviewLadder.NO_ATTRIBUTABLE_COMMIT_VERDICTS.has(job.verifierVerdict)
      ? await ownTranscriptCommitOnHead({ cwd: job.cwd, logPath: path.join(runDir, `${job.slug}.log`), startedAt: job.startedAt, finishedAt: job.finishedAt })
      : null;
    let v = null;
    try {
      v = await verifyRun({
        runDir,
        prdPath,
        queueEntry: job,
        allJobs: snap.jobs,
        committedDuringRun,
        allowPreSentinelHeal: true,
        priorLandedCommit,
        // Evidence captured before this run's worktree was removed — only
        // when it belongs to the run being re-verified.
        artifactEvidence: rescanArtifactEvidence(job, rescanRunId),
        // job.landedCommit is THIS row's own last-run attribution (stamped by
        // spawnJob's finalize, survives resetJobFields) — the same
        // ground-truth-outranks-heuristics evidence spawnJob passes live,
        // just read back post-hoc since there is no in-flight guardHeadBefore/
        // headAtExit pair to recompute for an already-terminal row.
        jobLandedCommitThisRun: job.landedCommit ?? transcriptOwn,
        exitCode: job.exitCode ?? null,
      });
    } catch { leftForReview.push({ slug: job.slug, reason: 'verifyRun threw' }); continue; }
    const refusal = reviewLadder.healRefusalReason(transcriptOwn ? { ...job, landedCommit: transcriptOwn } : job, v, committedDuringRun);
    let stillOpen = true;
    if (refusal) {
      leftForReview.push({ slug: job.slug, reason: refusal });
    } else if (v && COMPLETED_EQUIVALENT_VERDICTS.has(v.verdict)) {
      healed.push(job.slug);
      if (transcriptOwn) transcriptHealed.set(job.slug, transcriptOwn);
      stillOpen = false;
    } else {
      leftForReview.push({ slug: job.slug, reason: v ? `${v.verdict}: ${v.reason}` : 'null verdict' });
    }
    // Still needs_review after the existing heal pass — widen the evidence
    // window before giving up on it entirely (unchanged heal semantics for
    // rows that already qualified above; this only adds an annotation).
    // Skipped when a fix-plan investigation was already minted for this row
    // (job.autoFixAttempted) — PRD 1136: 'looks done, confirm before
    // archiving' and 'a -fix- child is already investigating this' are two
    // different claims about the SAME evidence, and stamping both leaves a
    // human reading two contradictory signals off one row. autoFixAttempted
    // is stamped synchronously in spawnJob's same-tick auto-fix branch,
    // always before this periodic/boot pass can run against the same row, so
    // this check reliably catches the only order that can occur.
    if (stillOpen && job.autoFixAttempted !== true) {
      const looksDone = await computeLooksDone(job, fetchedCwds);
      if (looksDone) {
        looksDoneUpdates.push({ slug: job.slug, cwd: job.cwd, looksDone, fromFailed: false });
      }
    }
  }
  // Shadow gate (observation only, or — for a transcript-noise verdict with
  // a landed commit — gate AUTHORITY: a green re-run completes the row). At
  // most one needs_review row per pass, fired in the background so a long
  // gate never stalls this pass. selectGateShadowTarget does the picking: a
  // never-run or stale authority-eligible row first (oldest shadow run
  // first), else the first row that never got a shadow run at all — so one
  // row whose gate stays red forever can't crowd out every other row's turn.
  // gateShadowSlug names the picked row for as long as its gate is running,
  // so the auto-fix loop below (and the deferred-investigation drain) can
  // leave that one row alone — the gate is cheap and goes first; a probe
  // only gets the row if the gate didn't resolve it.
  //
  // The pick itself is async (it reads HEAD per candidate's cwd), so it runs
  // inside its own promise, `pick`, resolved before `gateShadowPending`
  // chains the gate run after it. `gateShadowPending` is still assigned
  // synchronously, before any await, exactly as before — otherwise a second
  // pass starting before this one's pick resolves could choose a target of
  // its own too, breaking the single-flight rule.
  let pick = null;
  if (!gateShadowPending) {
    pick = (async () => {
      const needsReview = snap.jobs.filter((j) => j.status === 'needs_review');
      const headByCwd = new Map();
      for (const cwd of new Set(needsReview.map((j) => j.cwd))) {
        headByCwd.set(cwd, await gitTreeGuard.gitHead(cwd));
      }
      return reviewLadder.selectGateShadowTarget(snap.jobs, headByCwd, {
        authorityDisabled: process.env.SM_GATE_AUTHORITATIVE_DISABLE === '1',
      });
    })();
    gateShadowPending = pick
      .then((gateTarget) => {
        if (!gateTarget) return;
        gateShadowSlug = gateTarget.slug;
        // Tier-0 pick: a finish-review budget kill gets its one-shot heal, not a shadow run.
        if (reviewLadder.isFinishReviewKillHealEligible(gateTarget)) return runFinishReviewKillHeal(gateTarget);
        return runGateShadow(gateTarget);
      })
      .catch((e) => { console.error('[scheduler] gate shadow error', gateShadowSlug, e); })
      .finally(() => {
        gateShadowPending = null;
        gateShadowSlug = null;
        drainDeferredInvestigation();
      });
  }
  if (evidenceScanned.length) {
    const scannedSet = new Set(evidenceScanned);
    const stamp = new Date().toISOString();
    await mutate((s) => {
      for (const j of s.jobs) if (scannedSet.has(j.slug) && j.status === 'needs_review') j.evidenceScannedAt = stamp;
    });
  }
  if (looksDoneUpdates.length) {
    const bySlug = new Map(looksDoneUpdates.map((u) => [u.slug, u]));
    await mutate((s) => {
      for (const j of s.jobs) {
        const u = bySlug.get(j.slug);
        if (!u) continue;
        if (u.fromFailed) {
          transitionJob(j, 'needs_review', {
            reason: `looks done (${u.looksDone.rule}) — commit(s) attributable to this job's own run touch this PRD's declared paths; confirm before archiving`,
            source: 'reverifyNeedsReview:looksDone',
          });
        }
        if (j.status !== 'needs_review') continue;
        j.looksDone = u.looksDone;
        const shaList = u.looksDone.commits.slice(0, 5).map((c) => c.slice(0, 7)).join(', ');
        j.error = `looks done (${u.looksDone.rule}) — ${u.looksDone.commits.length} commit(s) attributable to this job's own run touch this PRD's paths (${shaList}); confirm before archiving`;
      }
    });
    console.log(`[scheduler] boot reverify: looksDone annotated for ${looksDoneUpdates.length} row(s): ${looksDoneUpdates.map((u) => u.slug).join(', ')}`);
    await broadcast();
  }
  if (healed.length) {
    const healSet = new Set(healed);
    const healedPrds = [];
    await mutate((s) => {
      for (const j of s.jobs) {
        if (j.status === 'needs_review' && healSet.has(j.slug)) {
          transitionJob(j, 'completed', { reason: 'boot reverify: stale needs_review healed', source: 'reverifyNeedsReview:heal' });
          j.error = null;
          delete j.verifierVerdict;
          delete j.looksDone;
          if (transcriptHealed.has(j.slug) && !j.landedCommit) {
            j.landedCommit = transcriptHealed.get(j.slug);
            j.landedCommitSource = 'transcript-output';
          }
          healedPrds.push({ slug: j.slug, cwd: j.cwd });
        }
      }
    });
    for (const { slug, cwd } of healedPrds) {
      await prdPaths.archiveCompletedPrd(slug, cwd);
    }
    console.log(`[scheduler] boot reverify: healed ${healed.length} stale needs_review → completed (${healed.join(', ')})`);
    await broadcast();
  }
  if (leftForReview.length) {
    const detail = leftForReview.map((e) => `${e.slug} (${e.reason})`).join(', ');
    console.log(`[scheduler] boot reverify: left for review: ${detail}`);
  }

  // Mirror the live-completion auto-promote (spawnJob, ~line 1583): ANY
  // completed fix-plan job whose original is still needs_review/failed means
  // the original's work is logically done. Runs every pass (not just against
  // jobs healed THIS pass) and over ALL completed fix-plan jobs, not just
  // ones just-healed above — a fix-plan job healed by a PRIOR boot/periodic
  // pass, or completed via a live run, is just as valid a promotion source.
  // Idempotent: an already-promoted original has status !== 'needs_review'/
  // 'failed', so isPromotableOriginal excludes it on repeat passes — safe to
  // re-run unconditionally. (2026-07-12: 521-fix-*/523-fix-* healed on one
  // boot but their originals stayed stuck needs_review on every subsequent
  // boot/tick, because the promotion only ran inside `if (healed.length)`
  // scoped to that single pass's fresh heals.)
  const promoted = [];
  const promotedPrds = [];
  await mutate((s) => {
    for (const job of s.jobs) {
      if (job.status !== 'completed' || !resolveIsFixPlan(job.slug, job.isFixPlan)) continue;
      const orig = autoPromoteTargetForFix(job.slug, s.jobs, 'reverifyNeedsReview:auto-promote');
      if (!orig) continue;
      const priorStatus = orig.status;
      const outcome = applyFixSuccessToOriginal(orig, job.slug, {
        promoteReason: `auto-promoted: fix plan ${job.slug} already completed`,
        promoteSource: 'reverifyNeedsReview:auto-promote',
        requeueSource: 'reverifyNeedsReview:auto-promote',
      });
      if (outcome === 'skipped') continue;
      if (outcome === 'completed') {
        if (priorStatus === 'needs_review') delete orig.verifierVerdict;
        promotedPrds.push({ slug: orig.slug, cwd: orig.cwd });
      }
      promoted.push(`${orig.slug} (was ${priorStatus}, ${outcome} via ${job.slug})`);
    }
  });
  for (const { slug, cwd } of promotedPrds) {
    await prdPaths.archiveCompletedPrd(slug, cwd);
  }
  if (promoted.length) {
    console.log(`[scheduler] boot reverify: auto-promoted ${promoted.length} original(s): ${promoted.join(', ')}`);
    await broadcast();
  }

  // Surface needs_review jobs that can never self-heal or get an auto-fix
  // investigation (no runId, no backfillable run dir) instead of leaving
  // them silently stranded. Also surface auto-fix jobs whose one bounded
  // retry is already exhausted (outcome 'no-plan', 'error', or unstamped —
  // selectAutoFixTargets treats all three as retry-eligible, so all three
  // must also be annotatable once the retry is spent), and jobs whose
  // investigation DID produce a fix plan that never became a queue row
  // (write failed, or reconcile hasn't picked it up for some other reason).
  // All three classes are annotated, never looped on — a needs_review job
  // must not exit this pass both un-retried and un-annotated.
  const afterHealForAnnotate = await readQueue();
  const unresolvable = reviewLadder.selectUnresolvableNeedsReview(afterHealForAnnotate.jobs);
  const exhaustedAutoFix = afterHealForAnnotate.jobs.filter(
    (j) => reviewLadder.isExhaustedAutoFix(j) && j.verifierVerdict !== 'autofix_no_plan',
  );
  const queuedSlugs = new Set(afterHealForAnnotate.jobs.map((j) => j.slug));
  const planUnqueued = afterHealForAnnotate.jobs.filter(
    (j) => reviewLadder.isPlanUnqueued(j, queuedSlugs) && j.verifierVerdict !== 'autofix_plan_unqueued',
  );
  if (unresolvable.length || exhaustedAutoFix.length || planUnqueued.length) {
    const unresolvableSet = new Set(unresolvable.map((j) => j.slug));
    const exhaustedSet = new Set(exhaustedAutoFix.map((j) => j.slug));
    const planUnqueuedSet = new Set(planUnqueued.map((j) => j.slug));
    await mutate((s) => {
      for (const j of s.jobs) {
        if (unresolvableSet.has(j.slug)) {
          j.verifierVerdict = 'no_run_artifacts';
          j.error = PARK_ERRORS.no_run_artifacts;
        } else if (exhaustedSet.has(j.slug)) {
          j.verifierVerdict = 'autofix_no_plan';
          j.error = PARK_ERRORS.autofix_no_plan;
        } else if (planUnqueuedSet.has(j.slug)) {
          j.verifierVerdict = 'autofix_plan_unqueued';
          j.error = PARK_ERRORS.autofix_plan_unqueued;
        }
      }
    });
    if (unresolvable.length) {
      console.log(`[scheduler] boot reverify: no run artifacts for ${unresolvable.map((j) => j.slug).join(', ')} — parked`);
    }
    if (exhaustedAutoFix.length) {
      console.log(`[scheduler] boot reverify: auto-fix retry exhausted for ${exhaustedAutoFix.map((j) => j.slug).join(', ')} — parked`);
    }
    if (planUnqueued.length) {
      for (const j of planUnqueued) {
        console.log(`[scheduler] boot reverify: auto-fix plan never queued for ${j.slug} — parked`);
      }
    }
    await broadcast();
  }

  // The annotate mutate above only runs conditionally — when it didn't fire,
  // afterHealForAnnotate is still the current on-disk state, so reuse it
  // instead of re-reading queue.json twice more back-to-back for the
  // resume-recovery and auto-fix passes below (neither of which mutates
  // synchronously: spawnResumeRecovery/spawnJob's own writes land later).
  const queueForResumeAndAutofix = (unresolvable.length || exhaustedAutoFix.length || planUnqueued.length)
    ? await readQueue()
    : afterHealForAnnotate;

  // Mechanical recovery (PRD 1130): evaluated first, ahead of both
  // resume-first recovery and auto-fix below — catches a job whose
  // mechanically-resolvable verdict this periodic pass finds still eligible
  // (e.g. one already parked before this rung shipped, or one the same-tick
  // check in spawnJob missed because the app restarted in between). Depth
  // never disqualifies it, so it runs regardless of investigationDepth.
  {
    const headFor = await resolveHeadShasForPass(queueForResumeAndAutofix.jobs);
    for (const job of queueForResumeAndAutofix.jobs) {
      const head = headFor(job);
      const target = reviewLadder.selectMechanicalRecoveryTarget(job, head);
      if (!target) {
        if (job.status === 'needs_review' && job.mechanicalRecoveryAttempted !== true
          && reviewLadder.MECHANICALLY_RESOLVABLE_VERDICTS.has(job.verifierVerdict) && reviewLadder.isMechanicalRecoveryFutile(job, head)) {
          console.log(`[scheduler] mechanical-recovery: skip ${job.slug} — content conflict, base HEAD unchanged since failure`);
        }
        continue;
      }
      console.log(`[scheduler] mechanical-recovery: needs_review ${job.slug} → re-integrating ${target.branch}`);
      performMechanicalRecovery(job, target).catch((e) => {
        console.error('[scheduler] performMechanicalRecovery error', job.slug, e);
      });
    }
  }

  // Resume-first recovery (PRD 1111): before any fix-plan investigation is
  // authored below, offer the bounded one-attempt `--resume` dispatch to any
  // needs_review job this periodic pass finds still eligible — e.g. one the
  // same-tick check in spawnJob missed because the app restarted between
  // that job parking and this pass running. selectAutoFixTargets below
  // already excludes every job this loop dispatches, so a resumable job
  // never also gets a fix-plan PRD authored in the same pass.
  {
    // Saturated CPU (>= 85% busy): start ONE per pass; the rest stay eligible
    // for the next pass (this path never reaches the load gate).
    const batch = reviewLadder.selectResumeRecoveryBatch(queueForResumeAndAutofix.jobs, { saturated: loadGate.isSaturated() });
    for (const { job, target } of batch) {
      console.log(`[scheduler] resume-recovery: needs_review ${job.slug} → resuming session ${target.sessionId}`);
      spawnResumeRecovery(job, target).catch((e) => {
        console.error('[scheduler] spawnResumeRecovery error', job.slug, e);
      });
    }
  }

  // Leftover quarantine (PRD 1128), periodic pass: catches a job parked
  // needs_review with resume recovery already spent BEFORE this feature
  // shipped, or one the same-tick check in spawnJob missed because the app
  // restarted in between. Stamps the one-attempt marker in its own mutate
  // BEFORE the async git work starts (same race-closing rule as the resume
  // loop above and spawnJob's own dispatch stamp).
  {
    for (const job of queueForResumeAndAutofix.jobs) {
      const quarantineTarget = budget.selectLeftoverQuarantineTarget(job);
      if (!quarantineTarget) continue;
      console.log(`[scheduler] leftover-quarantine: needs_review ${job.slug} → quarantining ${quarantineTarget.paths.length} leftover path(s)`);
      mutate((s) => {
        const j = s.jobs.find((x) => x.slug === job.slug);
        if (j) j.leftoverQuarantineAttempted = true;
      }).then(() => performLeftoverQuarantine(job, quarantineTarget.paths)).catch((e) => {
        console.error('[scheduler] performLeftoverQuarantine error', job.slug, e);
      });
    }
  }

  // Auto-fix: spawn a fix-plan investigation for each job still in
  // needs_review after the heal pass (kill-switch: SM_AUTOFIX_DISABLE=1).
  // spawnInvestigation early-returns once investigationsInFlight reaches
  // MAX_CONCURRENT_INVESTIGATIONS (queues the rest for retry), so this loop
  // cannot fan out past the cap regardless of how many targets are selected.
  if (process.env.SM_AUTOFIX_DISABLE !== '1') {
    // If this pass started a gate-shadow pick above, wait for it — it only
    // reads HEADs, so this is a short wait, not the gate run itself — then
    // drop its target from this loop's candidates. The gate gets first shot
    // at that one row; a probe only takes it if the gate didn't resolve it.
    if (pick) await pick;
    const targets = reviewLadder.selectAutoFixTargets(queueForResumeAndAutofix.jobs, {
      fixSlugExists: (s) => prdPaths.candidatePrdsDirs().some((dir) => fs.existsSync(path.join(dir, `${s}.md`))),
    }).filter((job) => job.slug !== gateShadowSlug);
    // Hold clear: start any investigation a hold deferred for a plain
    // 'failed' row (spawnInvestigation parked it in deferredInvestigations).
    if (!currentAutoDispatchHold(queueForResumeAndAutofix.config)) drainDeferredInvestigation();
    for (const job of targets) {
      // Auto-dispatch hold: check BEFORE the attempt stamp below so a held
      // row is left un-attempted and this pass picks it up once it clears.
      if (investigationHold(job.slug, queueForResumeAndAutofix.config)) continue;
      const runId = job.runId || reviewLadder.resolveRunId(job);
      const runDir = path.join(schedulerPaths.runsDir(), runId);
      const isRetryAttempt = job.autoFixAttempted === true;
      const isDeadFixPlanReopen = reviewLadder.isFixPlanDead(job, queueForResumeAndAutofix.jobs);
      const deadChild = isDeadFixPlanReopen
        ? queueForResumeAndAutofix.jobs.find((j) => j.slug === reviewLadder.fixSlugFor(job))
        : null;
      // Persist the attempt BEFORE spawning — a crash mid-investigation still
      // counts it (mirrors orphanRetries). Safe even when the slot is busy: the
      // investigation is queued and drained as slots free, so it is genuinely
      // attempted rather than silently dropped. autoFixReopened is stamped in
      // this SAME mutate so a crash between selection and dispatch can never
      // leave the parent re-eligible for a second reopen (PRD 1129).
      await mutate((s) => {
        const j = s.jobs.find((x) => x.slug === job.slug);
        if (j) {
          j.autoFixAttempted = true;
          if (!j.runId && runId) j.runId = runId;
          if (isDeadFixPlanReopen) j.autoFixReopened = true;
          if (isRetryAttempt) {
            j.autoFixRetries = (j.autoFixRetries ?? 0) + 1;
            delete j.autoFixOutcome;
          }
        }
      });
      console.log(`[scheduler] auto-fix: needs_review ${job.slug} → authoring fix-plan (${isRetryAttempt ? 'retry' : '1/1'}${isDeadFixPlanReopen ? ', dead fix-plan child reopen' : ''})`);
      dispatchSpawnInvestigation(job, runDir, { deadChild }).catch((e) => {
        console.error('[scheduler] auto-fix spawnInvestigation error', job.slug, e);
      });
    }
  }

  return { rescanned: candidates.length, healed, leftForReview, looksDone: looksDoneUpdates.map((u) => u.slug) };
}

/**
 * schedule:clear-queue's core state mutation, split out so it's testable
 * without ipcMain/electron: every victim (non-running job whose slug is in
 * `victimSlugs`) must leave a durable history.jsonl record before it
 * disappears from queue.json — a manual clear used to just filter the row
 * out with no trace (a job could vanish with zero audit trail; see the
 * 2026-08-30 sigma `788-pr-sweep-final-gate` incident). Non-terminal victims
 * (pending/investigating/needs_review/quarantined) are force-transitioned to
 * 'skipped' — never 'completed', since a manually-cleared job did not ship.
 * Victims already terminal (completed/failed/skipped) keep their real
 * status; they just get a statusHistory note + a history row so they don't
 * silently drop before aging past HISTORY_RETENTION_MS.
 *
 * Mutates `state.jobs` in place (drops the victims, same contract as
 * reconcile()) and returns the job snapshots to append to history.jsonl.
 */
function applyClearQueueVictims(state, victimSlugs, archiveNoteBySlug, archiveDir) {
  const historyEntries = [];
  for (const job of state.jobs) {
    if (!victimSlugs.has(job.slug)) continue;
    const reason = archiveNoteBySlug?.get(job.slug) ?? `PRD archived to ${archiveDir}`;
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'skipped') {
      // Already terminal — keep the real status, just record the clear.
      const history = Array.isArray(job.statusHistory) ? job.statusHistory : [];
      history.push({ from: job.status, to: job.status, reason, source: 'clear-queue', at: new Date().toISOString() });
      while (history.length > STATUS_HISTORY_CAP) history.shift();
      job.statusHistory = history;
    } else {
      transitionJob(job, 'skipped', { reason, source: 'clear-queue' });
    }
    if (!job.finishedAt) job.finishedAt = new Date().toISOString();
    historyEntries.push({ ...job });
  }
  state.jobs = state.jobs.filter((j) => !victimSlugs.has(j.slug));
  return historyEntries;
}

// Body of the 'schedule:*' IPC handler, exported so the agent op (agentOps/ops/actions.cjs) calls the same function.
async function schedulerForceTick() {
  await auditHumanPress('force-tick');
  // Bypass the billing-poll gate entirely — fire pending jobs immediately regardless of meter state.
  // Clears any existing pause first (same semantics as run-now).
  await clearPause('run-now');
  try {
    const result = await runDueJobs({ bypassLoadGate: true, human: true });
    return forceTickOutcome(result);
  } catch (e) {
    logs.writeLine({ level: 'error', scope: 'scheduler', message: 'runDueJobs error (force-tick)', meta: { error: e?.message } });
    return { ok: false, kind: 'error', message: `Failed to fire batch: ${e?.message ?? String(e)}` };
  }
}

// Body of the 'schedule:*' IPC handler, exported so the agent op (agentOps/ops/actions.cjs) calls the same function.
async function schedulerAdoptPrd({ slug }) {
  if (!(await prdPaths.safeSlugPath(slug))) return { ok: false, kind: 'error', message: 'invalid slug' };
  const state = await readQueue();
  const job = state.jobs.find((j) => j.slug === slug);
  if (!job) return { ok: false, kind: 'error', message: 'not found' };
  if (job.status !== 'quarantined') {
    return { ok: false, kind: 'error', message: `job status is "${job.status}" — only a quarantined PRD may be adopted` };
  }
  const result = await remote.updatePrd({
    slug,
    cwd: job.cwd,
    frontmatter: { createdVia: 'legacy-adopted', issuedAt: new Date().toISOString() },
  });
  if (!result.ok) return { ok: false, kind: 'error', message: result.error ?? 'adopt failed' };
  appendAuditEvent('scheduler_prd_adopted', { slug, cwd: job.cwd ?? null, source: 'ipc:schedule:adopt-prd' });
  // Promote the row to 'pending' immediately rather than waiting for the
  // next poll tick — the Scheduler tab's "adopt PRD" click should be
  // visibly effective within this one round-trip.
  const freshState = await readQueue();
  await reconcile(freshState);
  await writeQueue(freshState);
  await broadcast({ flush: true });
  return { ok: true, kind: 'info', message: `Adopted ${slug} — it will run as a normal pending job` };
}

// Body of the 'schedule:*' IPC handler, exported so the agent op (agentOps/ops/actions.cjs) calls the same function.
async function schedulerSetPrdDisposition({ slug, cwd, disposition, dependsOn }) {
  if (!(await prdPaths.safeSlugPath(slug))) return { ok: false, kind: 'error', message: 'invalid slug' };
  const result = await remote.setPrdDisposition({ slug, cwd, disposition, dependsOn });
  if (!result.ok) return { ok: false, kind: 'error', message: result.error ?? 'disposition change failed' };
  appendAuditEvent('scheduler_prd_disposition_set', { slug, cwd: cwd ?? null, disposition, source: 'ipc:schedule:set-prd-disposition' });
  await broadcast({ flush: true });
  return { ok: true, kind: 'info', message: `${slug} is now ${disposition === 'new-head' ? 'an independent head' : 'attached behind the chosen chain'}` };
}

// Body of the 'schedule:*' IPC handler, exported so the agent op (agentOps/ops/actions.cjs) calls the same function.
async function schedulerRunNow() {
  await auditHumanPress('run-now');
  // Manual run-now overrides any auto-pause. Clear it first.
  await clearPause('run-now');
  runDueJobs({ bypassLoadGate: true, human: true }).catch((e) => logs.writeLine({ level: 'error', scope: 'scheduler', message: 'runDueJobs error (run-now)', meta: { error: e?.message } }));
  return { ok: true };
}

// Body of the 'schedule:*' IPC handler, exported so the agent op (agentOps/ops/actions.cjs) calls the same function.
async function schedulerRescan() {
  const { added, removed } = await mutate(async (state) => {
    const before = new Set(state.jobs.map((j) => j.slug));
    await reconcile(state);
    const after = new Set(state.jobs.map((j) => j.slug));
    const added = [...after].filter((slug) => !before.has(slug)).length;
    const removed = [...before].filter((slug) => !after.has(slug)).length;
    return { added, removed };
  });
  await broadcast();
  let message;
  if (added === 0 && removed === 0) message = 'Rescanned — no new/removed PRD files';
  else if (added > 0 && removed === 0) message = `Rescanned — ${added} new PRD file(s) picked up`;
  else if (added === 0 && removed > 0) message = `Rescanned — ${removed} PRD file(s) removed from disk`;
  else message = `Rescanned — ${added} new PRD file(s) picked up, ${removed} removed from disk`;
  return { ok: true, kind: 'info', message };
}

// Body of the 'schedule:*' IPC handler, exported so the agent op (agentOps/ops/actions.cjs) calls the same function.
async function schedulerClearQueue() {
  ensureDirs();
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveDir = path.join(schedulerPaths.scheduledPlansRoot(), 'prds-archived', ts);
  const state = await readQueue();
  const victims = state.jobs.filter((j) => j.status !== 'running');
  if (victims.length === 0) {
    return { ok: true, archived: 0, archivedTo: null };
  }
  await fsp.mkdir(archiveDir, { recursive: true });
  let archived = 0;
  const archiveNoteBySlug = new Map();
  for (const job of victims) {
    const srcDir = await prdPaths.findPrdDir(job.slug) ?? prdPaths.prdDirForCwd(job.cwd);
    const src = path.resolve(path.join(srcDir, `${job.slug}.md`));
    if (!src.startsWith(srcDir + path.sep)) continue;
    const dst = path.join(archiveDir, `${job.slug}.md`);
    try {
      await fsp.rename(src, dst);
      archived++;
      archiveNoteBySlug.set(job.slug, `PRD file archived to ${archiveDir}`);
    } catch (e) {
      // ENOENT: the .md is already gone (reconcile would drop it on next
      // read anyway). Either way, fall through and remove from queue.
      if (e?.code !== 'ENOENT') {
        logs.writeLine({ level: 'warn', scope: 'scheduler', message: 'clear-queue: rename failed', meta: { slug: job.slug, error: e?.message } });
      }
      archiveNoteBySlug.set(job.slug, `PRD file already gone (ENOENT) when archiving to ${archiveDir}`);
    }
  }
  await mutate(async (s) => {
    const victimSlugs = new Set(victims.map((j) => j.slug));
    const historyEntries = applyClearQueueVictims(s, victimSlugs, archiveNoteBySlug, archiveDir);
    // Append BEFORE this mutate's writeQueue persists s.jobs without the
    // victims (mutate() only writes after this callback resolves) — same
    // append-before-drop ordering queueHistory.cjs's reconcile() callers
    // use, so a crash right after this handler returns can never leave a
    // row gone from queue.json with nothing in history.jsonl yet.
    if (historyEntries.length > 0) {
      await queueHistory.appendHistory(historyEntries);
    }
    await reconcile(s);
    return null;
  });
  await broadcast();
  return { ok: true, archived, archivedTo: archiveDir };
}

// Read-only bodies of schedule:state / health / read-log / get-history — shared
// with the agent ops (lib/agentOps/ops/insights.cjs).
async function readScheduleState() {
  const state = await readQueue();
  return buildScheduleStatePayload(state);
}

async function readScheduleHealth() {
  const state = await readQueue();
  const runningJobs = [];
  for (const j of state.jobs) {
    if (j.status === 'running' && j.runtime) {
      runningJobs.push({
        slug: j.slug,
        startedAt: j.startedAt ? Date.parse(j.startedAt) : 0,
        pid: j.runtime.pid ?? 0,
      });
    }
  }
  return {
    bootedAt,
    lastPollAt,
    lastPollOk,
    consecutiveFailures,
    lastFailureKind,
    backoffNextAt,
    nextResetCached: cachedNextReset,
    pausedSince: state.paused ? Date.parse(state.paused.since) : null,
    pauseReason: state.paused?.reason ?? null,
    runningJobs,
  };
}

/** @param {{ slug: string, runId: string }} a */
async function readRunLog({ slug, runId }) {
  // Defense-in-depth: re-check containment after path.resolve even though
  // SLUG_RE / RUN_ID_RE already forbid path separators.
  const logPath = path.resolve(path.join(schedulerPaths.runsDir(), runId, `${slug}.log`));
  if (!logPath.startsWith(schedulerPaths.runsDir() + path.sep)) {
    return { ok: false, error: 'invalid slug or runId' };
  }
  try {
    const text = await fsp.readFile(logPath, 'utf8');
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: e?.message };
  }
}

/** @param {any} payload */
async function readScheduleHistory(payload) {
  const limit = (payload && typeof payload.limit === 'number') ? payload.limit : 50;
  try {
    const state = await readQueue();
    const historyEntries = await queueHistory.readHistory({ limit });
    return { ok: true, jobs: selectHistoryJobs(state.jobs, limit, historyEntries) };
  } catch (e) {
    return { ok: false, jobs: [], error: e?.message ?? 'read failed' };
  }
}

function registerScheduleHandlers() {
  ensureDirs();
  supervisor.registerHandlers();

  // Cheap read only — no reconcile(), no writeQueue(). The renderer treats
  // this as a fast call behind a 5s deadline (scheduleState.ts's
  // withTimeout), but reconcile() does a cross-project PRD discovery walk
  // plus a disk write, which could blow that deadline and, worse, throw
  // outright on a torn queue.json (reconcile refuses to run against
  // `state.unreadable`) — turning a recoverable read into a rejected IPC and
  // an error toast. Discovery still runs on a fixed cadence elsewhere:
  // tickQueue (every POLL_INTERVAL_MS, 60s), rescheduleTimer, broadcast()'s
  // coalescer (getPayload), schedule:rescan and schedule:adopt-prd. Worst
  // case, a PRD dropped on disk while the Scheduler tab is open surfaces
  // here within ~POLL_INTERVAL_MS + BROADCAST_COALESCE_MS (~60.2s) — via
  // tickQueue's reconcile + its trailing broadcast() — not via this handler.
  ipcMain.handle('schedule:state', () => readScheduleState());

  // Session-Manager-wide claude -p slot pool (lib/scheduler/sessionSlots.cjs) —
  // read-only diagnostic surface for the Home widget and the global
  // configuration tab.
  ipcMain.handle('schedule:session-slots', () => sessionSlots.snapshot());

  // Read-only: where Epic/job git worktrees (and so their CLI transcript encodings) live.
  ipcMain.handle('schedule:worktree-base', () => require('./lib/scheduler/schedulerPaths.cjs').worktreeBase());

  // Home-tab control for the same pool: user-set cap in [0, 10], default 5.
  // 0 pauses new claude -p launches machine-wide without killing anything
  // already running. SM_SESSION_SLOTS (if set) still overrides this at read
  // time — sessionSlots.snapshot().envOverride tells the UI to disable itself.
  ipcMain.handle('schedule:set-session-slots', validated(schemas.setSessionSlotsSchema, async (data) => {
    sessionSlots.setCap(data.cap);
    return sessionSlots.snapshot();
  }));

  ipcMain.handle('schedule:health', () => readScheduleHealth());

  // Queue-health header (PRD): the one honest read of "why does the queue
  // look stale" — reuses classifyQueueHealth so the UI and the starvation
  // watchdog can never disagree. `cwd` is optional (null = machine-wide,
  // matching WindowStrip's own scopeCwd fallback).
  ipcMain.handle('schedule:queue-health', async (_e, payload) =>
    readQueueHealth((payload && typeof payload.cwd === 'string') ? payload.cwd : null));

  ipcMain.handle('schedule:force-tick', () => schedulerForceTick());

  // .default({}) so callers may omit the payload entirely (same as the old `partial || {}`).
  ipcMain.handle('schedule:set-config', validated(schemas.setConfigSchema.default({}), setSchedulerConfig));

  ipcMain.handle('schedule:reset-job', validated(schemas.scheduleResetJob, async ({ slug, cwd }) => {
    if (!(await prdPaths.safeSlugPath(slug))) return { ok: false, error: 'invalid slug' };
    const outcome = await mutate((state) => {
      const idx = state.jobs.findIndex((j) => prdPaths.jobMatchesSlugAndCwd(j, slug, cwd));
      if (idx < 0) return { kind: 'not-found' };
      // Guard is in resetJobFields: refuses to reset an already-'completed'
      // or already-'skipped' job without force:true (see its doc comment for
      // why each is refused). This handler never passes force — there is no
      // force option on the renderer IPC path — so resetRefusalMessage's
      // canForce:false tells the caller to use scheduler_reset_job instead.
      const status = state.jobs[idx].status;
      if (!resetJobFields(state.jobs[idx], null, { source: 'ipc:schedule:reset-job' })) {
        return { kind: 'refused', status };
      }
      return { kind: 'ok' };
    });
    if (outcome.kind === 'not-found') return { ok: false, error: 'not found' };
    if (outcome.kind === 'refused') {
      return { ok: false, error: resetRefusalMessage(outcome.status, { canForce: false }) };
    }
    await broadcast({ flush: true });
    return { ok: true };
  }));

  // Renderer-facing counterpart to prdCreate.cjs's chat:create-prd handler
  // (index.cjs): calls the SAME remote.updatePrd the admin HTTP route/MCP
  // tool use, so "stamps it through the API" holds for the Scheduler tab's
  // one-click adopt action too, not just a direct fs write. Only a
  // 'quarantined' row is eligible — see reconcile()'s provenance gate.
  ipcMain.handle('schedule:adopt-prd', validated(schemas.scheduleSlug, (args) => schedulerAdoptPrd(args)));

  // Scheduler UI's "change disposition" action (scheduler wave-disposition
  // PRD): promotes an appended wave to its own head, or re-attaches a head
  // behind another chain. Thin wrapper over remote.setPrdDisposition, which
  // validates the rewrite (cycle-safety, running/completed rows untouched)
  // before delegating to the same remote.updatePrd every other PRD edit
  // path uses — see that method's own comment in this file.
  ipcMain.handle('schedule:set-prd-disposition', validated(schemas.scheduleSetPrdDisposition, (args) => schedulerSetPrdDisposition(args)));

  ipcMain.handle('schedule:run-now', () => schedulerRunNow());

  ipcMain.handle('schedule:pause', async () => {
    await setPaused('manual', null);
    return { ok: true };
  });

  ipcMain.handle('schedule:resume', async () => {
    await clearPause('manual');
    return { ok: true };
  });

  // Re-scan prds/ folder and merge into queue.json. `schedule:state` is a
  // cheap read with no reconcile of its own — this is the renderer's
  // explicit, immediate discovery path (mutate() + reconcile() + broadcast())
  // for "I just dropped a PRD on disk and want it to show up now" rather than
  // waiting for tickQueue's next ~60s pass.
  ipcMain.handle('schedule:rescan', () => schedulerRescan());

  ipcMain.handle('schedule:clear-queue', () => schedulerClearQueue());

  ipcMain.handle('schedule:open-folder', async () => {
    const { shell } = require('electron');
    await shell.openPath(schedulerPaths.scheduledPlansRoot());
    return { ok: true };
  });

  ipcMain.handle('schedule:read-prd', validated(schemas.scheduleSlug, async ({ slug }) => {
    const filePath = await prdPaths.safeSlugPath(slug);
    if (!filePath) return { ok: false, error: 'invalid slug' };
    try {
      const text = await fsp.readFile(filePath, 'utf8');
      return { ok: true, text };
    } catch (e) {
      return { ok: false, error: e?.message };
    }
  }));

  ipcMain.handle('schedule:read-log', validated(schemas.scheduleReadLog, readRunLog));


  ipcMain.handle('schedule:write-prd', validated(schemas.scheduleWritePrd, async (data) => {
    // Editing an existing PRD writes back to whichever dir it already lives
    // in; a brand-new slug (no cwd known yet — e.g. the renderer's "New PRD"
    // template, authored before the user fills in `cwd`) falls back to the
    // legacy global dir until it's re-saved with a real cwd and migrated by
    // the next reconcile-driven scan.
    const dir = (await prdPaths.findPrdDir(data.slug)) ?? schedulerPaths.prdsRoot();
    if (dir === schedulerPaths.prdsRoot()) ensureDirs();
    const resolved = prdPaths.safeSlugPathIn(dir, data.slug);
    if (!resolved) return { ok: false, error: 'invalid slug' };
    try {
      await config.writeTextAtomic(resolved, data.body, { writer: 'scheduler' });
    } catch (e) {
      return { ok: false, error: e?.message ?? 'write failed' };
    }
    try {
      const stat = await fsp.stat(resolved);
      return { ok: true, bytesWritten: stat.size };
    } catch (e) {
      return { ok: false, error: e?.message ?? 'stat failed' };
    }
  }));

  // Optional { cwd } scopes the scan to one project; concurrent calls with the
  // same cwd key share one in-flight scan (PRD 3063 — heap OOM loop).
  ipcMain.handle('schedule:list-prds', async (_e, payload) => listPrdsShared({ cwd: payload?.cwd }));

  // Return last N completed/failed jobs from queue.json, newest first.
  // Purely additive: no schema change, no archive-folder read needed.
  ipcMain.handle('schedule:get-history', (_e, payload) => readScheduleHistory(payload));

}

function stopDispatchLoop() {
  if (dispatchLoopHandle) { dispatchLoopHandle.stop(); dispatchLoopHandle = null; }
}

/** Shutdown path: stop the timers this module owns. */
function stop() {
  stopDispatchLoop();
  cancelMemoryBackfill();
}

// Body of the 10-minute maintenance interval (self-heal, escalations, restores).
// Extracted so a throw is testable through guardedTick.
function rescheduleIntervalTick() {
  rescheduleTimer().catch(() => {});
  const s = readQueueSync();
  // Periodic self-heal: re-run the verifier over stale needs_review jobs so a
  // job whose work actually landed (committed in-window, no FAIL sentinel)
  // auto-clears WITHOUT waiting for the next app restart. Cheap-guarded by
  // shouldRunPeriodicReverify, which reuses isRescanCandidate so the guard
  // and the candidate filter can never drift apart again (they did once —
  // see that function's comment). Test seam:
  // _setPeriodicReverifyEnabledForTests(false) (boot reverify above stays always-on).
  // reverifyNeedsReview's auto-fix loop is capped downstream by
  // MAX_CONCURRENT_INVESTIGATIONS (spawnInvestigation queues/early-returns
  // past it), so this interval firing cannot fan out investigations.
  if (periodicReverifyEnabled) {
    if (reviewLadder.shouldRunPeriodicReverify(s.jobs)) {
      reverifyNeedsReview().catch(() => {});
    }
    // A quarantined row only ever promotes to 'pending' through
    // reconcile()'s adopt path (see reconcile()'s "Adopt path" comment) —
    // it re-checks the PRD file's createdVia stamp every pass. broadcast()
    // already runs reconcile+writeQueue on every normal poll tick, but an
    // idle queue (nothing pending/running to fire) can back off that
    // cadence for a long time; this guarantees an adopted-but-still-
    // quarantined row is re-checked within 10 minutes regardless.
    if (s.jobs.some((j) => j.status === 'quarantined')) {
      broadcast().catch(() => {});
    }
  }
  // Age-based escalation (independent of the self-heal kill-switch above —
  // this is a monitoring signal, not an auto-fix action): a quarantined
  // row nobody has adopted or archived past QUARANTINE_ESCALATE_MS is
  // warn-logged by project + slug + age so it cannot sit stranded and
  // silent (the four burrow-project rows this PRD was written against).
  for (const stale of budget.findStaleQuarantinedJobs(s.jobs, Date.now(), QUARANTINE_ESCALATE_MS)) {
    console.warn(
      `[scheduler] QUARANTINED PRD STALE: project=${stale.cwd ?? '(unknown)'} slug=${stale.slug} `
      + `age=${Math.round(stale.ageMs / 3_600_000)}h (>= ${Math.round(QUARANTINE_ESCALATE_MS / 3_600_000)}h threshold) — `
      + `adopt it from the Scheduler tab's Quarantined filter, or archive it; nothing else will clear this`,
    );
    appendAuditEvent('prd_quarantine_stale', { slug: stale.slug, cwd: stale.cwd, ageMs: stale.ageMs });
  }

  // Estimate-relative overrun escalation. Sits in the blind spot between
  // the 4h deadman and the 20-minute idle-output watchdog: a job that keeps
  // producing output while looping trips neither, so nothing noticed a PRD
  // running 9x its own estimate until a human went looking. Escalate loudly;
  // never kill on an estimate (see JOB_OVERRUN_FACTOR).
  for (const over of budget.findOverrunningJobs(s.jobs, Date.now())) {
    console.warn(
      `[scheduler] JOB OVERRUNNING ESTIMATE: project=${over.cwd ?? '(unknown)'} slug=${over.slug} `
      + `ran=${Math.round(over.ranMs / 60_000)}m vs estimate=${over.estimateMinutes}m `
      + `(${over.ratio.toFixed(1)}x, threshold ${budget.JOB_OVERRUN_FACTOR}x floor ${Math.round(budget.JOB_OVERRUN_FLOOR_MS / 60_000)}m) — `
      + `still running; the ${Math.round(MAX_JOB_DURATION_MS / 3_600_000)}h deadman has NOT fired yet. `
      + `Check the run log, then let it finish or cancel it via scheduler_cancel_job`,
    );
    appendAuditEvent('job_overrunning_estimate', {
      slug: over.slug, cwd: over.cwd, estimateMinutes: over.estimateMinutes, ranMs: over.ranMs, ratio: over.ratio,
    });
    // Durable stamp so schedule:state (and therefore the renderer) can see
    // this without re-deriving it — the console.warn/audit event above are
    // visible only in the log, never on the row itself. Display-only
    // advisory field; re-stamped in place every sweep, never appended.
    mutate((state) => {
      const j = state.jobs.find((x) => x.slug === over.slug);
      if (!j) return;
      j.overrun = {
        ratio: over.ratio, ranMs: over.ranMs, estimateMinutes: over.estimateMinutes, at: new Date().toISOString(),
      };
    }).catch((e) => console.warn('[scheduler] overrun stamp failed', e?.message));
  }

  // Stranded-investigation restore. Unlike the two escalations above, this
  // one ACTS: 'investigating' is a transient status whose restore
  // (spawnInvestigation's onExit/catch) only runs inside the process that
  // spawned the probe, so an app restart mid-probe leaves the row frozen
  // there forever (see findStrandedInvestigations' header, and the
  // "'investigating' must never be the job's resting state" comment at
  // spawnInvestigation's onExit). This restores each stranded row to the
  // exact terminal status it already carried before the probe was
  // spawned — it never re-runs or re-investigates anything.
  const stranded = budget.findStrandedInvestigations(s.jobs, Date.now(), INVESTIGATION_MAX_MS);
  if (stranded.length > 0) {
    mutate((ms) => {
      for (const st of stranded) {
        const j = ms.jobs.find((x) => x.slug === st.slug);
        if (!j || j.status !== 'investigating') continue; // race guard — may have resolved since the scan above
        transitionJob(j, st.restoreStatus, { reason: `stranded investigation restored after ${Math.round(st.ageMs / 60_000)}m with no live probe behind it`, source: 'findStrandedInvestigations' });
        delete j.runtime;
        console.warn(
          `[scheduler] STRANDED INVESTIGATION RESTORED: project=${st.cwd ?? '(unknown)'} slug=${st.slug} `
          + `age=${Math.round(st.ageMs / 3_600_000)}h (>= ${Math.round(INVESTIGATION_MAX_MS / 3_600_000)}h threshold), no live probe — `
          + `restored to '${st.restoreStatus}'`,
        );
        appendAuditEvent('investigation_stranded_restored', { slug: st.slug, cwd: st.cwd, ageMs: st.ageMs, restoreStatus: st.restoreStatus });
      }
    })
      .then(() => broadcast({ flush: true }))
      .catch(() => {});
  }

  // Per-project starvation (PRD 1087): a project with pending work that has
  // been passed over on every tick while OTHER projects dispatch. Nothing
  // else distinguishes "no pending work" from "pending work, never
  // started" — the 2026-09-01 NN-ordering starvation ran 3.5 h unnoticed.
  // Escalation only, same shape as the quarantine/overrun warnings above.
  const starvedProjects = findStarvedProjects(s.jobs, Date.now(), STARVATION_ESCALATE_MS, s.lastDispatchAtByCwd);
  // Each event names the root blocker; a known preflight wait is skipped.
  reportStarvedProjects(starvedProjects, s.jobs, s.launchBlocks, s.config);

  // Bounded failed -> pending auto-reset (PRD 1151), plus the stuck-failed
  // escalation now narrowed to only the rows that auto-reset gave up on.
  // See selectFailedAutoResetTargets' + findStuckFailedJobs' headers.
  // Computed together, acted on in the SAME mutate(...) pass, so the
  // stuckFailedNotified race guard below and the auto-reset race guard
  // above it can never observe two different snapshots of the same row.
  // Kill-switches: SM_FAILED_AUTORESET_DISABLE=1 / SM_STUCK_FAILED_ESCALATE_DISABLE=1.
  const autoResetTargets = reviewLadder.failedAutoResetDisabled()
    ? []
    : reviewLadder.selectFailedAutoResetTargets(s.jobs, Date.now(), reviewLadder.FAILED_AUTORESET_MS);
  const stuckFailed = reviewLadder.stuckFailedEscalationDisabled()
    ? []
    : reviewLadder.findStuckFailedJobs(s.jobs, Date.now(), reviewLadder.STUCK_FAILED_ESCALATE_MS);
  // Bounded automatic terminal decision for exhausted needs_review rows
  // (this PRD): computed alongside the failed-row passes above and acted
  // on in the SAME mutate(...) pass below, for the same race-guard reason
  // — a row's exhaustedResolveAttempts counter must never be read from one
  // snapshot and written from another. Kill-switch: SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE=1.
  const exhaustedNeedsReviewTargets = reviewLadder.needsReviewAutoResolveDisabled()
    ? []
    : reviewLadder.selectExhaustedNeedsReviewTargets(s.jobs, Date.now(), reviewLadder.NEEDS_REVIEW_RESOLVE_MS);
  // Bounded automatic exit for quarantined rows (this PRD): computed
  // alongside the passes above and acted on in the SAME mutate(...) pass
  // below, for the same race-guard reason — quarantineResolveAttempts must
  // never be read from one snapshot and written from another, and the
  // createdVia re-check inside autoResolveQuarantine must happen in the
  // same turn as the transition it gates. Kill-switch:
  // SM_QUARANTINE_AUTORESOLVE_DISABLE=1.
  const quarantineTargets = budget.quarantineAutoResolveDisabled()
    ? []
    : budget.selectQuarantineAutoResolveTargets(s.jobs, Date.now(), QUARANTINE_ESCALATE_MS);
  if (autoResetTargets.length > 0 || stuckFailed.length > 0 || exhaustedNeedsReviewTargets.length > 0 || quarantineTargets.length > 0) {
    mutate(async (ms) => {
      for (const target of autoResetTargets) {
        const j = ms.jobs.find((x) => x.slug === target.slug);
        if (!j || j.status !== 'failed' || isCancelledRow(j) || (j.failedAutoResetAttempts ?? 0) >= reviewLadder.FAILED_AUTORESET_CAP) continue; // race guard
        const attempt = (j.failedAutoResetAttempts ?? 0) + 1;
        j.failedAutoResetAttempts = attempt;
        const reason = `auto-reset after ${Math.round(reviewLadder.FAILED_AUTORESET_MS / 60_000)}m failed (attempt ${attempt}/${reviewLadder.FAILED_AUTORESET_CAP})`;
        // resetJobFields is the same field-clearing list the admin
        // scheduler_reset_job handler uses (ipc:schedule:reset-job) — reuse
        // it rather than inventing a second list. It also sets job.error to
        // the reason text passed in; we clear that back to null right
        // after since this is a clean auto-reset, not a recorded error.
        if (!resetJobFields(j, reason, { source: 'autoResetFailed' })) continue;
        j.error = null;
        delete j.stuckFailedNotified;
        console.warn(
          `[scheduler] FAILED PRD AUTO-RESET: project=${j.cwd ?? '(unknown)'} slug=${j.slug} `
          + `failed=${Math.round(target.ageMs / 60_000)}m (>= ${Math.round(reviewLadder.FAILED_AUTORESET_MS / 60_000)}m threshold) — ${reason}`,
        );
        appendAuditEvent('job_auto_reset_failed', { slug: j.slug, cwd: j.cwd, ageMs: target.ageMs, attempt });
      }
      for (const stuck of stuckFailed) {
        const j = ms.jobs.find((x) => x.slug === stuck.slug);
        if (!j || j.status !== 'failed') continue; // race guard
        // Still has auto-reset attempts left — it will be (or already was,
        // earlier this same pass) picked up by the loop above instead.
        // Never log "reset it by hand" for a row that isn't actually stuck.
        if ((j.failedAutoResetAttempts ?? 0) < reviewLadder.FAILED_AUTORESET_CAP) continue;
        const outcome = applyStuckFailedAutoSkip(j, stuck.ageMs);
        if (!outcome) continue;
        console.warn(
          `[scheduler] FAILED PRD STUCK: project=${stuck.cwd ?? '(unknown)'} slug=${stuck.slug} `
          + `failed=${Math.round(stuck.ageMs / 3_600_000)}h (>= ${Math.round(reviewLadder.STUCK_FAILED_ESCALATE_MS / 3_600_000)}h threshold) — `
          + `auto-reset cap exhausted (${reviewLadder.FAILED_AUTORESET_CAP}/${reviewLadder.FAILED_AUTORESET_CAP} attempts); auto-skipped to unblock dependents`,
        );
        appendAuditEvent('job_stuck_failed', { slug: stuck.slug, cwd: stuck.cwd, ageMs: stuck.ageMs, outcome });
      }
      for (const target of exhaustedNeedsReviewTargets) {
        const j = ms.jobs.find((x) => x.slug === target.slug);
        const outcome = applyNeedsReviewAutoResolve(j, ms.jobs);
        if (outcome) {
          console.warn(
            `[scheduler] NEEDS_REVIEW AUTO-RESOLVE: project=${j.cwd ?? '(unknown)'} slug=${j.slug} `
            + `exhausted=${Math.round(target.ageMs / 60_000)}m (>= ${Math.round(reviewLadder.NEEDS_REVIEW_RESOLVE_MS / 60_000)}m threshold) — outcome=${outcome}`,
          );
        }
      }
      for (const target of quarantineTargets) {
        const j = ms.jobs.find((x) => x.slug === target.slug);
        if (!j || j.status !== 'quarantined' || (j.quarantineResolveAttempts ?? 0) >= budget.QUARANTINE_RESOLVE_CAP) continue; // race guard
        const outcome = await autoResolveQuarantine(j, target.ageMs);
        if (outcome) {
          console.warn(
            `[scheduler] QUARANTINED PRD AUTO-RESOLVE: project=${j.cwd ?? '(unknown)'} slug=${j.slug} `
            + `age=${Math.round(target.ageMs / 3_600_000)}h (>= ${Math.round(QUARANTINE_ESCALATE_MS / 3_600_000)}h threshold) — outcome=${outcome}`,
          );
        }
      }
    }).catch(() => {})
      .finally(() => {
        // An auto-resolve skip just made a notice due in THIS pass — flush
        // right away instead of waiting for the next one. Fire-and-forget:
        // never blocks this tick, never throws (flushDueReviewNotices
        // catches internally).
        flushDueReviewNotices().catch(() => {});
      });
  } else if (s.jobs.some((j) => j.reviewNotice && !j.reviewNotice.sentAt
    && (j.status === 'needs_review' || (j.status === 'skipped' && j.needsReviewAutoResolvedSkip)))) {
    // Ladder didn't fire this tick (row ineligible for auto-resolve, or SM_NEEDS_REVIEW_AUTORESOLVE_DISABLE=1) — flush any notice whose hold already expired, reusing this tick's own snapshot for the guard so a tick with nothing unsent reads nothing extra. Status-checked so a row that healed (e.g. a human reset, or a later run that completed) with a leftover unsent notice from a past episode no longer costs a queue read every tick — resetJobFields already deletes the notice outright, but this guard stays defensive in case a notice is ever left behind some other way.
    flushDueReviewNotices().catch(() => {});
  }
}

// Test-only seam: the periodic reverify pass is on in production; tests turn it
// off to isolate themselves from the unrelated reverify/broadcast side effects.
let periodicReverifyEnabled = true;
function _setPeriodicReverifyEnabledForTests(enabled) {
  periodicReverifyEnabled = enabled !== false;
}

/**
 * Boot hook for the supervisor. Always calls startSupervisor — the
 * SM_SUPERVISOR_DISABLE kill-switch lives in supervisor.cjs startSupervisor,
 * which logs '[supervisor] disabled via SM_SUPERVISOR_DISABLE=1'. A caller-side
 * env guard used to skip the call, so that line never reached the boot log
 * (tests/e2e/supervisor.spec.ts). `sup` is injectable for tests.
 */
function startSupervisorAtBoot(sup = supervisor) {
  sup.startSupervisor({ readQueue: readQueueSync });
}

async function init() {
  ensureDirs();
  // Held scheduler turns (heldSchedulerTurns.cjs) consult the same auto-dispatch
  // hold tickBody applies — registered before boot reconcile can finish a job.
  heldSchedulerTurns.setHoldProvider(() => currentProRatedHold(lastSeenConfig));
  // Boot phase — reconciliation, migrations, self-heal, first reset probe.
  // Guarded as a unit: everything below installs the timers that ARE the
  // running scheduler (poll loop, heartbeat, supervisor). A throw in here
  // used to reject init() and silently skip all of them, leaving an app
  // that looks up and holds the ownership lock but never ticks and never
  // writes a heartbeat — indistinguishable from a hung queue. Most of this
  // work is best-effort recovery; none of it is worth trading the scheduler
  // itself for. rescheduleTimer() in particular reaches the billing API,
  // which fails whenever the OAuth token is stale.
  try {
    // A slot freed anywhere (e.g. a chat run settled) may unblock a deferred
    // batch — advance the queue without waiting for the next 60s poll.
    sessionSlots.subscribe(() => { tickQueue().catch(() => {}); });
    // Boot-time expiry pass (process-local state is empty after a restart, so
    // this is a cheap belt-and-braces run against the freshly read queue).
    try { runReservationExpiryPass((await readQueue()).jobs); } catch { /* best-effort */ }
    await prdPaths.runPrdMigration();
    prdPaths.sweepQueueBackups().catch((e) => console.warn('[scheduler] backup sweep failed', e?.message));

    // Hydrate cached state from the sidecar before any scheduling decisions.
    loadSchedulerState();
    bootedAt = Date.now();
    // Seed the measured memory reservations from the runs folder ~60 s after start,
    // off the boot path (async batched reads; no-op at ≥ 30 samples).
    scheduleMemoryBackfill();

    // Boot reconciliation: finalize any job that was 'running' when the app died.
    // Check the run log first — a job that emitted result/success before the crash
    // should be marked 'completed', not 'failed', so it doesn't wedge the queue
    // via the failure-gate. A still-live executor is spared, not killed.
    //
    // classifyRunOutcome reads through readLastResultObject (64 KB normally, up to
    // 4 MB when the result line is torn).
    // Pre-compute all outcomes BEFORE entering the mutate lock so the blocking I/O
    // does not stall the event loop or hold the mutateTail chain during startup.
    //
    // Rows proven alive are adopted (left running, never killed) — see
    // partitionBootOrphans. Everything else is proven dead/exited and is safe to
    // classify immediately below.
    const bootSnap = readQueueSync();
    const bootLogPath = (j) => (j?.runId ? path.join(schedulerPaths.runsDir(), j.runId, `${j.slug}.log`) : null);
    // cwd + slug → { sha, ref } of the uncommitted work the boot worktree sweep
    // pinned before removing a dead job's checkout (PRD 2893). The stale-age
    // part of the sweep may not know the main tree (cwd null) — slug fallback.
    const bootUncommittedSnapshots = new Map();
    const bootSnapshotKey = (cwd, slug) => `${cwd || ''}\0${slug}`;
    const bootSnapshotFor = (j) => bootUncommittedSnapshots.get(bootSnapshotKey(j.cwd || DEFAULT_PROJECT_CWD, j.slug))
      || bootUncommittedSnapshots.get(bootSnapshotKey(null, j.slug))
      || null;

    // Partition FIRST (PRD 2908): the job-worktree sweep below must keep every
    // checkout the partition adopts — a run that printed PASS and exited just
    // before the restart is adopted on its fresh run log, and the reaper
    // finalizes it from its intact sm-job branch.
    const { immediate: immediateSlugs, adopted: adoptedSlugs } = partitionBootOrphans(bootSnap.jobs, {
      pidAlive: claudePidAlive,
      getLogPid: (j) => readSpawnedPidFromLog(bootLogPath(j)),
      getLogMtimeMs: (j) => readLogMtimeMs(bootLogPath(j)),
      logFreshWindowMs: IDLE_OUTPUT_KILL_MS,
      findLiveProcess: (j) => findLiveProcessForJob(j, {
        worktreeDir: jobWorktree.worktreeDirFor(j.cwd || DEFAULT_PROJECT_CWD, j.slug),
      }),
      readRecord: supervisorRecord.readSupervisorRecord,
    });

    // Worktree boot reconciliation (PRD 994): a job worktree that survives an
    // app crash/host reboot must not leak disk or a dangling branch forever —
    // this sweeps every known project cwd (every cwd referenced by a queue
    // row, plus the default project) and removes any of OUR worktrees still
    // registered there. Best-effort: never blocks the rest of boot.
    try {
      const worktreeCwds = new Set(bootSnap.jobs.map((j) => j.cwd).filter(Boolean));
      worktreeCwds.add(DEFAULT_PROJECT_CWD);
      // A job is spawned `detached: true`, so its `claude -p` executor can
      // survive this very app restart — a worktree found at boot is NOT, by
      // itself, proof its run already died. isLive checks the already-read
      // bootSnap (no extra queue read) for a live running-row pid, OR a live
      // /proc cwd holder under the checkout itself. See jobWorktreeBootLive.cjs.
      // rowPid walks the SAME record → runtime.pid → log-pid ladder
      // partitionBootOrphans uses, so the sweep and the partition can never
      // disagree about which executor is alive.
      const isLive = buildJobWorktreeIsLive({
        bootJobs: bootSnap.jobs,
        claudePidAlive,
        hasLiveHolder: gitWorktree.hasLiveHolder,
        cwdHolders: gitWorktree.listCwdHolders(),
        rowPid: (j) => bootRowPid(j, bootLogPath),
        adoptedSlugs: new Set(adoptedSlugs),
      });
      const sweep = await jobWorktree.reconcileWorktreesOnBoot([...worktreeCwds], { isLive });
      for (const s of (sweep && Array.isArray(sweep.snapshots)) ? sweep.snapshots : []) {
        if (s && s.key && s.sha && s.ref) bootUncommittedSnapshots.set(bootSnapshotKey(s.cwd, s.key), { sha: s.sha, ref: s.ref });
      }
    } catch (e) {
      console.error('[scheduler] boot worktree reconciliation failed', e?.message);
    }

    // Epic worktree boot reconciliation (PRD 1033): same sweep, epic kind —
    // reaps only a worktree whose owning Epic is no longer 'active' in that
    // project's own active-index.json (see epicWorktreeBoot.cjs). Reuses the
    // same known-cwd set as the job sweep above; best-effort, never blocks
    // the rest of boot.
    try {
      const worktreeCwds = new Set(bootSnap.jobs.map((j) => j.cwd).filter(Boolean));
      worktreeCwds.add(DEFAULT_PROJECT_CWD);
      await reconcileEpicWorktreesOnBoot([...worktreeCwds]);
    } catch (e) {
      console.error('[scheduler] boot epic-worktree reconciliation failed', e?.message);
    }

    const bootOutcomes = new Map();
    for (const j of bootSnap.jobs) {
      if (!immediateSlugs.includes(j.slug)) continue;
      const logPath = j.runId ? path.join(schedulerPaths.runsDir(), j.runId, `${j.slug}.log`) : null;
      let outcome = logPath ? classifyRunOutcome(logPath) : 'unknown';
      // A row whose run already wrote its exit marker (meta.json) is finalized
      // from that meta when the log tail alone can't say (killed/torn tail).
      if (outcome === 'unknown' || outcome === 'no_result') {
        let meta = null;
        try { meta = j.runId ? JSON.parse(fs.readFileSync(path.join(schedulerPaths.runsDir(), j.runId, `${j.slug}.meta.json`), 'utf8')) : null; } catch { /* no/torn meta — keep the log outcome */ }
        if (meta && typeof meta.exitCode === 'number') outcome = meta.exitCode === 0 ? 'success' : 'failed';
      }
      bootOutcomes.set(j.slug, outcome);
    }
    // Same evidence-before-failure gate reapDeadRunningJobs applies, resolved
    // BEFORE mutate() for the same reason (git spawn work must never run
    // inside mutate()'s single global serialization chain) — an orphaned job
    // classified 'failed'/'unknown' from its log tail alone can still have
    // actually landed a real commit before the app restarted mid-run.
    const bootLandedCommitEvidence = new Map();
    await Promise.all(bootSnap.jobs.map(async (j) => {
      if (!immediateSlugs.includes(j.slug) || j.status !== 'running') return;
      if (!j.landedCommit) return;
      const resolved = await resolveLandedCommitEvidence(j.cwd || DEFAULT_PROJECT_CWD, j.landedCommit, j.startedAt);
      if (resolved) bootLandedCommitEvidence.set(j.slug, j.landedCommit);
    }));
    const bootReconciledCompletions = [];
    await mutate((state) => {
      for (const j of state.jobs) {
        if (j.status !== 'running' || !immediateSlugs.includes(j.slug)) continue;
        const outcome = bootOutcomes.get(j.slug) ?? 'unknown';
        const pid = j.runtime?.pid;
        const killNote = pid ? ` (orphan pid=${pid}: dead)` : '';
        applyOrphanOutcome(j, outcome, killNote, bootLandedCommitEvidence.get(j.slug) || null, bootSnapshotFor(j));
        if (j.status === 'completed') bootReconciledCompletions.push({ slug: j.slug, cwd: j.cwd });
        console.log(`[scheduler] boot reconcile: slug=${j.slug} outcome=${outcome} → status=${j.status}`);
      }
    });
    for (const { slug, cwd } of bootReconciledCompletions) {
      await prdPaths.archiveCompletedPrd(slug, cwd);
    }

    // Proven-alive rows stay `running` and are never signalled (the boot worktree
    // sweep above already spares their checkout). No sessionSlots token is
    // acquired: pickNextBatch's untrackedRunning correction counts the row
    // against the pool, and reapDeadRunningJobs finalizes it on exit.
    if (adoptedSlugs.length) {
      const adoptedAtBoot = new Date().toISOString();
      const adoptedRunIds = new Map(bootSnap.jobs.filter((j) => adoptedSlugs.includes(j.slug)).map((j) => [j.slug, j.runId ?? null]));
      await mutate((state) => {
        for (const j of state.jobs) {
          // runId guard: never stamp a DIFFERENT later run of the same slug.
          if (j.status !== 'running' || !adoptedRunIds.has(j.slug) || (j.runId ?? null) !== adoptedRunIds.get(j.slug)) continue;
          j.adoptedAtBoot = adoptedAtBoot;
          delete j.supervisedAt; // a prior process's supervisor died with it
          console.log(`[scheduler] boot: adopted live executor for ${j.slug} (pid=${j.runtime?.pid ?? 'unknown'}) — left running, no signal`);
        }
      });
    }

    // Re-arm budget/idle/deadman + the quietMachine lease for the adopted rows
    // (a dispatch-loop pass repeats this for any row left without a supervisor).
    await superviseAdoptedRunsPass();

    // If we boot up while paused with a resumeAt in the past, clear it. This
    // happens when the app was closed across the reset window.
    const boot = await readQueue();
    await clearStaleDrainAtBoot(boot);
    if (boot.paused && (boot.paused.reason === 'manual' || boot.paused.reason === 'agent')) {
      console.log(`[scheduler] boot: clearing persisted '${boot.paused.reason}' pause so dispatch runs`);
      await clearPause('boot');
    } else if (boot.paused && boot.paused.resumeAt && new Date(boot.paused.resumeAt).getTime() <= Date.now()) {
      await clearPause('boot-elapsed');
    } else if (boot.paused && boot.paused.resumeAt) {
      // Re-arm the resume timer (lost across restart).
      await setPaused(boot.paused.reason, boot.paused.resumeAt);
    }

    // Self-heal stale needs_review flags using the current verifier (see
    // reverifyNeedsReview). Runs once on boot so a shipped verifier fix clears
    // its own historical false positives without manual retagging.
    await reverifyNeedsReview().catch((e) => {
      console.error(`[scheduler] boot reverify failed: ${e?.message ?? e}`);
    });

    await rescheduleTimer();

    // Once after boot reconciliation: deliver any turns held across a restart
    // whose hold has since cleared (never rejects).
    drainHeldSchedulerTurns();
    recoverOrphanReports();
  } catch (e) {
    console.error('[scheduler] boot phase failed — starting timers anyway:', e?.message);
    try {
      require('./logs.cjs').writeLine({
        scope: 'scheduler',
        level: 'error',
        message: 'boot phase failed; timers started anyway',
        meta: { error: e?.message },
      });
    } catch { /* logging must never be the thing that stops the scheduler */ }
  }
  // Refresh next-reset every 10 minutes — billing window can shift if usage
  // resets early or the auth token rotates. Tracked so re-init doesn't leak.
  if (rescheduleInterval) clearInterval(rescheduleInterval);
  rescheduleInterval = setInterval(() => {
    // One throwing tick (e.g. readQueueSync on a torn queue.json) must skip
    // only itself — the interval keeps firing and the failure is logged.
    guardedTick(rescheduleIntervalTick, 'rescheduleInterval tick failed');
  }, reviewLadder.REVERIFY_INTERVAL_MS);

  // Self-rescheduling poll loop with exponential backoff. Replaces the
  // old fixed-interval pollTimer + initialPollTimeout.
  if (pollLoopTimer) clearTimeout(pollLoopTimer);
  // First tick fires after the standard warmup delay so billing is ready.
  pollLoopTimer = setTimeout(() => { pollLoop().catch(() => {}); }, USAGE_REFRESH_INTERVAL_MS);
  if (pollLoopTimer.unref) pollLoopTimer.unref();

  // Supervisor: probe running jobs for wedged poll-loops. Supervisor calls
  // its injected readQueue() synchronously from supervisorTick and applyAction,
  // so pass the sync variant; the 15-min probe cadence makes the blocking cost
  // negligible vs IPC handler latency.
  // Always called: startSupervisor owns the SM_SUPERVISOR_DISABLE kill-switch and logs it.
  startSupervisorAtBoot();

  // Heartbeat: once per minute, log queue state for 24h visibility.
  // setInterval callback is sync; readQueueSync stays sync to avoid awaiting
  // inside the timer body (and the 60s cadence makes the cost moot).
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  heartbeatInterval = setInterval(() => heartbeatTick(), 60_000);
  if (heartbeatInterval.unref) heartbeatInterval.unref();

  // Dispatch's own periodic driver: cadence is independent of pollLoop's billing
  // backoff. A loop tick meeting a cancelled cancelToken returns 'cancelled' from
  // tickBody; clearing stays with the starvation watchdog's existing force-clear.
  stopDispatchLoop();
  dispatchLoopHandle = startDispatchLoop({
    tick: () => tickQueue(),
    onError: (e) => console.warn('[scheduler] dispatch loop tick failed', e?.message),
  });

  // Wake-from-sleep: immediately re-poll and re-evaluate the queue.
  try {
    const { powerMonitor } = require('electron');
    powerMonitor.on('resume', () => {
      console.log('[scheduler] system resumed; re-polling and re-evaluating queue');
      if (pollLoopTimer) { clearTimeout(pollLoopTimer); pollLoopTimer = null; }
      backoffMs = 0;
      backoffNextAt = null;
      // Clear any paused-but-resumeAt-elapsed state immediately. Sync read:
      // the powerMonitor 'resume' callback fires rarely and isn't on the IPC
      // hot path; switching to async would require an IIFE wrapper for no gain.
      const wakeState = readQueueSync();
      if (wakeState.paused?.resumeAt && new Date(wakeState.paused.resumeAt).getTime() <= Date.now()) {
        clearPause('boot-elapsed').then(() => { runDueJobs().catch(() => {}); }).catch(() => {});
      }
      pollLoop().catch(() => {});
    });
  } catch (e) {
    console.warn('[scheduler] powerMonitor unavailable', e?.message);
  }
}

// Measured against this repo's own live+archived PRD set (868 entries
// across every local project — the admin route has no cwd filter by
// default): no single field dominates a listPrdsInternal() entry: title is
// the largest at ~30% of payload bytes, followed by slug/cwd/sourcePromptId/
// epicId at 12-14% each — the 353KB the route was shipping came from
// returning the full unbounded row count, not from one oversized field.
// This trims the fields an agent doesn't need to answer "what PRDs are
// there" (parallelGroup/estimateMinutes/sourcePromptId/epicId/
// archivedStatus); `fields=full` restores them.
function toCompactPrdEntry(entry) {
  const { slug, title, cwd, mtimeMs, archived, status, agentType } = entry;
  const out = { slug, title, cwd, mtimeMs, archived, status, agentType };
  // Only when set, so the compact page stays small.
  if (entry.heldReason) out.heldReason = entry.heldReason;
  if (entry.waitingOn) out.waitingOn = entry.waitingOn;
  // A human-cancelled row keeps status failed/needs_review; the marker is
  // what tells it apart from a real failure (lib/scheduler/cancelledRow.cjs).
  if (entry.cancelled === true) out.cancelled = true;
  return out;
}

/**
 * listPrdsInternal() → every live + archived PRD across every project,
 * with each entry's real job status folded in (`status`: the live queue
 * row's status, or the resolved terminal status for an archived entry, or
 * null when no queue row exists yet — e.g. a PRD just written and not yet
 * picked up by reconcile()). Single source of truth for both the renderer's
 * `schedule:list-prds` IPC handler and the admin HTTP `GET
 * /admin/scheduler/prds` route (PRD 1024) — neither re-implements this scan.
 */
function normalizeListCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return cwd;
  // Same normalization createPrd applies to frontmatter cwd: tilde expansion,
  // trailing-slash strip, Epic-worktree path -> main checkout.
  return resolveProjectContext({ cwd: expandHome(cwd) }).cwd || cwd;
}

// Parsed rows by file path; every listing still stats every file, and parses
// only those whose stat changed (prdListCache.cjs). A listing drops the rows
// of files it finds gone; there is no entry cap.
let prdListCache = createPrdListCache();
function _resetPrdListCacheForTests() { prdListCache = createPrdListCache(); }

async function listPrdsInternal({ cwd: rawCwd } = {}) {
  ensureDirs();
  const cwd = normalizeListCwd(rawCwd);
  const out = [];
  const seenSlugs = new Set();
  const visitedDirs = new Set(); // read, or found missing
  const unreadDirs = new Set(); // failed to read: they and their subfolders keep their cached rows

  async function readDirInto(dir, { archived, nested = false }) {
    let entries;
    try {
      entries = await fsp.readdir(dir);
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        logs.writeLine({ level: 'warn', scope: 'scheduler', message: 'list-prds: readdir failed', meta: { dir, error: e?.message } });
        unreadDirs.add(path.resolve(dir));
        return;
      }
      entries = [];
    }
    visitedDirs.add(path.resolve(dir));
    prdListCache.keepOnly(dir, entries);
    const files = entries.filter((n) => n.endsWith('.md') && !n.startsWith('.')).map((n) => path.join(dir, n));
    if (archived && !nested) {
      // prds-archived/<ISO-ts>/*.md — exactly one level down (mirrors
      // budget.cjs computeDepHistorySatisfaction); never recurse further.
      for (const name of entries) {
        if (name.endsWith('.md') || name.startsWith('.')) continue;
        const sub = path.join(dir, name);
        let st;
        try {
          st = await fsp.lstat(sub);
        } catch (e) {
          if (e?.code !== 'ENOENT') unreadDirs.add(path.resolve(sub));
          continue;
        }
        if (st.isDirectory()) await readDirInto(sub, { archived, nested: true });
      }
    }
    for (const filePath of files) {
      const name = path.basename(filePath);
      try {
        // Stat before the parse: an edit landing in between is a miss next time.
        const stat = await fsp.stat(filePath);
        let entry = prdListCache.get(filePath, stat);
        if (!entry) {
          const parsed = await parsePrd(filePath);
          entry = {
            slug: parsed.slug,
            parallelGroup: parsed.parallelGroup,
            title: parsed.title,
            cwd: parsed.cwd || '',
            estimateMinutes: parsed.estimateMinutes,
            sourcePromptId: parsed.sourcePromptId,
            epicId: parsed.epicId ?? null,
            dependsOn: parsed.dependsOn ?? null,
            agentType: parsed.agentType ?? null,
            macroId: parsed.macroId ?? null,
            deliverable: parsed.deliverable ?? null,
            artifactPaths: parsed.artifactPaths ?? null,
            effort: parsed.effort ?? null,
            voiceId: parsed.voiceId ?? null,
            disposition: parsed.disposition ?? null,
            planId: parsed.planId ?? null,
            missionParent: parsed.missionParent ?? null,
            mtimeMs: stat.mtimeMs,
          };
          // Flat copies only: sliced strings into the parsed file text kept
          // every scanned PRD body alive (2026-11-08 heap snapshot, PRD 3063).
          flattenPrdEntry(entry);
          prdListCache.set(filePath, stat, entry);
        }
        // A slug can't be both live and archived at once, but a duplicate
        // slug found in two archive dirs (shouldn't happen — archiving is
        // a single rename — but is cheap to guard) is skipped rather than
        // double-counted.
        if (seenSlugs.has(entry.slug)) continue;
        seenSlugs.add(entry.slug);
        // From the directory, not the file, so never part of the cached entry.
        entry.archived = archived;
        out.push(entry);
      } catch (e) {
        logs.writeLine({ level: 'warn', scope: 'scheduler', message: 'list-prds: skipping unparseable file', meta: { name, error: e?.message } });
      }
    }
  }

  // Live PRDs first, so an archived duplicate (shouldn't exist, but a
  // stale rename copy is possible) never shadows the still-runnable live
  // entry.
  // A non-empty cwd scopes the scan to that one project's dirs (cost = that
  // project's files, not every project's); no cwd = the machine-wide scan.
  const scoped = typeof cwd === 'string' && cwd.length > 0;
  const liveDirs = scoped
    ? [...new Set([schedulerPaths.prdsRoot(), prdPaths.prdDirForCwd(cwd), ...listEpicPrdDirs(cwd)])]
    : prdPaths.candidatePrdsDirs();
  const archivedDirs = scoped
    ? [...new Set(listArchivedPrdDirs(cwd))]
    : prdPaths.candidateArchivedPrdsDirs();
  for (const dir of liveDirs) {
    await readDirInto(dir, { archived: false });
  }

  const archivedStart = out.length;
  for (const dir of archivedDirs) {
    await readDirInto(dir, { archived: true });
  }

  // Drop the rows of directories that are gone. A scoped listing knows only
  // about subfolders of what it read (a removed prds-archived/<ISO-ts>/);
  // every other directory may be another project's.
  prdListCache.keepDirs((dir) => {
    const parent = path.dirname(dir);
    if (visitedDirs.has(dir) || unreadDirs.has(dir) || unreadDirs.has(parent)) return true;
    return scoped && !visitedDirs.has(parent);
  });

  // Every entry (live and archived) gets a real job status folded in.
  // Archived PRDs need one resolved defensively (live queue row, falling
  // back to history.jsonl) rather than hard-coded 'completed', so this
  // stays correct if the archive-only-completed invariant ever changes; a
  // live entry with no queue row yet (just written, not yet reconciled)
  // gets `status: null`.
  const [state, histBySlug] = await Promise.all([
    readQueue(),
    queueHistory.historyTerminalBySlug().catch(() => new Map()),
  ]);
  const liveStatusBySlug = new Map(state.jobs.map((j) => [j.slug, j.status]));
  // heldReason (the live row's own) + waitingOn (the root blocker slug of a
  // dependency-blocked pending row, starvation.rootBlockersForProject).
  const liveRowBySlug = new Map(state.jobs.map((j) => [j.slug, j]));
  const waitingOnBySlug = new Map();
  const jobsByCwd = new Map();
  for (const j of state.jobs) {
    if (!j) continue;
    const key = j.cwd || DEFAULT_PROJECT_CWD;
    if (!jobsByCwd.has(key)) jobsByCwd.set(key, []);
    jobsByCwd.get(key).push(j);
  }
  for (const rows of jobsByCwd.values()) {
    if (!rows.some((j) => j.status === 'pending' && Array.isArray(j.dependsOn) && j.dependsOn.length > 0)) continue;
    for (const r of starvation.rootBlockersForProject(rows)) {
      for (const held of r.heldSlugs) waitingOnBySlug.set(held, r.slug);
    }
  }
  for (let i = 0; i < archivedStart; i++) {
    const entry = out[i];
    const live = liveRowBySlug.get(entry.slug);
    entry.heldReason = live && typeof live.heldReason === 'string' && live.heldReason ? flatString(live.heldReason) : null;
    entry.waitingOn = waitingOnBySlug.get(entry.slug) ?? null;
  }
  for (let i = 0; i < out.length; i++) {
    const entry = out[i];
    // `entry` is a freshly-synthesized PRD-listing row, not a persisted
    // ScheduleJob — assigning its `status` here is not a queue-job status
    // transition (no queue.json row is mutated, no statusHistory/audit
    // trail applies), so it is intentionally exempt from the
    // transitionJob-only rule enforced by scheduleJobTransitionsGrep.test.cjs.
    if (i < archivedStart) {
      entry.status = liveStatusBySlug.get(entry.slug) ?? null;
    } else {
      entry.archivedStatus = flatString(prdPaths.resolveArchivedPrdStatus(entry.slug, liveStatusBySlug, histBySlug));
      entry.status = entry.archivedStatus;
    }
    // Cancelled marker from the shared predicate — only when true, so a real
    // failure carries no cancelled key at all. No new status.
    if (isCancelledRow(liveRowBySlug.get(entry.slug))) entry.cancelled = true;
  }

  out.sort((a, b) => a.slug.localeCompare(b.slug, undefined, { numeric: true }));
  return out;
}

// Single-flight front door for listPrdsInternal (PRD 3063): concurrent calls
// with the same normalized cwd (absent cwd = one machine-wide key) await ONE
// in-flight scan; the slot clears on settle, so a later call rescans and a
// rejected scan is retried by the next caller.
const listPrdsShared = createSingleFlight(
  (arg) => listPrdsInternal(arg),
  (arg) => listKeyFor(normalizeListCwd(arg?.cwd)),
);

// remote — in-process (non-IPC) scheduler accessors, used by prdCreate.cjs
// and other main-process callers. (Named for the retired web-remote relay,
// its original consumer; kept because it still has in-process callers.)
const remote = {
  // `cwd` is optional: prdCreate.cjs's create flow passes the target
  // project's cwd explicitly (the file may not exist yet, so there's
  // nothing for findPrdDir to search for); the renderer's slug-only IPC
  // path (editing an already-queued PRD) omits it and relies on findPrdDir.
  async readPrd(slug, cwd) {
    let dir;
    if (cwd) {
      // The slug may live in the legacy flat dir or any Epic's prds/ under
      // this project; probe local dirs, defaulting to the flat dir (callers
      // use a miss there as the "doesn't exist yet" signal on create).
      const localDirs = [prdPaths.prdDirForCwd(cwd), ...listEpicPrdDirs(cwd)];
      dir = localDirs.find((d) => {
        const p = prdPaths.safeSlugPathIn(d, slug);
        return p && fs.existsSync(p);
      }) ?? prdPaths.prdDirForCwd(cwd);
    } else {
      dir = await prdPaths.findPrdDir(slug);
    }
    if (!dir) return { ok: false, error: 'invalid slug' };
    const filePath = prdPaths.safeSlugPathIn(dir, slug);
    if (!filePath) return { ok: false, error: 'invalid slug' };
    try {
      // realpath resolves symlinks; re-check boundary to block a rogue agent job
      // that places a symlink inside the PRDs dir pointing outside the safe root.
      const real = await fsp.realpath(filePath);
      const realDir = await prdPaths.realPrdsDir(dir);
      if (!realDir || !real.startsWith(realDir + path.sep)) {
        return { ok: false, error: 'invalid slug' };
      }
      const text = await fsp.readFile(real, 'utf8');
      return { ok: true, text };
    } catch (e) {
      return { ok: false, error: e?.message };
    }
  },

  // `cwd` optional — see readPrd's comment above; prdCreate.cjs's create
  // flow supplies it (the destination project dir for a brand-new file that
  // doesn't exist yet, so findPrdDir would return nothing to write into).
  async writePrd(slug, body, cwd) {
    let dir;
    let epicTrace = null;
    if (cwd) {
      // Edit-in-place if this slug already lives anywhere under this project
      // (legacy flat dir or any Epic's prds/); otherwise this is a CREATE,
      // and every new PRD belongs to an Epic (CLAUDE.md domain model) — mint
      // one from the body's frontmatter title/tag.
      const localDirs = [prdPaths.prdDirForCwd(cwd), ...listEpicPrdDirs(cwd)];
      for (const d of localDirs) {
        const candidate = prdPaths.safeSlugPathIn(d, slug);
        if (candidate && fs.existsSync(candidate)) { dir = d; break; }
      }
      if (!dir) {
        // Every PRD must join an EXISTING, human-created Epic — ensureEpic
        // is join-only for every caller but the New Epic UI (epicMint.cjs's
        // SINGLE-CREATOR LAW), so this can never conjure one.
        const { fm } = splitFrontmatter(body);
        try {
          const epic = await ensureEpic(cwd, {
            // fm.sourcePromptId must be an existing Epic's promptSessionId
            // (== its active-index.json sessions key), NOT a
            // PromptTicket.id — epicMint.cjs's ensureEpic looks it up via
            // `index.sessions[explicitEpicId]` (see epicMint.cjs ~line 73),
            // a literal-equality join. Any other id (e.g. a PromptTicket.id)
            // simply won't match and this call throws below.
            epicId: fm.sourcePromptId,
            // Join-only call (no mintAuthority, explicit epicId): the
            // explicitEpicId branch in ensureEpic returns before `source` is
            // ever read, so this is a no-op today — kept for symmetry/audit
            // trail if that join path ever grows a source-touch.
            source: { producer: 'scheduler-dispatch', prdSlug: slug },
          });
          dir = epic.prdDir;
          epicTrace = epic.epicId;
        } catch (e) {
          return {
            ok: false,
            error: `no existing Epic to join (sourcePromptId=${fm.sourcePromptId ?? 'none'}): ${e?.message ?? 'unknown error'}. `
              + 'Create the Epic first via the New Epic UI, then pass its id as sourcePromptId.',
          };
        }
      }
      await fsp.mkdir(dir, { recursive: true });
    } else {
      dir = (await prdPaths.findPrdDir(slug)) ?? schedulerPaths.prdsRoot();
      if (dir === schedulerPaths.prdsRoot()) ensureDirs();
    }

    // writePrd only ever JOINS an existing Epic now (no mintAuthority
    // above) — it can never mint one, so there is no orphaned-mint case left
    // to roll back here (contrast the old PRD 825/851 cleanup, removed).
    const resolved = prdPaths.safeSlugPathIn(dir, slug);
    if (!resolved) {
      return { ok: false, error: 'invalid slug' };
    }
    try {
      // Symlink defense, matching readPrd/readLog: safeSlugPathIn is lexical
      // and does NOT resolve symlinks, so a rogue job could plant a PRDs-dir
      // entry → an arbitrary $HOME path and have writeTextAtomic clobber it.
      // Resolve the real parent dir (the file itself may not exist yet) and
      // re-assert containment; also reject the target if it is already a
      // symlink.
      const realParent = await fsp.realpath(path.dirname(resolved));
      const realDir = await prdPaths.realPrdsDir(dir);
      if (!realDir || (realParent !== realDir && !realParent.startsWith(realDir + path.sep))) {
        return { ok: false, error: 'invalid slug' };
      }
      const existing = await fsp.lstat(resolved).catch(() => null);
      if (existing && existing.isSymbolicLink()) {
        return { ok: false, error: 'invalid slug' };
      }
      await config.writeTextAtomic(resolved, body, { writer: 'scheduler' });
      const stat = await fsp.stat(resolved);
      if (epicTrace) {
        // Best-effort: record the dispatch on the Epic's event chain.
        try { await appendPrdCreatedEvent(cwd, epicTrace, slug); } catch { /* trace only */ }
      }
      return { ok: true, bytesWritten: stat.size, path: resolved, epicId: epicTrace };
    } catch (e) {
      return { ok: false, error: e?.message ?? 'write failed' };
    }
  },

  // Triggers an immediate reconcile pass through the SAME seam resetJob
  // already uses below (broadcast's coalescer, whose getPayload runs
  // module.exports.reconcile) — no second reconcile implementation. PRD
  // 1446: prdCreate.cjs's createPrd() calls this right after a successful
  // write so a fresh PRD becomes a pending queue row without waiting for
  // the next scheduled pass — the 60s pollLoop only reaches reconcile() via
  // maybeLaunchWhenAvailable, which returns early while zero rows are
  // pending, and the 10-minute rescheduleTimer can itself stall behind a
  // slow/hung billing fetch (see rescheduleTimer's own bounded race below).
  async requestReconcile() {
    await broadcast({ flush: true });
  },

  // User-initiated pause/resume — the admin-route/MCP twins of the
  // schedule:pause / schedule:resume IPC handlers, through the same setPaused /
  // clearPause. Pause stops NEW dispatch only; running jobs are never touched.
  async pause(opts = {}) {
    const str = (v, max = 300) => (typeof v === 'string' && v ? v.slice(0, max) : null);
    await setPaused('agent', null, {
      by: {
        originClaudeSessionId: str(opts.originClaudeSessionId),
        cwd: str(opts.cwd, 1000),
        reason: str(opts.reason),
      },
    });
    return { ok: true };
  },

  async resume() {
    await clearPause('manual');
    return { ok: true };
  },

  async resetJob(slug, opts = {}) {
    const resolved = await prdPaths.resolveSlugOrReason(slug, opts.cwd);
    if (!resolved.ok) {
      return { ok: false, error: resolved.reason === 'invalid-slug' ? 'invalid slug' : prdPaths.unknownSlugMessage(slug) };
    }
    const outcome = await mutate((state) => {
      // Same cwd filter as the schedule:reset-job IPC handler above and
      // resolveSlugOrReason's file lookup — see jobMatchesSlugAndCwd's header.
      const idx = state.jobs.findIndex((j) => prdPaths.jobMatchesSlugAndCwd(j, slug, opts.cwd));
      if (idx < 0) return { kind: 'not-found' };
      // Terminal-status guard lives in resetJobFields itself; force:true
      // threads through to override it. Capture the pre-reset status here
      // (inside the same mutate callback) so a refusal can report exactly
      // which status blocked it, via resetRefusalMessage below.
      const status = state.jobs[idx].status;
      if (!resetJobFields(state.jobs[idx], null, { force: opts.force === true, source: 'remote:resetJob' })) {
        return { kind: 'refused', status };
      }
      return { kind: 'ok' };
    });
    if (outcome.kind === 'not-found') return { ok: false, error: 'not found' };
    if (outcome.kind === 'refused') {
      return { ok: false, error: resetRefusalMessage(outcome.status, { canForce: true }) };
    }
    await broadcast({ flush: true });
    return { ok: true, slug, status: 'pending' };
  },

  async listJobs() {
    const state = await readQueue();
    // epicId + sourcePromptId are what epicOutsideState.buildKnownPrds joins
    // rows to an Epic on — dropping them made GET /admin/epic count no rows.
    return state.jobs.map((j) => ({
      slug: j.slug,
      title: j.title,
      status: j.status,
      cwd: j.cwd,
      agentType: j.agentType ?? null,
      epicId: j.epicId ?? null,
      sourcePromptId: j.sourcePromptId ?? null,
      phase: phaseOfJob(j),
      ...(isCancelledRow(j) ? { cancelled: true } : {}),
    }));
  },

  // Full queue rows for computeEpicOutsideState (lib/epic/epicOutsideState.cjs
  // reads cancelledAt, statusHistory, error, finishedAt, reviewNotice). GET
  // /admin/epic(s) must read the same rows as the tick (full state.jobs), or a cancelled row paints an Epic
  // 'blocked'. Deep copy, never the live objects — and never project here.
  async listJobRows() {
    const state = await readQueue();
    return JSON.parse(JSON.stringify(Array.isArray(state?.jobs) ? state.jobs : []));
  },

  // listJobRows after any in-flight mutate() has written queue.json. A mutate
  // body appends job.status_changed BEFORE writeQueue, so the epic-state
  // emitter's recompute must wait for the write. Never calls mutate().
  async listJobRowsSettled() {
    try { await mutateTail; } catch { /* chain errors are not ours */ }
    return remote.listJobRows();
  },

  // Single queue row lookup, used by cancelJob/updatePrd's status guards and
  // the admin GET /admin/scheduler/prds?slug= route (PRD 1024).
  async getJob(slug) {
    const state = await readQueue();
    const job = state.jobs.find((j) => j.slug === slug);
    return job ? { slug: job.slug, title: job.title, status: job.status, cwd: job.cwd, error: job.error ?? null } : null;
  },

  // Every live+archived PRD across every project (listPrdsInternal, shared
  // with the renderer's schedule:list-prds IPC handler), filtered by the
  // admin route's cwd/epicId/status query params and paged by
  // limit/offset. Sort order is listPrdsInternal's own slug.localeCompare
  // (numeric) — stable across calls since it's a pure string sort, so
  // paging by offset can't skip or duplicate an entry between requests as
  // long as the underlying PRD set doesn't change mid-page.
  async listPrds(filter = {}) {
    const filterCwd = normalizeListCwd(filter.cwd);
    // fresh: true (strictly the boolean) skips the single-flight and scans
    // now. It exists for the PRD-create cross-Epic guard, which reads under a
    // per-project lock and must never reuse a scan that began before another
    // create's write (2026-11-24: Bilko PRD 2005 duplicated 2001). In-process
    // callers only — the admin route never forwards it, since outside callers
    // piling up full scans is the 2026-11-08 heap incident the single-flight fixed.
    const all = filter.fresh === true
      ? await listPrdsInternal({ cwd: filterCwd })
      : await listPrdsShared({ cwd: filterCwd });
    const filtered = all.filter((entry) => {
      if (filterCwd && entry.cwd !== filterCwd) return false;
      if (filter.epicId && entry.epicId !== filter.epicId) return false;
      if (filter.status && entry.status !== filter.status) return false;
      return true;
    });
    const total = filtered.length;
    const limit = filter.limit ?? 100;
    const offset = filter.offset ?? 0;
    const page = filtered.slice(offset, offset + limit);
    const prds = filter.fields === 'full' ? page : page.map(toCompactPrdEntry);
    return { prds, total, limit, offset, hasMore: offset + page.length < total };
  },

  // Full body + parsed frontmatter for one PRD, live or archived. Mirrors
  // readPrd's dir-search + symlink-defense pattern (see that method's
  // comment) rather than sharing code with it, since readPrd intentionally
  // returns raw text only and is a much narrower/hotter path (executeJob's
  // PRD re-reads) that shouldn't grow a second return shape.
  async getPrdParsed(slug, cwd) {
    let dir = null;
    let filePath = null;
    if (cwd) {
      for (const d of [prdPaths.prdDirForCwd(cwd), ...listEpicPrdDirs(cwd)]) {
        const p = prdPaths.safeSlugPathIn(d, slug);
        if (p && fs.existsSync(p)) { dir = d; filePath = p; break; }
      }
      if (!filePath) {
        for (const d of listArchivedPrdDirs(cwd)) {
          const p = prdPaths.safeSlugPathIn(d, slug);
          if (p && fs.existsSync(p)) { dir = d; filePath = p; break; }
        }
      }
    } else {
      dir = await prdPaths.findPrdDir(slug);
      filePath = dir ? prdPaths.safeSlugPathIn(dir, slug) : null;
      if (!filePath) {
        for (const d of prdPaths.candidateArchivedPrdsDirs()) {
          const p = prdPaths.safeSlugPathIn(d, slug);
          if (p && fs.existsSync(p)) { dir = d; filePath = p; break; }
        }
      }
    }
    if (!filePath) return { ok: false, error: 'invalid slug' };
    try {
      // Symlink defense, matching readPrd/writePrd's comment: safeSlugPathIn
      // is lexical and does not resolve symlinks.
      const real = await fsp.realpath(filePath);
      const realDir = await prdPaths.realPrdsDir(dir);
      if (!realDir || !real.startsWith(realDir + path.sep)) return { ok: false, error: 'invalid slug' };
      const [raw, parsed] = await Promise.all([fsp.readFile(real, 'utf8'), prdParser.parsePrdRaw(real)]);
      return {
        ok: true,
        slug: parsed.slug,
        frontmatter: {
          title: parsed.title,
          cwd: parsed.cwd,
          estimateMinutes: parsed.estimateMinutes,
          parallelGroup: parsed.parallelGroup,
          sourcePromptId: parsed.sourcePromptId,
          sourceTabId: parsed.sourceTabId,
          epicId: parsed.epicId,
          dependsOn: parsed.dependsOn,
          createdVia: parsed.createdVia,
          issuedAt: parsed.issuedAt,
        },
        body: parsed.body,
        raw,
      };
    } catch (e) {
      return { ok: false, error: e?.message ?? 'read failed' };
    }
  },

  // Edits a PRD's frontmatter and/or body in place. Works when there is no
  // queue row yet, and when the row's status is 'pending', 'quarantined',
  // 'needs_review', 'failed', or 'skipped'. None of those have a live
  // executor reading the file right now, so a rewrite is safe. A parked
  // (needs_review/failed) or skipped job is exactly the planner-repair case:
  // fix the spec here, then reset the job with scheduler_reset_job, which
  // clears the old run fields. 'quarantined' is also editable for a second
  // reason: it's the ONLY way a quarantined PRD's createdVia stamp gets
  // written (the adopt action below), so refusing it here would make
  // quarantine irreversible through the API. Refuses 'running' (a live
  // executor could read the file mid-edit) and 'completed' (the work already
  // landed — queue a new PRD instead of rewriting a finished one). Reuses
  // prdFrontmatter.cjs's parsePrdFile/serializePrdFile round-trip pair (PRD
  // 1024) so unrecognized keys (e.g. dependsOn) and untouched recognized
  // keys' original line formatting survive unchanged.
  async updatePrd({ slug, cwd, frontmatter, body, gate, files, acceptanceCriteria }) {
    const structured = {};
    if (gate !== undefined) structured.gate = gate;
    if (files !== undefined) structured.files = files;
    if (acceptanceCriteria !== undefined) structured.acceptanceCriteria = acceptanceCriteria;
    const hasStructured = Object.keys(structured).length > 0;
    if (hasStructured && body !== undefined) {
      return { ok: false, error: 'Pass either body (full replacement) or the structured fields gate/files/acceptanceCriteria, not both.' };
    }
    const job = await this.getJob(slug);
    const EDITABLE_JOB_STATUSES = new Set(['pending', 'quarantined', 'needs_review', 'failed', 'skipped']);
    if (job && !EDITABLE_JOB_STATUSES.has(job.status)) {
      if (job.status === 'running') {
        return { ok: false, error: 'job status is "running" — wait for it to end, or stop it with scheduler_cancel_job, then edit it.' };
      }
      if (job.status === 'completed') {
        return { ok: false, error: 'job status is "completed" — its work already landed. Queue a new PRD for more work.' };
      }
      return { ok: false, error: `job status is "${job.status}" — this PRD cannot be edited now.` };
    }

    // Write-time FK check for a patched dependsOn (PRD 1124), reusing the
    // SAME resolution rule scheduler_create_prd's prdCreate.cjs applies (exact
    // slug, else bare-name after stripping one leading `NN-`) so update and
    // create can never disagree about what a dependsOn entry resolves to. An
    // explicit empty array CLEARS the dependency and skips validation — there
    // is nothing to resolve. A listPrds() read failure is skipped-with-a-
    // warning, matching createPrd's tolerance for an I/O hiccup.
    if (frontmatter && Array.isArray(frontmatter.dependsOn) && frontmatter.dependsOn.length) {
      let listing;
      try {
        listing = await this.listPrds({ cwd, limit: Number.MAX_SAFE_INTEGER });
      } catch (e) {
        console.warn(`[scheduler] updatePrd: dependsOn validation skipped (listPrds failed): ${e?.message ?? e}`);
        listing = null;
      }
      if (listing) {
        const candidateSlugs = (listing.prds ?? []).map((p) => p.slug);
        for (const dep of frontmatter.dependsOn) {
          if (resolveDepSlug(dep, candidateSlugs).length > 0) continue;
          const near = findNearMatches(dep, candidateSlugs);
          const suggestion = near.length ? ` Closest existing slug(s): ${near.join(', ')}.` : '';
          return {
            ok: false,
            error: `dependsOn entry "${dep}" does not resolve to any existing PRD in this project.${suggestion} ` +
              'Pass the bare name (preferred) or the exact NN-prefixed slug of an existing PRD.',
          };
        }
      }
    }

    let dir = null;
    let filePath = null;
    if (cwd) {
      for (const d of [prdPaths.prdDirForCwd(cwd), ...listEpicPrdDirs(cwd)]) {
        const p = prdPaths.safeSlugPathIn(d, slug);
        if (p && fs.existsSync(p)) { dir = d; filePath = p; break; }
      }
    } else {
      dir = await prdPaths.findPrdDir(slug);
      filePath = dir ? prdPaths.safeSlugPathIn(dir, slug) : null;
    }
    if (!filePath) return { ok: false, error: 'PRD not found' };

    let raw;
    try {
      // Symlink defense, matching writePrd's comment: safeSlugPathIn is
      // lexical and does not resolve symlinks. updatePrd is a WRITE path
      // (unlike getPrdParsed's read-only realpath check), so also reject a
      // target that is itself already a symlink — a rogue job could plant
      // one inside the PRDs dir pointing outside the safe root.
      const real = await fsp.realpath(filePath);
      const realDir = await prdPaths.realPrdsDir(dir);
      if (!realDir || !real.startsWith(realDir + path.sep)) return { ok: false, error: 'invalid slug' };
      const existing = await fsp.lstat(filePath).catch(() => null);
      if (existing && existing.isSymbolicLink()) return { ok: false, error: 'invalid slug' };
      raw = await fsp.readFile(real, 'utf8');
    } catch (e) {
      return { ok: false, error: e?.message ?? 'read failed' };
    }

    const { frontmatter: fm, body: origBody } = parsePrdFile(raw);
    if (frontmatter) {
      // riskTools: same validator createPrd uses (prdCreate.normalizeRiskTools),
      // so update and create can never disagree. Refused before any write; an
      // explicit [] removes the key.
      const clearRiskTools = Array.isArray(frontmatter.riskTools) && frontmatter.riskTools.length === 0;
      let riskTools;
      if (frontmatter.riskTools !== undefined && !clearRiskTools) {
        const rt = prdCreate.normalizeRiskTools(frontmatter.riskTools);
        if (!rt.ok) return { ok: false, error: rt.error };
        riskTools = rt.value;
      }
      for (const key of Object.keys(frontmatter)) {
        if (frontmatter[key] === undefined) continue;
        if (key === 'riskTools') {
          if (clearRiskTools) delete fm.riskTools;
          else fm.riskTools = riskTools;
          continue;
        }
        fm[key] = frontmatter[key];
      }
    }
    let newBody = body !== undefined ? body : origBody;
    let patchWarnings = [];
    if (hasStructured) {
      const patched = applyStructuredPrdPatch(origBody, { ...structured, previousCriteria: fm.criteria, agentType: fm.agentType });
      if (!patched.ok) return { ok: false, error: patched.error };
      newBody = patched.body;
      // Structured criteria (prdCriteria.cjs): frontmatter `criteria` follows the re-rendered list.
      if (patched.criteria) fm.criteria = patched.criteria;
      patchWarnings = patched.warnings || [];
    }
    const newRaw = serializePrdFile(fm, newBody);

    try {
      await config.writeTextAtomic(filePath, newRaw, { writer: 'scheduler' });
      const stat = await fsp.stat(filePath);
      try {
        patchWarnings = patchWarnings.concat(mcpReachWarnings(
          { agentType: fm.agentType, riskTools: fm.riskTools, cwd: fm.cwd || cwd },
          prdCreate.mcpReachDeps,
        ));
      } catch { /* advisory only — never fails the update */ }
      try {
        const effFiles = Array.isArray(files) ? files : extractDeclaredPaths(newBody);
        const crit = Array.isArray(fm.criteria) && fm.criteria.length
          ? fm.criteria.map((c) => (typeof c === 'string' ? c : c?.statement))
          : [extractPrdSection(newBody, 'Acceptance criteria')];
        patchWarnings = patchWarnings.concat(sandboxWarnings({
          files: effFiles,
          goal: extractPrdSection(newBody, 'Goal'),
          implementationNotes: extractPrdSection(newBody, 'Implementation notes'),
          acceptanceCriteria: crit.filter((c) => typeof c === 'string'),
        }));
      } catch { /* advisory only — never fails the update */ }
      return patchWarnings.length
        ? { ok: true, slug, bytesWritten: stat.size, warnings: patchWarnings }
        : { ok: true, slug, bytesWritten: stat.size };
    } catch (e) {
      return { ok: false, error: e?.message ?? 'write failed' };
    }
  },

  // Backs the Scheduler UI's "change disposition" action (scheduler
  // wave-disposition PRD): promoting an appended wave to its own head, or
  // re-attaching a head behind another chain. `dependsOn` for a 'new-head'
  // disposition is ignored (cleared unconditionally); for 'append' it's the
  // caller's chosen target chain's terminal slug(s) — the renderer computes
  // that from the SAME backlog tree (lib/backlogTree.ts) it already renders,
  // so this function only has to validate the rewrite is safe, never
  // re-derive "the" terminal itself.
  //
  // Validates via prdDisposition.cjs's computeDispositionRewrite (row not
  // running/completed, no already-satisfied blocker being rewritten out from
  // under it, no dependsOn cycle) BEFORE delegating the actual write to this
  // SAME updatePrd — so a rejected rewrite never reaches the filesystem, and
  // an accepted one gets updatePrd's own dependsOn FK re-validation for free.
  async setPrdDisposition({ slug, cwd, disposition, dependsOn }) {
    let listing;
    try {
      listing = await this.listPrds({ cwd, fields: 'full', limit: Number.MAX_SAFE_INTEGER });
    } catch (e) {
      return { ok: false, error: `could not read project PRDs: ${e?.message ?? e}` };
    }
    const rows = listing.prds ?? [];
    const rewrite = computeDispositionRewrite({ slug, disposition, dependsOn: dependsOn ?? [], rows });
    if (!rewrite.ok) return rewrite;
    // Keep the durable planId in step with the new relationship: a promoted head
    // starts its own plan; a re-attached row joins the target chain's plan (cleared
    // when the target predates the stamp, so the derivation fallback applies).
    let planId = mintPlanId();
    if (disposition === 'append') {
      planId = resolveInheritedPlanId(rewrite.dependsOn, rows).planId;
    }
    return this.updatePrd({ slug, cwd, frontmatter: { dependsOn: rewrite.dependsOn, disposition, planId } });
  },

  // Cancels a job that hasn't finished yet. A 'running' job's process group
  // is SIGTERM'd (reusing killOrphanClaudePid — the same kill path boot
  // reconciliation uses for an orphaned running job) before its queue row is
  // finalized; a 'pending' job has no process to kill. There is no
  // 'cancelled' status in the closed job-status set (pending/running/
  // completed/failed/needs_review — see CLAUDE.md's domain model), so a
  // cancelled job lands in 'failed' with an error naming the cause,
  // consistent with every other non-success terminal outcome. Refuses a
  // slug that's already terminal — nothing left to cancel.
  async cancelJob(slug, opts = {}) {
    if (!SCHEDULE_SLUG_RE.test(slug)) return { ok: false, error: 'invalid slug' };
    const state = await readQueue();
    const job = state.jobs.find((j) => j.slug === slug && (!opts.cwd || j.cwd === opts.cwd));
    if (!job) {
      return {
        ok: false,
        error: `unknown slug "${slug}": no queued job with that name${opts.cwd ? ` in cwd ${opts.cwd}` : ''} — call scheduler_list_jobs to see what exists`,
      };
    }
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'needs_review' || job.status === 'skipped') {
      return { ok: false, error: `job already terminal (status: "${job.status}") — nothing to cancel` };
    }
    // `interrupt: true` asks for a stop that keeps the session resumable
    // (human.interrupt) instead of a terminal cancel.
    if (opts.interrupt === true && job.status === 'running') return this.interruptJob(slug, opts);
    // Dependents choice (PRD 3499): cancelling a row that pending PRDs depend
    // on would strand them behind a dead row (Self stall, 2026-11-22). Refuse
    // unless the caller says what happens to them; apply that choice BEFORE
    // the target is cancelled, aborting on any failure.
    const depCwd = job.cwd ?? null;
    const pendingDependents = cancelDependents.findPendingDependents(state.jobs, slug, depCwd);
    let depPlan = null;
    if (pendingDependents.length > 0) {
      const names = pendingDependents.map((d) => d.slug);
      if (!opts.dependents) {
        return {
          ok: false,
          error: `job "${slug}" has ${names.length} pending dependent(s): ${names.join(', ')}. `
            + 'Pass dependents: { action: "cascade" } to cancel them too, '
            + '{ action: "repoint", to: "<slug>" } to make them depend on another PRD instead, '
            + 'or { action: "clear" } to drop the dependency.',
          dependents: names,
          choices: [...cancelDependents.DEPENDENTS_ACTIONS],
        };
      }
      depPlan = cancelDependents.planDependentsUpdate(state.jobs, slug, opts.dependents, depCwd);
      if (!depPlan.ok) return { ok: false, error: depPlan.error, dependents: names };
      const applied = [];
      for (const edit of depPlan.edits) {
        if (edit.action !== 'setDependsOn') continue;
        const res = await this.updatePrd({ slug: edit.slug, cwd: depCwd ?? undefined, frontmatter: { dependsOn: edit.dependsOn } });
        if (!res?.ok) {
          // Best-effort rollback of edits already written, so an aborted
          // cancel leaves the dependents as they were.
          for (const done of applied.reverse()) {
            await this.updatePrd({ slug: done.slug, cwd: depCwd ?? undefined, frontmatter: { dependsOn: done.previous } }).catch(() => null);
          }
          return {
            ok: false,
            error: `could not update dependent ${edit.slug}: ${res?.error ?? 'unknown error'} — "${slug}" was not cancelled`,
            dependents: names,
          };
        }
        applied.push(edit);
      }
    }
    const cascadeEdits = depPlan?.action === 'cascade' ? depPlan.edits : [];
    const dependsOnEdits = depPlan && depPlan.action !== 'cascade' ? depPlan.edits : [];
    const wasRunning = job.status === 'running';
    const pid = job.runtime?.pid;
    // Evidence-before-failure guard, scoped to an actually-running job being
    // killed here (a 'pending' cancel has no live process, so nothing new
    // could have landed since its last stamp — and 'needs_review' is not
    // even a legal transition from 'pending', see LEGAL_TRANSITIONS): the
    // same reapDeadRunningJobs evidence gate (job 1192 — a landedCommit
    // being non-empty is not proof by itself, but discarding proof of real
    // landed work with no check at all is worse) applies here too. A
    // dead-pid reap of a job that landed a commit (e.g. via the
    // dispatch-time sidecar backfill) is routed to needs_review/completed;
    // a deliberate cancel of that same state deserves no less.
    const confirmedLandedCommit = (wasRunning && job.landedCommit)
      ? ((await resolveLandedCommitEvidence(job.cwd || DEFAULT_PROJECT_CWD, job.landedCommit, job.startedAt))
        ? job.landedCommit
        : null)
      : null;
    const targetStatus = confirmedLandedCommit ? 'needs_review' : 'failed';
    const cancelReason = confirmedLandedCommit
      ? `cancelled via admin API, but landedCommit ${confirmedLandedCommit} resolves — verify before treating as done`
      : 'cancelled via admin API';
    const cancelledAt = new Date().toISOString();
    await mutate((s) => {
      // Dependents first (same mutate, so the target never lands cancelled
      // while its dependents still point at it).
      for (const edit of cascadeEdits) {
        const d = s.jobs.find((x) => x.slug === edit.slug && x.cwd === job.cwd);
        if (!d || d.status !== 'pending') continue;
        if (!transitionJob(d, 'failed', { reason: edit.reason, source: 'remote:cancelJob' })) continue;
        d.error = edit.reason;
        d.cancelledAt = cancelledAt;
        d.finishedAt = new Date().toISOString();
        d.exitCode = d.exitCode ?? null;
        delete d.runtime;
      }
      // Mirror the rewritten dependsOn onto the rows now; reconcile() would
      // refresh it from the PRD file on its next pass anyway.
      for (const edit of dependsOnEdits) {
        const d = s.jobs.find((x) => x.slug === edit.slug && x.cwd === job.cwd);
        if (d) d.dependsOn = edit.dependsOn;
      }
      const idx = s.jobs.findIndex((j) => j.slug === slug);
      if (idx < 0) return;
      const j = s.jobs[idx];
      transitionJob(j, targetStatus, { reason: cancelReason, source: 'remote:cancelJob' });
      j.error = cancelReason;
      j.cancelledAt = cancelledAt;
      if (wasRunning) j.cancelledRunId = job.runId ?? null;
      // A cancel ends an interrupted row for good: it is no longer continuable.
      delete j.interrupted;
      j.finishedAt = new Date().toISOString();
      j.exitCode = j.exitCode ?? null;
      if (confirmedLandedCommit) j.verifierVerdict = 'cancelled_with_landed_commit';
      delete j.runtime;
    });
    // Stamped before SIGTERM so finalizeJobWorktree (run on executor exit) sees it.
    if (wasRunning && pid) killOrphanClaudePid(pid);
    await broadcast({ flush: true });
    const result = { ok: true, slug, status: targetStatus, wasRunning, cwd: job.cwd ?? null, cancelledAt };
    if (depPlan) {
      appendAuditEvent('job_cancel_dependents', {
        slug, cwd: job.cwd ?? null, action: depPlan.action, to: depPlan.to ?? null, dependents: depPlan.dependents,
      });
      result.dependents = { action: depPlan.action, to: depPlan.to ?? null, slugs: depPlan.dependents };
    }
    if (wasRunning) {
      // Whatever the executor committed before SIGTERM stays on its job
      // branch (never integrated); tell the caller where. Known residual: a
      // cancel arriving after integration already finished reports
      // landed:false with jobBranch:null (branch deleted after the merge).
      let jobBranch = null;
      let jobBranchSha = null;
      try {
        const branch = jobWorktree.branchNameFor(slug);
        const stdout = await execGitAt(
          resolveProjectRoot(job.cwd || DEFAULT_PROJECT_CWD),
          ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
          { timeout: 10_000 },
        );
        const sha = String(stdout || '').trim();
        if (sha) { jobBranch = branch; jobBranchSha = sha; }
      } catch { /* branch absent or git errored → nulls */ }
      Object.assign(result, {
        landed: confirmedLandedCommit != null,
        landedCommit: confirmedLandedCommit ?? null,
        jobBranch,
        jobBranchSha,
      });
    }
    return result;
  },

  // Human interrupt (Managed Agents `human.interrupt`): stops a RUNNING job's
  // process but does not end the job. The row goes back to 'pending' (phase
  // idle) with an `interrupted` record holding the run's own CLI session id
  // (row.sessionId — not row.claudeSessionId, which is the ORIGIN Epic's
  // session), and is held off the picker (computeInterruptHolds) until
  // continueJob resumes that same session with `--resume <id>`. The run's
  // worktree work stays on its job branch, never integrated (isRunCancelled).
  async interruptJob(slug, opts = {}) {
    if (!SCHEDULE_SLUG_RE.test(slug)) return { ok: false, error: 'invalid slug' };
    const state = await readQueue();
    const job = state.jobs.find((j) => j.slug === slug && (!opts.cwd || j.cwd === opts.cwd));
    if (!job) return { ok: false, error: `unknown slug "${slug}": no queued job with that name${opts.cwd ? ` in cwd ${opts.cwd}` : ''}` };
    if (job.status !== 'running') {
      return { ok: false, error: `job status is "${job.status}" — only a running job can be interrupted (use scheduler_cancel_job to drop a queued one)` };
    }
    const sessionId = job.runtime?.sessionId || job.sessionId || null;
    if (!sessionId) return { ok: false, error: 'job has no session id yet (still launching) — try again in a moment, or cancel it' };
    const pid = job.runtime?.pid;
    const runId = job.runId ?? null;
    const interruptedAt = new Date().toISOString();
    const reason = 'interrupted by a human — waiting for continue';
    let applied = false;
    await mutate((s) => {
      const j = s.jobs.find((x) => x.slug === slug && x.cwd === job.cwd);
      if (!j || j.status !== 'running' || (j.runId ?? null) !== runId) return;
      if (!transitionJob(j, 'pending', { reason, source: 'remote:interruptJob' })) return;
      j.sessionId = sessionId;
      j.interrupted = { at: interruptedAt, runId, sessionId };
      j.heldReason = reason;
      delete j.runtime;
      applied = true;
    });
    if (!applied) return { ok: false, error: 'job changed state while interrupting — re-read it and try again' };
    // Stamped before SIGTERM so finalizeJobWorktree (run on executor exit)
    // keeps the work on the job branch instead of integrating it.
    if (pid) killOrphanClaudePid(pid);
    emitJobEvent({ ...job, epicId: job.epicId || job.sourcePromptId }, {
      kind: 'human.interrupt',
      slug,
      runId,
      sessionId,
      source: typeof opts.source === 'string' ? opts.source : 'scheduler',
    });
    appendAuditEvent('job_interrupted', { slug, cwd: job.cwd ?? null, runId, sessionId });
    await broadcast({ flush: true });
    return { ok: true, slug, status: 'pending', phase: 'idle', sessionId, interruptedAt, cwd: job.cwd ?? null };
  },

  // Continue an interrupted job: dispatch the SAME session via
  // `--resume <interrupted.sessionId>` (spawnJob with a resumeTarget, like
  // resume recovery and tool-confirmation resumes). Refused while the old
  // process is still exiting, when no session slot is free, or while the
  // auto-dispatch hold (usage threshold / firePolicy 'manual') is in force.
  // No human bypass: the only caller is the loopback admin route, which any
  // local process holding the admin token can hit, so it cannot prove a
  // human pressed anything. A refusal leaves the row interrupted, so the same
  // call succeeds once the hold clears.
  async continueJob(slug, opts = {}) {
    if (!SCHEDULE_SLUG_RE.test(slug)) return { ok: false, error: 'invalid slug' };
    const state = await readQueue();
    const job = state.jobs.find((j) => j.slug === slug && (!opts.cwd || j.cwd === opts.cwd));
    if (!job) return { ok: false, error: `unknown slug "${slug}": no queued job with that name${opts.cwd ? ` in cwd ${opts.cwd}` : ''}` };
    if (job.status !== 'pending' || !job.interrupted) {
      return { ok: false, error: `job is not interrupted (status: "${job.status}") — nothing to continue` };
    }
    const sessionId = job.interrupted.sessionId || job.sessionId || null;
    if (!sessionId) return { ok: false, error: 'interrupted job has no session id to resume' };
    if (runningSet.has(slug)) return { ok: false, error: 'the interrupted run is still shutting down — try again in a moment' };
    // Its loop needs a worktree, so it goes through the ordinary queue, which applies the slot and hold checks.
    if (isUnfinishedMission(job)) {
      if (!await requeueMission(job, 'continued after an interrupt', 'remote:continueJob:mission')) {
        return { ok: false, error: 'job changed state while continuing — re-read it and try again' };
      }
      appendAuditEvent('job_continued', { slug, cwd: job.cwd ?? null, requeued: true });
      return {
        ok: true, slug, sessionId, resume: false,
        ...(typeof opts.message === 'string' && opts.message ? { note: 'a mission is queued again, not resumed: the message was not passed on' } : {}),
      };
    }
    if (sessionSlots.availableFor('job') < 1) return { ok: false, error: 'no session slot free right now — try again when a job finishes' };
    const hold = currentProRatedHold(state.config);
    if (hold) {
      appendAuditEvent('job_continue_held', { slug, reason: hold.reason });
      return {
        ok: false,
        error: `usage hold in force: ${hold.detail} - continue again once it clears`,
        hold: { reason: hold.reason, window: hold.window, percent: hold.percent, threshold: hold.threshold, baseThreshold: hold.baseThreshold ?? null, resetsAt: hold.resetsAt },
      };
    }
    const target = {
      sessionId,
      interrupt: true,
      dirtyPaths: Array.isArray(job.interrupted.dirtyPaths) ? job.interrupted.dirtyPaths : [],
      salvagePatch: job.interrupted.salvagePatch || null,
      message: typeof opts.message === 'string' ? opts.message : null,
    };
    await mutate((s) => {
      const j = s.jobs.find((x) => x.slug === slug && x.cwd === job.cwd);
      if (!j) return;
      delete j.interrupted;
      delete j.heldReason;
    });
    appendAuditEvent('job_continued', { slug, cwd: job.cwd ?? null, sessionId });
    const { runId, dir: runDir } = pickRunDir();
    const siblingJobs = (await readQueue().catch(() => ({ jobs: [] }))).jobs || [];
    const fresh = siblingJobs.find((x) => x.slug === slug && x.cwd === job.cwd) || job;
    // Not awaited: spawnJob runs the whole job (same as tool-confirmation resumes).
    Promise.resolve(dispatchSpawnJob(fresh, runId, runDir, fresh.cwd || DEFAULT_PROJECT_CWD, target, siblingJobs))
      .catch((e) => reportSchedulerError('continue after interrupt failed', slug, e));
    return { ok: true, slug, sessionId, resume: true };
  },

  // Exposes the module-level allocateParallelGroup (PRD 548) to callers that
  // only hold the `remote` object (lib/prd/prdCreate.cjs's create-prd route) —
  // reuses the same allocator the file-based /develop authoring path relies
  // on implicitly, rather than re-deriving NN here.
  allocateParallelGroup,
};

// Registers the two job-management admin HTTP routes (PRD 689 — moved
// verbatim out of the former standalone admin HTTP server module's
// handleRequest, no behavior change) against an injected localAdminHttp.cjs
// transport. `remoteObj` is accepted as a parameter (defaults to this
// module's own `remote`) so the route logic stays testable in isolation
// without booting Electron, matching that former module's original
// dependency-injection pattern.
function registerAdminRoutes(adminHttp, remoteObj = remote) {
  adminHttp.registerRoute('GET', '/admin/scheduler/jobs', async (req, res) => {
    const jobs = await remoteObj.listJobs();
    sendJson(res, 200, jobs);
  });

  adminHttp.registerRoute('POST', '/admin/scheduler/pause', async (req, res) => {
    const raw = await readBody(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    if (!parsed || typeof parsed !== 'object') parsed = {};
    sendJson(res, 200, await remoteObj.pause({
      originClaudeSessionId: parsed.originClaudeSessionId,
      cwd: parsed.cwd,
      reason: parsed.reason,
    }));
  });

  adminHttp.registerRoute('POST', '/admin/scheduler/resume', async (req, res) => {
    sendJson(res, 200, await remoteObj.resume());
  });

  adminHttp.registerRoute('POST', '/admin/scheduler/reset-job', async (req, res) => {
    const raw = await readBody(req);
    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    const slug = typeof parsed.slug === 'string' ? parsed.slug : null;
    if (!slug) {
      sendJson(res, 400, { ok: false, error: 'missing slug' });
      return;
    }
    const force = parsed.force === true;
    const cwd = typeof parsed.cwd === 'string' ? parsed.cwd : undefined;
    const result = await remoteObj.resetJob(slug, { force, cwd });
    sendJson(res, 200, result);
  });

  // Interrupt / continue (human.interrupt): stop a running job keeping its
  // session, then resume that same session with --resume.
  for (const [route, method] of [['/admin/scheduler/interrupt-job', 'interruptJob'], ['/admin/scheduler/continue-job', 'continueJob']]) {
    adminHttp.registerRoute('POST', route, async (req, res) => {
      const raw = await readBody(req);
      let parsed;
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
      const slug = parsed && typeof parsed.slug === 'string' ? parsed.slug : null;
      if (!slug) {
        sendJson(res, 400, { ok: false, error: 'missing slug' });
        return;
      }
      const cwd = typeof parsed.cwd === 'string' ? parsed.cwd : undefined;
      const message = typeof parsed.message === 'string' ? parsed.message : undefined;
      sendJson(res, 200, await remoteObj[method](slug, { cwd, message, source: 'admin-api' }));
    });
  }
}

// queueOps.dismissCancelled needs the serialized queue writer; queueOps
// cannot require this module (circular), so it is bound here (PRD 3492).
queueOps.bindQueueAccess({
  readQueue,
  mutate,
  broadcast: (opts) => broadcast(opts),
  updatePrd: (args) => remote.updatePrd(args),
  transitionJob,
});

/**
 * Before an os-sandbox spawn, make the denyWrite dirs (environment profiles, and
 * the git hooks folder when the policy protects it) real directories so bwrap
 * binds over a dir instead of leaving a 0-byte file. `spawnCwd` is the worktree
 * top, `launchCwd` the folder the job starts in.
 * @param {{ policy: any, cwd: string, spawnCwd: string, launchCwd?: string, gitCommonDir?: string|null, homeDir: string, log?: (m: string) => void, prepare?: Function }} a
 */
function prepareJobSandboxDirs({ policy, cwd, spawnCwd, launchCwd, gitCommonDir, homeDir, log, prepare = prepareDenyWriteDirs }) {
  if (!policy || policy.level !== 'os-sandbox') return;
  try {
    const dirs = environmentDirs({ projectRoot: cwd, worktreeDir: spawnCwd, launchDir: launchCwd, homeDir });
    const hooksDir = gitCommonDir ? path.join(gitCommonDir, 'hooks') : null;
    if (hooksDir && policy.settings?.sandbox?.filesystem?.denyWrite?.includes(hooksDir)) dirs.push(hooksDir);
    prepare(dirs, { log });
  } catch { /* never blocks dispatch */ }
}

/**
 * After an os-sandbox job, sweep the CLI's untracked 0-byte placeholders from
 * the project root, the worktree top (passed as spawnCwd) and the launch folder, each once. Fire-and-forget.
 * @param {{ policy: any, cwd: string, spawnCwd?: string, launchCwd?: string, log?: (m: string) => void, isBusy?: () => boolean, sweep?: Function }} a
 */
function sweepJobPlaceholders({ policy, cwd, spawnCwd, launchCwd, log, isBusy, sweep = sweepSandboxPlaceholders }) {
  if (!policy || policy.level !== 'os-sandbox') return;
  for (const root of new Set([cwd, spawnCwd, launchCwd])) {
    if (!root) continue;
    try {
      const p = sweep(root, { log, isBusy });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* never throws */ }
  }
}

/**
 * Remove a job's sandbox tmp dir (sync) and, when the policy is os-sandbox,
 * fire-and-forget a placeholder sweep gated on no sibling job running in cwd.
 * Never throws; returns undefined.
 */
function cleanupJobSandbox({ tmpDir, policy, cwd, spawnCwd, launchCwd, slug, readQueue, defaultProjectCwd, log, rm, sweep = sweepJobPlaceholders }) {
  const remove = rm || ((p) => fs.rmSync(p, { recursive: true, force: true }));
  if (tmpDir) {
    try { remove(tmpDir); } catch { /* never throws */ }
  }
  if (!policy || policy.level !== 'os-sandbox' || typeof readQueue !== 'function') return undefined;
  try {
    Promise.resolve().then(() => readQueue()).then((q) => {
      const queueCwd = (q && q.config && q.config.defaultCwd) || defaultProjectCwd;
      const running = (Array.isArray(q && q.jobs) ? q.jobs : []).filter((j) => j && j.slug !== slug && j.status === 'running');
      try {
        sweep({ policy, cwd, spawnCwd, launchCwd, log, isBusy: () => running.some((j) => (j.cwd || queueCwd) === cwd) });
      } catch { /* never throws */ }
    }).catch(() => {});
  } catch { /* never throws */ }
  return undefined;
}

/** schedule:queue-health + scheduler.view queue_health. @param {string|null} cwd */
async function readQueueHealth(cwd) {
  const state = await readQueue();
  if (state.unreadable) {
    return { unknown: true, reason: state.unreadable };
  }
  const now = Date.now();
  const slotSnapshot = sessionSlots.snapshot();
  const freeSlots = jobFreeSlots(slotSnapshot);
  const verdict = starvation.classifyQueueHealth({
    jobs: state.jobs,
    paused: upgradeDrain.effectivePaused(state),
    launchBlocks: state.launchBlocks,
    runningSet,
    freeSlots,
    totalSlots: slotSnapshot.total,
    lastRunAtMs: Date.parse(state.lastRunAt ?? ''),
    lastPauseClearedAtMs: lastPauseClearedAt,
    schedulerBootedAtMs: Date.parse(SCHEDULER_BOOTED_AT),
    now,
    cwd,
  });
  // Oldest running job across the whole machine (any project) — the
  // number that actually explains slot saturation, alongside the
  // machine-wide slot pool itself.
  let oldestRunningAgeMs = null;
  for (const j of state.jobs) {
    if (j.status !== 'running' && !runningSet.has(j.slug)) continue;
    const startedAtMs = j.startedAt ? Date.parse(j.startedAt) : NaN;
    if (!Number.isFinite(startedAtMs)) continue;
    const age = now - startedAtMs;
    if (oldestRunningAgeMs === null || age > oldestRunningAgeMs) oldestRunningAgeMs = age;
  }
  return {
    unknown: false,
    now,
    verdict,
    slots: {
      inUse: slotSnapshot.inUse,
      total: slotSnapshot.total,
      free: freeSlots,
      source: slotSnapshot.envOverride ? 'env' : 'pool',
    },
    oldestRunningAgeMs,
    lastRunAt: state.lastRunAt ?? null,
    lastDispatchAttemptAt: state.lastDispatchAttemptAt ?? null,
  };
}

module.exports = {
  localJobSpawnOverrides,
  resolveJobTrialModel,
  resolveJobTrialForSpawn,
  formatModelTrialLog,
  buildJobPromptCache,
  buildJobPromptCacheAfterProbe,
  applyPromptCacheEnv,
  formatPromptCacheLog,
  readQueueHealth,
  readScheduleState,
  readScheduleHealth,
  readRunLog,
  readScheduleHistory,
  resolveJobGitCommonDir,
  prepareJobSandboxDirs,
  sweepJobPlaceholders,
  cleanupJobSandbox,
  noStructuredOutputReason,
  readEpicGoalForPlanReview,
  usageHoldRowReason,
  usageHoldRowStamp,
  usageHoldRowUpdates,
  localJobsUnderHold,
  makeJobModelLookup,
  usageReleaseDispatch,
  jobModelLookupFactory: () => makeJobModelLookup(),
  isStaleUsageHoldReason,
  finishProtocolFlagsFor,
  FINISH_PLAN_REVIEWER_LINE,
  FINISH_ARTIFACT_ONLY_VERDICT_LINE,
  FINISH_PLAN_REVIEWER_COMMIT_LINE,
  FINISH_REPORT_HANDLER_LINE,
  FINISH_REPORT_HANDLER_COMMIT_LINE,
  jobJsonSchemaFor,
  readQueue,
  PARK_ERRORS,
  applyPlanReviewHolds,
  starveRootFor,
  rescanArtifactEvidence,
  harvestJobArtifacts,
  jobArtifactRunId,
  applyDepHoldNotices,
  _resetDepHoldNoticesForTests,
  readValidatorGateMs,
  resolveValidatorEstimate,
  loadValidatorCriteriaContext,
  planJobScope,
  finalizeJobScope,
  backfillMemoryStats,
  scheduleMemoryBackfill,
  cancelMemoryBackfill,
  MEMORY_BACKFILL_DELAY_MS,
  heartbeatMemGate,
  memoryCapFailureReason,
  sampleJobScope,
  readJobCgroupDir,
  normalizeConfig,
  recordTick,
  reportSchedulerError,
  finalizeJobWorktree,
  applySandboxWidenRefusal,
  inPlaceSandboxWidenDecision,
  inPlaceFixGuardOutcome,
  guardOutcomeToDecision,
  inPlaceSiblingOverlap,
  fixBranchSandboxWidenPaths,
  sandboxWidenFinalizeDecision,
  autoPromoteTargetForFix,
  worktreeIntegrationVerdict,
  guardedTick,
  rescheduleIntervalTick,
  runQueueStarvationWatchdog,
  runStarveEscalationSweep,
  reportStarvedProjects,
  sendPreflightHoldNotice,
  _setPreflightHoldNoticeSenderForTests,
  _resetPreflightHoldNoticesForTests,
  runJobLeftoverSweep,
  stripAppOwnedChurn,
  BUDGET_WARNING_FRACTION,
  registerScheduleHandlers,
  schedulerRunNow,
  schedulerForceTick,
  schedulerRescan,
  schedulerAdoptPrd,
  schedulerSetPrdDisposition,
  schedulerClearQueue,
  attachWindow,
  init,
  loadSchedulerState,
  persistSchedulerState,
  getSchedulerStateSnapshot,
  _getOpenAutoDispatchHoldForTests,
  _auditHumanPressForTests: auditHumanPress,
  _forgetLastSeenConfigForTests,
  _forgetOpenAutoDispatchHoldForTests,
  _resetPreviousTickUnheldForTests,
  computeDegradedBudget,
  utilizationReading,
  usageHoldThreshold,
  usageHoldProRate,
  setUtilizationThreshold,
  getSchedulerConfig,
  setSchedulerConfig,
  currentUsageHold,
  currentScriptJobHold,
  noteScriptJobHeld,
  usageHoldAlertRegistry,
  _getOpenScriptHoldForTests,
  _forgetScriptLaneAlertForTests,
  currentQueueHold,
  currentLaneLimits,
  writeQueue,
  _setPeriodicReverifyEnabledForTests,
  _setLoadGateForTests,
  _setSpawnJobForTests,
  _applyToolConfirmationAnswerForTests: applyToolConfirmationAnswer,
  _setSpawnInvestigationForTests,
  _mutateForTests: mutate, // mutate() has no other exported call site; test-only seam.
  reconcile,
  broadcast,
  rescheduleTimer,
  RESCHEDULE_TIMER_BILLING_RACE_MS,
  reconcileSourcePromptId,
  allocateParallelGroup,
  selectHistoryJobs,
  FINISH_PROTOCOL,
  buildFinishProtocol,
  IDLE_OUTPUT_KILL_MS,
  BASH_DEFAULT_TIMEOUT_MS,
  BASH_MAX_TIMEOUT_MS,
  remote,
  pickNextBatch,
  pickForProject,
  reapDeadRunningJobs,
  runBranchSweep,
  pollRecoveryClearSource,
  availableForJobs,
  parseMemInfo,
  readMemInfo,
  getAvailableMemMb,
  swapLimitedBatchSize,
  biasJobOomScore,
  OOM_SCORE_ADJ_JOB,
  reverifyNeedsReview,
  runGateShadow,
  runFinishReviewKillHeal,
  awaitGateShadowIdle: async () => { while (gateShadowPending) await gateShadowPending; },
  applyNeedsReviewAutoResolve,
  applyStuckFailedAutoSkip,
  computeLooksDone,
  ownTranscriptCommitOnHead,
  attributeLandedCommits,
  isPromotableOriginal,
  applyRcaClassification,
  healTargetForFix,
  stampFixOfOnRow,
  recordExpectedFixParent,
  clearExpectedFixParent,
  stampFixOfInFixPlan,
  applyFixSuccessToOriginal,
  buildInvestigationPrompt,
  readRunOutcomeSidecars,
  isFixPlanSlug,
  classifyDiscoveredFixPlan,
  resolveIsFixPlan,
  forceTickOutcome,
  applyPauseCleared,
  formatLoadGateDetail,
  detectNetworkErrorInLog,
  detectRateLimitInLog,
  classifyFailureOutcome,
  commitGuardVerdict,
  findSatisfyingCommitOnMain,
  leftoverFieldsFrom,
  applyLeftoverFields,
  LEFTOVER_PATHS_CAP,
  capDirtyPaths,
  buildForeignWipSection,
  limitForeignWipPaths,
  FOREIGN_WIP_SECTION_MAX_BYTES,
  PRE_RUN_DIRTY_PATHS_CAP,
  FOREIGN_WIP_DELIMITER,
  FOREIGN_WIP_END_DELIMITER,
  TRANSIENT_RETRY_CAP,
  startSupervisorAtBoot,
  buildScheduleStatePayload,
  refreshNextReset,
  partitionBootOrphans,
  applyOrphanOutcome,
  registerAdminRoutes,
  notifyOriginatingTab,
  drainHeldSchedulerTurns,
  liveReportHandlerSlugs,
  recoverOrphanReports,
  reportHandlerActions,
  flushDueReviewNotices,
  isNotifiableTerminalStatus,
  armSettleAfterValidatorBudgetKill,
  extractResultTextFromLog,
  extractStructuredOutputFromLog,
  extractModelFromLog,
  resolveVerifyPrdPath,
  resolveFixPlanPath,
  resolveNotifyPrd,
  shouldSkipInvestigationForCleanRun,
  retireCompletedSlugs,
  SCHEDULER_BOOTED_AT,
  SCHEDULER_CODE_SHA,
  resetJobFields,
  shouldDropMissionProgress,
  resetRefusalMessage,
  executeJob,
  rotateMissionRoundFiles,
  runMissionRounds,
  computeMissionWorktreeHolds,
  applyPersonaRefusalPark,
  killOrphanClaudePid,
  prdArchivedSkipResult,
  spawnJob,
  listPrdsInternal,
  listPrdsShared,
  _resetPrdListCacheForTests,
  heartbeatTick,
  appendHeartbeat,
  QUARANTINE_ESCALATE_MS,
  autoResolveQuarantine,
  applyClearQueueVictims,
  PIDLESS_SPAWN_GRACE_MS,
  INVESTIGATION_MAX_MS,
  buildResumeRecoveryPreamble,
  buildClaudeSpawnArgs,
  resolvePlanReviewTarget,
  planReviewSchemaForJob,
  planReviewSchemaForSpawn,
  harvestPlanReview,
  sendEpicReport,
  jobRiskToolsClearance,
  HEADLESS_DISALLOWED_TOOLS,
  spawnResumeRecovery,
  resolveHeadShasForPass,
  stampIntegrationFailure,
  performMechanicalRecovery,
  quarantineLeftovers,
  performLeftoverQuarantine,
  spawnInvestigation,
  computeLaunchHolds,
  computePreflightHolds,
  computeInterruptHolds,
  buildInterruptContinuePreamble,
  runPreflightGate,
  settlePreflightCheck,
  handleLaunchFailure,
  applyLaunchFailure,
  setPaused,
  clearPause,
  tickQueue,
  setRestartHandler,
  driveUpgradeDrain,
  clearStaleDrainAtBoot,
  stop,
  whenIdle,
  runDueJobs,
  pollLoop,
  maybeLaunchWhenAvailable,
  isCooldownSuppressed,
  nextRapidRateLimitCount,
  CONSECUTIVE_RAPID_RATE_LIMIT_THRESHOLD,
  RAPID_RATE_LIMIT_WINDOW_MS,
  MANUAL_PAUSE_COOLDOWN_MS,
  pickRunDir,
  resolveRateLimitPauseReset,
  billingResetForPause,
  billingReadingForPause,
  computeEffectiveResumeAt,
  computeResumeDelay,
  FOREIGN_WIP_BLOCK_STREAK_LIMIT,
  validateForeignWipBlockClaim,
  requeueForeignWipBlockedJobs,
  __test: { bindingWindowPauseThreshold, effectiveUtilizationThreshold, utilizationPacePercent },
  // Test-only seams (schedulerPlanRecordHarvest.test.cjs).
  __jobDeclaredArtifactPaths: jobDeclaredArtifactPaths,
  __harvestJobPlanRecords: harvestJobPlanRecords,
  __driveUpgradeDrain: driveUpgradeDrain,
  __clearStaleDrainAtBoot: clearStaleDrainAtBoot,
  __getDrainActive: () => drainActive,
  __setDrainActiveForTests: (v) => { drainActive = Boolean(v); },
  __setRestartHandlerForTests: setRestartHandler,
};

// Lazy path getters: resolved from SM_SCHEDULER_HOME at each read, never frozen
// at require time (see lib/scheduler/schedulerPaths.cjs).
for (const [name, resolve] of [
  ['ROOT', schedulerPaths.scheduledPlansRoot],
  ['PRDS_DIR', schedulerPaths.prdsRoot],
  ['RUNS_DIR', schedulerPaths.runsDir],
  ['SCHEDULER_STATE_PATH', schedulerPaths.schedulerStatePath],
]) {
  Object.defineProperty(module.exports, name, { get: resolve, enumerable: true });
}
