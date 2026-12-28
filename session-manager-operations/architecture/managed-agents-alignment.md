# Managed Agents alignment — the structural laws and why

Topic doc (LAW-RATIONALE) for the one-line laws in the root [AGENTS.md](../../AGENTS.md) that adopt
Anthropic's Managed Agents patterns (versioned agents, environments, vaults, session event streams,
outcomes) as code-enforced structure, owner-approved as plan items C1–C13.

**Local-only constraint (stated once, applies to every section):** each pattern is adopted *locally*.
Nothing here calls a hosted agent service, a network vault, or a remote store. State lives on this machine
(operations root, `~/.claude/`, the OS keyring); outside integrations reach it only over loopback. A change
that needs a network dependency to satisfy one of these laws is a domain-model change, not an extension.

## Personas

**One agent, many missions.** `sm` is the one shipped agent (`src/seed/agents/sm.md`). A mission is a markdown
file holding instructions, tools, servers, packs and environment, and never a model or an effort. The lookup
order is: shipped mission (`src/seed/missions/<id>.md`), installed agent (`~/.claude/agents`), project mission
(`<project>/.claude/missions/<id>.md`), project agent. Model and effort come from `sm.md` (the installed copy
when it sets a real value, else the bundled one), so one edit there changes every mission. The one exception: a
plan-review job runs on a model that differs from the planning session's (`reviewerModelFor` in
`src/main/scheduler/planReviewHold.cjs`). Code: `src/main/lib/persona-macro/missionLibrary.cjs`.

A project adds a mission by writing `<project>/.claude/missions/<id>.md`. It is named by a PRD's `agentType`, a
Task's agentType or a project video tool's `mission`. The ids `sm` and `claude` are reserved.

**Law:** a persona's frontmatter must pass the strict schema (a concrete `model`, no silent fallback), and
every run pins the exact agent definition it used as an immutable AgentSnapshot.

- Schema: `src/main/lib/persona-macro/personaFrontmatterSchema.cjs` (`validatePersonaFrontmatter`).
  `agentLibrary.cjs`'s `savePersona` refuses a failing file; dispatch refuses an unresolvable or invalid
  persona (`agentModelResolve.cjs`) instead of running "no persona + default model".
- Snapshot: `src/main/lib/claude/agentSnapshot.cjs` — content-addressed (sha256 of canonical JSON), written
  once under `agents/snapshots/` (writer `agents`). Pinned at Epic mint (`epicMint.cjs`) and per job dispatch;
  a resume re-runs the pinned snapshot. Re-pinning is the audited "Update agent" action, plus two cases. Changing
  a PRD's `agentType` re-pins its snapshot to the new persona, recorded as `agentSnapshotRepinned`
  (`{from, to, reason: 'agentType_changed'}`) in the run meta. A session still waiting for approval that names the
  retired `architect` is also re-pinned, to `sm`, when its project's session list loads (`renameRetiredAgents`).
- Why: a persona edit mid-plan silently changed what a resumed or retried run was — the run's identity must be
  the definition it started with, not whatever the file says now.

## Capabilities

**Law:** a persona declares its `mcpServers` and `packs`; jobs, Tasks and chat run strict MCP with those plus the
project's approved pool, and only an unknown persona declaration parks the job (`capability_unknown`).

- Code: `agentLibrary.cjs` (declaration), `src/main/lib/claude/personaToolScope.cjs` (enforced args), the
  scheduler's dispatch check, `src/main/lib/tasks/` Task spawn.
- MCP resolution: `src/main/lib/claude/headlessMcpServers.cjs` resolves each declared server from the same
  Claude config scopes the CLI reads, user (`~/.claude.json` `mcpServers`) < project (`<cwd>/.mcp.json`) < local
  (`~/.claude.json` `projects[<cwd>].mcpServers`); the later scope wins by name. A server whose `env` or
  `headers` carry a credential key is refused: the job parks `capability_credentialed`, an undefined one parks
  `capability_unknown`. At queue time `src/main/lib/prd/prdMcpReachWarnings.cjs` adds an advisory authoring
  warning (never blocks the write) for a PRD whose persona names a server the job could not load.
- Project pool: `resolveProjectMcpPool` (same file) adds the project's `.mcp.json` servers the human approved
  (`enabledMcpjsonServers` or `enableAllProjectMcpServers`, not in `disabledMcpjsonServers`) plus local-scope
  servers, never user-scope; a skipped or credentialed pool server is dropped, never parks a job.
- Why: inherited user-scope MCP servers made every job's tool surface (and memory cost) depend on the
  machine, not on the persona. Declared = reviewable; undeclared = absent.
- Scope (decided 2026-11-26, reversing 2026-11-23): gear binds Epic chat turns too, for Epics minted after the
  release (their pinned snapshot is stamped `gearBindsChat: true`; older snapshots keep the user's own MCP
  config). Why: the owner wants Q&A and troubleshooting with the same character the Epic's jobs run as, not a
  different, ungeared one. What chat gets, precisely: the persona's `tools:`, MCP servers (declared
  `mcpServers:` plus those derived from `mcp__<server>__<tool>` tool entries), packs (declared `packs:` plus the
  Epic's own `PromptSession.packs`), and the skill deny-list below. These merge in `buildAgentSnapshot`
  (`src/main/lib/claude/agentSnapshot.cjs`); chat reads the snapshot, so it matches a job only because the
  snapshot already holds the declared servers/packs. Code: `gearChatArgs` in `src/main/chatRunner.cjs` (tools, strict MCP, packs; an
  unknown server/pack is dropped with a `capability_unknown` warning, never a failed turn;
  `HEADLESS_DISALLOWED_TOOLS` is not applied to chat); stamp in `src/main/lib/claude/agentSnapshot.cjs`.
  Chat harness: every scoped chat also gets `CHAT_HARNESS_MCP_SERVERS` (`personaToolScope.cjs`:
  `session-manager-scheduler`, plus `bilko-host` when registered) with no persona `mcpServers:` entry. A declared
  server is granted whole (`mcp__<server>`). A server loaded but not granted (`ungrantedMcpServers`), or unavailable,
  surfaces as a `Gear:` notice in the chat, never a silently missing tool.
  Typed chats on a mission: once a person has typed in the chat, its turns get the mission's gear plus the
  operator's (`sm`) tools, MCP servers and packs; scheduled jobs and chats no person has typed in keep the
  mission's own list. Why: a mission's list fits one build, but the owner also asks that chat to approve, close,
  delete or report, and it must be able to act. Later turns stay wide whoever sends them (scheduler, admin API),
  because the result of typed work often comes back as a message. The paired phone counts as typing; a session a
  person starts by pressing a button counts as typed from its first turn; one a script starts does not until a
  person types. Non-mission agents are unchanged. Code: `src/main/lib/claude/typedTurnGear.cjs`, called by
  `executeRun` in `src/main/chatRunner.cjs`.
- Skills: carried inside packs, plus the project's own. `skillDenyArgs` / `resolveSkillDeny` in `personaToolScope.cjs` add
  `--disallowedTools=Skill(<name>)` for every installed skill not in an equipped pack, at job, Task and chat
  spawns. CLI-bundled skills, `code-review` / `security-review` and project skills (`<cwd>/.claude/skills/*`,
  even when a user or pack skill shares the name) are never denied.
- Loadout states (`src/main/lib/persona-macro/personaLoadout.cjs`, from the `tools:` key): `undecided` (key
  absent: runs unscoped, reported Undecided), `bare` (`tools: []`: floor only, no pack skills), `equipped`
  (`tools: A, B`: exactly those), `unbound` (`tools: *`: everything, an explicit decision). Unbound and
  undecided deny no skills. Every persona has one; `npm run report:loadouts` lists them.

## Environments

**Law:** every headless run executes under a declared environment profile (sandbox requirement, permission
mode, write roots, network mode, secret deny paths, web tools), enforced by default.

- Code: `src/main/lib/claude/environmentProfiles.cjs` — resolution `<project>/.claude/environments/<name>.json`
  then `~/.claude/session-manager/environments/<name>.json` (first hit wins, whole-file). The job sandbox is
  derived from the profile in `jobSandboxPolicy.cjs`; detail in
  [scheduler-operations.md](scheduler-operations.md#11-job-sandbox).
- Why: sandbox policy hard-coded per persona could not be audited or varied per project; a named profile is
  one file a human can read and diff, and the snapshot records which one a run used.
- Loopback (decided 2026-11-24): a sandboxed job's Bash cannot reach host loopback at any profile, so a live
  check is an http criterion the scheduler runs outside the sandbox just before the validator starts; the validator
  judges the stored result. Allow-listing localhost was rejected: it works only when a client is forced through the
  proxy against NO_PROXY, and it would open every local service to the job. Evidence:
  [scheduler-operations.md](scheduler-operations.md#loopback-reach).
- Remote reach (decided 2026-12-10): per-PRD host grants and in-job gh auth were rejected — a PRD is
  agent-authored, so a PRD grant is self-widening, and the Credentials law forbids a token in the job. Judge
  remote state with scheduler-run http (public https) or gh criteria; a project that needs a host in its job
  sandbox adds it to a human-owned `.claude/environments/<name>.json`. Detail:
  [scheduler-operations.md](scheduler-operations.md#remote-reach).

## Credentials

**Law:** no credential ever enters a job's environment. Spawn sites call `assertNoCredentials`; the only
exceptions are named in `CREDENTIAL_EXCEPTIONS`.

- Code: `src/main/lib/process/cleanEnv.cjs` (`assertNoCredentials`, `CREDENTIAL_EXCEPTIONS`,
  `CREDENTIAL_CHECKED_SITES`; an unknown site is refused). Secrets an MCP server needs come from local vault
  refs (`src/main/lib/claude/vaultRefs.cjs`: `keyring:` / `file:` only, any network scheme refused) resolved
  only into the spawn env of a server running *outside* the job.
- Why: a job with Bash can read its own env; the only safe credential is one the job never had.

## Event log

**Law:** each Epic has one durable, append-only event log, and `epicEventLog.cjs` is its only writer.

- Code: `src/main/lib/epic/epicEventLog.cjs` — `events/<epicId>/events.jsonl`, per-Epic monotonic `seq`,
  closed `{domain}.{action}` kind set, summaries only (string fields capped). Writer `event-log` in
  `opsOwnership.cjs`; `npm run lint:event-log` fails any other writer. Outside readers replay via
  `GET /admin/events?epicId=` ([external-contract.md](external-contract.md)).
- Message kinds: `human.message` (`via: 'desktop'` composer, `via: 'web-remote'` phone) and
  `external.message` (`via: 'admin-api'`, `POST /admin/chat/send-prompt`, which agents also call). The
  relay is noted at the source and consumed once by `chatRunner.run()`; untagged external, scheduler,
  inbound-proposal and boot-recovery prompts log nothing. Auto-approval's human-prompt ledger is separate.
- Folder names: the folders `events/` and `artifacts/` keep for a session carry the session's own id, never
  its chat id (`claudeSessionId`); `epicIdForChat` in `chatRunner.cjs` maps one to the other. A folder named
  after a chat id holds data from before this change (2026-12-26).
- Why: state-snapshot watchers raced and lost transitions; an ordered log with a replay cursor cannot.

## Legality

**Law:** every status change goes through its domain's legality table; an illegal edge is refused and
audited, and outside readers see one `phase` projection.

- Tables: `src/main/lib/epic/epicTransitions.cjs` (Epic, post-mint), `lib/scheduler/scheduleJobTransitions.cjs`
  (jobs), `lib/tasks/taskLedger.cjs` (Tasks). `npm run lint:status-writes` fails a direct `.status` write
  outside them. The Epic status law itself stays in
  [prompt-sessions/README.md](../prompt-sessions/README.md#lifecycle).
- Phase: `src/main/lib/phaseProjection.cjs` — `idle` / `running` / `rescheduling` / `waiting_on_human` /
  `terminated`, matching `src/renderer/lib/needsHuman.ts`.
- Why: scattered status writes produced states no table allowed; three vocabularies forced every outside
  reader to re-derive "is this mine to act on?".

## Confirm

**Law:** a human decision pauses a run without killing it — a tool-risk `confirm` call, an interrupt, or a
question resumes the *same* session once the human answers.

- Code: `src/main/lib/scheduler/toolClearance.cjs` (pending confirmation → Needs you → approve grants one
  single-use clearance bound to job + tool + args digest and resumes the session; deny parks
  `confirmation_denied`); typed `human.interrupt`, `job.needs_input` / `human.answer` events. Marks:
  [tool-risk.md](tool-risk.md).
- Why: deny-and-fail threw away the run's context and made the human re-queue work by hand.

## Webhooks

**Law:** webhook subscribers are loopback-only, and delivery is HMAC-signed and at-least-once.

- Code: `src/main/lib/telemetry/webhookRegistry.cjs` (plain http to `127.0.0.1` / `[::1]` / `localhost`
  only, checked on the literal text and the parsed host; store `webhooks/` mode 0600, never committed) and
  `webhookDelivery.cjs` (per-subscriber cursor moves only on 2xx; receivers dedupe on `(epicId, seq)`).
- Why: the event log carries project data; a non-loopback URL would be an exfiltration channel.

## Outcomes

**Law:** acceptance criteria can carry mechanical checks, and every finished PRD run writes one structured
outcome record the validator is cross-checked against.

- Code: `src/main/lib/prd/prdCriteria.cjs` (`command` / `file` / `http` (loopback) / `manual`),
  `lib/scheduler/criteriaChecks.cjs` (runs them, never throws), `lib/scheduler/prdOutcomeRecord.cjs`
  (`scheduler/epics/<epicId>/outcomes/<slug>.json` + `outcome.recorded` event),
  `lib/scheduler/validatorVerdictSchema.cjs` (per-criterion verdicts vs stored check results).
- Why: a job's own prose was the only evidence of "done"; observed results can't be talked around.

## Memory

**Law:** the weekly review's Task is read-only. After it, code applies the corrections, merges and housekeeping as
one commit plus a memory backup, and undoes them all if a doc check fails. New lessons, new skills and permission
changes wait for the owner.

- Code: `src/main/lib/tasks/memoryConsolidation.cjs` — a weekly Task (behind the 'Scripts may run Tasks' switch) runs
  the maintaining-md-network Weekly consolidation pass as the `md-network-curator` mission (model and effort from
  `sm.md`) and returns one record plus an edit list ([detail](../tasks/README.md#weekly-consolidation-task)).
- `lib/tasks/weeklyConsolidationApply.cjs` decides what may be written: only `.md` files of the project and its memory
  folder. The model read untrusted transcripts, so it gets no write tool. Memory is not in git, so the backup is its
  way back; repo docs go in the one commit.
- What waits is one Needs you item; the owner decides each row in Review MD network, Mode 'Weekly consolidation'.
- Why: this law once said "only proposes, never deletes", because automated pruning dropped live memories and a wrong
  delete was lost. The backup is the answer to that: a wrong change can be restored.

## Mitigations

**Law:** every rule that exists only to work around a model's behavior is a row in
[model-mitigations.md](model-mitigations.md), and a default-model change triggers a review of the rows.

- Code: `npm run lint:docs` checks each row's location still holds its needle;
  `src/main/lib/tasks/mitigationReview.cjs` starts one review Task when the default executor model changes.
- Why: workarounds outlive the behavior they patched and bloat every prompt unless something re-tests them.

## Purge

**Law:** keep-forever is the default retention; the only way an Epic's data leaves the machine is a
human-only Purge of a completed Epic.

- Code: `src/main/lib/epic/epicPurge.cjs` (`purgeEpic` accepts only `PURGE_AUTHORITY_IPC`, the `epic:purge` IPC
  handler). Its header is the full list, with the order and the paths. Retention:
  [session-manager-operations/AGENTS.md](../AGENTS.md).
- The Purge button shows only on a completed session. `purgeEpic` itself refuses while a job of the session runs.
- From the chat it removes: transcripts and folders, the chat's rows in `exchanges.jsonl`, prompts typed in the
  Terminal view with the pasted texts only they name, pasted images no other session names, the conversation, the
  archived transcript and the Epic records.
- From its jobs it removes: transcripts, all run files (logs, records, patches, investigation files and mission
  round files), the folders and staging folders the jobs left, and history rows. A run whose records name another
  project keeps its files.
- It also removes: PRDs, outcomes, plan records, mission records, published files, the event log, an unreferenced
  agent snapshot, the session's notes on Home, its automatic reports and waiting messages, and the replies to other
  projects held for it or by it. A held reply not sent yet is removed too, so it is never sent.
- It leaves a content-free tombstone and writes a content-free `epic_purged` audit record.
- Older sessions stored events and published files under their chat's id, so a purge also removes
  `events/<chat id>/` and `artifacts/<chat id>/`.
- It keeps on purpose: `queue.json` rows (the live scheduler owns that file), git data, definition-of-done reports
  (they are per batch, not per session), usage totals in `history-rollup.jsonl`, the audit log, Tasks, notes and
  other sessions that mention the session, and transcripts of earlier job attempts whose run record is already gone.
- It also keeps the Ambient log (`ambient-audit.jsonl` and its rolled copy `ambient-audit.1.jsonl`), because its
  rows carry no session id, and files with ids or consent records only.
- Why: an agent-reachable delete is irreversible data loss; deletion stays a human act.
