# LLM call sites — every `claude` spawn and its RULE-17 standing

Portfolio RULE-17 (Self, 2026-12-05): plain code decides an automation's control flow; a model is called
only to **write or judge**, one turn, text in and JSON out, no tools, pinned `--model`, and counted in the
Tasks ledger. A call that needs tools or several turns must be on the named exception list below, with a reason.

Read from the code on 2026-12-05. Cite identifiers, never line numbers. A new `claude` spawn adds a row here.

## Automation calls (must be one turn, no tools, pinned, ledgered)

| Call site | What the model does | Model | Tools | Slot | In Tasks ledger |
| --- | --- | --- | --- | --- | --- |
| `lib/feedback-remote/ownerReview.cjs` → `runClaudeP` | judges a feedback proposal's owner project | `sonnet` | none | yes | yes (step `owner-review`) |
| `memoryAssist.cjs` → `runClaudeP` | writes an answer / one memory edit | `sonnet` | none | yes | yes (step `memory-assist:<kind>`) |
| `projectBrief.cjs` → `runClaudeP` | writes the Project Brief JSON | `sonnet` | none | yes | yes (step `project-brief`) |
| `memoryAggregate.cjs` → `runClaudeP` | writes memory clusters JSON | `sonnet` | none | yes | yes (step `memory-clusters`) |
| `docEdit.cjs` → `runClaudeP` | rewrites a doc the user asked to edit | caller-pinned (`sonnet`) | none | yes | yes (step `doc-edit`) |
| `lib/classifyPromptTicket.cjs` → `runClaudeP` | judges a queued ticket: `inline` / `develop` | `sonnet` | none; `env: 'clean'` (credential-free) | yes | yes (step `classify-ticket`) |
| `supervisor.cjs` `runProbe` | judges a stale job `ok` / `stuck` + action; code applies it behind a descendant-pid check | `claude-haiku-5-5` | none | yes | yes (step `supervisor-probe`) |
| `lib/ambient/intent.cjs` `judgeTurn` → `runClaudeP` | judges one Ambient Agent turn into a validated intent JSON; code validates and executes it | `claude-haiku-5-5` (caller may override) | none; `env: 'clean'` | yes | yes (step `ambient-intent`) |
| `lib/scheduler/missionJudge.cjs` → `runClaudeP` | judges one mission round into scores + fixes, or says which of two evidence folders is closer to the brief; runs in a neutral temp copy | the `judge` mission's model (sm's) | `Read,Grep,Glob`; `env: 'clean'` | no own slot (caller holds the job's) | yes (steps `mission-judge`, `mission-compare`) |

**Ownership (RULE-17): a call counts under the project whose code makes it.** Every internal row above
(`runClaudeP`'s `ledger` option and the supervisor probe) lands in Session Manager's OWN Tasks ledger, with
`caller.pipeline: 'session-manager'` and one step per call site (`owner-review`, `memory-assist`,
`memory-clusters`, `project-brief`, `doc-edit`, `classify-ticket`, `supervisor-probe`, `ambient-intent`). The served project's
root goes in `caller.runId` (`servedRunId`); a global-scope call records runId `'global'`. The ledger root is
`smOwnLedgerCwd()` (`lib/claude/smOwnLedger.cjs`): `SM_OWN_LEDGER_CWD` (absolute), then the app package root,
then the first known project cwd that is the session-manager repo with an ops dir. A row is skipped (warned
once) only when `smOwnLedgerCwd()` resolves null. A ledgered call runs `--output-format json`, so its cost and
usage are recorded on the row. The two Task automations (memory consolidation, mitigation review) also land
in Session Manager's own ledger: they start their Task via POST /admin/tasks with `ledger: 'session-manager'`,
runId = served root (consolidation cadence reads that, falling back to the served project's legacy rows).
`runClaudeP` defaults to no tools; the classifier keeps its clean env.

Control flow: in every row above, plain code picks what to process, when, caps, dedup and retries; the
model's JSON is validated and fails safe (`inline`, `send`, `ok`, refused write). None lets the model
choose the next step.

## Named exceptions (allowed tools or several turns)

| Call site | Reason |
| --- | --- |
| Scheduler jobs — `scheduler.cjs` `buildClaudeSpawnArgs` (PRD executors, validators, plan reviewers) | The agent-session surface: a PRD is multi-turn tool work by design. Pinned per persona; slot-gated; outcome recorded per run. |
| Epic chat — `chatRunner.cjs` | The interactive agent session a human drives; not an automation. |
| Failed-job investigation — `scheduler.cjs` `spawnInvestigation` (`opus`) | Recovery-ladder diagnosis must read the worktree and logs with tools across turns; slot-gated, deadman-killed, code restores job status. |
| Weekly memory consolidation — `lib/tasks/memoryConsolidation.cjs` (Task via `POST /admin/tasks`, persona `md-network-curator`, pinned) | The Task reads a week of sessions as shortened batch files (`weeklyTranscriptCondense.cjs`), plus Lessons and memory files — still more than fits one prompt — so it fans out one subagent per two batch files (tools `Read`, `Grep`, `Glob`, `Agent` only; no shell, no writes) and runs many turns (77–150 observed). Code decides cadence (weekly; daily while MEMORY.md is over budget), the window and the inputs; the model only writes the record and an edit list; code applies or holds each row ([Memory](managed-agents-alignment.md#memory)). A large week runs as several part Tasks, one after another, and one final Task that writes the record ([detail](../tasks/README.md#weekly-consolidation-task)). Slot-gated, 1 h timeout per Task. |
| Model-change mitigation review — `lib/tasks/mitigationReview.cjs` (Task via `POST /admin/tasks`, pinned persona) | Judging whether a registered workaround is still needed means reading the code each registry row cites, so it uses read tools (`Read`, `Grep`, `Glob`) across turns. Code triggers it only on a default-model change and posts the result as one Needs you item. |
| Tasks — `lib/tasks/taskRun.cjs` | The ledgered executor itself; the caller's flags decide tools/turns and the caller owns its exception. |
| `lib/claude/builtinTools.cjs` probe (`haiku`, `-p hi`) | CLI introspection, not writing or judging: reads the `system/init` event (tool + skill names) and kills the child before a reply. |
| `lib/claude/modelCatalog.cjs` probe (`haiku`, `/model`, `/effort`) | CLI introspection: slash commands answered by the CLI, parsed for model aliases and effort levels. Calls `runClaudeP` with `tools: null` (opts out of the no-tools default) and no ledger — unledgered by design. |
| `scripts/job-sandbox-probe.cjs` (`haiku`) | Manual developer diagnostic that proves the job sandbox blocks tools; needs tools by design, never run by the app. |

Not model calls (no `-p`): `claudeCliCaps.cjs` (`--help`), `claudeBin.cjs` and `credentials.cjs`
(`--version`), `mcpStatus.cjs` / `seedSchedulerMcp.cjs` (`mcp list|add|remove`), `pluginInstall.cjs`.
