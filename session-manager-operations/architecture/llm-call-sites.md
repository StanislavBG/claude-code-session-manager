# LLM call sites — every `claude` spawn and its RULE-17 standing

Portfolio RULE-17 (Self, 2026-12-05): plain code decides an automation's control flow; a model is called
only to **write or judge**, one turn, text in and JSON out, no tools, pinned `--model`, and counted in the
Tasks ledger. A call that needs tools or several turns must be on the named exception list below, with a reason.

Read from the code on 2026-12-05. Cite identifiers, never line numbers. A new `claude` spawn adds a row here.

## Automation calls (must be one turn, no tools, pinned, ledgered)

| Call site | What the model does | Model | Tools | Slot | In Tasks ledger |
| --- | --- | --- | --- | --- | --- |
| `lib/tasks/memoryConsolidation.cjs` (via `POST /admin/tasks`) | writes the weekly MD-network proposal | persona (pinned) | read-only persona | yes | **yes** |
| `lib/tasks/mitigationReview.cjs` (via `POST /admin/tasks`) | judges registered model mitigations | persona (pinned) | persona | yes | **yes** |
| `lib/feedback-remote/ownerReview.cjs` → `runClaudeP` | judges a feedback proposal's owner project | `sonnet` | none (`tools: ''`) | yes | no (gap) |
| `memoryAssist.cjs` → `runClaudeP` | writes an answer / one memory edit | `sonnet` | default set (gap) | yes | no (gap) |
| `projectBrief.cjs` → `runClaudeP` | writes the Project Brief JSON | `sonnet` | default set (gap) | yes | no (gap) |
| `memoryAggregate.cjs` → `runClaudeP` | writes memory clusters JSON | `sonnet` | default set (gap) | **no (gap)** | no (gap) |
| `docEdit.cjs` `runClaude` | rewrites a doc the user asked to edit | caller-pinned (`sonnet`) | default set (gap) | **no (gap)** | no (gap) |
| `lib/classifyPromptTicket.cjs` | judges a queued ticket: `inline` / `develop` | `sonnet` | default set (gap) | **no (gap)** | no (gap) |
| `supervisor.cjs` `runProbe` | judges a stale job `ok` / `stuck` + action; code applies it behind a descendant-pid check | `claude-haiku-5-5` | **`Bash`** (gap) | **no (gap)** | no (gap) |

Control flow: in every row above, plain code picks what to process, when, caps, dedup and retries; the
model's JSON is validated and fails safe (`inline`, `send`, `ok`, refused write). None lets the model
choose the next step. The gaps are tools, slots and the ledger, queued as PRDs in Epic
`check-your-claude-p-call-sites-against-portfolio-73a29863`.

## Named exceptions (allowed tools or several turns)

| Call site | Reason |
| --- | --- |
| Scheduler jobs — `scheduler.cjs` `buildClaudeSpawnArgs` (PRD executors, validators, plan reviewers) | The agent-session surface: a PRD is multi-turn tool work by design. Pinned per persona; slot-gated; outcome recorded per run. |
| Epic chat — `chatRunner.cjs` | The interactive agent session a human drives; not an automation. |
| Failed-job investigation — `scheduler.cjs` `spawnInvestigation` (`opus`) | Recovery-ladder diagnosis must read the worktree and logs with tools across turns; slot-gated, deadman-killed, code restores job status. |
| Tasks — `lib/tasks/taskRun.cjs` | The ledgered executor itself; the caller's flags decide tools/turns and the caller owns its exception. |
| `lib/claude/builtinTools.cjs` probe (`haiku`, `-p hi`) | CLI introspection, not writing or judging: reads the `system/init` event (tool + skill names) and kills the child before a reply. |
| `lib/claude/modelCatalog.cjs` probe (`haiku`, `/model`, `/effort`) | CLI introspection: slash commands answered by the CLI, parsed for model aliases and effort levels. |
| `scripts/job-sandbox-probe.cjs` (`haiku`) | Manual developer diagnostic that proves the job sandbox blocks tools; needs tools by design, never run by the app. |

Not model calls (no `-p`): `claudeCliCaps.cjs` (`--help`), `claudeBin.cjs` and `credentials.cjs`
(`--version`), `mcpStatus.cjs` / `seedSchedulerMcp.cjs` (`mcp list|add|remove`), `pluginInstall.cjs`.
