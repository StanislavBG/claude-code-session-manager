---
name: develop
description: >-
  Lead a software-development task inside a Session Manager Epic: analyze it, split it into
  small self-contained PRDs (an independent set, or a 3-5 PRD chain), queue them for the
  session-manager scheduler, then track them to a validated finish and report back. Use when
  the user says "/develop" or asks for code to be built, fixed or refactored as scheduled PRDs
  rather than inline — features, bug fixes, refactors, follow-up fix waves.
  Also use when the user asks for visual or written work to be made in rounds until it looks or
  reads right — a 3D model, an animation, a film, a page design, a piece of writing.
---

# /develop — plan, queue, track to done

Terms: **plan** = the PRDs one pass queues, ending in a validate PRD. **gate** = commands that
prove a PRD done. **files** = paths a PRD may change. **verdict line** = a run's last line
(`SCHEDULER_VERDICT: PASS`). **needs_review** = a parked PRD: a question for this Epic, never
new work. **report** = your final message to the human.

## Rules that always apply

1. **Epic gate. Run it first.**
   1. Your session id is `$SM_CHAT_SESSION_ID`.
   2. Read `session-manager-operations/prompt-sessions/active-index.json` in the main checkout
      (`$SM_PROJECT_ROOT`, or the first `git worktree list` path). Why: a worktree copy is
      frozen at branch time and often lacks this Epic.
   3. The `sessions` entry whose `claudeSessionId` matches is this Epic: its `id` is
      `<epic-id>`, its `tag` and `developLoop` drive rule 2.
   4. No match: stop and say so. Tell the human to open an Epic with the New Epic card and run
      /develop there. Never mint an Epic or write a PRD without one. Why: only a human creates
      an Epic.
2. **Tag-aware default.** On a `feature`, `bug` or `art` Epic, PRDs are the expected path once scope
   is clear; start unasked. On a `discussion` Epic it stays available, but wait until the
   human settles that code is wanted. An Epic with no tag (No mission) is treated like `discussion`.
   If `developLoop` is `false`, do not author PRDs (the API refuses them): tell the human this
   session was started without the develop loop and a new session with it on is needed to queue work. Stop.
3. **Pick the lane, then never hand-implement a PRD's work in this session.** This session is the
   develop loop's lead, whatever Actor runs it.
   - **Inline:** operations (any MCP, scheduler, ops or git action), a config, doc, persona or
     prompt edit, or a code change of about one file and 30 lines or fewer with an obvious correct
     form that you prove this turn (typecheck plus the nearest test, or a live check). Commit it
     on the Epic branch; it reaches main when the Epic merges.
   - **Queue:** new behavior that needs new tests, more than about 2 files or crossing modules, a
     law area (ops ownership, Epic minting, IPC/preload contracts, the scheduler), work that
     deserves the validator's check, or files a PRD of this Epic already touches.
   - **Unsure: queue.** Never split one change across both lanes. Once queued, the work is
     dev-lead's, even when the plan is agreed. Why: this session runs an expensive planner model;
     a cheaper executor runs each PRD headless.
4. **Never delegate PRD authoring.** You write scope, title, goal, criteria and notes. Calling
   `scheduler_create_prd` with your own text is not delegation.
5. **Never restate the engineering rules.** They live in `standards.md` beside this file, with
   the reasons behind the run rules. Interactive work uses the built-in `/code-review` for
   review (and `test-driven-development` / `systematic-debugging` skills when installed). Why:
   one copy never goes stale.
6. **No residue.** A report hands back nothing an agent could do. Give every follow-up, gap,
   finding (any severity) and open choice one outcome in the same turn: **queued** (its PRD
   slug), **decided** (what you chose and a one-line revert), **scheduled** (what fires it
   later: a `dependsOn`, a date or a `preflight` hold, which always sets `waitsFor` and
   `waitUntil`) or **closed** (a one-line reason). Only
   a step that needs the human's own hands or authority goes under Needs you, as one exact
   action: sudo, a vendor agreement, a 2FA code, a public publish nobody approved, or a switch
   the project laws reserve for a human, or a PRD refuted twice on the same criterion (one
   decision: re-plan it, drop that criterion or accept the result). Never write "deferred", "follow-up for later", "needs
   a new Epic from you" or "say the word". Why: a list nobody owns becomes debt the human has
   to chase. Enforced by the plugin's Stop hook (`hooks/residue-check.cjs`): it checks each
   Epic chat turn once and asks for an outcome for any line that hands work back;
   `SM_RESIDUE_CHECK=0` turns it off.

## Phase 1 — plan and queue

Read `~/.claude/session-manager/scheduled-plans/PRD_AUTHORING.md` before writing PRDs.

### Plan objective

One goal = one validate PRD = one plan card on the Scheduler. Why: the Scheduler groups a plan
card as the validate PRD plus everything it transitively depends on.
The validate PRD's title is the card title, so write it as `Validate: <plain-language goal>`.
Keep one goal per validate PRD; a second goal is a second plan, with its own validate PRD.
A defect you find in this project outside the Epic's goal is such a second plan, queued in this
Epic (a side plan with its own `Validate: <goal>` PRD); the Epic's title and objective stay
unchanged. Never hand it back as needing a new Epic. A defect in another project goes to
`/send-feedback`.
Prefer wide over deep: PRDs that share no files run in parallel; only chain two PRDs on a real
file or output dependency, never to express reading order alone.
A follow-up or fix PRD for the same goal depends on that plan's open PRDs instead of starting
an unrelated root. Why: it keeps the fix inside the same card rather than minting a second,
unrelated one.

### Preflight — confirm the tool is even in your tool list

Before drafting, check that `mcp__session-manager-scheduler__scheduler_create_prd` is in your
tools. Why: drafts made first are wasted. It is the only sanctioned way to write a PRD. Its
three failure modes have different fixes:

- **(a) Tool PRESENT but ERRORS** because the session-manager app is not running. A validation
  error is not this case: fix the input and retry. **STOP. Do not write any PRD file.** Tell the
  human to start the app, then retry the same call. Why: a PRD file the API did not write is
  quarantined and never runs.
- **(b) Create errors with "did not answer" or "Connection closed".** It may still have been written; retry the same call with the same slug (it returns the existing PRD with `alreadyExisted: true`, or per entry `applied`) and never re-issue it under a new slug. `scheduler_get_prd` accepts the bare slug.
- **(c) Tool ABSENT from your tool list.** A **misconfiguration**, not an offline app.
  **STOP. Do not write any PRD file.** Diagnose first: run `claude mcp get session-manager-scheduler`.
  If it shows **Connected**, the server is registered and the chat's gear scope hid it: look for
  a `Gear:` notice in the chat and report it to the human as a Session Manager gear bug. Never
  delete the seeded marker or restart for it. Only if it is NOT registered: the app registers it
  at user scope on first start; the human deletes `~/.claude/session-manager/.scheduler-mcp-seeded`,
  restarts the app, and opens a new session.
  Never add a project `.mcp.json` entry yourself. Why: it brings back per-repo drift.

### Steps

1. **Clarify only what a wrong guess would cost rework on.** Ask 2–4 plain-text questions in
   one message, once, and wait. Never use AskUserQuestion. Why: Chat view turns run headless.
   Decide instead of asking when the human's own words, the project laws or memory, or the code
   already settle the choice, or when git can revert a wrong guess; report it under Decided
   (rule 6). Ask only about what is irreversible outside git (data loss, a public publish,
   money, contacting people) or what the project laws reserve for the human. Never repeat an
   unanswered question in a later turn: take the option you recommended, unless the choice is
   reserved.
2. **Explore broadly.** Find the absolute path, helpers and patterns to reuse, the test
   command, constraints, and exact paths and signatures. Read look-alike siblings to confirm
   the shape. Check existing tests, and `scheduler_list_prds` for an open PRD on the same
   area. Why: a duplicate or contradicting PRD is a real failure.
3. **Use five lenses**, a sentence each, none skipped silently: positive path; edge cases
   (empty, max, concurrent, malformed, permission, failure); interaction effects (what depends
   on your change); integration (reuse the existing schema, store, API, primitives);
   validation (for UI: which screenshot, light and dark, proves which criterion).
4. **Plans of 3+ PRDs, or any chain, are held for an independent plan review before dispatch**
   (`held: plan-review`). `SM_PLAN_REVIEW=0` is off;
   `SM_PLAN_REVIEW_HOLD_MINUTES` is the timeout, counted from the review's start.
5. **Tests and security go inside the feature's own PRD** as criteria (security when it
   touches input, auth or data), never as follow-ups. Why: TDD needs the test with the code;
   security is decided while writing it. Also check quality (performance, error handling).
   Deeper edge cases, hardening and docs may be sibling PRDs.
   When the project has a Field Manual (`session-manager-operations/manual/manual.json`
   exists), a plan that ships or changes a user-visible surface includes one sibling `doc`
   PRD that writes or revises its chapter under `session-manager-operations/manual/chapters/`,
   in the same plan and covered by the plan's `validate` PRD. Skip it when the project has no
   `manual.json`. Why: a release never finds a gap it can only report.
6. **Pick a shape.** Most asks are an independent set. Chain 3–5 PRDs only for truly
   sequential work: each link `dependsOn` the previous one; its notes name what that link
   delivers and say to read the landed code first. Never chain past 5; re-split the plan.
   Each goal's first sentence names its type, in chain order: `primitive` (new helper
   and its test), `wire` (adopt it at named call sites), `behavior` (one function's logic and
   its test), `migration` (mechanical change), `doc`, `validate`. A gap you leave out of the
   first plan is queued in the same turn as a later wave that `dependsOn` the PRDs it builds
   on, or held by `preflight` or a date when it must wait for something. Every held PRD sets
   `waitsFor` and `waitUntil` (PRD_AUTHORING.md §6, preflight). Never list it as "not covered" or "stage 2".
7. **Keep each PRD small**: at most 3 edited files, 1 new file, 6 criteria. Test files edited or added in lockstep with
   the PRD's own code do not count toward the 3-edited / 1-new file limit. The validate PRD is
   exempt: it has one criterion per PRD, plus the record. A new helper and its first caller are
   two PRDs. Most PRDs take 5–10 executor minutes; split anything expected
   to take over 15. Do not write an estimate. Why: the kill budget floors at 45 minutes, so a
   run without one is never starved. A validator's budget is sized from the gates it must
   re-run, so the validate PRD omits it too.
8. **Make each PRD self-contained.** The executor sees only the PRD and the project. Notes are
   a recipe: `Read first:` (at most 4 files, with line ranges), `Steps:` (numbered, each naming
   file and function), `Do not touch:` (files a sibling owns). Quote signatures. Say when a PRD
   needs another PRD's output.
9. **Write plain, checkable criteria.** Each names a file, a symbol and the result; one names
   the test file and tests. Commands go in `gate`. No open-ended "grep X and update" lines.
   A check against a running local service is an `http` criterion `{ kind: 'http', spec: { url, status?, contains? } }`, run by the scheduler outside the sandbox,
   because a job's Bash cannot reach host loopback; the URL host is 127.0.0.1 or localhost, whichever the server listens on ([::1] only for an IPv6 listener), never the machine hostname, which criteria refuse.
   For live remote state, use an `http` criterion on a public https DNS name, or a `gh` criterion `{ kind: 'gh', spec: { path: '/repos/OWNER/REPO', status? } }` (GET, run with the host's gh); never in-job gh/curl.
   Write a structural expectation (for example every item has a non-empty field) in the criterion statement; the validator judges it from the stored response body.
   An http criterion may sit on a judged PRD or on the validate PRD itself; both are run from the host at validator dispatch and stored in that PRD's outcome checks.
   What http cannot express (auth, POST, UI) the architect checks at PLAN SETTLED from the Epic.
10. **Show the plan once**: the plan goal line, the stage view (for example `Stage 1: A ∥ B →
    Stage 2: C → validate`), and a table (#, PRD, Shape, files, gate, dependsOn) — not PRD
    drafts. Shape is `task` or `mission loop` with a reason of a few words, for every piece (see
    Task or mission loop). Why: the person sees the choice before the work runs. Queue at once when the Epic is `feature`, `bug` or `art` and scope is clear; otherwise ask
    one approval question, once.
11. Before queueing, run `git -C "$SM_PROJECT_ROOT" rev-parse HEAD` and keep the SHA.
    **Walk the pre-queue checklist** (last section of PRD_AUTHORING.md), then queue the whole
    plan, validate PRD included, in one `scheduler_create_prds` call; `dependsOn` may name other
    entries of that call. Use one `scheduler_create_prd` per PRD only if the batch tool is absent.
12. **Read the warnings each call returns before the next call.** Warnings do not block. If a
    gate or files warning shows a real mistake, fix it with `scheduler_update_prd`: its `gate`,
    `files` and `acceptanceCriteria` fields are validated and re-rendered. Why: a full body
    replacement is for prose only and is not re-checked. Never
    change a PRD only to silence a warning. Then post one short message: each PRD's number and
    slug, the validate slug, and that no per-PRD check will come from this session. Name a
    warning only if you changed a PRD because of it.
13. **Never stop for review after queueing.** Why: the plan reviewer reviews before dispatch and the validator after.

### Task or mission loop

Every piece of a plan has one of two shapes. This holds in any session that uses this skill, with
or without an agent. **Task**: a command can prove it. It is one ordinary PRD, run once.
**Mission loop**: someone has to look at the result. One session works on it in rounds and a
separate judge scores each round against a brief you write for that piece.
A mission loop is not the Mission picked in New Session nor an instruction file such as dev-lead, and "task" here means one ordinary PRD, not the app's Tasks.

1. **Defaults.** 3D, animation, film, how a page looks, and writing are a mission loop by default.
   Everything else is a task by default, and so is a small visual change with one clearly right
   result (a wrong colour, a label). Planning against the default needs a stated reason. Why: a
   green test says nothing about a look, and rounds are wasted where a command settles it.
2. **Split a mixed feature.** Tasks for the plumbing, plus one mission loop for the look, which
   `dependsOn` them. Why: rounds spent on plumbing are not spent on the look.
   **Time limit:** it counts per round. Without an estimate it is 45 minutes (3 times the mission's
   `defaultEstimateMinutes` when it sets one and that is more); with `estimateMinutes` it is 3 times
   that, up to 180. Set an estimate when making and showing one round (long renders, builds) can
   take over 45 minutes. Why: if round 1 runs out of time, the PRD parks as `needs_review` until it is reset.
3. **Brief** (the `mission` field; omit `agentType` except to use a maker of its own, such as `forma-artist`): `outcome` (what should exist, not how to
   build it), `qualities` (1–6, each `id`, `name`, `guide`, whole-number `pass`), and optionally
   `references` (repo-relative files, committed), `limits`, `tools` (hints; they grant nothing),
   `craft` (up to 3 notes), `maxRounds` (default 4, at most 8) and `noGainRounds` (default 2).
4. **Write each `guide` so a stranger can score with it.** Scores run from 1 to 10 in whole or
   half points. Say what 5, 7, 8 and 10 look like, give the same reference every round, and put a
   measured number in the evidence when one exists. Why: the judge sees only the brief, the
   references and the evidence, so "looks good" gets a different score every round.
   Example: outcome "a plush fox whose face matches the photo", reference `refs/fox.jpg`,
   qualities `face` and `silhouette`, pass 8 each. Guide for `face`: "5: reads as some animal.
   7: a fox, but eye spacing or muzzle is visibly off. 8: same fox at a glance, small
   differences side by side. 10: no difference found side by side."
5. **The project's own tests go in the PRD's `gate`**, never in a quality. Why: a command proves
   them; a judge would only guess.
6. **Size.** Step 7's limits (3 files, 15 minutes) do not apply to a mission loop. Why: `maxRounds` bounds it.
7. **When it is not available.** A mission loop needs the `mission` field in the create tool. If
   the field is missing or the tool refuses it because the app cannot run one, plan the piece as
   tasks and give that reason in the Shape column. A refused brief is an input error: fix it.
8. **Below its pass mark**, a stopped mission loop comes back as `REFUTED` with its scores.
   Re-plan it (the brief, the references or the split); never re-run it unchanged. Why: the same
   brief already ran out of rounds or of gains.
9. **A maker may split.** When a part needs its own rounds and judge, the maker of a mission loop
   may start child mission loops in the same Epic and wait for them. Do not plan, queue or predict
   the children. Why: only the maker sees, while working, which part needs its own rounds.

### PRD fields

| Field | Rule |
| --- | --- |
| `title`, `goal`, `acceptanceCriteria`, `implementationNotes`, `outOfScope` | Steps 6–9. Goal: 2–4 sentences. |
| `gate`, `files` | **REQUIRED.** Rules below. The tool refuses a call without them. |
| `estimateMinutes` | Omit (the mission's `defaultEstimateMinutes` applies). Pass one only for a run needing more than the 45-minute floor. For a mission loop it counts per round: limit = 3 times the estimate, up to 180; set one when one round can take over 45 minutes. |
| `sourcePromptId` | Always `<epic-id>`. Never rely on the server's fallback. |
| `cwd` | The Epic's project root; see PRD_AUTHORING.md §5. |
| `dependsOn` | Slugs that must finish first. The only ordering tool. |
| `disposition` | Required on every PRD without `dependsOn` when the Epic already has unfinished PRDs; else omit. `append` waits behind the Epic's unfinished PRDs; `new-head` may run now, so only when no files are shared. |
| `slug` | Optional kebab-case without an `NN-` prefix. The API picks the number. Never start it, or a title without a slug, with `fix-` (reserved): use `repair-` or `resolve-`. |
| `fixes` | Fix waves only (Phase 2). Each `reason` is at most 200 characters. |
| `artifactPaths` | Files, never a folder. A plan record is exactly `session-manager-operations/plan-records/<epic-id>/<name>.md`. |
| `tag`, `agentType` | Omit (mission `dev-lead` default), except on the validate PRD (`validator`). |
| `mission` | Only for a mission loop: its brief (see Task or mission loop). |
| `quietMachine` | Only for timing measurements. |

Never pass `parallelGroup`; it is ignored. The API writes the frontmatter, `# Files` and
`# Gate` (PRD_AUTHORING.md §6, What the API writes).

### gate and files rules

The syntax rules for `gate` and `files` are in PRD_AUTHORING.md §6, and the API enforces them: it
refuses a bad gate or path and returns warnings — read them and fix the input. Three rules only you
can apply, because they depend on the repo at authoring time:

1. Before queueing, run each gate command once at the current HEAD in the main checkout. If it
   is red, scope the gate to the PRD's own test files, never a suite that is already red, and
   say in the PRD notes which suite was red and why it was scoped out. Why: a gate that is red
   on the base parks the job as `sentinel_fail` whatever the executor does.
2. Never put a step only a human or the passage of time can complete (host cron install,
   waiting for a live post, a live payment, an account dashboard action) in a gate or
   criterion; keep them out of PRDs at authoring time (PRD_AUTHORING.md §14, No human-only gates).
   Live-run steps that need gitignored state follow PRD_AUTHORING.md §7 (absolute main-checkout
   paths, artifact-only).
3. Never list a path under `.claude/agents`, `commands`, `skills`, `hooks` or `settings*.json` in
   `files`: the job sandbox refuses every write there, so the architect makes that edit inline
   in the Epic chat (PRD_AUTHORING.md#job-sandbox-limits).

### What a headless run cannot do

The scheduler blocks ScheduleWakeup, Cron tools, Monitor, AskUserQuestion, plan mode, worktree
tools and background tasks. A `timeout` command is always on PATH (a shim on macOS). The run
never stops to ask; it makes the safest reasonable choice and reports it. So write PRDs that
need none of this and leave no decision open.

### How a PRD runs

A PRD runs as `sm` on the mission named by `agentType` (default `dev-lead`; the validate PRD uses `validator`). The dev-lead mission runs orient (read `# Files`) → red (a failing test) → build → finish
protocol, which the scheduler appends: review → verify the `# Gate` commands → commit exact
paths → verdict line.

### The validate PRD

End every plan with exactly one validate PRD:

1. `agentType: "validator"`, `tag: "build"`, slug
   `validate-<short-plan-name>`. Its title is the plan goal shown on the Scheduler card, so
   write it as `Validate: <plain-language goal>`.
2. `dependsOn`: every other slug in the plan. Past the cap of 100, only the sinks (PRDs nothing
   depends on). Why: `dependsOn` is walked transitively.
3. Goal: the plan's slugs and titles.
4. Criteria: one per PRD, citing it by slug
   (under `$SM_PROJECT_ROOT/session-manager-operations/scheduler/epics/<epic-id>/`; find it by
   slug under prds/ or prds-archived/, possibly a timestamped subfolder. Why: runtime namespaces such as `session-manager-operations/scheduler/` carry their own `.gitignore`
   (runtime-ops-namespaces-self-ignore), so they are never in the validator's job worktree. The last: write
   `session-manager-operations/plan-records/<epic-id>/<validate-slug>.md`, relative to the repository root
   (`git rev-parse --show-toplevel`), not to any subdirectory you `cd`'d into to run a gate. Never
   commit it; the scheduler copies it to the main checkout.
5. Notes: "Work as the validator mission — the procedure is your system prompt." and a line
   `Base: <sha>`, the SHA from step 11.
6. `gate: ["none"]`; `files`: the record path
   `session-manager-operations/plan-records/<epic-id>/<validate-slug>.md`. It is never committed:
   the API declares the PRD artifact-only. Why: the validator re-runs each PRD's gate
   itself, and a REFUTED PRD is still a successful validation.

A per-run record from any other PRD (ship, deploy, audit) also goes under
`session-manager-operations/plan-records/<epic-id>/`; never name a git-ignored ops path in `files` to get it force-added.

The validator returns a checked JSON verdict (`VERIFIED` or `REFUTED` with a reason, per PRD). The
scheduler saves it as `session-manager-operations/plan-records/<epic-id>/<validate-slug>.verdicts.json`, and
`GET /admin/epic` serves it as `verdicts`. Queue the validate PRD in the same `scheduler_create_prds` call as the plan (its `dependsOn` may name that call's entries); with single creates it goes last: in a single `scheduler_create_prd`, `dependsOn` accepts only slugs that already exist. The
scheduler sends no per-PRD validation prompt. When the Epic has no pending or running PRD for
`SM_EPIC_SETTLE_SECONDS` (default 120), it queues one `validate-sweep-*` validator for completed
PRDs no validator checked (a large sweep becomes several sweeps in turn), then sends one PLAN SETTLED digest. PRDs held on a precondition, PRDs waiting on another Epic's unfinished PRD, and validators waiting only on those, do not hold back the digest, which lists them. Several validators in one Epic
are fine: each runs headless.

Missions ship with the app, so `agentType: "validator"` is always accepted. The validator never edits code and never checks its own work; never write the record yourself.

## Phase 2 — track to done

The scheduler heals most parks itself:

1. Verdict-line parks (verdicts no_verdict_sentinel,
   abandoned_background_task) complete on their own once the conditions in PRD_AUTHORING.md
   §13 hold.
2. Stray-checkout parks (the main checkout was on another branch) are re-landed onto the base
   branch ref without touching the checkout.
3. needs_review notices are held and grouped per Epic and cause. One notice is sent only when
   the ladder gives up or the hold time ends: 4 hours by default (`SM_REVIEW_NOTICE_HOLD_MINUTES`),
   or 20 minutes when the stopped job is all that holds up its session. A job the scheduler will
   still retry by itself keeps the long hold.

Rules:

1. Do not poll, re-verify each PRD, or arm ScheduleWakeup or a loop. Finished PRDs arrive as
   check-in events; leave them alone.
2. Do not re-queue or reset on a single park or a rate-limit pause. Why: the scheduler may
   still heal it; a duplicate races the healed run.
3. Act only on these signals:
   1. **A grouped scheduler notice** (needs_review). Read each file on its `Reports:` line. For
      each PRD on its `PRDs:` line, take the first case that fits:
      1. It is skipped and the plan's validate PRD has not run yet: do nothing. The validator
         reports it, and the fix wave covers it.
      2. Its spec is wrong: fix it with `scheduler_update_prd`, then call `scheduler_reset_job`
         (add `force: true` if it is skipped). Always edit first. Why: a reset job can start on
         the next tick. Fix `gate`, `files` and `acceptanceCriteria` through their validated,
         re-rendered fields; use a full body replacement only for prose.
      3. Its spec is right: call `scheduler_reset_job` (add `force: true` if it is skipped).
      4. Another PRD or a human already did the work: confirm it in the tree, then call
         `scheduler_archive_prd`. Archiving marks it completed and frees the PRDs that depend on
         it.
      A parked validator arrives this way too.
      Never relay a question to the human: resolve every PRD through cases 1-4, making the
      safest reasonable choice, and report it. Why: queued work runs with no questions asked.
   2. **A PLAN SETTLED digest.** Read the validator records it names. A `REFUTED` PRD, or a
      finding at any severity (Critical, Important or Minor), means a fix wave: one `behavior`
      or `wire` PRD per finding plus a new validate PRD. A finding with nothing to fix gets a
      one-line close reason in the report instead. Never fix inline. Every fix PRD sets `fixes: [{ prd, missKind, reason }]`,
      one entry per PRD it repairs, including a PRD a validator `VERIFIED` whose bug was found later
      (an escape). Why: escapes are counted from `fixes`. The new validate PRD has one criterion per fix
      PRD and one per PRD the earlier validator marked `REFUTED`, each cited by slug. Why: a
      refuted PRD blocks its Epic until it is verified itself or every later repair of it is
      verified; `fixes` is what links a repair to it. A PRD marked
      `REFUTED` again after its fix wave, on the same criterion, gets no third fix wave: put it
      under Needs you (rule 6) with the validator's reason and what was tried. If the owner accepts the
      result as it is, record that with `sm_set epic.accept_refuted` (`prd`, `note` = the owner's reason);
      never without the owner's word. Why: a second miss means the plan is wrong, and another wave would repeat it. A Not validated list means validate exactly those PRDs here. All
      `VERIFIED` with nothing open means Done: write the final report.
   3. **A PLAN REVIEWED digest.** Apply amendments via `scheduler_update_prd`, give a one-line
      reason per rejected finding, then release with one `scheduler_release_plan` call
      (`rereview` only after a block, once). Each finding under `Already landed` becomes a fix
      PRD or a one-line close reason.
   4. **A `PRECONDITION HOLD` notice** is not a park or a fix-wave trigger. Do nothing — no
      reset, no edit, no fix PRD; the scheduler re-checks on its own, also after the session
      closed. State what is missing in the report. A pass is recorded on the closed session, and a
      'done' reply it owes is sent once no wait is left. A failure, or a wait past its last date,
      reopens the session with a PLAN SETTLED digest: act on it as signal 2. For a wait that ran
      out, set a new `waitUntil` and reset the PRD, or close it with a reason.
   5. **A handled-report note.** While this chat was idle, a fresh session may already have handled a
      digest or done reply, and queued PRDs you did not. Your next turn carries a note of what it
      did. Do not repeat that work, or act on a report the note says is still being handled.
4. **Done** = the latest validator marked every PRD `VERIFIED`, including each PRD an earlier
   validator refuted, every finding at every severity is fixed or closed with a reason, and its record exists in the main checkout's
   `session-manager-operations/plan-records/<epic-id>/`.
   Never "done with caveats": a REFUTED PRD gets a fix wave, or a Needs you entry after its second.
   **Outside waits count as done.** When the only unfinished PRDs are held by their own `preflight`,
   or wait only on such PRDs, write the final report now; never wait for them. The session then
   closes by itself. These keep it open: any other unfinished PRD, a question or Needs you, a
   busy chat, an unread report, a refuted or unchecked PRD that no waiting validator covers,
   uncommitted edits, or a branch that does not merge.

### Final report

1. **Landed:** each PRD slug and its commit; the validation record path (it exists in the main
   checkout's `session-manager-operations/plan-records/<epic-id>/`).
2. **Decided:** each choice you made instead of asking, with a one-line revert.
3. **Queued:** side plans and later waves still to run, by slug. They finish without the human.
4. **Scheduled:** what fires on its own later, its trigger and, for a held check, its last date. Say that
   the check still runs after the session closed: a pass is recorded there and an owed 'done' reply is
   sent; a failure reopens the session with a PLAN SETTLED digest. A reply owed to another project after a release is a
   `feedback_reply` with `release.commits` (the work's commits) whose message writes `{version}`; never hand-type a version.
   On an app newer than 0.142.0, send it at once with `deliverWhen.appVersionAbove` = `admin-api.json` `appVersion`:
   it sends itself once a release whose tag contains the commits runs, even if this Epic is closed. On 0.142.0 or older,
   queue a held release check PRD and send the reply live, with `release.commits`, at its PLAN SETTLED.
5. **Needs you:** only steps rule 6 allows, including a PRD refuted twice, one exact action each. Omit it when empty.
   In a turn the scheduler started, also put the step on Home with `sm_set epic.needs_you`; one note per session, a new one replaces it.

Expected API warnings and skipped optional steps are not reported.

## Never

- Write a PRD by hand, or anywhere the API does not. data/prds/, docs/prds/,
  `~/.claude/session-manager/scheduled-plans/prds/` and the retired flat
  `session-manager-operations/scheduler/prds/` never run.
- Combine unrelated features in one PRD.
