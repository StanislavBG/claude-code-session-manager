'use strict';

/**
 * schedulerBatch.cjs — pure batch-picking logic for the scheduler.
 *
 * Extracted from scheduler.cjs so the functions can be unit-tested without
 * loading the full scheduler (which requires electron + heavy I/O).
 *
 * Group-ordering gates (failure-gate, running-gate) are evaluated
 * PER PROJECT (keyed by cwd). Jobs in different projects do not serialize
 * each other. Within a single project, the sequential-group semantics are
 * fully preserved.
 */

const path = require('node:path');
const os = require('node:os');
const { projectJobCap, quietMachineWaitMs } = require('./schedulerConfig.cjs');
const { isSatisfiedDepRow, makeDepResolver } = require('../prd/depSlugResolve.cjs');

const DEFAULT_PROJECT_CWD = path.join(os.homedir(), 'Projects', 'session-manager');
// These start before a project's other jobs: a held plan may be waiting on them.
const FIRST_AGENTS = new Set(['plan-reviewer', 'report-handler']);

/**
 * Sentinel passed as `satisfiedSlugs` when the caller's history/archive
 * lookup itself failed this tick (PRD 1122's fail-open-on-read-failure
 * clause) — every dep with no live row is treated as satisfied, exactly
 * today's pre-1122 behaviour, rather than holding the whole queue hostage to
 * a transient fs error. Never returned BY this module — only ever supplied
 * by a caller (scheduler.cjs's computeDepHistorySatisfaction) that caught an
 * I/O error building the real Set.
 */
const DEP_HISTORY_FAIL_OPEN = Symbol('dep-history-fail-open');

/**
 * The dep slug (if any) blocking `job` from running, per PRD 832's
 * dependsOn semantics, refined by PRD 1122: a dep is blocking while a queue
 * row for it exists in a non-completed state. A dep slug with NO live row is
 * NOT automatically treated as done — it is checked against `satisfiedSlugs`
 * (built ONCE per tick by the caller from scheduler `state/history.jsonl`
 * and/or `prds-archived/`, per PRD 1122's once-per-tick requirement; pass
 * `DEP_HISTORY_FAIL_OPEN` to fall back to the old blanket-satisfied
 * behaviour when that lookup itself failed). A dep absent from BOTH live
 * rows and `satisfiedSlugs` blocks — pickForProject surfaces this as a
 * distinct 'unresolved' hold rather than silently dispatching the dependent
 * (see PRD 1122: a typo'd or double-prefixed dependsOn entry used to be
 * indistinguishable from a dep that genuinely finished and aged out to
 * history).
 *
 * Resolves a dep by exact slug first, then by bare-name match (a
 * human-authored `dependsOn:` can't know the `NN-` prefix the allocator will
 * hand a sibling PRD — see pickForProject's own comment on this for the
 * incident it fixes) — the SAME rule applies when matching against
 * `satisfiedSlugs`, so a bare-named dep resolves against a prefixed history
 * slug the same way it would against a live row.
 *
 * Shared by pickForProject (per-project gating) and pickNextBatch's
 * quiet-machine dispatch check (PRD 1107), so the two can never disagree
 * about whether a job is eligible.
 */
/**
 * De-duplicate dependsOn-cycle reports (PRD 1123). Two jobs sitting in the
 * same 2-node cycle each independently discover it while walking upward from
 * their own row, so without this the same cycle would surface once per
 * member instead of once per distinct cycle.
 */
function dedupeCycles(cycles) {
  const seen = new Set();
  const out = [];
  for (const members of cycles) {
    const uniq = [...new Set(members)].sort();
    const key = uniq.join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(uniq);
  }
  return out;
}

/**
 * The shared run-time dep resolver (depSlugResolve.cjs makeDepResolver),
 * translating this module's DEP_HISTORY_FAIL_OPEN sentinel into its
 * `failOpen` flag. Every gate below goes through this — no local slug rule.
 */
function depResolver(projectJobs, satisfiedSlugs = new Set()) {
  if (satisfiedSlugs === DEP_HISTORY_FAIL_OPEN) return makeDepResolver(projectJobs, new Set(), { failOpen: true });
  return makeDepResolver(projectJobs, satisfiedSlugs);
}

/**
 * findUnresolvableDepRoots(projectJobs, satisfiedSlugs) → string[]
 *
 * Pure. The dep slugs that name NO live row and NO completion/archive record
 * — the roots findBlockingDep holds as 'unresolved'. Unlike a failed/pending
 * dep row, nothing in the queue will ever change one of these; only a human
 * (or a restored record) can. Sorted, de-duplicated. O(jobs + deps).
 */
function findUnresolvableDepRoots(projectJobs, satisfiedSlugs = new Set()) {
  const { resolve } = depResolver(projectJobs, satisfiedSlugs);
  const roots = new Set();
  for (const j of projectJobs) {
    if (j.status !== 'pending') continue;
    for (const dep of j.dependsOn ?? []) {
      if (resolve(dep, j).kind === 'unresolved') roots.add(dep);
    }
  }
  return [...roots].sort();
}

function findBlockingDep(job, projectJobs, satisfiedSlugs = new Set(), resolver = null) {
  const { resolve } = resolver ?? depResolver(projectJobs, satisfiedSlugs);
  // A dep row is blocking unless isSatisfiedDepRow — 'completed', or a
  // `needsReviewAutoResolvedSkip` skip. That skip is deliberately NOT the
  // "PRD source vanished, a human must author a fresh PRD" skip the
  // heldBySkippedDep messaging describes — it already got every bounded
  // chance to resolve itself, so treating it as a permanent dependsOn block
  // would defeat the auto-resolve pass. runVerify.checkDeps MUST use the same
  // predicate, or every run of the dependent is downgraded and re-dispatched.
  return (job.dependsOn ?? []).find((slug) => {
    const { kind, rows } = resolve(slug, job);
    if (kind === 'row') return rows.some((dep) => !isSatisfiedDepRow(dep));
    return kind === 'unresolved';
  });
}

/** Normalise a `files` entry for overlap comparison (`./a//b` -> `a/b`, trailing `/` kept). */
function normFilePath(f) {
  const raw = String(f ?? '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
  return raw;
}

/** Equal paths, or a folder entry (ending in `/`) that prefixes the other path. */
function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.endsWith('/') && b.startsWith(a)) return true;
  if (b.endsWith('/') && a.startsWith(b)) return true;
  return false;
}

/** True when two jobs' `files` arrays overlap. Empty/missing files never overlap. */
function filesOverlap(aFiles, bFiles) {
  if (!Array.isArray(aFiles) || !Array.isArray(bFiles)) return false;
  const a = aFiles.map(normFilePath).filter(Boolean);
  const b = bFiles.map(normFilePath).filter(Boolean);
  return a.some((x) => b.some((y) => pathsOverlap(x, y)));
}

/**
 * How many of a project's rows are in flight: `running`, or launched (tracked)
 * but not yet written to the queue as running. Each row counts once; a tracked
 * row already in a final status does not count.
 */
function countInFlight(projectJobs, trackedSlugs) {
  return projectJobs.filter(
    (j) => j.status === 'running' || (j.status === 'pending' && trackedSlugs.has(j.slug)),
  ).length;
}

/**
 * Per-project batch picker. `dependsOn` is the only ORDERING primitive;
 * files-overlap (see below) is a mutual-exclusion hold, never an order.
 *
 * Rules:
 *   1. Eligible = pending, not already running, and no blocking dependency.
 *   2. A dep is blocking while a queue row for it exists non-completed; a
 *      FAILED dep holds its dependents with an explicit reason. Transitive
 *      holds fall out of this for free (a held job stays `pending`, which is
 *      itself a blocking state for anything depending on IT).
 *   3. Everything eligible fires, up to `slots`, ordered by parallelGroup
 *      ascending as a PRIORITY HINT only — never as a barrier.
 *
 * `parallelGroup` used to be a WAVE number and this function used to fire at
 * most one wave per tick, holding every higher wave while a lower one was in
 * flight. PRD 832 made the number strictly UNIQUE per PRD and moved ordering
 * to `dependsOn` — `prdCreate.cjs` now warns that an explicit parallelGroup is
 * "deprecated and ignored" — but this picker was never updated to match. With
 * unique numbers every wave is a singleton, so the batch was always exactly
 * ONE job, and because numbers are allocated monotonically upward, each newly
 * queued PRD always sorted ABOVE the in-flight one and was held behind it.
 * Measured effect: max concurrency 1 across 25 recorded runs, against a
 * 5-slot pool. The group logic is gone; the real limits are the machine-wide
 * `sessionSlots` pool and the memory gate, both enforced by the caller in
 * scheduler.cjs's tickQueue.
 *
 * @param {object[]} projectJobs - All jobs for this project (all statuses).
 * @param {Set<string>} runningSlugsInProject - Slugs from the global
 *   runningSet that belong to this project.
 * @param {number} slots - Maximum jobs to return (global remaining slots;
 *   caller enforces the global cap across projects).
 * @param {Map<string,string>} [heldSlugs] - Launch-gate holds, see below.
 * @param {Set<string>|symbol} [satisfiedSlugs] - Dep slugs with no live queue
 *   row that are nonetheless known-satisfied (found in scheduler
 *   `state/history.jsonl` and/or `prds-archived/`), built ONCE per tick by
 *   the caller (PRD 1122) — or `DEP_HISTORY_FAIL_OPEN` when that lookup
 *   itself failed this tick. Defaults to an empty Set (fail CLOSED: a dep
 *   with no live row and nothing in this set is genuinely unresolved).
 * @returns {{ batch: object[], reason: string | null }} Jobs to spawn for this
 *   project this tick, plus (when batch is empty because a gate held it) the
 *   human-readable reason text that would otherwise only reach console.log.
 */
function pickForProject(projectJobs, runningSlugsInProject, slots, heldSlugs = new Map(), satisfiedSlugs = new Set()) {
  const projectCwd = (projectJobs.find((j) => j.cwd) || {}).cwd || DEFAULT_PROJECT_CWD;

  // Explicit dependsOn eligibility (PRD 832, refined by PRD 1122). A dep slug
  // is BLOCKING while a queue row for it exists in a non-completed state. A
  // slug with NO row is only treated as done when `satisfiedSlugs` (this
  // tick's precomputed history/archive lookup — see findBlockingDep's own
  // doc) says so; otherwise it HOLDS as 'unresolved' — see PRD 1122: a typo
  // or a double-prefixed slug used to be silently indistinguishable from a
  // dep that genuinely finished and aged out to history. A FAILED dep holds
  // the dependent with an explicit reason, mirroring the failure gate.
  // Legacy jobs without dependsOn keep the shared-NN group semantics below
  // unchanged (lowest-number-first waves), so an in-flight mixed queue keeps
  // its order without migration.
  // A PRD's filename slug carries the auto-allocated `NN-` prefix
  // (prdCreate.cjs builds `${nn}-${slug}`), but a human/agent authoring
  // `dependsOn:` writes the BARE name it chose — it cannot know the number
  // the allocator will hand out. Without this, every such dep resolved to
  // undefined and was silently treated as "already done", turning the whole
  // dependency gate into a no-op (observed live 2026-08-01: 22 PRDs listing
  // `leftnav-two-face-framework` while the real row was
  // `873-leftnav-two-face-framework`, all of them eligible immediately even
  // though the framework PRD they build on had not landed). findBlockingDep
  // resolves a dep by exact slug first, then falls back to matching rows
  // whose slug is that dep with a leading `NN-` stripped. One resolver
  // (depSlugResolve.cjs makeDepResolver) serves gating, hold records and the
  // root walk, so they can never name different rows for the same dep.
  const resolver = depResolver(projectJobs, satisfiedSlugs);
  const rowsForDep = (slug, dependent) => resolver.rowsForDep(slug, dependent);
  const blockingDep = (j) => findBlockingDep(j, projectJobs, satisfiedSlugs, resolver);
  const depStatusOf = (rows) => (rows.length === 0 ? 'unresolved' : (rows.find((d) => d.status !== 'completed')?.status ?? 'unknown'));

  // Root-blocker walk (PRD 1123): follows dependsOn upward from a held job
  // until it reaches a row with no blocking dep of its own — the ACTUAL
  // cause of a stalled chain, not just the immediate link the held job
  // names (which is very often just another `pending` row, not the reason
  // the chain isn't moving). Bounded by `visited`, which doubles as the
  // cycle guard: a dependsOn cycle can never grow `visited` past
  // `projectJobs.length` without revisiting a node, so this always
  // terminates instead of recursing forever.
  function findRootBlocker(startJob) {
    const visited = new Set([startJob.slug]);
    let current = startJob;
    for (let hops = 0; hops <= projectJobs.length; hops += 1) {
      const dep = blockingDep(current);
      if (!dep) return { rootSlug: current.slug, rootStatus: current.status, cycle: false };
      const rows = rowsForDep(dep, current);
      if (rows.length === 0) return { rootSlug: dep, rootStatus: 'unresolved', cycle: false };
      const nextRow = rows.find((r) => r.status !== 'completed') ?? rows[0];
      if (visited.has(nextRow.slug)) return { cycle: true, members: [...visited, nextRow.slug] };
      visited.add(nextRow.slug);
      current = nextRow;
    }
    return { cycle: true, members: [...visited] }; // unreachable given the bound above; never hang.
  }

  // quietMachine jobs (PRD 1107) never dispatch through the ordinary
  // per-project picker — pickNextBatch's dedicated quiet-machine check
  // (evaluated before this function is ever called) is the only path that
  // can fire one, since dispatching one is a whole-tick, all-projects
  // exclusive decision this per-project function can't see.
  // Launch-gate holds (lib/scheduler/launchFailure.cjs, issue #11): a pending row
  // whose launch persona is circuit-broken is NOT a candidate this tick and
  // must not shadow a pickable sibling behind it. It still gets a per-row
  // hold record so the Queue UI says why it is waiting.
  const launchHolds = [];
  for (const j of projectJobs) {
    if (j.status === 'pending' && !runningSlugsInProject.has(j.slug) && heldSlugs.has(j.slug)) {
      launchHolds.push({ slug: j.slug, dep: null, depStatus: null, reason: heldSlugs.get(j.slug) || 'launch blocked' });
    }
  }
  const allPending = projectJobs.filter(
    (j) => j.status === 'pending' && !runningSlugsInProject.has(j.slug) && j.quietMachine !== true && !heldSlugs.has(j.slug),
  );
  if (allPending.length === 0) return { batch: [], reason: null, holds: launchHolds };

  const pending = [];
  const heldByFailedDep = [];
  // A dep that never ran (its PRD source vanished before dispatch — see
  // scheduleJobSchema.cjs's 'skipped' status) is just as blocking as a
  // failed one and deserves the same explicit reason, not a silent fall into
  // the generic `holds` bucket — resetting won't help here (the source file
  // is gone), so the guidance differs from the failed-dep case.
  const heldBySkippedDep = [];
  // A dep with NO live row anywhere and no completion record either (PRD
  // 1122) — a typo'd or double-prefixed dependsOn entry, indistinguishable
  // at write time from a dep that finished and aged out, until now.
  const heldByUnresolvedDep = [];
  // Deeper root causes the shallow (immediate-dep) buckets above can't see —
  // PRD 1123. A job's own immediate dep is very often just another `pending`
  // row; the ROOT is the transitive ancestor that isn't blocked by anything
  // itself. Keyed by that root's slug so the reason names ONE row and the
  // count of everything transitively held behind it, rather than restating
  // "held by a pending dep" once per link in the chain (which is exactly how
  // a stalled needs_review row several hops down used to read as generic
  // starvation instead of a named, actionable blocker).
  const heldByRoot = new Map(); // rootSlug -> { rootStatus, slugs: Set<string> }
  const cycles = [];
  // Per-job hold records, surfaced to the UI so a `pending` row can say WHICH
  // dep is holding it instead of leaving the reason in console.log.
  const holds = [...launchHolds];
  for (const j of allPending) {
    const dep = blockingDep(j);
    if (!dep) { pending.push(j); continue; }
    const depRows = rowsForDep(dep, j);
    const root = findRootBlocker(j);
    if (root.cycle) {
      cycles.push(root.members);
      holds.push({ slug: j.slug, dep, depStatus: depStatusOf(depRows), rootSlug: null, rootStatus: 'cycle' });
      continue;
    }
    if (depRows.length === 0) {
      heldByUnresolvedDep.push({ job: j, dep });
      holds.push({ slug: j.slug, dep, depStatus: 'unresolved', rootSlug: root.rootSlug, rootStatus: root.rootStatus });
      continue;
    }
    const failed = depRows.some((d) => d.status === 'failed');
    const skipped = depRows.some((d) => d.status === 'skipped');
    if (failed) heldByFailedDep.push({ job: j, dep });
    else if (skipped) heldBySkippedDep.push({ job: j, dep });
    else if (['failed', 'skipped', 'needs_review', 'unresolved'].includes(root.rootStatus)) {
      if (!heldByRoot.has(root.rootSlug)) heldByRoot.set(root.rootSlug, { rootStatus: root.rootStatus, slugs: new Set() });
      heldByRoot.get(root.rootSlug).slugs.add(j.slug);
    }
    holds.push({
      slug: j.slug,
      dep,
      depStatus: depStatusOf(depRows),
      rootSlug: root.rootSlug,
      rootStatus: root.rootStatus,
    });
    // running/pending dep with a running/pending root — simply not eligible
    // this tick; expected to clear on its own, not a stall worth naming.
  }
  if (pending.length === 0) {
    const reasons = [];
    if (heldByFailedDep.length > 0) {
      const detail = heldByFailedDep.map(({ job, dep }) => `${job.slug} <- ${dep}`).join(', ');
      reasons.push(`holding ${heldByFailedDep.length} job(s) behind failed dependencies [${detail}]. Reset or archive the dep to unblock.`);
    }
    if (heldBySkippedDep.length > 0) {
      const detail = heldBySkippedDep.map(({ job, dep }) => `${job.slug} <- ${dep}`).join(', ');
      reasons.push(`holding ${heldBySkippedDep.length} job(s) behind never-ran dependencies [${detail}]. The dep's PRD source is gone — author a fresh PRD for that work to unblock.`);
    }
    if (heldByUnresolvedDep.length > 0) {
      const detail = heldByUnresolvedDep.map(({ job, dep }) => `${job.slug} <- ${dep}`).join(', ');
      reasons.push(`holding ${heldByUnresolvedDep.length} job(s) behind unresolvable dependencies [${detail}]. The dep slug matches no live queue row and no completion record in history/archive — fix the dependsOn entry or archive the dependent.`);
    }
    for (const [rootSlug, { rootStatus, slugs }] of heldByRoot) {
      const names = [...slugs].sort().join(', ');
      if (rootStatus === 'needs_review') {
        reasons.push(`holding ${slugs.size} job(s) transitively behind root blocker ${rootSlug} (needs_review) [${names}]. the chain resumes when the recovery ladder resolves ${rootSlug} (or it is retired or reset).`);
      } else if (rootStatus === 'failed') {
        reasons.push(`holding ${slugs.size} job(s) transitively behind root blocker ${rootSlug} (failed) [${names}]. Reset or archive ${rootSlug} to unblock the chain.`);
      } else if (rootStatus === 'skipped') {
        reasons.push(`holding ${slugs.size} job(s) transitively behind root blocker ${rootSlug} (skipped) [${names}]. ${rootSlug}'s PRD source is gone — author a fresh PRD for that work to unblock the chain.`);
      } else {
        reasons.push(`holding ${slugs.size} job(s) transitively behind unresolvable root blocker ${rootSlug} (status: ${rootStatus}) [${names}]. Fix the dependsOn chain or archive the dependent(s).`);
      }
    }
    for (const members of dedupeCycles(cycles)) {
      reasons.push(`dependsOn CYCLE detected among [${members.join(' -> ')}] — these jobs can never become eligible; break the cycle by editing one PRD's dependsOn.`);
    }
    if (reasons.length > 0) {
      const reason = `[scheduler] depends-gate [${projectCwd}]: ${reasons.join(' ')}`;
      console.log(reason);
      return { batch: [], reason, holds };
    }
    return { batch: [], reason: null, holds };
  }

  if (slots <= 0) {
    const reason = `[scheduler] concurrency [${projectCwd}]: no slots free, holding ${pending.length} eligible job(s)`;
    console.log(reason);
    return { batch: [], reason, holds };
  }

  // Per-project cap: an INNER constraint layered under the global sessionSlots
  // pool passed in via `slots`. A project already running at its cap is held
  // here even when the machine-wide pool has slots free elsewhere — see
  // schedulerConfig.cjs's projectJobCap doc for the incident this fixes.
  //
  // countInFlight counts two kinds of row. A `running` row counts even when it
  // is not tracked (a boot orphan in its grace window may still be alive). A
  // tracked row still `pending` counts too: it has been launched, and is only
  // written as running a moment later, so a tick landing in between would
  // otherwise start jobs past the cap (issue #82).
  const cap = projectJobCap(projectCwd);
  const inFlightCount = countInFlight(projectJobs, runningSlugsInProject);
  const capRemaining = Math.max(0, cap - inFlightCount);
  const effectiveSlots = Math.min(slots, capRemaining);
  if (effectiveSlots <= 0) {
    const reason = `[scheduler] project-cap [${projectCwd}]: ${inFlightCount}/${cap} ` +
      `already running, holding ${pending.length} eligible job(s)`;
    console.log(reason);
    return { batch: [], reason, holds };
  }

  // parallelGroup is a PRIORITY HINT, not a barrier: when there are more
  // eligible jobs than slots, the lower (earlier-authored) PRD numbers go
  // first. Everything else about the number is display-only.
  // Plan reviews and report handlers go before all: numbered after their plan, they would start last.
  // files-overlap: mutual exclusion only. An eligible job is skipped while a
  // running job (or one picked earlier in this call) shares a path with it.
  const inFlight = projectJobs.filter((j) => j.status === 'running' || runningSlugsInProject.has(j.slug));
  const batch = [];
  const kindRank = (j) => (FIRST_AGENTS.has(j.agentType) ? 0 : 1);
  const byPriority = (a, b) => (kindRank(a) - kindRank(b)) || ((a.parallelGroup ?? 99) - (b.parallelGroup ?? 99));
  for (const j of pending.slice().sort(byPriority)) {
    if (batch.length >= effectiveSlots) break;
    const other = [...inFlight, ...batch].find((o) => o.slug !== j.slug && filesOverlap(j.files, o.files));
    if (other) {
      holds.push({ slug: j.slug, dep: null, depStatus: null, reason: `files-overlap:${other.slug}` });
      continue;
    }
    batch.push(j);
  }
  if (batch.length === 0) {
    const reason = `[scheduler] files-overlap [${projectCwd}]: holding ${pending.length} eligible job(s) behind running jobs sharing files`;
    console.log(reason);
    return { batch: [], reason, holds };
  }
  console.log(
    `[scheduler] concurrency [${projectCwd}]: firing ${batch.length} of ${pending.length} ` +
    `eligible job(s) [${batch.map((j) => j.slug).join(', ')}]`,
  );
  return { batch, reason: null, holds };
}

/**
 * enqueueTimestamp(job) → ms since epoch, or Infinity when unprovable.
 *
 * The moment a row became `pending`, resolved in priority order:
 * `createdAt` → `queuedAt` (stamped by reconcile when it mints a row, PRD
 * 1086) → the first `statusHistory` entry INTO 'pending' → `startedAt`
 * (a reset row's last run start — older than any fresh enqueue, which is
 * the right side to err on) → Infinity. Shared by the cross-project fairness
 * tiebreak below and by findStarvedProjects (PRD 1087), so the two can never
 * disagree about a row's age. Never throws on a malformed value.
 */
function enqueueTimestamp(job) {
  const candidates = [job?.createdAt, job?.queuedAt];
  const firstPending = (job?.statusHistory || []).find((h) => h && h.to === 'pending');
  if (firstPending) candidates.push(firstPending.at);
  candidates.push(job?.startedAt);
  for (const c of candidates) {
    if (!c) continue;
    const ms = Date.parse(c);
    if (!Number.isNaN(ms)) return ms;
  }
  return Infinity;
}

/**
 * Pick the next batch of jobs to spawn this tick.
 *
 * FAIRNESS CONTRACT (PRD 1086). Projects with pending work are served in
 * this order, and slots are handed out ROUND-ROBIN across them — one job per
 * project per pass, cycling until the pool is exhausted or a full pass adds
 * nothing. A single project can therefore never drain every free slot while
 * another project with eligible work gets none in the same tick.
 *   1. fewest jobs in flight in that project (countInFlight), ascending;
 *   2. tiebreak: the oldest DISPATCHABLE pending job's enqueue timestamp
 *      (enqueueTimestamp — createdAt → queuedAt → statusHistory → startedAt),
 *      ascending, unprovable ages last. Rows blocked by an unfinished
 *      dependsOn do NOT count (a project with only blocked rows gets
 *      Infinity). 2026-10-18: Game-Academy's dep-blocked 02:16Z row kept it
 *      ahead of Self's runnable 02:50Z rows, so it took every freed slot.
 *   3. final deterministic tiebreak: the project cwd string.
 *
 * WHY NOT THE PRD NUMBER. The previous sort key was each project's lowest
 * pending `parallelGroup`. NN numbers are allocated PER PROJECT
 * (scheduler.cjs allocateParallelGroup → prdDirForCwd(cwd)) and only ever
 * grow, so comparing them across projects compares unrelated sequences: a
 * project with a long PRD history always sorts behind a young one and starves
 * for as long as the young one keeps queueing. Observed live 2026-09-01:
 * social-signals-trader (8 pending, lowest NN 3887) got zero starts for 3.5 h
 * while starry-night-ships (lowest NN 158) took every freed slot. The number
 * stays a priority hint WITHIN a project (pickForProject) and must never be
 * used across projects again.
 *
 * Within a project nothing changes: dependsOn gating, failed/skipped-dep
 * reasons, the per-project cap and parallelGroup-ascending ordering are all
 * pickForProject's, untouched. Because pickForProject counts a project's rows
 * in flight (countInFlight) from the rows it is handed, each pass hands it a per-tick
 * view in which the jobs already picked THIS tick are marked running — so the
 * cap holds across passes and a project is never offered a slot past it.
 * Eligible plan-reviewer rows go first WITHIN their project (a review is numbered
 * after its plan, so it would start last); they never move a project ahead.
 *
 * O(N · passes) where passes ≤ freeSlots.
 *
 * @param {object[]} allJobs - Full queue.json job list.
 * @param {Set<string>} running - In-process running slugs (runningSet).
 * @param {number} freeSlots - Slots free RIGHT NOW in the machine-wide
 *   `sessionSlots` pool (`sessionSlots.available()`). This is already
 *   net of every held slot — scheduler jobs AND chat runs — so it must not
 *   have the running count subtracted from it again. The scheduler no longer
 *   keeps a private concurrency cap of its own: per sessionSlots.cjs's own
 *   charter, caps belong to Session-Manager's one pool, not to each consumer.
 * @param {object} [quietOpts] - PRD 1107 quiet-machine state, all pure inputs
 *   so this function stays unit-testable without electron/sessionSlots:
 *   - leaseHeld: true while a quiet-machine job is currently running
 *     (quietMachineLease.cjs's isHeld()) — holds ALL dispatch, every project,
 *     until it releases.
 *   - machineInUse: sessionSlots.inUse() — jobs running machine-wide RIGHT
 *     NOW (scheduler jobs AND chat runs). A quiet-machine job only dispatches
 *     when this is 0, unless it has waited past quietMachineWaitMs().
 *   - now: ms epoch, defaults to Date.now() (injectable for tests).
 *   - satisfiedSlugsByCwd: `Map<cwd, Set<string>|symbol>` — this tick's
 *     precomputed dependsOn history/archive lookup (PRD 1122), built ONCE by
 *     the caller (scheduler.cjs's computeDepHistorySatisfaction) before this
 *     function runs, never inside it. Per-cwd value is either a Set of
 *     satisfied slugs or `DEP_HISTORY_FAIL_OPEN` when that project's lookup
 *     itself failed this tick. Missing entry for a cwd defaults to an empty
 *     Set (fail closed). Threaded to findBlockingDep everywhere it's called
 *     below — pickForProject and the quiet-machine check both need it.
 * @returns {{ batch: object[], reason: string | null, holds: object[] }} Jobs
 *   to spawn this tick, plus (when batch is empty because a gate held it) the
 *   human-readable hold reason that would otherwise only reach console.log.
 */
function pickNextBatch(allJobs, running, freeSlots, quietOpts = {}) {
  const { leaseHeld = false, machineInUse = 0, now = Date.now() } = quietOpts;
  // slug → hold reason for rows the launch circuit breaker is holding back
  // this tick (scheduler.cjs computes it from state.launchBlocks). Held rows
  // are invisible to every pick below but still surface as holds.
  const heldSlugs = quietOpts.heldSlugs instanceof Map ? quietOpts.heldSlugs : new Map();
  const satisfiedSlugsByCwd = quietOpts.satisfiedSlugsByCwd instanceof Map ? quietOpts.satisfiedSlugsByCwd : new Map();
  const satisfiedSlugsFor = (cwd) => satisfiedSlugsByCwd.get(cwd || DEFAULT_PROJECT_CWD) ?? new Set();
  const pickable = (j) => j.status === 'pending' && !running.has(j.slug) && !heldSlugs.has(j.slug);

  // Exclusive lease (PRD 1107): while a quiet-machine job is running, it
  // holds the WHOLE pool — no other job, in any project, dispatches until it
  // releases. Checked first, ahead of even the "anything pending?" early
  // return, so the reason is always attributable to the lease rather than a
  // generic drain.
  if (leaseHeld) {
    const reason = '[scheduler] quiet-machine: lease held by a running job — holding all dispatch until it releases';
    console.log(reason);
    return { batch: [], reason, holds: [] };
  }

  if (!allJobs.some(pickable)) {
    const holds = [];
    for (const j of allJobs) {
      if (j.status === 'pending' && !running.has(j.slug) && heldSlugs.has(j.slug)) {
        holds.push({ slug: j.slug, dep: null, depStatus: null, reason: heldSlugs.get(j.slug) || 'launch blocked' });
      }
    }
    return { batch: [], reason: null, holds };
  }

  // Orphan correction: a queue.json row still marked `running` that this
  // process did NOT spawn holds no pool slot (it is a leftover from a crashed
  // prior session, pending boot reconciliation). The pool cannot see it, so
  // discount it here rather than starting a job into a slot a soon-to-be-
  // reaped process may still be occupying.
  const queueRunningCount = allJobs.filter((j) => j.status === 'running').length;
  const untrackedRunning = Math.max(0, queueRunningCount - running.size);
  let slots = freeSlots - untrackedRunning;
  if (slots <= 0) {
    const reason = `[scheduler] concurrency: no session slots free ` +
      `(${freeSlots} free in pool, ${untrackedRunning} untracked running row(s))`;
    console.log(reason);
    return { batch: [], reason, holds: [] };
  }

  // Group all jobs by project cwd.
  const projectMap = new Map();
  for (const job of allJobs) {
    const key = job.cwd || DEFAULT_PROJECT_CWD;
    if (!projectMap.has(key)) projectMap.set(key, []);
    projectMap.get(key).push(job);
  }

  // Quiet-machine dispatch (PRD 1107) — evaluated BEFORE the ordinary
  // per-project round-robin, and as an ALL-OR-NOTHING decision for this
  // tick: a quiet-machine job either fires alone (nothing else in this
  // batch), or it doesn't fire and the ordinary round-robin runs unaffected.
  // This is what makes "while it runs no other job is dispatched" true —
  // ordinary jobs are simply never offered a slot in the SAME tick a quiet
  // job dispatches.
  if (slots > 0) {
    const quietWaitMs = quietMachineWaitMs();
    const quietPending = allJobs.filter((j) => pickable(j) && j.quietMachine === true);
    for (const job of quietPending) {
      const projectJobs = projectMap.get(job.cwd || DEFAULT_PROJECT_CWD) || [job];
      if (findBlockingDep(job, projectJobs, satisfiedSlugsFor(job.cwd))) continue; // blocked — try the next quiet candidate
      const machineQuiet = machineInUse === 0;
      const waitedMs = now - enqueueTimestamp(job);
      const degraded = !machineQuiet && waitedMs >= quietWaitMs;
      if (!machineQuiet && !degraded) continue; // still waiting for a quiet machine
      const reason = machineQuiet
        ? `[scheduler] quiet-machine: dispatching ${job.slug} exclusively (machine idle)`
        : `[scheduler] quiet-machine: dispatching ${job.slug} DEGRADED — waited ${Math.round(waitedMs / 60_000)}m ` +
          `> ${Math.round(quietWaitMs / 60_000)}m without the machine going quiet`;
      console.log(reason);
      return { batch: [{ ...job, quietLeaseDegraded: degraded }], reason: null, holds: [] };
    }
  }

  // Per-project candidates (only projects with pending work), each carrying
  // a per-tick VIEW of its rows that this loop mutates as it picks, so
  // pickForProject's running count and cap stay accurate across passes.
  const candidates = [];
  for (const [cwd, projectJobs] of projectMap) {
    const hasPending = projectJobs.some(pickable);
    if (!hasPending) continue;
    const view = projectJobs.map((j) => ({ ...j }));
    const runningSlugsInProject = new Set(
      projectJobs.filter((j) => running.has(j.slug)).map((j) => j.slug),
    );
    const runningCount = countInFlight(projectJobs, runningSlugsInProject);
    const satisfied = satisfiedSlugsFor(cwd);
    const oldestPendingMs = projectJobs
      .filter((j) => pickable(j) && !findBlockingDep(j, projectJobs, satisfied))
      .reduce((min, j) => Math.min(min, enqueueTimestamp(j)), Infinity);
    candidates.push({ cwd, view, runningSlugsInProject, runningCount, oldestPendingMs, active: true });
  }

  candidates.sort((a, b) => (
    (a.runningCount - b.runningCount)
    || (a.oldestPendingMs - b.oldestPendingMs)
    || (a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0)
  ));

  const batch = [];
  const holdsBySlug = new Map();
  let heldReason = null;
  // Round-robin: one slot per project per pass.
  while (slots > 0) {
    let addedThisPass = 0;
    for (const c of candidates) {
      if (slots <= 0) break;
      if (!c.active) continue;
      const result = pickForProject(c.view, c.runningSlugsInProject, 1, heldSlugs, satisfiedSlugsFor(c.cwd));
      for (const h of result.holds ?? []) if (!holdsBySlug.has(h.slug)) holdsBySlug.set(h.slug, h);
      if (result.batch.length === 0) {
        if (heldReason === null && result.reason) heldReason = result.reason;
        c.active = false; // nothing more this tick from this project
        continue;
      }
      const picked = result.batch[0];
      batch.push(picked);
      slots -= 1;
      addedThisPass += 1;
      // Reflect the pick in this project's per-tick view so the next pass
      // sees it as in flight (cap + running count), and never re-offers it.
      const row = c.view.find((j) => j.slug === picked.slug);
      if (row) row.status = 'running';
      c.runningSlugsInProject.add(picked.slug);
      c.runningCount += 1;
    }
    if (addedThisPass === 0) break;
  }
  // A project whose only pending rows are launch-held never becomes a
  // candidate above, so its hold records would be lost — surface them here
  // so the Queue UI still says why those rows are waiting.
  for (const j of allJobs) {
    if (j.status === 'pending' && !running.has(j.slug) && heldSlugs.has(j.slug) && !holdsBySlug.has(j.slug)) {
      holdsBySlug.set(j.slug, { slug: j.slug, dep: null, depStatus: null, reason: heldSlugs.get(j.slug) || 'launch blocked' });
    }
  }
  const holds = [...holdsBySlug.values()];
  return { batch, reason: batch.length === 0 ? heldReason : null, holds };
}

/**
 * findStarvedProjects(jobs, now, thresholdMs, lastDispatchAtByCwd = {}) → [{ cwd, pendingCount, oldestPendingSlug, ageMs }]
 *
 * PRD 1087 — the escalation counterpart to the fairness rule above. A project
 * is STARVED when it has pending work, nothing of its own running, its oldest
 * pending job has provably waited longer than `thresholdMs`, AND some OTHER
 * project currently has a running job (so the machine is dispatching, just
 * not for this project — an idle or paused machine is not starvation).
 *
 * ageMs is now minus the LATER of the oldest pending row's enqueue time and
 * the project's last dispatch (lastDispatchAtByCwd[cwd], ISO stamp; missing or
 * unparseable = no dispatch), so a project draining a long queue is not
 * starved in the gap between two jobs.
 *
 * Pure and escalation-only: never mutates, reorders or dispatches. A pending
 * row whose age cannot be proven (no enqueue timestamp — see
 * enqueueTimestamp) is warn-logged and NOT reported, the same posture as
 * findStrandedInvestigations.
 */
function findStarvedProjects(jobs, now, thresholdMs, lastDispatchAtByCwd = {}) {
  const byCwd = new Map();
  for (const j of jobs ?? []) {
    const key = j.cwd || DEFAULT_PROJECT_CWD;
    if (!byCwd.has(key)) byCwd.set(key, []);
    byCwd.get(key).push(j);
  }
  const runningCwds = new Set(
    [...byCwd.entries()].filter(([, rows]) => rows.some((j) => j.status === 'running')).map(([cwd]) => cwd),
  );
  if (runningCwds.size === 0) return []; // idle/paused machine — nobody is being passed over
  const out = [];
  for (const [cwd, rows] of byCwd) {
    if (runningCwds.has(cwd)) continue;
    const pending = rows.filter((j) => j.status === 'pending');
    if (pending.length === 0) continue;
    let oldest = null;
    let oldestMs = Infinity;
    let unprovable = 0;
    for (const j of pending) {
      const ms = enqueueTimestamp(j);
      if (ms === Infinity) { unprovable += 1; continue; }
      if (ms < oldestMs) { oldestMs = ms; oldest = j; }
    }
    if (!oldest) {
      console.warn(`[scheduler] findStarvedProjects: ${cwd} has ${pending.length} pending job(s) with no enqueue timestamp — cannot prove age, leaving alone`);
      continue;
    }
    const stamp = lastDispatchAtByCwd && typeof lastDispatchAtByCwd === 'object' ? Date.parse(lastDispatchAtByCwd[cwd]) : NaN;
    const sinceMs = Number.isNaN(stamp) ? oldestMs : Math.max(oldestMs, stamp);
    const ageMs = now - sinceMs;
    if (ageMs < thresholdMs) continue;
    out.push({ cwd, pendingCount: pending.length, oldestPendingSlug: oldest.slug, ageMs, unprovable });
  }
  return out;
}

module.exports = {
  pickForProject, pickNextBatch, enqueueTimestamp, findStarvedProjects, findBlockingDep, findUnresolvableDepRoots, DEFAULT_PROJECT_CWD, filesOverlap, pathsOverlap,
  DEP_HISTORY_FAIL_OPEN,
};
