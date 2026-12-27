// @ts-check
/**
 * Canonical runtime schema for a ScheduleJob record, mirroring the TS
 * `ScheduleJob` interface (`ScheduleJob` in src/preload/api.d.ts) field-for-field.
 *
 * Modelled directly on promptSessionSchema.cjs's "zod schema asserted at the
 * main-process boundary" pattern: the Epic entity has had this guarantee
 * since epicMint.cjs:243, but the Job entity had none — `shapeJobs` in
 * queueStore.cjs was `JSON.parse` + `Array.isArray` with zero field checks,
 * which is how two PRDs sat invisible for 4+ hours on 2026-08-07 with
 * `"status": "queued"`, a value outside `ScheduleJobStatus`, silently
 * skipped by every picker that filters on `status === 'pending'` exactly.
 *
 * `JOB_STATUSES` is the single source of truth for the status enum. The
 * renderer can't import this .cjs file directly, so
 * src/preload/api.d.ts's `ScheduleJobStatus` union and the renderer's
 * `JobStatus`/`FilterStatus` mirrors are kept in sync against this array by
 * src/main/__tests__/scheduleJobSchema.test.cjs.
 *
 * Plain CJS, no Electron dependency, so it's requirable from queueStore.cjs
 * (which itself must load outside the Electron app, e.g. from watchdog
 * scripts).
 */
'use strict';

const { z } = require('zod');

/** @type {[string, ...string[]]} */
const JOB_STATUSES = ['pending', 'running', 'investigating', 'completed', 'skipped', 'failed', 'needs_review', 'quarantined'];

const ScheduleJobStatusSchema = z.enum(JOB_STATUSES);

const ScheduleJobRuntimeSchema = z
  .object({
    pid: z.number().optional(),
    runId: z.string().optional(),
    startedAt: z.string().nullable().optional(),
    roundStartedAt: z.string().optional(),
    sessionId: z.string().optional(),
    cwd: z.string().optional(),
  })
  .passthrough();

// One entry per accepted status transition (scheduleJobTransitions.cjs).
// Bounded to STATUS_HISTORY_CAP entries there; this schema just validates
// shape, not length, since the cap is enforced at write time.
const ScheduleJobStatusHistoryEntrySchema = z
  .object({
    from: z.string().nullable(),
    to: z.string(),
    reason: z.string().nullable(),
    source: z.string().nullable(),
    at: z.string(),
  })
  .passthrough();

// Where a mission row's rounds stand. Rows end up in history.jsonl, so this
// holds numbers only; the judge's fixes stay in the mission record.
const ScheduleJobMissionProgressSchema = z.object({
  status: z.enum(['running', 'waiting', 'passed', 'stopped', 'failed']),
  round: z.number(),
  maxRounds: z.number(),
  bestRound: z.number().nullable(),
  stopReason: z.string().nullable(),
  // total/passed/scores are absent on a round that was never scored.
  rounds: z.array(z.object({
    n: z.number(),
    total: z.number().optional(),
    passed: z.boolean().optional(),
    scores: z.record(z.string(), z.number()).optional(),
  })),
});

// Only `slug` and `status` are required. Every other ScheduleJob field
// (`ScheduleJob` in src/preload/api.d.ts) is declared here for documentation and type
// checking when present, but kept optional: a job row moves through several
// legitimate partial shapes across its life (freshly minted with nulls,
// mid-run with runtime fields, terminal with exitCode/error) and plenty of
// call sites — including this repo's own test fixtures — construct a row
// with only the fields relevant to what they're exercising. The 2026-08-07
// incident this schema exists to catch was an invalid `status` value, not a
// missing optional field, so `status` is where the strictness belongs.
// Unknown extra fields are preserved (.passthrough()) rather than stripped —
// this schema's job is to gate on shape/status validity, not to be the sole
// place new ScheduleJob fields get declared before they're usable.
const ScheduleJobSchema = z
  .object({
    slug: z.string(),
    title: z.string().optional(),
    cwd: z.string().nullable().optional(),
    parallelGroup: z.number().optional(),
    estimateMinutes: z.number().nullable().optional(),
    bodyPreview: z.string().optional(),
    status: ScheduleJobStatusSchema,
    runId: z.string().nullable().optional(),
    startedAt: z.string().nullable().optional(),
    finishedAt: z.string().nullable().optional(),
    exitCode: z.number().nullable().optional(),
    error: z.string().nullable().optional(),
    // Structured terminal-outcome label set alongside the free-text `error`
    // (never replacing it) so a queue reader can tell "the gate ran and went
    // red" (failed) apart from "the gate never got to run" (never_ran) —
    // see reaperHelpers.cjs's mapOutcomeToGateOutcome (PRD 1109).
    gateOutcome: z.enum(['passed', 'failed', 'never_ran', 'unknown']).optional(),
    sessionId: z.string().optional(),
    runtime: ScheduleJobRuntimeSchema.optional(),
    verifierVerdict: z.string().optional(),
    dependsOn: z.array(z.string()).optional(),
    files: z.array(z.string()).optional(),
    originSessionId: z.string().nullable().optional(),
    sourceTabId: z.string().nullable().optional(),
    sourcePromptId: z.string().nullable().optional(),
    epicId: z.string().nullable().optional(),
    // Macro press this job's PRD came from (PRD frontmatter `macroId`).
    macroId: z.string().nullable().optional(),
    // PRD frontmatter artifact-only declaration (`deliverable: artifact` + `artifactPaths`).
    deliverable: z.literal('artifact').nullable().optional(),
    artifactPaths: z.array(z.string()).nullable().optional(),
    // PRD frontmatter `effort` — a per-run level from a macro press (outranks the persona's).
    effort: z.string().nullable().optional(),
    // PRD frontmatter `voiceId` — a per-run library voice; executeJob sets SM_VOICE_ID from it.
    voiceId: z.string().nullable().optional(),
    // PRD frontmatter `mission` — the brief. Only "an object" is checked here
    // (missionBrief.cjs owns its rules), so a bad brief never quarantines the row.
    mission: z.record(z.string(), z.unknown()).nullable().optional(),
    missionProgress: ScheduleJobMissionProgressSchema.optional(),
    // PRD frontmatter `missionParent` — the mission row that split this one off.
    missionParent: z.string().nullable().optional(),
    // PRD frontmatter `waitsFor` / `waitUntil` (waitLimit.cjs): what the row's
    // preflight waits for and the last local date (YYYY-MM-DD) it may wait.
    waitsFor: z.string().nullable().optional(),
    waitUntil: z.string().nullable().optional(),
    // ISO time the row's wait ran out.
    waitExpiredAt: z.string().nullable().optional(),
    statusHistory: z.array(ScheduleJobStatusHistoryEntrySchema).optional(),
    // PRD frontmatter `fixes` — the earlier PRDs this one repairs, copied onto
    // the row at discovery by reconcile() (validationQuality.cjs reads it).
    fixes: z.array(z.object({ prd: z.string(), missKind: z.string(), reason: z.string() }).passthrough()).optional(),
    // Opt-in exclusive-lease PRD flag (PRD 1107) — serializes this job against
    // every other job machine-wide for its run so a timing-sensitive gate
    // (frame time, performance fence) measures without CPU contention. See
    // quietMachineLease.cjs + schedulerBatch.cjs's pickNextBatch.
    quietMachine: z.boolean().optional(),
    // Set true when the job was dispatched anyway after waiting past
    // quietMachineWaitMs without the machine going quiet — tells a reader the
    // job's measurements ran under contention, not on a quiet machine.
    quietLeaseDegraded: z.boolean().optional(),
    // Set when the job sandbox itself refused the run (sandboxEnvironmentLimit.cjs); auto-fix skips such rows.
    environmentLimit: z.object({ kind: z.string(), evidence: z.string() }).optional(),
    // Salvaged uncommitted diff patch path (PRD 1098).
    salvagePatch: z.string().nullable().optional(),
    // Artifact evidence captured before the job worktree was removed, bound
    // to the run that captured it (reverifyNeedsReview reuses it for that run only).
    artifactEvidence: z.object({
      runId: z.string(),
      ok: z.boolean(),
      verified: z.array(z.any()),
      paths: z.array(z.string()),
      capturedAt: z.string(),
    }).passthrough().nullable().optional(),
    // Pin of a dead run's uncommitted checkout work (refs/sm-uncommitted/...), PRD 2892.
    uncommittedSnapshot: z.object({ sha: z.string(), ref: z.string() }).optional(),
    // Leftover-attribution fields: the newly-dirty paths a terminal run left
    // uncommitted, diffed against the persisted pre-run baseline
    // (guardBaseline/guardHeadBefore below). Set on EVERY terminal outcome
    // that left dirt (completed/failed/needs_review alike), not just the
    // exit=0 commit-guard path — deleted when the run left nothing. Capped
    // at LEFTOVER_PATHS_CAP paths (leftoverCount carries the true total).
    leftoverPaths: z.array(z.string()).optional(),
    leftoverCount: z.number().optional(),
    leftoverPathsTruncated: z.boolean().optional(),
    // Pre-run working-tree snapshot, persisted at dispatch so a finalizer
    // that never reaches spawnJob's own completion path (reapDeadRunningJobs)
    // can still compute a truthful newly-dirty delta. Cleared once the run
    // finalizes — never meant to outlive one run.
    guardBaseline: z.array(z.string()).optional(),
    guardHeadBefore: z.string().nullable().optional(),
    // Dispatch-phase breadcrumb: how far a 'running' row's own dispatch got
    // through the running-transition → executeJob → onPid region, so a
    // pidless reap can name the step that hung instead of just the symptom.
    // Same lifecycle as heldReason — stamped at each step, deleted at
    // finalize (both the normal completion path and reapDeadRunningJobs).
    dispatchPhase: z.string().optional(),
    dispatchPhaseAt: z.string().optional(),
    // needs_review episode bookkeeping (needsReviewLedger.cjs / PRD: needs_review
    // durability): stamped by scheduleJobTransitions.cjs the instant a job
    // transitions INTO 'needs_review', so the RESOLUTION line written when it
    // later transitions back OUT can reference the same runId and compute a
    // truthful dwell time — same lifecycle as heldReason/dispatchPhase (stamped
    // at entry, deleted at resolution).
    needsReviewEntryRunId: z.string().nullable().optional(),
    needsReviewEnteredAt: z.string().nullable().optional(),
    // Content id of the AgentSnapshot (agentSnapshot.cjs) the job's first
    // dispatch pinned; every later dispatch (resume) re-runs that snapshot.
    agentSnapshotId: z.string().optional(),
    // Validator only: the { ids, failedIds } per judged PRD built at dispatch
    // from the check results the validator was shown; notifyOriginatingTab
    // cross-checks the verdict against it instead of re-running the checks.
    validatorCriteriaExpected: z.record(z.string(), z.object({ ids: z.array(z.string()), failedIds: z.array(z.string()) })).optional(),
  })
  .passthrough();

/**
 * Throws a clear, descriptive error (not a raw ZodError dump) when `job`
 * doesn't match ScheduleJobSchema. Mirrors assertValidPromptSession's shape.
 * @param {unknown} job
 */
function assertValidScheduleJob(job) {
  const result = ScheduleJobSchema.safeParse(job);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`assertValidScheduleJob: invalid ScheduleJob shape — ${issues}`);
  }
  return result.data;
}

module.exports = {
  ScheduleJobSchema,
  ScheduleJobRuntimeSchema,
  ScheduleJobStatusSchema,
  ScheduleJobStatusHistoryEntrySchema,
  JOB_STATUSES,
  assertValidScheduleJob,
};
