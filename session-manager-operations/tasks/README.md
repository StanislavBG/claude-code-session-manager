# Tasks — session-manager

Per-project ledger of **Tasks**. A Task is one headless `claude -p` run made for this project
(by Session Manager under the slot cap, or imported from a direct run). Machine-local runtime
state: git-ignored except this README. Request body (`agent`, or `model` + `effort`): [architecture/tasks.md](../architecture/tasks.md).

Session Manager's own internal model calls (`caller.pipeline: 'session-manager'`) are recorded in
Session Manager's OWN ledger, with the served project's root in `caller.runId` — never in the ledger of
the project it serves. Sites: [llm-call-sites.md](../architecture/llm-call-sites.md).

**Single writer:** `src/main/lib/tasks/taskLedger.cjs` (writer id `tasks` in
`src/main/lib/opsOwnership.cjs`). Routes, IPC and history read through its `listTasks`,
`getTask` and `readTaskUsageDays`; nothing else writes here.

## Layout

```
session-manager-operations/tasks/
  <YYYY-MM-DD>.jsonl        — summary lines, one file per local date of the Task's startedAt.
                              Event-log kinds 'task.started' | 'task.status_changed', each with
                              from/to; carries promptSha256/promptBytes and
                              outputSha256/outputBytes, NEVER the prompt or output text.
  bodies/<taskId>.json      — prompt + output text (each capped at 1 MiB, with
                              promptTruncated/outputTruncated flags), stderr tail, envelope.
                              Written atomically (util/atomicFs.cjs).
  .gitignore                — `*`, written by ensureRuntimeIgnores.
```

## Status lines and legality

- `task.started` — `from: null`, `to: 'running'`, written before the claude process spawns.
- `task.status_changed` — an end (`from: 'running'`, `to`/`status` = the outcome), or a whole
  imported Task (`from: null`, carries `importId`, `source: 'direct'`).
- Legacy `start` / `end` / `imported` lines still within retention are read as those kinds.

Every edge goes through `transitionTask(from, to)` against `TASK_LEGAL_TRANSITIONS`
(`taskLedger.cjs`): `null → running | terminal`, `running → terminal`, terminal → nothing
(terminal = `ok`, `error`, `rate_limited`, `timeout`, `spawn_failed`, `caller_gone`,
`slot_timeout`, `too_many_waiting`, `interrupted`). The end's `from` is the body's `status`.
An illegal edge (e.g. a second end) throws under vitest; in prod it is refused — no line is
written, the append resolves `null` — and a `task_transition_refused` record goes to
`~/.claude/session-manager/audit-log.jsonl`.

A `task.started` with no end reads as `running` until `startedAt + timeoutSec + 120 s` passes, then
`interrupted` — a read-side `running → interrupted` edge that also goes through the table. Malformed lines are skipped and counted (`skippedLines`), never thrown.

## Weekly consolidation Task

`pipeline: memory-consolidation` (`memoryConsolidation.cjs`) runs the maintaining-md-network Weekly consolidation
pass as the `md-network-curator` mission (model and effort from `sm.md`), read-only, for each project whose
'Scripts may run Tasks' switch is on. An hourly check decides from the ledger rows alone. The agent op
`memory.weekly_review_run` (needs the human's quote) starts one now.

- **Batch files** (`weeklyTranscriptCondense.cjs`): the week's sessions, shortened, under
  `~/.claude/session-manager/weekly-review/` (`runs/`, removed after each run). Its `results/` folder keeps each
  run's apply outcome for 90 days.
- **Parts** (`weeklyParts.cjs`): one Task may take up to 40 batch files and 40 MB. A larger week is split into 2 to 6
  part Tasks, run one after another, so a review never holds more than one job slot. Each returns findings; a final
  Task then writes the record from them. Each Task has its own 60-minute limit. If some parts fail, the final Task
  still runs and is told to name what was not read; if all fail, the attempt fails. A later attempt reads every part again.
- **Step** (`caller.step`, `weeklyCadence.cjs`): `<reason>@<attempt ms>` for the Task that writes the record,
  `<reason>@<attempt ms>:part-<n>-of-<m>` for a part. `<reason>` is `weekly` or `over_budget`. Rows with the same
  attempt time are one attempt. Older rows carry only the reason; each is its own attempt.
- **Window:** from the attempt time of the last `ok` run to the start of this one, so a failed week is read again.
  With no `ok` run in the ledger it starts 7 days before the oldest attempt there, or 7 days back when there is none.
- **Cadence:** weekly after an `ok` run, or daily while MEMORY.md is over its budget. A failed attempt is tried again
  24 hours after it started. From the third failure since the last `ok` run, the gap is 7 days. An attempt that stopped
  between parts (`incomplete`) keeps the 24-hour gap and is not counted. A Task that never ran (`NOT_RUN_STATUSES`) is
  no attempt.
- **Carried rows** (`weeklyPriorRecords.cjs`): the prompt includes up to 6 earlier records (60,000 characters in
  total), and the new record carries their rows that are still valid and not yet applied.
- **Apply** (`weeklyConsolidationApply.cjs`): what is applied and what waits for the owner is in
  [Memory](../architecture/managed-agents-alignment.md#memory). Memory is copied first to
  `~/.claude/session-manager/memory-backups/` (newest 8 per project).
- **Needs you** (`weeklyReviewNotice.cjs`): at most one open review item and one open failure note per project; a review
  whose fixes were all applied leaves no item. A new
  one replaces the older one of its kind, and a later `ok` run withdraws the failure note. The failure note gives the
  time of the next try; for a Task the route refused before it got a ledger row, it says "every hour". A notice that could not be posted is tried again by the hourly check for 13 days, and a toast
  tells the owner, at most once a day per project.
- **Limit:** the ledger keeps 30 days by default ([Retention](#retention)). After a month without an `ok` run, older
  weeks are no longer read and older records are no longer carried.

The body of the Task that wrote the record holds it in full.

## Session Manager rows

`caller.pipeline: 'session-manager'` rows are the app's own one-turn model calls (`runClaudeP`), not
Task-route runs, so the 'Scripts may run Tasks' switch does not apply. `caller.step` names the site:
`memory-clusters`, `project-brief`, `memory-assist` (as `memory-assist:<kind>`), `owner-review`, `doc-edit`,
`classify-ticket`, `supervisor-probe`. Inventory: [llm-call-sites.md](../architecture/llm-call-sites.md).

Who may turn on 'Scripts may run Tasks', and on what evidence: [The human switch](../architecture/tasks.md#the-human-switch).

## Retention

`tasksDays` in `~/.claude/session-manager/ops-retention.json` (`opsRetentionSettings.cjs`,
default 30). `pruneOld` deletes older day files and bodies, once per local day on the first
append.
