# Domain model (TAB / EPIC) — full reference

Root `CLAUDE.md` holds the one-line laws; this file holds the rationale behind each. **Read this before
changing anything in the TAB → EPIC → PRD chain.** The law (root CLAUDE.md, Domain model): whatever new
work deals with sessions, navigation or a project's own state fits the four-level chain of TAB, ops root,
Epic and session — never a parallel scoping scheme. Only the [Task](#tasks) sits outside an Epic; it lives
under the ops root's `tasks/` folder (the owner signed off on 2026-11-22).

## Hierarchy

- **TAB = cwd = Main Project.** A Terminal tab is anchored to one cwd; that cwd is the project identity and
  everything the app manages for a project keys off it. One TAB per project: the sidebar's "Open / Start
  Project" activates an already-open project's tab rather than adding one, because extra sessions within a
  project are Epics.
- **`<TAB cwd>/session-manager-operations/`** is the per-project operations root, created when a tab first
  opens on that cwd. The app owns its contents; the namespace enumeration is in
  [`../AGENTS.md`](../AGENTS.md).
- **EPIC = one small unit of work within the Main Project**, implemented as `PromptSession`
  (`state/promptSessions.ts`). It carries an optional `agentType`, an optional `tag` and its `goalText`. The tag also sets how
  eagerly `/develop` fires inside the Epic's session (the `session-manager-dev:develop` skill's "Tag-aware
  default"): `feature`/`bug` treat PRD decomposition as the expected next step, `discussion` keeps it
  available but never assumed.
- **The UI says "Sessions"; the code says `Epic`/`PromptSession`.** Every UI surface says
  *session* because that is what an Epic is: a tagged claude session opened through AIM. `PromptSession`,
  `EpicTag`, `epicId`, every `epic-*` testid and every on-disk path (`scheduler/epics/<epic-id>/`) keep the
  code name — don't carry the label change into identifiers.
- **EPIC : claude-session = 1:1.** The 1:1 is with the Epic's agent-CLI session — Claude Code by default, or
  another CLI ([Agent CLI](#agent-cli)). `claudeSessionId` stays the app-level id either way. Each Epic mints its
  own `claudeSessionId`, never shared with or derived from a SessionTab's. **Chat and Terminal are two views over that one session**: Chat is headless
  `claude -p --resume <id>` via chatRunner, Terminal is interactive PTY `claude --resume <id>` in the Epic's
  cwd. Switching views hands the session off (mutually exclusive attachment) instead of minting a new
  sessionId, because context continuity across the switch is the invariant. The event chain
  (`prompt → prd_created → response → closed`, linked by `causedByEventId`) is the auditable trace of
  everything the Epic spawned. The one exception to minting is a **restored Epic** (`restoredSession: true`):
  it adopts an existing CLI session of the same project that no Epic or SessionTab owns instead of minting one,
  so a conversation begun in the plain CLI carries on as an Epic. It is still minted only by a human's New
  Session press and is still 1:1 (`epicMint.cjs`'s restore gate; candidates from `restorableSessions.cjs`).
- **Each active Epic gets a private `git worktree`** (branch `sm-epic/<id>`, `gitWorktree.cjs`'s
  `createEpicWorktree`, created at `proposed → active`) so concurrent Epics on one project don't clobber each
  other's uncommitted edits; Terminal PTY and headless Chat both resolve their spawn cwd to it, or to the
  project's own subfolder inside it when the project is a subfolder of its repo (`epicSpawnCwd.cjs`). A project
  folder with nothing committed gets no worktree: its sessions work in the folder itself. Isolation folds back through one function with two callers: `markCompleted`'s
  merge-before-archive step, which then removes the checkout and branch, and the `epic.merge` agent op, which keeps both
  while the Epic is live so its chat can resume (`epicWorktreeMerge.cjs`'s `integrateEpicBranch`: ff-only → linear replay → merge-commit fallback → abort-and-flag;
  [when a merge commit still lands](scheduler-operations.md#5a-landing--linear-by-default-and-every-case-that-can-still-write-a-merge-commit)). A real
  conflict sets `worktree.status` to `needs_merge_resolution` (EpicDetail's banner, "Resolve in Terminal")
  rather than blocking anything. Settings' project scope holds the per-project opt-out. A restored Epic stays
  in the project checkout: `epicWorktreeMint.cjs` refuses `restoredSession` Epics at approve and reopen,
  because the adopted transcript is filed under the checkout's `~/.claude/projects` encoding and its history
  (and any uncommitted work) refers to that checkout — `planEpicSpawn` resumes it from the project cwd, so a
  worktree would sit unused while its queue row falsely showed isolation.
- **Persistence:** active Epics in `session-manager-operations/prompt-sessions/active-index.json`; completed ones archived one JSON per
  Epic in the same folder. Resume reopens the same Epic in place (same id and
  claudeSessionId, full history) — see [lifecycle](../prompt-sessions/README.md#lifecycle).
- **The Changes tab is a VIEW of an Epic inside `EpicDetail`** (no LeftNav entry; one read API, `epicChanges:get`).
  Its line comments go back to the Epic's own session as ONE follow-up chat message — never a new Epic or PRD,
  because review is iteration within the Epic (single-creator law).

## Agent + Tag, and the AIM prompt

- **Three separate choices make an Epic.** `agentType` (Actor — a persona from the Agents page,
  `~/.claude/agents/*.md`), `tag` (Mission — what the Epic is for) and `agentCli` (which CLI runs it; absent =
  Claude Code, see [Agent CLI](#agent-cli)) are separate axes on `PromptSession`. Actor and Mission may each be
  None (see [Plain sessions](#plain-sessions)). The `tag` taxonomy is a closed union.
- **An agent is what a run can reach; a mission is the job.** Add an agent only when its access differs.
  `claude` is built in and allowed everything. `bilko-outreach` and `bilko-host-publisher` stay agents for that reason.
- **Words:** text that people or calling agents read says agent or mission; persona is the internal name for either
  file and stays in code names, refusal codes, op names, log lines and these docs, and for a project's saved video character.
- **The Agents page (`AgentLibrary.tsx`, NavKey `agent-library`) has three views: Agents, Missions, Tools.**
  Missions are listed read-only in the Missions view (the closed taxonomy and each tag's opening framing).
  A mission is set per agent on the agent's sheet. Views: [page-claude-config.md](page-stewards/page-claude-config.md#agents-page).
- **Tags are edited only on the persona.** Persona↔tag membership is many-to-many with one source of truth: each
  persona's `tags:` frontmatter (`AgentPersona.tags`), written through `savePersona`. The Missions view only reads
  it back, so no second editor can drift from the first.
- **Field names reuse existing vocabulary.** `tag` is the field `lib/tagLibrary.ts`'s `TAG_LIBRARY` and
  `lib/agentTagDefs.ts` already describe — every "what does this tag mean" string reads through
  `agentTagDef(tag).description`, never a second copy. `agentType` matches Claude Code's own `agent_type` hook
  payload, the Task tool's `subagent_type`, and `teams.cjs`'s member field, so it isn't a fourth name for the
  same concept.
- **Epic tag and PRD tag share ONE `WorkType` enum (`lib/prd/workTypeLibrary.cjs`) but are independent values** —
  never derived, defaulted, or validated against each other. An Epic is the plan; a PRD is one unit inside it,
  so a `feature` Epic can legitimately hold a `bug` PRD. The only asymmetry: an Epic's tag may be `discussion`
  (whether-to-build is unsettled), a PRD's never is (`PRD_WORK_TYPES` = `WORK_TYPES` minus `discussion`).
  `prdCreate.cjs` passes `tag` straight to frontmatter with no lookup against the parent Epic.
- **The first prompt follows AIM (Actor, then Input, then Mission)**, and only `composeEpicIntake` in
  `lib/epicIntake.ts` builds it, writing to `openingPrompt` (never `goalText`). Three slots, parts in
  emission order: **Actor** = persona (identity line + body; the frontmatter description only when there is no
  body); **Input** = grounding line (`lib/groundingBoard.ts`'s `summarizeGroundingBoard` over the real
  System/Project/Local inventory, computed fresh by `computeGroundingBoard` at submit if the board wasn't
  opened), Context Injections, attached references; **Mission** = the tag's job-type framing
  (`initialPromptTemplate`), then the human's goal (one slot, not separate blocks). Every part is independently
  optional and omitted when absent; an Epic with neither an Actor nor a Mission gets no grounding line.
  Framing only: Input stays real-data-derived and never becomes another authority on what the `claude`
  CLI loads.
  - **Persistence:** sections store as `kind` = slot plus part (`EpicIntakeSection` in
    `src/renderer/lib/epicIntake.ts`). Epics stored with the 7 pre-AIM kinds stay valid and render through
    `toAimSections`. **Never narrow the stored kind enum** — `dropInvalidSessions` drops a whole Epic that fails
    the schema.
  - **Where the Actor comes from:** `~/.claude/agents/<name>.md` as resolved by `personaResolve.cjs`'s
    `resolvePersona` — the frontmatter description and the markdown body. The body is
    pasted into the opening prompt because Claude Code loads an agent file's body only when it runs as a
    subagent.
- **The grounding board is an inspector, not a control.** `NewEpicCard.tsx`'s "advanced" flip shows what the
  session will load; it has no toggle-what-loads controls because session-manager cannot tell the CLI to skip a
  file it would otherwise discover.
- **`agentType` beyond the prompt** only sets the launched `--model`/effort defaults: the persona's own
  `model`/`effort` frontmatter wins when set and isn't `inherit`, else the Settings default applies
  (`agentModelResolve.cjs`'s `resolveEpicModel` for Chat; `EpicTerminalPane.tsx` mirrors it renderer-side
  because it can't import a `.cjs` module). Otherwise it never changes which CLI process spawns.
- **Agent ∪ Project: a project never changes an agent.** Session Manager resolves an agent from its global
  file `~/.claude/agents/<name>.md` in one place, `personaResolve.cjs`'s `resolvePersona` (a project-only agent
  falls back to `<cwd>/.claude/agents/<name>.md`). A same-name project file is ignored and flagged on the agent
  sheet (`shadowedProjectPath`). The project adds its own MCP pool and skills to a session, never edits the
  agent. Caveat: the Claude Code CLI's own in-session subagent delegation may still read that project file.
  A mission holds a job's instructions and tools: shipped ones are in `src/seed/missions/`, a project's own in
  `<cwd>/.claude/missions/` ([lookup order](managed-agents-alignment.md#personas)).
- **A MACRO is a stored hot key: `sm` plus a prompt plus an optional mission, with a tag — not a fourth concept.** The run that checks work is never the run that did it (a validator or plan-review mission, never the executor's). Stored machine-locally by
  `macroLibrary.cjs` (`~/.claude/session-manager/macros.json`; `Macro.projects` = absolute cwds or `'*'`) and
  rendered by `SessionActionsBar.tsx`. Pressing one is the same act as New Session — the one IPC handler
  holding `MINT_AUTHORITY_NEW_EPIC_UI`, `composeEpicIntake`, approve out of `proposed`, send — so the
  single-creator law is untouched: a human still presses the button. Agents reach the same library through
  macro_list, macro_save and macro_delete. macro_delete acts only for the calling session's own project and only
  in a session a human is attached to: a macro's last project deletes it, and any other project only drops itself,
  so one project never takes a button from another. A macro shown in every project, which includes every Project
  Home tool, is never removed by an agent's macro_delete; the human deletes it everywhere from the HOT KEYS manage
  panel ('Delete from every project?') or the macro editor's Delete everywhere.
  An xhigh/max persona makes every press open MacroCostDialog (useMacroCostPrompt, mounted once in App.tsx);
  'Run at <lower>' (default medium) is per launch: chat Epic `effort` override or build PRD `effort`
  frontmatter (in-process only; resolveEpicEffort's 'prd' rung outranks the persona); no macro or persona is edited.
  A script (a cron job or systemd timer) may start a macro only after a human has checked its 'Can be started by
  a script' box (`scriptStart`); that flag is set only in the macro editor, never by an agent's macro_save.
  `POST /admin/macros/run {cwd, id, inputs?, effort?}` (`macroAdminRoutes.cjs`) refuses (400) builtin, job and
  unmarked macros, then hands the press payload to the renderer (`chat:external-new-session`), which runs the
  same New Epic UI path as a press: `MINT_AUTHORITY_NEW_EPIC_UI`, so `MINT_AUTHORITIES` stays two. The Epic
  keeps `source.macroId`, its source reads `Script <agent>`, and its opening prompt is origin `'external'`, so a
  script's text is never recorded as a verified human quote. Dedupe: while that macro's Epic is still running in
  the cwd (or a start is in flight) the route returns it with `alreadyRunning: true` instead of a second start.
  With no app window open (or the renderer not answering) it is a 503 and nothing starts. There is no macro_run
  MCP tool on purpose: an agent that could start macros would be a third Epic creator; the human's tick is the
  consent, and an agent that wants work done queues it with `/develop` from the Epic it is in. Example systemd unit line (`$$` is systemd's
  literal `$`; jq builds the JSON body so no nested quotes need escaping; replace MACRO_ID):
  `ExecStart=/usr/bin/sh -c 'f=$$HOME/.claude/session-manager/admin-api.json; CWD=/path/to/project ID=MACRO_ID jq -nc {cwd:env.CWD}+{id:env.ID} | curl -sf --max-time 60 --oauth2-bearer $$(jq -r .token $$f) -H content-type:application/json -d @- http://127.0.0.1:$$(jq -r .port $$f)/admin/macros/run'`
  **The built-in Demo Video is the one built-in a script may press**, and its script-start consent is the
  per-project **'Scripts may run Demo Video'** switch (`videoScriptPress.cjs`) — the counterpart of a macro's 'Can
  be started by a script' tick, since a built-in has no editor to tick. Only two writers set it: a human click in
  Project Home ▸ Video, or an agent quoting the human's words from that chat (`video_script_switch_set`, any wording, checked against the
  human prompt ledger; rule: [tasks.md](tasks.md#post-admintasksswitch--set-the-switch-on-the-humans-words)); a script, job or Task never can. Every scripted press
  (`POST /admin/project-home/videos/run`) mints through the existing press path (`chat:external-new-session`,
  the same single mint authority), so it is never a third Epic creator, and its review is
  approved automatically. When the session of a waiting script-started entry was closed, the app rebuilds that entry in
  one fresh session through the same press path, under the same switch, so this adds no Epic creator either. Routes, answers, idempotency and status:
  [project-pages README](../project-pages/README.md#scripted-demo-video-press).
- **A Project Home tool is app-level, not per project.** A macro with `surface: 'project-home'` (Project Home ▸
  Tools, plus the Pages / Videos library built-ins) is part of Session Manager and shown in every project
  (`projects: ['*']`); only what it generates — pages, videos, the matrix, the Epics it opens — is per project.
  `macroLibrary.cjs` enforces it fail-closed: `widenProjectHomeScope` widens stored entries on load and `saveMacro`
  forces `['*']` on write; `macroAdminRoutes.cjs` makes an agent's save need the human's own words from
  that chat, in any wording (`findHumanWords`). A tool every install should have ships as a built-in in `builtinMacros.cjs`
  (`builtin-cpu-audit`). Incident, 2026-11-07: an agent's macro_save left "CPU audit & fixes" on
  session-manager's Project Home only, missing from every other project. Project Home personas run unforked in
  every project, with no project overlay body (session-manager's project-home-builder overlay was removed on
  2026-11-08).
  **Exception — a Project Video tool (`surface: 'project-video'`) belongs to ONE project.** It is that project's own
  video tool, shown only in its Project Home ▸ Video, never in Tools, Hot keys or another project: its `projects`
  is exactly one absolute cwd — never `'*'`, never widened, never given a second project (`saveMacro` and
  `setMacroProject` refuse; `widenProjectHomeScope` leaves it alone). It may carry its own `job`
  (`{ estimateMinutes, repoPaths?, review? }`, `MacroJobSchema`) — the estimate shown before a press, the repo
  paths the job may read, and an optional human review stage — and `saveMacro` refuses `job` on every other
  surface and on built-ins. Why: a project's video recipes (Burrow's episode tools, 9:16) are that project's
  content, not Session Manager's, so they must not leak into every install the way a Project Home tool does —
  and they leave Hot keys because a press is a background build, not a New Session. With `review: true` the first
  run only saves review material (`project_video_review_write`) to `videos/<id>/review/`, and **only a human
  click** in Project Home ▸ Video approves it, asks for changes on it, or retries its failed final run
  ([limits, stored approval time, Retry](../project-pages/README.md#review-step-videosidreview)). No agent tool
  or route writes `decision.json`, so an agent can never approve its own review and the final build only follows
  a human's say-so.
- **An Epic's title and objective never change while its session lives, and they form its first prompt.** The New Epic
  card composes both through `composeEpicIntake` and sends the objective at creation; nothing rewrites
  `goalText` afterwards, because iteration belongs in follow-up messages and one short-lived Epic per unit of
  work is the intended shape. The queue row's `renameEpic` is a cosmetic carve-out (typo, clarity), never a
  repurposing.
  A defect found mid-Epic, even outside its goal, is a side plan in that same Epic: the Epic that finds a defect
  owns it. Only a human can open an Epic, so "this needs a new Epic" handed the defect to nobody — five of
  twenty Epics did that, one finding three times running. A side plan has its own validate PRD and plan card,
  so the Epic's own goal and objective stay unchanged.

## Context packs

- **A pack is a Context Injection that carries a Claude Code plugin** (skills now; tools and hooks later) plus
  always-on rules. It is chosen per Epic on the New Session card and stored as `PromptSession.packs`.
- **Packs load through the CLI, not the prompt.** Each chat turn and each PRD job passes `--plugin-dir` once per
  pack and the pack's rules via `--append-system-prompt`. PRD jobs inherit their Epic's packs.
- **Packs ship under `plugins/packs/` and stay free** (open-core law). The grounding board only lists the
  selected packs — it is an inspector, never the control that picks them.

## Agent CLI

- **A third independent selection.** Besides Actor and Mission, New Session picks which agent CLI runs the
  session: `PromptSession.agentCli` (`codex`, `gemini`, `antigravity`, `cursor`, `opencode`). Absent = Claude
  Code. An optional `agentCliModel` goes to that CLI; absent = the CLI's own default. The chooser lives on New
  Session's advanced face (Runtime panel), not the front face. Its default is the Actor persona's `agentCli` /
  `agentCliModel` frontmatter, set in Home → Agents; an advanced-face pick overrides it for that session only
  ("Use default" clears the override). A persona default whose CLI is not installed falls back to Claude Code,
  with a visible "CLI not installed" warning on the front face. The Epic stores the effective value at mint;
  both fields are then fixed for the life of the session, like the title and objective. `epicMint.cjs`'s
  `agentCliMintFields` validates them.
- **Chat runs the CLI headless** through the adapters in `src/main/lib/agent-cli/` (`agentCliTurn.cjs` plans
  the turn, `adapters/<cli>.cjs` spawns it). Each adapter translates the CLI's own output into Claude
  `stream-json` events, so chatRunner, the Chat feed and the usage readers stay unchanged.
- **Terminal types one shell line** that main builds from the adapter (`agentCli:terminal-command` in
  `agentCliIpc.cjs`). It launches or resumes the CLI's own interactive session in the Epic's cwd.
- **State lives outside the ops root** (`agentCliSessionStore.cjs`), keyed by `claudeSessionId`: the CLI's
  native session id in `~/.claude/session-manager/agent-cli/sessions/<id>.json`, and the Claude-compatible
  feed in `~/.claude/session-manager/agent-cli/transcripts/<id>.jsonl`.
- **Limits of a non-Claude Epic:**
  - `developLoop` is always `false` (forced at mint), so it takes no PRDs.
  - No "Restore a session" — restore adopts a Claude Code session only; mint refuses the pair.
  - No persona `model`/`effort` — those are Claude flags and are never forwarded. Only `agentCliModel` is.
  - Turns typed in the Terminal stay in the CLI's own history. They do not appear in the app's feed, which
    records Chat turns only.
- **Claude-only surfaces:** macros (hot keys), phone launches and scheduler PRDs always run Claude Code — a
  persona's `agentCli` default is ignored there. The agent-CLI IPC channels are desktop-only and not in the
  web-remote allowlist.

## Local models

- **`ollama:<tag>` is just a `model` value** — per Epic (New Session's Runtime panel) or per persona `model`
  frontmatter. Defaults are unchanged: nothing runs locally unless picked.
- **Launch** (`src/main/lib/claude/localModel.cjs`): Claude Code gets `--model <tag>`, a loopback
  `ANTHROPIC_BASE_URL` (default `http://127.0.0.1:11434`; `SM_OLLAMA_BASE_URL` overrides, loopback only) and the
  placeholder token `sm-local-model`, so the Claude login is never sent. No effort flag is passed.
- **Where it works:** Chat, Terminal (POSIX shells only), PRD jobs and Tasks. Only PRD jobs are exempt from the
  utilization hold; Chat and Tasks stay held. An unreachable Ollama fails through the normal error paths;
  `ollamaProbe.cjs` only feeds the picker's warnings.
- **Unsupported / elsewhere:** a validator or plan-review mission on a local model is unsupported. Every
  mission runs on `sm`'s model (plan review aside), so a local model for jobs belongs on an agent of its own, not
  on `sm`. Codex reaches local models with its own `--oss`; OpenCode needs its own provider config.

## Settings is substrate, not per-Epic curation

- The Settings page (`Settings.tsx`: General / Permissions / Hooks / Raw tabs) and the Extensions page (Skills /
  MCP Servers / Plugins tabs) edit on-disk files the CLI reads on every invocation regardless of Epic. Settings
  spans three scopes (`lib/scopes.ts`'s `SETTINGS_SCOPES`: `~/.claude/settings.json`,
  `<cwd>/.claude/settings.json`, `<cwd>/.claude/settings.local.json`): the Home-face page is User scope, and the
  Project face's Claude config page mounts the same component at Project or Local scope, beside that project's
  `.mcp.json`, `.claude/skills/`, `CLAUDE.md` / `CLAUDE.local.md` and memory folder. One TAB hosts many Epics,
  so a Project-scope edit changes the substrate for every current and future Epic in that project (User scope:
  machine-wide). `groundingBoard.ts` only reports that these files exist.
- **Rule: if behavior should differ per Epic or task, it is a Tag (`initialPromptTemplate`), an Agent persona,
  or a future PRD — never a plain Settings edit.** Settings holds what is identical for the scope regardless of
  task: permissions, hooks, MCP servers, env vars, output style, default effort/reasoning mode.
- **`model` and `effort` are the carve-outs**, carried per-Epic by the persona's frontmatter (the Agents page's
  catalog-driven rows; `inherit` writes no line). `settings.json`'s `effortLevel` stays the substrate default
  and cannot hold session-only levels like `max`. Settings' "Model & Reasoning" card is advanced/raw-JSON-only
  because its one per-Epic field, `model`, is edited from the persona editor. Its other fields
  (`effortLevel`, `fastMode`, `alwaysThinkingEnabled`, …) are substrate-only.
- **`SystemPrompt.tsx` (sidebar label "CLAUDE.md") is User scope only** (`~/.claude/CLAUDE.md`). It is a
  HOME-face screen with no project context, so a project switcher could only dead-end or silently follow
  whichever project owned the active top tab; `<cwd>/CLAUDE.md` is contextual and discovered by the CLI from the
  session's cwd, so it and `CLAUDE.local.md` are edited on the Project face's Claude config page (CLAUDE.md tab,
  Project / Local). Don't re-add the switcher.
- **The Agents page (`AgentLibrary.tsx`) is Home-face too. It uses the active tab's project only to choose
  which project's context the claude page and an agent's 'What it starts with' section show.** A project still never changes an agent ([Agent ∪ Project](#agent--tag-and-the-aim-prompt)).
- **The System Prompt screen is a document set** rendered through `components/tabs/editor/DocumentEditorPane.tsx`:
  the root file plus every `@`-import in a selection-only left rail. Imports are editable through the same
  dirty-tracked store and SaveBar as the root (they are part of the prompt the CLI loads); only an unresolved import
  is read-only. The pane deliberately omits the Document Experience popover / Assistant rail, which spawn a
  background claude session via `useDocEdit` — a cost a config screen must not inherit.

## Lifecycle and creation

- **Lifecycle is the single `status` field**, specified once at
  [`../prompt-sessions/README.md#lifecycle`](../prompt-sessions/README.md#lifecycle). Every Epic is born
  `proposed`, and nothing is spent until someone presses **Approve & start** (`EpicApprovalBar`), which sends
  `openingPrompt` (falling back to `goalText`) as the first message.
- **The law (root CLAUDE.md, SINGLE-CREATOR LAW):** only a person clicking New Epic brings an Epic into
  being, with one narrow second door for inbound cross-project feedback. `src/main/lib/epic/epicMint.cjs`
  refuses everything else (fail-closed):
  `ensureEpic()` is join-only except for `promptSessionsCreateEpic.cjs` (`MINT_AUTHORITY_NEW_EPIC_UI`) and
  `crossProjectFeedback.cjs` (`MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK`). `MINT_AUTHORITIES` is the full
  two-entry list; a third is a domain-model change, not a convenience. Anyone else asking for a missing Epic
  gets a throw plus an `epic_mint_refused` audit event.
- **There is no agent-facing proposal channel.** An agent sure that work is needed runs `/develop` inside the
  Epic it is already in. The law (root CLAUDE.md, Domain model) in short: a PRD attaches to an Epic that
  already exists and can never bring a new one into being. An agent that is unsure says so
  and lets the human open an Epic.
- **Feedback from another project arrives as a `proposed` Epic on the RECEIVING side.**
  `crossProjectFeedback.cjs` is the only conduit, because the app's main process is the single process
  legitimately holding several projects' operations roots. Surface: the `feedback_open_session` /
  `feedback_list_projects` MCP tools (`scripts/scheduler-mcp-server.cjs` → `POST /admin/feedback/open-session`,
  `GET /admin/feedback/targets`) and the `session-manager-dev:send-feedback` skill. Only a `proposed` Epic
  lands, so a human in the receiving project still spends anything by pressing Approve & start.
  Every send first passes a pre-send owner check, before any human approves: fixed rules (`ownerCheck.cjs`:
  fix-at-home, reroute, duplicate), then a pinned Sonnet reviewer (`ownerReview.cjs`) that is read-only, runs
  without tools and fails open. A refusal answers `409 Owner check: …` with a next step and mints nothing.
  `toCwd === fromCwd` is rejected (the error names `/develop`); both cwds go through `validatePath`, both must
  be real directories, and the target must already have a `session-manager-operations/` dir. Provenance rides
  on the Epic (`EpicSource.producer: 'cross-project-feedback'` + `fromCwd`/`fromEpicId`), which
  `lib/epicOrigin.ts` renders as a chip so the receiving human sees the claim came from an agent that never
  read their codebase. A receipt event is chained onto the sending Epic.
- **A reply on an existing thread lands in the Epic that asked, not as a new proposed Epic.** When the sender
  resolves to an Epic with a Claude session, the receiving Epic is stamped `source.replyTo = { cwd, epicId,
  claudeSessionId }`. The receiving session answers with `feedback_reply` (`crossProjectReply.cjs`,
  `POST /admin/feedback/reply`; args `message`, `outcome: done | blocked | question`, `referencePaths`, `asksLiveCheck`):
  - Delivery is an event on the asking Epic's chain (notice `cross-project-reply`) plus the next prompt of its own
    Claude session (`chatRunner.enqueueExternalPrompt`, which resumes it even with its tab closed). The prompt is
    framed as another project's agent's claim — verify before acting.
  - The origin is external, never `'human'`: it never enters `humanPromptLedger`, so a reply can never be
    replayed as an auto-start `humanRequestQuote`.
  - Thread rule: the replier is resolved only from its own `SM_CHAT_SESSION_ID` (scheduler jobs cannot reply), must
    be a `cross-project-feedback` Epic with a complete `replyTo`, and may target only `replyTo.epicId`. Anything
    off-thread is refused — a new request is `feedback_open_session`'s job. A request Epic minted before reply
    threads (no `replyTo`, no `replyOf`) threads to `source.fromEpicId` in `source.fromCwd`, without the
    Claude-session check.
  - Cap: 3 replies per thread (receipts on the replying Epic, serialized per thread).
  - Scheduled replies (`deliverWhen { appVersionAbove }`): a closed Epic cannot be woken, so a reply owed after a
    release ("it's live in vX") was lost whenever its Epic closed first. The reply is now sent at once, held until
    Session Manager runs a version above `appVersionAbove`, and sends itself then; it counts toward the 3-reply cap
    at once. When later work makes the waiting text out of date, the same session sends the new one with
    `replaceHeld: true`: it takes the waiting reply's slot, so the asking project still gets one message.
    Once sending has started, a waiting reply can never be replaced (409), also after a failed attempt: that
    attempt can have left its text behind. It is tried again with the same text, up to 24 failed attempts. One
    proved delivered only by its event in the asking project gets its missing receipt then.
  - Fallback: if the asking Epic is missing, not `active`, or its Claude session changed, the reply mints a NEW
    `proposed` Epic in the asking project carrying `source.replyOf = { cwd, epicId }`, through the same
    `MINT_AUTHORITY_CROSS_PROJECT_FEEDBACK` (`openReplyFallbackSession`), never auto-approved. `MINT_AUTHORITIES`
    stays at two entries.
- **Verified human request auto-starts a cross-project proposal.** The mint is unchanged — the Epic is still born
  `proposed`. When the tool call carries `autoStart: true` + `humanRequestQuote`, main stamps `source.autoApprove`
  only if the quote is verified, and the receiving renderer then approves and starts it through the normal
  `approveProposed` path. Verification is fail-closed; anything unverifiable degrades to the ordinary proposal:
  - `humanPromptLedger` is fed only by `chat:run` prompts with origin `'human'` (and the first prompt of a
    phone-started session, which goes through `launchSession`). Terminal-view prompts and later Web Remote
    prompts never reach it, so they do not qualify.
  - The quote must appear verbatim in a human prompt, from the originating chat session, that names the target
    project.
  - Identity is `SM_CHAT_SESSION_ID` (MCP env, set only for interactive chat runs), so a scheduler job has no
    identity to match and can never auto-start. Agent-initiated proposals still wait for a human.
- **A granted macro press also auto-starts a cross-project proposal.** Second ground beside the verified quote;
  the mint is still `proposed` and the receiving renderer approves it through the same `approveProposed` path
  (`source.autoApprove.requestedBy: 'macro'`). The consent is the human pressing the macro, or the human's
  'Can be started by a script' tick for a script start (same macro ground), plus listing the target:
  - The setting (`autoStartTargets`: Off / All / Selected) is set only in the macro editor. The agent passes no
    flag and no quote.
  - The sender Epic is resolved only from `SM_CHAT_SESSION_ID`, never from the agent-supplied `fromEpicId`, and
    must be a `new-epic-ui` Epic carrying a `macroId`. The receiving Epic's producer is
    `cross-project-feedback`, so it can never chain: one hop.
  - Limit of 5 grants per sending session (released if the mint fails). Bug and feature tags only.
  - PRD jobs stay proposal-only: a scheduler job has no chat session identity, so it matches no macro.
  - The auto-started Epic gets the full composed persona and mission opening prompt, a no-ask turn
    instruction (`autoStartedSession.cjs`), and, if its first turn leaves no PRD queued, exactly one automatic
    follow-up turn telling it to run `/develop`.
  - Anything denied (macro gone, target not allowed, wrong tag, limit hit) degrades to an ordinary proposal
    with the reason in the result.
- **A scheduler job's question comes back to the session that wrote the PRD.** A `needs_review` park is a
  question, not a result: `lib/scheduler/rcaReport.cjs` writes a root-cause report beside the run log and
  `scheduler.cjs`'s `flushDueReviewNotices` appends it as a `response` event on the authoring Epic (resolved from
  `sourcePromptId`, falling back to the job's `epicId`). Join-only — with no open authoring Epic, the report and
  the Scheduler tab are the whole record. This is why PRDs must be written to the point.

## Scheduler as a browser over TAB → EPIC → PRD

- The Scheduler tab is a viewer/operator surface scoped to the active TAB's project ("All projects" is the
  explicit machine-wide escape hatch). Its nav row is **PROJECT-face only** (`navGroups.ts`) because every
  route it renders is cwd-derived; a Home-face copy could only show a federated view, which is deliberately not
  built. Home still reports queue state, and those links route through `openPanel`, which asserts
  `navFace: 'project'` for any PROJECT-only NavKey (`isProjectOnlyNavKey`).
- On disk, per project: PRD sources in `scheduler/epics/<epic-id>/prds/` (every new PRD mints or joins an Epic
  via `epicMint.cjs`), queue + history shards in `session-manager-operations/scheduler/state/` (`queueStore.cjs`), and plan records (validator + ship/deploy) in the `plan-records/` runtime namespace (writer
  `scheduler`; git-ignored, never committed, pruned after the Epic completes). A flat scheduler/prds/
  is auto-consolidated into `session-manager-operations/scheduler/prds-archived/` at the top of every `reconcile()` pass, so a file dropped there
  while the app runs is swept before it can become a queue row. Machine-level state is runtime only:
  `~/.claude/session-manager/scheduler-machine.json`, run logs under `~/.claude/session-manager/scheduled-plans/runs/`, and the session
  slot pool (`lib/scheduler/sessionSlots.cjs`) — the one machine-wide pool every scheduler job and chat run acquires from.
- **PRDs are written through the API alone.** `scheduler_create_prd` validates frontmatter, atomically allocates `NN`, and
  enforces the Epic-join rule. A hand-written PRD is never sanctioned (`audit-ops-hygiene.cjs` and `ops-sweep`
  flag one); with the app not running, the agent stops and asks the human to start it.

## Mission loops

![An ordinary job runs once and is checked once; a mission loop repeats in rounds, each scored by a separate new judge, and keeps the best round](mission-loop.svg)

- **A mission loop is a PRD judged in rounds inside an existing Epic — never a new kind of session.** It is a second
  shape beside the develop loop, which stays; the plan shows which shape each piece has, with or without an agent.
  It mints nothing: `epicMint.cjs` and `MINT_AUTHORITIES` are untouched.
- **The scheduler, not an agent, sets its limits** (rounds, no-gain stop, hard ceiling of 8); a brief can only ask for less.
- **The judge is never the session that made the work.** A fresh judge session scores each round from a neutral folder.
- **Only the loop's own ended result finishes the row and lands its branch** — the best round, never the last. A cancel,
  a rate limit or a restart finishes nothing and lands nothing.
- **Not the Mission picked in New Session.** That Mission (`tag`) sets the kind of work a session does; a mission loop is
  one piece of a plan, made and scored in rounds.
- Mechanics (record folder, rounds, stop reasons): [scheduler README](../scheduler/README.md#mission-loops).

## Tasks

- **A Task is a single headless `claude -p` call made for one project** — with no worktree, no git, no Epic and
  no PRD. The law (root CLAUDE.md, Domain model): it is the only unit outside an Epic, filed under the ops
  root's `tasks/` folder (the owner signed off on 2026-11-22).
- **A Task never mints an Epic.** The single-creator law is unchanged: nothing about a Task touches
  `epicMint.cjs` or `MINT_AUTHORITIES`.
- **Only a script starts one**, via `POST /admin/tasks`, and only while a human has **'Scripts may run Tasks'**
  on for that project (`lib/tasks/taskSwitch.cjs`). Switch off = the route refuses. The switch has **exactly two
  writers** (owner decision, 2026-11-23): a human clicking the Scheduler → Tasks pill, or an agent in a human's
  chat session calling `task_switch_set` (`POST /admin/tasks/switch`) carrying either words the human said in that chat (any wording; the app proves who spoke, the agent interprets) or the human's answered Needs-you item whose title names the switch and the project. One human answer changes one project once, and must be newer than the switch's last change. The agent's question text alone is never human evidence. Full rule: [tasks.md](tasks.md).
  Scripts, scheduled jobs and Tasks are refused — their prompts are never in the ledger, and the switch is the
  human's consent to scripts, so a script must not grant it to itself. Any other write (a direct
  `setTaskSwitch` call, a hand edit) is outside the law and shows as "Changed outside Session Manager".
  Contract and the one such write so far: [tasks.md § the human switch](tasks.md#the-human-switch).
- **App-internal one-shots are ledgered too.** Session Manager's own single-turn model calls (`runClaudeP` with a
  ledger; `caller.pipeline: 'session-manager'`) are recorded in Session Manager's OWN Tasks ledger, with the
  served project's root in `caller.runId`, but are app-started and never go
  through the Task route (`POST /admin/tasks`); the 'Scripts may run Tasks' switch gates only scripts. Sites:
  [llm-call-sites.md](llm-call-sites.md).
- **The call is the caller's, not ours.** `--model` and `--effort` come from the named persona; the prompt is
  passed unchanged and no persona body is appended. `--no-session-persistence` applies unless the caller asks
  to persist or resume a session; a persisted Task's transcript is skipped by History, so its cost is counted
  once, from the ledger.
- **Slot policy.** Each Task takes a slot from `lib/scheduler/sessionSlots.cjs` (the only cap across the machine)
  and is served ahead of pending PRD jobs. When the cap is ≥ 2 and some project has Tasks on, one slot is held
  for interactive work. Nothing already running is interrupted to make room; a Task that cannot get a slot in
  time ends `slot_timeout`.
- **Storage: the `tasks/` runtime namespace** (writer `tasks` in `opsOwnership.cjs`; sole writer
  `lib/tasks/taskLedger.cjs`). Day-file JSONL summaries plus `bodies/<taskId>.json`; retention is `tasksDays`
  from `opsRetentionSettings.cjs`. A run made without Session Manager ("ran without SM") can be imported as an
  `imported` ledger line. Layout: [`../tasks/README.md`](../tasks/README.md).
- **Caller contract** (routes, errors, statuses, argv, env, fallback rule): [tasks.md](tasks.md).

## Single-writer law

Each `session-manager-operations/<namespace>/` is written by one owner alone and read by everyone else,
enforced fail-closed in `src/main/lib/opsOwnership.cjs`: an undeclared writer, or a namespace with no owner,
throws. The `OWNERS` map in that file and [`../AGENTS.md`](../AGENTS.md) are the only enumerations of
namespaces, owners, and retention; adding a namespace or writer is a deliberate edit to that file, with each
owned namespace's README documenting its on-disk shape.
Build every ops path only via its `opsPath()` / `resolveOpsRoot()` — never by string concatenation or a
`path.join` on an agent cwd; `assertOpsWrite` is the choke point that refuses an undeclared writer.

Owned namespaces are app runtime state where two racing writers would corrupt a JSON source of truth; the
skill-authored folders have one author per invocation and no such hazard, so no catch-all `general` namespace
exists to blur the two. See [`ops-maintenance-protocol.md`](ops-maintenance-protocol.md) for the drift caused
by skipping the same-PR registration of a new folder.

## Open-core and the relay

- **Neither the APP nor the Field Manual costs anything.** There is no license check, entitlement gate, trial limit, nag, or
  "pro" tier, and no feature or chapter moves behind a purchase; the open-core pricing rule lives in the
  manual's own README.
- **The bilko.run relay is kept running** — its bridge is `src/main/webRemote.cjs`, its UI is App Settings → Web remote (which also pairs services). The relay,
  its routes, and the product-page copy in `~/Projects/Bilko/` are not decommissioned.

## Plain sessions

A "plain" session is the closest thing to running a bare `claude`: only the System/Project/Local settings
context plus the chosen model/effort.

- **Agent None** — `agentType` absent; no persona is injected.
- **Mission None** — `tag` absent ("No mission"). The 7-tag union is unchanged; None is absence, not an 8th tag.
- **`developLoop?: false`** — fixed for the life of the session. It disables the dev plugin in Chat and
  Terminal launches, skips the delegate-implementation injection, makes the PRD API refuse PRDs for the Epic,
  and lets the inline-implementation guard allow edits. Absent/true = the normal develop loop.
- **Model** — an agentless Epic's model falls back to the Claude settings model (no persona frontmatter to win).
