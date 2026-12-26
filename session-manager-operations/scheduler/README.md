# Scheduler — session-manager

This folder is the per-project store for the Scheduler: PRD source files, the Epic-scoped PRD
layout, and the queue/history state shards. The Scheduler tab is a *browser* over the
TAB → EPIC → PRD hierarchy (see `CLAUDE.md`'s "Domain model" section) — it does not own new state
beyond what's described here; machine-wide bookkeeping (session slot pool, run logs, pause
policy) lives outside any project, under `~/.claude/session-manager/`.

## Storage layout

```
session-manager-operations/scheduler/
  epics/<epic-id>/prds/<NN>-<slug>.md   — PRD source, scoped to the Epic that owns it (current layout)
  epics/<epic-id>/prds-archived/         — that Epic's own completed/retired PRDs
  prds/                                   — RETIRED as a flat PRD-source layout: holds NO PRD
                                            markdown; auto-consolidated into prds-archived/ on
                                            every reconcile() pass. Now an ACTIVE dotfile sidecar
                                            store written by src/main/scheduler/prdParser.cjs's
                                            allocateParallelGroup():
                                              .max-allocated-group  — single file, the
                                                                      parallel-group high-water
                                                                      mark
                                              .reserved-<NNNN>       — zero-byte per-group
                                                                      reservation markers, one per
                                                                      allocated parallelGroup;
                                                                      pruned: newest 100 kept,
                                                                      only if >1h old
  prds-archived/                         — sibling archive for the retired flat layout
  state/queue.json                       — this project's job rows ({ jobs: [...] })
  state/queue.json.corrupt-<ts>          — a torn/unparseable queue.json snapshot preserved at the
                                            moment a read or write raced and lost, named by the
                                            timestamp it was detected. Kept for diagnosis: the app
                                            keeps the two newest copies per project and
                                            deletes older ones when it starts.
  state/history.jsonl                    — this project's run history (append-only JSON lines)
```

Every new PRD belongs to an Epic — `resolveEpicPrdWriteDir(cwd, epicId)` in
`src/main/lib/prd/prdLocations.cjs` is the sole write destination for new PRDs
(`epics/<epic-id>/prds/`). The flat `scheduler/prds/` directory is read-only during the
transition: on scheduler boot, `runPrdMigration()` (`scheduler.cjs`) calls
`consolidateFlatPrds(cwd)` (`lib/prd/prdMigration.cjs`) to auto-move anything still sitting flat into
`prds-archived/` so it isn't picked up as new work but stays recoverable. Never write a new PRD
into the flat directory — mint or join an Epic first (`scripts/mint-epic.cjs`, or the
`scheduler_create_prd` MCP tool), which resolves the correct `epics/<epic-id>/prds/` path for you.

### PRD frontmatter/body contract

A PRD source file's required frontmatter, section structure, and authoring rules (parallel
groups, the finish protocol, acceptance-criteria phrasing, the "no interactive AC" rule) are
governed by `PRD_AUTHORING.md` — read
[`src/main/templates/PRD_AUTHORING.md`](../../src/main/templates/PRD_AUTHORING.md)
before authoring a new PRD by hand. This README does not duplicate that contract.

A PRD's `agentType` frontmatter field (who executes it — a persona name, default `dev-lead`)
drives the spawn, not just the prompt: `executeJob` (`scheduler.cjs`) resolves it via
`agentModelResolve.cjs`'s `resolvePrdPersonaForSpawn` to the persona's frontmatter-stripped,
6000-char-capped body, passed to the `claude -p` child as `--append-system-prompt`, and to the
persona's own `model` field (falling back to `sonnet` when unset or `inherit`), passed as
`--model` — `--model` is never omitted. An `agentType` that no longer resolves to a persona file
(renamed/deleted) falls back to no persona + `sonnet` and logs once via `opsErrorLog`; it never
parks or fails the job. The resolved `agentType` is recorded on the job row and returned by
`scheduler_list_jobs`/`scheduler_list_prds`, so persona routing is queryable.

### `state/queue.json`

```ts
{ jobs: Job[] }
```

Only this project's job rows — `queueStore.cjs`'s `readMerged()`/`readMergedSync()` merge every
project's shard (plus the machine-runtime file) into one in-memory state for `scheduler.cjs` to
operate on; `writeSplit()` is the inverse, splitting a merged state back out by `job.cwd`. A job
row's real fields (from a live shard, see `queue.json`'s `jobs[0]`) include: `slug`, `title`,
`cwd`, `parallelGroup`, `estimateMinutes`, `sourcePromptId`, `sourceTabId`, `epicId`, `dependsOn`,
`originSessionId`, `bodyPreview`, plus a `status` that is one of `'pending' | 'running' |
'completed' | 'failed' | 'needs_review'` and (once run) `exitCode`/`error`/`runId`.

### `state/history.jsonl`

Append-only JSON-lines run history for this project, owned by `queueHistory.cjs` (path resolved
here via `projectHistoryPath(cwd)`); one line per completed run. Rows are **slim**
(`slimHistoryRow`): the bulky snapshot arrays `preRunDirtyPaths`, `guardBaseline` and
`leftoverPaths` are replaced by `<field>Count`, and a `salvagePatch` over 2 KB is replaced by
`salvagePatchBytes`; every other field passes through unchanged.

## Ownership

Sole writer per `src/main/lib/opsOwnership.cjs`'s `OWNERS` table: **`scheduler`**. Every write
path — `lib/scheduler/queueStore.cjs`'s `writeJsonAtomic`/`writeJsonAtomicSync`, `lib/epic/epicMint.cjs`'s PRD-dir
creation, PRD-source writes — calls `assertOpsWrite(file, 'scheduler')` before touching disk. There
is no cross-writer delegation *into* this namespace (the one declared delegation in
`opsOwnership.cjs`'s `DELEGATIONS` table runs the other direction: `scheduler` is the delegated
writer for one file in `prompt-sessions/`, not the other way around — see that folder's README).

## What lives OUTSIDE this folder (machine-wide, not per-project)

- `~/.claude/session-manager/scheduler-machine.json` — policy/pause state, `scheduledFor`,
  `lastRunAt`. Shared across every project because pause/rate-limit is a machine-wide condition,
  not a per-project one.
- `~/.claude/session-manager/scheduled-plans/runs/` — run logs (execution artifacts of this
  machine's runner) and `PRD_AUTHORING.md`.
- The session-slot pool (`lib/scheduler/sessionSlots.cjs`) — the machine-wide `claude -p` cap every
  scheduler job and chat run shares: default 5, ceiling 10
  (`DEFAULT_SLOTS`/`MAX_SLOTS` in `src/main/lib/scheduler/sessionSlots.cjs`), adjustable from Home
  (`schedule:set-session-slots` IPC, `sessionSlots.setCap`) unless overridden by the
  `SM_SESSION_SLOTS` env var.

## Lifecycle

1. **Authored** — a PRD `.md` file lands in `epics/<epic-id>/prds/`, auto-minting/joining an Epic
   if the dispatch path had none (`epicMint.cjs`'s `ensureEpic`).
2. **Queued** — a corresponding row appears in `state/queue.json` with `status: 'pending'`,
   `epicId` set, `sourcePromptId` tracing back to the Epic.
3. **Run** — the scheduler dispatches it as a `claude -p` job (concurrency-capped machine-wide by
   the session-slot pool above — default 5, ceiling 10); the row transitions through `'running'`
   to a terminal status.
4. **Archived** — on success (or retirement), the source `.md` moves from `.../prds/` to the
   sibling `.../prds-archived/` (same Epic, or the flat layout's own archive for pre-migration
   PRDs) so a completed slug can't be re-fired; `state/history.jsonl` gets an append-only record
   of the run.

## Mission loops

Law: [domain-model.md § Mission loops](../architecture/domain-model.md#mission-loops). Modules: `src/main/lib/scheduler/mission*.cjs`.
A PRD carrying a mission-loop brief runs as rounds in one worktree instead of one pass. Refused at create while
`missionLoopSwitch.cjs` says the build is not ready.

- **Record folder:** `scheduler/missions/<epicId>/<slug>/` — `mission.json` (status, stopReason, bestRound, rounds, sessionId,
  forkSha), `brief.md`, `references/`, per-round notes and `rounds/<n>/judge/` (brief, references, evidence), the only
  folder a judge sees. Written by the `scheduler` owner, atomically; the record is saved before the next round starts.
- **Rounds:** the same maker session works on the outcome (`claude -p`, one slot held throughout); after each round that
  committed and left evidence, a fresh judge `claude -p` in a neutral temp copy scores each quality 1–10 (halves allowed).
  A round passes when every quality meets its `pass`. A tie with the best is settled by a comparison run (order alternates).
  Round statuses: `scored`, `judge-failed`, `no-evidence`, `judge-pending`, `commit-missing`.
- **Stop reasons:** `passed`, `max-rounds` (brief's `maxRounds`, hard ceiling 8), `no-gain` (`noGainRounds`, default 2, rounds
  with no new best), `judge-failed`, `maker-failed` (with a scored round), `no-evidence` (two rounds in a row with no commit or no evidence),
  `error` (the loop itself threw; status `failed`), `children-not-linked` (split children could not be linked; status `failed`),
  `already-landed` (a restart found the loop already finished and landed; the stored reason is kept when there is one).
  Waiting (status `waiting`): `split` (waits for the child mission loops).
  Pauses (the record stays `running`; the row does not): `rate-limited`, `cancelled`, `not-started`, `interrupted`,
  `split-unfinished` (the split of a round is not settled yet), `maker-failed` without a scored round: the next dispatch starts
  a maker that is told where saved work is. A time-limit stop then parks the row as `needs_review` (`budget_exceeded`), which is
  not requeued by itself; after any other maker failure the row is `failed`, with the ordinary automatic retries.
- **Kept best round:** best = passed beats failed, then higher total, then the comparison. Each round's commit is pinned at
  `refs/sm-mission/<slug>/round-<n>`. On finish the worktree is reset to the best round (skipped, and the run fails, if the
  tree is dirty) and only then is the branch landed. A loop that ended without
  a result (say two rounds with no evidence) lands nothing: its record is `failed` and the row parks as `needs_review`
  (`mission_no_result`), not requeued by itself.
- **Restart:** an unfinished row is re-queued and continues from `mission.json` in the stored maker session, or in a
  fresh one with a restart prompt when that session is gone. A round whose commit is gone is `commit-missing` (counted,
  never best); when git gives no answer (timeout, spawn error) about a commit or its landing, nothing is marked or landed and the row is tried again; when every commit is gone the loop starts over. A person's reset archives the record so the next run starts at round 1.
- **Outside kill:** a maker killed from outside, by exit 143/137 or a raw SIGTERM/SIGKILL, pauses the loop as `interrupted` under the
  ordinary retry cap. The job's own watchdogs and its memory cap are not outside kills.
- **Interrupt and reset:** both stop a running judge or comparison at once, as a cancel does. After an interrupt the round is
  `judge-pending` and goes first on continue; after a reset the old run writes nothing more.
- **Cancel:** stops a running maker or judge at once (a judged round stays `judge-pending`); the row ends as cancelled, lands
  nothing, the branch sweep never merges its branch, also once the row is gone, and only a person's reset revives it. **Rate limit:** a maker hit sends the row back to `pending`; a judge hit does too and
  leaves the round `judge-pending`, judged first on the next dispatch with no new maker run; the queue halts on a
  machine-wide `rate_limit` pause and nothing lands while it holds.
- **Split:** a maker may end a round with `.sm-mission/split.json` (shape: `missionSplit.cjs`; how to ask: `src/seed/missions/maker.md`).
  The round is judged first; then the children are created once, as mission-loop PRDs in the same Epic (`missionChildren.cjs`),
  with no plan review of their own. They start from the base branch, where the parent's rounds have not landed. Limits: 2 levels,
  5 children per parent over all splits, and one round budget for parent and children (twice the brief's `maxRounds`, at most 16).
  A child's own budget is its share (its brief's `maxRounds`); rounds whose commits were lost stay counted.
  A child reset by a person gets a new share that the parent does not count.
- **Ignored or refused split:** ignored, with only the round's result counting, when the round passed, the parent has no round
  left or judging failed. Refused when the file is invalid or breaks a limit, or when no child could be created: the next maker
  prompt gives the reason and the parent goes on. When only some children could be created, the parent waits for those and is
  told about the rest.
- **The parent's wait:** the row goes back to `pending`, gives up its slot, gets the children in `dependsOn` and shows
  `waiting for child mission loops`; `mission.json` keeps the wait (`waits`), so it survives a restart. It ends when every child has ended.
  If the children cannot be linked or unlinked 3 times in a row, the row fails (`children-not-linked`); a reset tries again.
  Cancelling the parent cancels its pending and running children.
- **A failed child** does not fail the parent. A `failed` or `needs_review` child counts as ended only when no automatic retry
  is left; it then leaves `dependsOn`, as does a cancelled, skipped or vanished one. The wake prompt lists each child's end
  and scores, and tells the maker to do the missing work itself or do without it.
- **Merge at wake:** the parent stands on its last committed round with the base branch merged in. On a conflict the merge is undone
  and the work tree starts from the base tip, which holds what the children landed; nothing is lost, because the
  prompt names the commit of the parent's own work for the maker to bring over. After a split only later rounds count for the
  stop rules and the best round; if none of them is scored, the best earlier round is kept.
- **Record retention:** a mission-loop record is kept until its Epic has been completed for `planRecordsDays` (default 14) and has no pending, running or investigating mission loop; its `refs/sm-mission/<slug>/` pins go with it.

## Retention sweeps (`ops-retention.json`)

One machine-level knob, `~/.claude/session-manager/ops-retention.json` (`lib/opsRetentionSettings.cjs`),
edited in Settings → App → Ops data retention (with a read-only preview). A missing or corrupt file
yields the defaults:

| Setting | Default | What it governs |
| --- | --- | --- |
| `runLogs.maxAgeDays` / `runLogs.keepPerSlug` | 14 days / 3 | Run logs (`lib/scheduler/runLogRetention.cjs`): drop runs older than the age, always keep each slug's newest N. Runs once per app boot. |
| `runsArchiveDays` | 30 | `scheduled-plans/runs-archive/` entries pruned by age (`staleTmpSweep.cjs`). |
| `auditLogMonths` | 6 | Audit-log retention window. |
| `reservedMarkersKeep` | 100 | `prds/.reserved-NN` markers: the newest 100 are kept; older ones are pruned only when more than 1 hour old. |
| _(not configurable)_ | always kept | Epic transcript sidecars are kept forever — fixed policy, see `prompt-sessions/README.md`. |

The tmp sweep (`staleTmpSweep.cjs`) also removes orphaned `*.tmp` files in `state/` that are older
than 1 hour and whose owning pid is dead; `queue.json.bak*` files are reported, never deleted.
`prds-archived/` below is unaffected by these sweeps.

## Retention policy for `prds-archived/`

**Keep indefinitely.** This directory (both the top-level flat-layout archive and each Epic's own
`epics/<epic-id>/prds-archived/`) is the durable record of every PRD that has already run — the
slug-can't-be-re-fired guard depends on the file staying there, and it's the only place to read a
completed PRD's original acceptance criteria without digging through `state/history.jsonl` or git
history. There is no automatic pruning by age or count: `consolidateFlatPrds` only *moves* files
into this archive (flat → `prds-archived/`), it never deletes from it, and no other code, cron, or
scheduler tick touches these files after that. Enforcement is manual — per `OWNERS`, `scheduler`
is this namespace's sole writer, so any pruning would run through that same write path, but no
such pruning call exists today. If retention here is ever revisited (e.g. because the count grows
large enough to matter), that's a deliberate decision made in an Epic the human opened,
per `ops-maintenance-protocol.md` Pattern E/F — never a file-age/size-based deletion made
unilaterally by a sweep agent or ad hoc script. Building an automatic pruning mechanism is out of
scope here and would need its own proposed Epic.

## Launch circuit breaker (non-runs are not failures)

A run whose FIRST API request is rejected — `num_turns ≤ 1`, `output_tokens 0`, result text
`API Error: <status> …` — never got a model turn. That is a broken environment (an outdated
CLI sending a parameter the model rejects, expired credentials, an unknown `--model`, an
overloaded API), not a failed PRD. GitHub issue #11 (macOS, 2026-09-02) had 12 of 41 runs
in one project recorded as `failed` with `error: null` this way, each followed by an
investigation probe that died identically.

`src/main/lib/scheduler/launchFailure.cjs` classifies it (`classifyLaunchFailure`) and
`scheduler.cjs` routes it:

- The row returns to `pending` with the API's own message as `error`, a `launchFailure`
  record, `terminalReason: launch_failure:<kind>`, and a `heldReason`. No retry budget is
  consumed, no auto-fix investigation is spawned, and the row is never marked `failed`.
- The persona's breaker (`launchBlocks[<agentType>]` in the machine state file) opens with
  exponential backoff (kind-specific base, 1 h cap, exhausted after 8 attempts). Every
  pending row of that persona is held with the reason; other personas keep running.
- When the backoff elapses exactly ONE row is dispatched as the half-open probe. A real
  turn closes the breaker. A `claude --version` change (the actual fix: `claude update`)
  clears it immediately. Resume / Run now clears every breaker (the human is asserting the
  environment is fixed).
- `model_config_rejected` probes run with `MAX_THINKING_TOKENS=0`; if that gets through,
  the env is kept as `launchMitigations[<persona>]` (amber banner) until the CLI version
  changes, so the queue keeps moving in degraded mode instead of flapping.
- Every finalized run also writes `<slug>.outcome.json` (turns, tokens, verdict,
  `terminalReason`) next to its log, and every finalized row carries a closed-set
  `terminalReason`, so a non-start is distinguishable from an implementation failure
  without opening a transcript.
- Headless jobs launch with `SM_SCHEDULER_JOB_SLUG` set; `scheduler_create_prd` refuses
  calls from inside one unless `SM_SCHEDULER_JOB_MAY_QUEUE=1` (architect persona only).
  They also get `SM_SCHEDULER_JOB_DEADLINE_MS`: epoch ms when the wall-clock budget watchdog
  stops the job, absent for a `budgetExempt` job.

- A PRD persona's `tools:` list is enforced on its headless run via `--agents`/`--agent`
  (`lib/claude/personaToolScope.cjs`, wired in `buildClaudeSpawnArgs`'s `toolScope`). The headless
  floor (Agent, Skill, ToolSearch, TodoWrite) is always added so the finish protocol's reviews and
  MCP tool discovery keep working; a persona with no `tools:` line or `*` spawns unscoped.
  `--allowedTools` was not used: it is a no-op under `--dangerously-skip-permissions`.
  Scoping is focus, not containment. It decides what a job is offered. Every job runs as the
  owner's OS user with `--dangerously-skip-permissions`, so a job with Bash can read
  `admin-api.json` and call any admin route, start any MCP server, or run `claude` itself.
  A scoped job must never reach a tool its scope leaves out: no self-started
  `scheduler-mcp-server.cjs`, no direct admin API call, no hand-written tool output. A missing
  tool is a launch bug to report, not something to work around.
  Guardrail: the scheduler sets `SM_SCHEDULER_JOB_MCP_TOOLS` from the scope, and
  `scheduler-mcp-server.cjs` then lists and serves only those tools. That stops a good-faith
  workaround, but not a job that unsets the variable. Real containment would need an OS-level
  sandbox for jobs, which is not planned.
