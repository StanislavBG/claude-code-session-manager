<!-- PRD_AUTHORING.md v46 -->
# PRD Authoring Guide — Scheduler Safety Rules

Rule: every PRD you queue follows the rules below.
Why: two real stuck jobs (fizzpop poll-hang, etch-engine post-AC overrun) cost hours of wall-clock time and real money.

Before queueing, run the §14 checklist at the bottom. It is last on purpose — check it last.

---

## §1 Bounded waits, never unbounded polls

Rule: every `until`/`while` loop that polls a network call or external state needs a hard iteration cap. On exhaustion, print a diagnostic line and move on — never spin forever.
Why: `106-fizzpop-publish` polled `curl .../health | jq .uptime` for a value that could never drop (a static-content deploy doesn't restart the API). It hung 2h47m until the 4h watchdog killed it.

Pattern:
```bash
for i in $(seq 1 20); do
  if curl -sf https://example.com/health > /dev/null; then
    echo "live (attempt $i)"; break
  fi
  echo "waiting ($i/20)..."; sleep 15
done
# Continue regardless — the smoke test (§3) catches a real failure.
```

Recommended cap: 20 × 15s = 5 min for HTTP polls. Never use an uptime/restart signal to detect a static-content deploy — check the actual URL that should be live.

---

## §2 Stop at the acceptance checklist

Rule: once every acceptance-criteria line is checked, follow the finish protocol (§11) and stop. Do not add polish, fixtures, or "while we're here" work that isn't an AC line.
Why: `112-etch-engine` declared success at 17:44 UTC, then ran an unbounded fixture search until a user killed it at 20:28 — 2h44m of token burn on work no AC line asked for.

Executor: if more work seems valuable, add one `Follow-up: <one line>` trailer per item to the commit message. Do not do it, and do not queue it. Why: only the planner queues work.

---

## §3 Verify with a real test, not a spin-wait

Rule: after a deploy, migration, or build step, run a command that exits non-zero on failure (`curl -sf`, `npm test`, `tsc --noEmit`).
Why: a poll that waits for a condition hides the real error; a test command shows it.

```bash
curl -sf https://example.com/projects/foo/ > /dev/null \
  || { echo "smoke test FAILED: foo not reachable"; exit 1; }
```

---

## §4 Bound search and generator loops

Rule: when you iterate a search space (fixtures, seeds, brute force), the acceptance criteria must state the max attempts. On exhaustion, print a HALT line and exit 1 — never loop past the stated bound.
Why: the same etch-engine loop (§2) had no bound in its AC, so nothing told the executor when to stop.

```ts
for (let seed = 0; seed < MAX_SEEDS && !found; seed++) { /* ... */ }
if (!found) {
  console.error(`HALT: exhausted ${MAX_SEEDS} seeds without a valid fixture`);
  process.exit(1);
}
```

---

## §5 Frontmatter

Rule: every PRD needs these fields.
1. `title` — one line, plain English.
2. `cwd` — the Epic's project root, as an absolute path or `~/…`. The API always sets it to the Epic's project, whatever you pass. To work in another project, open an Epic in that project. The folder must exist when you queue.
3. `estimateMinutes` — optional; omit it. A run without one gets its mission's `defaultEstimateMinutes`, else the 45-minute floor. Pass one only if the run legitimately needs longer. For a mission loop the limit counts per round (3 times the estimate, up to 180 minutes): set one when a round (long renders, builds) can take over 45 minutes. Why: if round 1 runs out of time, the PRD parks as `needs_review` until it is reset. `dev-lead` and `validator` are missions that ship with the app; a project may add its own in `.claude/missions/`. A validator with no estimate is sized from the gates it must re-run. Most PRDs take 5–10 minutes (§8).

`parallelGroup` is deprecated and ignored. `dependsOn: [<slug>, ...]` is the only ordering primitive.

`planId` is written by the API, never by you. It groups PRDs into the plan (wave) they belong to: an `append` PRD, or one with an explicit `dependsOn`, inherits the `planId` of the PRD it attaches behind; a fresh PRD mints a new one. The Scheduler groups a plan card as a validate PRD (slug `validate-*`) plus everything it depends on, titled by that PRD's title.

Records: a validate PRD's record, and the ship/deploy record of a release or deploy PRD, is written to `session-manager-operations/plan-records/<epic-id>/<slug>.md` — machine-local runtime state the scheduler copies to the main checkout and prunes `planRecordsDays` after the Epic completes. A record is never committed and never force-added (`git add -f`); don't list it in `# Files` or a commit step. Why: records used to be committed under `reviews/validation/`, and they piled up in every project with no cleanup.

Rule: a PRD that must call a tool marked `irreversible`, `money` or `public` names it in `riskTools` on `scheduler_create_prd` (at most 20 rules, the marks' syntax, e.g. `["Bash(npm publish:*)"]`). Name only what the work needs; a Task can never be cleared.
Why: the headless job's guard-tool-risk hook refuses an uncleared marked tool. Marks, lookup order and limits: Session Manager's `session-manager-operations/architecture/tool-risk.md`.

Artifact-only PRDs (`deliverable: artifact` + `artifactPaths: [...]`) — use this ONLY when every deliverable is a file the repo deliberately git-excludes, so "no commit" is the correct outcome, not a miss.
1. Every artifact path is listed in `artifactPaths` and is relative, never `..`.
2. Each file must be non-empty and written during the run window — the verifier stat-checks it on disk.
3. The tree must still end clean. A declared artifact excuses the missing commit, not a stray tracked edit.
4. Both fields are required together — passing one without the other is refused.

Rule: a PRD whose truthful outcome is no commit (publish, live migration, probe) must declare `deliverable: artifact` with `artifactPaths` naming a git-excluded output it writes during the run, such as a built file in a gitignored folder. A PRD that lands no commit and makes no declaration parks in `needs_review`.
Why: burrow PRD 1897 ended completed with its commit dropped, because a tracked path counted as proof the work had shipped.

Why: PRD `816-prepare-157-copy-citation-extras-patch` wrote its patch into a git-excluded folder with no way to declare that, and parked `needs_review` twice.

---

## §6 Gate and files

Both fields are required in every `scheduler_create_prd` call.

### gate

1. 1–10 commands. The scheduler re-runs them, in order, after the executor finishes. Each must exit 0.
2. Start each `&&` step with `timeout <seconds>`, for example `timeout 300 npm test && timeout 120 npm run lint`. Why: a command without a timeout can hang the run.
3. Join steps inside one entry with `&&`.
4. The scheduler runs gate commands without a shell, so shell syntax is refused. Outside single quotes, do not use `|` `<` `>` `;` `&` (only `&&` between steps), backticks, `$`, `\`, `*`, `?`, `[`, `]`, `(`, `)`, `{`, `}` or `!`. Inside double quotes, `$`, backticks and `\` are refused too.
5. Do not start a word with `#` or `~`, and do not put `~` right after `=` or `:`. `HEAD~1` is fine.
6. Put text with these characters inside single quotes, for example `rg -n 'a|b' src/`. A check that needs a shell belongs in a test file that the gate runs.
7. Keep each entry on one line, at most 500 chars, with plain spaces between words.
8. Use `["none"]` only for docs or config with no runnable check. Write exactly `none`. Never mix `none` with commands.
9. Put `NAME=value` words before `timeout`, never after it, for example `CI=1 timeout 300 npm test`. A leading `TMPDIR=$(mktemp -d) ` is allowed but not needed: the scheduler gives each gate its own TMPDIR.
10. A gate command must not create or modify tracked files; write outputs to the per-gate TMPDIR or a gitignored path. Why: a dirtied tree fails the clean-tree check.

### files

1. 1–50 repo-relative paths. A folder ends with `/`.
2. No absolute paths, no `~` at the start, no `..` or `.` segments, no `*` or `?`, no `\` or backticks, no leading `-`. Use `/` between folders.
3. The scheduler never runs two PRDs with overlapping files at once (held as `files-overlap`); `dependsOn` is for real output or order dependencies only.

### preflight

Optional. One read-only command in gate syntax (every §6 gate rule applies; one line, at most 500 chars, never `none`), run without a shell for at most 60 s. Exit 0 = the precondition holds.
Rule: declare it on a PRD whose work needs an external state a person controls — a store agreement, billing, DNS, OAuth consent, a device. While it exits non-zero the scheduler holds the PRD `pending` and re-checks on its own; the hold is described in Session Manager's `session-manager-operations/architecture/scheduler-operations.md` §4b.
Rule: the executor still ends `SCHEDULER_VERDICT: FAIL` naming what is missing when it meets the missing state; a red preflight at that point reroutes the run to the hold instead of a park.
Rule: no shell runs it, so it cannot `source` a file, and Node's `--env-file` expands no variables (`$HOME` stays literal). Write absolute paths, or put `NAME=value` words before `timeout`; an environment variable wins over the file's value. The scheduler sets `TMPDIR` itself and drops a `TMPDIR=` word.
Rule: a blocker no API can read (an agreement accepted only in a web console) can still be held: check a marker file whose path names the step, e.g. `test -f /abs/path/apple-paid-apps-agreement-accepted`. The PRECONDITION HOLD notice prints the command, so that path is what tells the person what to do.
Rule: with every `preflight`, set `waitsFor` and `waitUntil`.
1. `waitsFor` — one plain line, at most 200 characters, saying what the PRD waits for, e.g. `the 0.166.0 release`. Why: a person can read it; the command alone often does not say it.
2. `waitUntil` — the last date it may wait, as `YYYY-MM-DD`, at most 180 days ahead. Pick the date after which the work is no longer worth waiting for. The default limit and what happens at the last date are in the same §4b.
Why: a human-only blocker used to park `needs_review` and spend the recovery ladder on work no model can do.

### What the API writes

The API writes the frontmatter and renders two body sections from the fields above: `# Files` (right after `# Acceptance criteria`) and `# Gate` (after `# Out of scope`, before `## Engineering standards`). Do not write those two sections yourself. Do not put a gate fence (three backticks + `gate`), a `# Gate` heading or a `# Files` heading in any text field — the API rejects that. For `["none"]`, the Gate section says the PRD has no runnable check and to verify each AC line by reading the files, with the fence holding the single word `none`.

### Acceptance criteria

Plain, checkable statements. Commands go in `gate`, not in the criteria.

---

## §7 Self-containment

Rule: the PRD body is the executor's entire context — it runs as `claude -p "<body>"` with no conversation history. Include exact file paths, signatures, library versions, and any sibling PRD not to duplicate. Never write "the conversation" or "the design doc" — if the executor would need to search for an answer, put the answer in the PRD.

A short Epic-context digest is prepended automatically for orientation only — never load-bearing; write the body as if it won't be there.

The executor can't ask you anything: no `ScheduleWakeup`, Cron, Monitor, `AskUserQuestion`, plan mode, or worktree tools; background tasks are off (a `timeout` command is always on PATH — the app installs a shim on macOS). It must never stop to ask a question — it makes the safest reasonable call and reports it, so write the PRD so that call is obvious.

Worktree reach: every PRD runs in an isolated git worktree holding tracked files plus linked dependencies: `node_modules` (the root and each nested npm package's) is a worktree-local folder whose entries link to the main checkout's (scope folders and `.bin` are worktree-local folders of per-package links, so an install in the worktree replaces links, never main's packages), and non-uv `.venv`/`venv` is symlinked whole; pnpm projects (pnpm-lock.yaml) get a worktree-local `node_modules` installed offline from the store, and uv projects (uv.lock) get a worktree-local env built by an offline frozen `uv sync`, not a symlink. Why: a pnpm install through the symlink purged the main checkout's node_modules (Bilko-Game-Academy 2026-10-18). A step that needs gitignored runtime state (databases, downloads/, browser profiles, logs) or a live side effect must address the main checkout by absolute path (e.g. `$HOME/Projects/<repo>/...`), be artifact-only (a deliverable artifact + `artifactPaths`, no tracked edits), and `dependsOn` the PRD that lands its tracked edits. A project may declare `worktreeSetup` gate-syntax commands in a tracked `.session-manager.json` at the repo root; they run once per fresh job worktree and baseline scratch worktree, before the executor starts, with cwd = the worktree root (a project in a subfolder names it, e.g. `timeout 600 godot --headless --path game --import`). Setups run one at a time per project and are never skipped; they must write only inside the worktree (node_modules entries and non-uv venvs link into the main checkout). The outcome is the `[scheduler] worktree setup:` lines at the top of the run log plus `worktreeSetup` in the run's meta.json. Host crontab installs stay human-only (see §14).
Why: burrow PRD 1516 halted because its relative `.venv` python against downloads/fb-tracker.db, scripts/install-cron.sh and `pipeline-cron.sh --now` resolved inside the worktree (no runtime state; install-cron would bake a temporary worktree path into crontab), while sibling 1494 succeeded the same day using an absolute main-checkout path and artifact-only output. `scheduler_create_prd` warns on relative gitignored paths.

Live checks: A check against a running local service is an `http` criterion, run by the scheduler outside the sandbox. Its URL is loopback, or https on a public DNS name (port 443, no IP literal, no private-use suffix) for a public site. GitHub state is a `gh` criterion: read-only, run by the scheduler with the host's `gh`, GET only, path one of `/repos/OWNER/REPO`, `/repos/OWNER/REPO/pages`, `/users/USER` or `/orgs/ORG` (no query string, no `.`/`..` segment), e.g. `{ kind: 'gh', spec: { path: '/repos/OWNER/REPO', status: 404 } }`. An http criterion may sit on a judged PRD or on the validate PRD itself; both are run from the host at validator dispatch and stored in that PRD's outcome checks. `http` criteria are GET-only and send no credentials, so a bearer-authed route (Session Manager's own `/admin/*` routes) is never probed from a PRD gate, job step or criterion. The Epic's lead session (sm) probes it read-only at PLAN SETTLED, publishes the record with `artifact_publish`, and a validator criterion cites the record's `storedPath` and `sha256`; see [Authenticated admin routes](../../../session-manager-operations/architecture/scheduler-operations.md#authenticated-admin-routes).

Rule: gates never run `npm ci` or `npm install` — dependencies are already linked, so an install only slows the run.
Why: `npm --prefix web/feedback-widget ci` through the old whole-folder link emptied the main checkout's web/feedback-widget/node_modules (session-manager, 2026-11-24).

Rule: a job's processes never outlive it — the group sweep at exit, the job scope stop (systemd) and the 5-minute leftover sweep (Linux) stop anything it started, so `nohup` or `&` does not daemonize. Anything that must keep running goes to a service manager (systemd unit, cron), never `nohup` or `&`.
Why: finished jobs left dev servers running for days, holding memory and ports.

### Job sandbox limits

Rule: jobs under the OS sandbox (missions dev-lead and validator, any `osSandboxRequired` environment) must not depend on any of these:
- Bash writes under `.claude/` are refused (no `git mv`, `git rm` or `rm` there). **Any** write to `.claude/agents/`, `.claude/commands/`, `.claude/skills/`, `.claude/hooks/` or `.claude/settings*.json` is refused too, including by the Edit and Write tools (CLI mandatory write protections). A PRD must not list those paths in `# Files`; the Epic's lead session (sm) edits them inline, outside the job sandbox. Why: PRD 4704 (2026-11-26) asked for an Edit on `.claude/agents/` and all three calls were denied.
- AF_UNIX socket bind/connect is refused (`Operation not permitted`).
- `/tmp` is read-only; only `$TMPDIR` (the job's private dir) is writable.
- Bash network reaches only the environment allow-list (kind `network-allowlist`), and `gh` has no credentials in a job (kind `credential-denied`). Check public sites and GitHub with `http`/`gh` criteria instead; a host grant is a human edit of the project environment file, never a PRD field.
- Writes outside the environment's write roots (e.g. a live data store) are refused (`EROFS`) and classified as an environment limit (`outside-write-roots`); `.claude/environments/` is unwritable from jobs, and an auto-fix that changes it is not landed. A live-data operation is lead-inline work for the Epic's lead session, never a PRD that widens the sandbox.

Gates must not run tests that open Unix sockets or hardcode `/tmp` — run those outside the job, or mark them skipped in the gate.
Why: the CLI sandbox protects `.claude/` config dirs even inside the worktree write root; Self PRDs 1326 and 1313 parked on exactly this.

---

## §8 Scope sizing — target ≤10 min, ceiling 15

Rule: one PRD is ≤10 wall-clock minutes of work. If you project more than 15, split it into sequential PRDs and link them with `dependsOn`.
Why: 2026-09 data put wall p50 at 7.8 min, with 60% of runs ≤10 min — authored estimates ran 4× too high.

Exception: a mission loop (a PRD with the `mission` field, for a piece someone has to look at) is exempt from these time limits and from /develop's 3-file limit. Its size is bounded by the brief's `maxRounds` instead. Do not split one look into several PRDs to fit; do keep the plumbing out of it, as ordinary PRDs. Why: one session has to keep improving the same piece, round after round. When to choose one and how to write its brief: the /develop skill, section "Task or mission loop".

e2e and publish work is the long tail: shard test suites to one spec per PRD. Never run a full suite, or an endpoint-polling publish, in a single PRD (see §1/§3). A gate scopes to the PRD's own test files (`npx vitest run <path>`), never `npm test`, `npm run test:unit` or a bare `vitest run`; `scheduler_create_prd(s)` and `scheduler_update_prd` warn on that shape for non-validator PRDs. Why: PRD 5384 (2026-12-05) ran full suites in gate, criteria and validator at once, pinned 14 cores and held the machine's queue.

---

## §9 Failure surfacing

Rule: when a step fails, print one diagnostic line and exit 1. Don't swallow errors with `|| true` unless the failure is genuinely non-fatal — say why inline when you do.
Why: a clean failure is worth more than a 15-minute silent retry loop; the scheduler marks the job `failed` and the investigator reads the log.

```bash
npm test || { echo "HALT: npm test failed — see above"; exit 1; }
```

Note: a `rateLimited` exit-1 is the scheduler's own benign auto-pause (it resumes at the next 5h reset) — don't engineer retry logic for it.

Note: `HALT:` in a script's output, a PRD, or a report is plain text to the scheduler. Only the verdict line decides the outcome; a report line that starts with `HALT:` re-queues the job only when the report has no `SCHEDULER_VERDICT` line. Why: the verifier used to match `HALT:` anywhere in a report, so finished PASS runs that only described a tool's failure path were re-queued and parked (Rabbits-Game `163-attack-scorecard`, 2026-10-24).

---

## §10 Negative-assertion checks must exit 0 on the clean case

Rule: a check that asserts something is ABSENT must exit 0 when it's absent. Write it as `if <detector>; then echo HALT...; exit 1; fi` — never leave the no-match path carrying the non-zero exit.
Why: `grep` exits 1 when it finds nothing. PRD `62-x-trader-doctrine` cleaned up correctly, but its sanity `grep` for a banned phrase found nothing, exited 1, and the gate command itself failed on a clean tree.

```bash
if grep -rniE "banned phrase" path/; then
  echo "HALT: banned phrase still present"; exit 1
fi
echo "clean"
```

Applies to `grep`, `rg`, `diff` (exits 1 on any difference), and any custom detector.

---

## §11 End green

Rule: order the run so the acceptance/test gate is the LAST command. Run any intentionally-failing step (a TDD red test, an expected-nonzero probe) EARLY, and capture its output (`2>&1 | tail`).
Why: the last command's result is the run's real outcome; a red step left at the end hides whether the work is green.

```bash
# RIGHT — red demo first and captured, green gate last
timeout 120 python -m pytest tests/test_repro.py::test_bug 2>&1 | tail -3 || true   # expected red
# ... implement the fix ...
timeout 300 pytest -q   # LAST thing the run does
```

The scheduler appends a finish protocol after your PRD's own steps — you never write it: review, then the `# Gate` commands (§6), then commit only the exact paths you created or changed for this PRD, then the verdict line — `SCHEDULER_VERDICT: PASS` once the gate is green and the commit landed (an artifact-only PRD, §5, lands no commit by design and prints `PASS` once the gate is green and the tree is clean), else `SCHEDULER_VERDICT: FAIL <one-line reason>`. Never print `PASS` on a red gate.

---

## §12 Queueing PRDs from external automation

Decision: is the session-manager app running on this machine right now?
- Yes → call the `scheduler_create_prd` MCP tool, with the usual fields (`title`, `cwd`, `sourcePromptId`, `goal`, `acceptanceCriteria`, `implementationNotes`) plus `gate` and `files` (§6).
- No → stop. Ask the human to start the app, then call the tool again. Never write the PRD file by hand: the scheduler quarantines a file the API did not write, and it never runs.

It only works while the app is running — closing it removes the admin port/token, and the call fails with `session-manager app is not running (admin API unreachable)`.

---

## §13 A parked job may resolve itself now

Rule: if a job parks `needs_review` with verdict `no_verdict_sentinel` or `abandoned_background_task`, do nothing first. The scheduler re-runs the gate on its own and completes the job once the gate is green, the commit is on HEAD, and the tracked tree is clean.
Why: those verdicts mean the run ended without a clean verdict line, not that the work was wrong.

Rule: a park caused by a DIFFERENT actor already finishing the same objective (a sibling PRD, a human) does not self-heal this way. Why: the job has no landed commit of its own. Confirm in the tree that the work is really done, then call `scheduler_archive_prd` with the slug. Archiving marks the job completed and frees the PRDs that depend on it. Never hand-edit `queue.json`: the scheduler and the watchdog both write it. Archiving clears a stale label; it does not fix a real bug.

Rule: a no-commit PASS (`pass_no_commit`) completes only when the run's own commit is found (in its HEAD range, CLI-recorded, or named in its transcript and on HEAD), a prior commit of the same slug landed, or a commit on a Files path is attributable to this job (its branch or slug in the message); path overlap alone never counts. Otherwise it parks.
Why: a tracked path existing is not proof this PRD's work shipped.

---

## §14 Pre-queue checklist (the litany)

Before queueing a new PRD, verify each of these:

- [ ] **§1 Bounded waits:** every poll loop has a `for i in $(seq 1 N)` cap ≤20 iterations; no uptime/restart signal used to detect a static-content deploy.
- [ ] **Every command bounded:** every test/build/deploy command is wrapped in `timeout` (typecheck/unit 300s, e2e 120s, `curl --max-time 15`).
- [ ] **§2 No bonus work:** the AC list is the only source of work.
- [ ] **§3 Verify, don't poll:** every deploy/migration step is followed by a test command that exits 1 on failure; the AC test command ran green once before you declare done.
- [ ] **Traceable criteria:** every criterion must be checkable after the run from the tree, a commit, or a read-only probe (registry, API, file); run-time steps such as printing probe output or a value seen mid-run belong in the run report, not in a criterion. Why: the 2026-11-21 release fix plan (3240) had process claims as criteria, and its validator could not verify them.
- [ ] **§4 Bounded generators:** any search/seed loop has an explicit max and surfaces failure on exhaustion.
- [ ] **§5 Frontmatter:** `title`, `cwd` (exists on this machine); `estimateMinutes` omitted (optional); `dependsOn` used for ordering, not `parallelGroup`.
- [ ] **§6 Gate and files:** `gate` follows every rule in §6 (or is `["none"]` alone); `files` is 1–50 repo-relative paths, no overlap with a concurrent PRD.
- [ ] **§7 Self-contained:** no reference to "the conversation" or outside context; paths/identifiers inline; clean UTF-8, no NUL bytes (`grep -qP '\x00' file && echo BAD`).
- [ ] **§7 Worktree reach:** no relative path to a gitignored file; live-run steps use absolute main-checkout paths in an artifact-only PRD. Why: the job worktree has no gitignored runtime state, so relative paths fail or bake a temporary path into host config (burrow 1516).
- [ ] **§7 Job sandbox limits:** no gate or step uses Bash writes under `.claude/`, Unix sockets, or hardcoded `/tmp` (see [Job sandbox limits](#job-sandbox-limits)).
- [ ] **§7 No installs:** no gate runs `npm ci` or `npm install`. Why: dependencies are linked; an install through a link emptied the main checkout's web/feedback-widget/node_modules (2026-11-24).
- [ ] **Remote state via criteria:** no gate or step runs `gh` or `curl` against GitHub or a public site; use an `http` (public https) or `gh` criterion.
- [ ] **No authed loopback probe:** no gate or criterion probes a bearer-authed loopback route (`/admin/*`); `http` criteria are GET-only with no credentials. Why: release checks 4539 and 4337 prescribed one and ended silent_no_op.
- [ ] **§8 Scope:** targets ≤10 min, ceiling 15; e2e/publish sharded to one spec per PRD.
- [ ] **§9 Failure surfacing:** errors exit 1 with a diagnostic line; no silent `|| true`.
- [ ] **§10 Negative assertions:** every "should find nothing" check is inverted to exit 0 on the clean case.
- [ ] **§11 End green:** the gate runs last; any intentional failure runs early and is captured.
- [ ] **Gate baseline:** every gate command ran green once at HEAD in the main checkout; a red suite is scoped to the PRD's own test files and the PRD notes say why. Why: a gate already red on base parks as `sentinel_fail`.
- [ ] **No human-only gates:** no gate or criterion needs a human or the passage of time (cron install, live post wait, live payment, dashboard action); keep them out of the PRD at authoring time; an executor that meets one ends `SCHEDULER_VERDICT: FAIL` naming what is missing. Why: no executor can pass them.
- [ ] **§6 Preflight:** a PRD whose work needs an external state a person controls declares a read-only `preflight` (exit 0 = precondition holds) with `waitsFor` (what it waits for) and `waitUntil` (the last date it may wait); every other PRD omits all three.
- [ ] **No interactive AC:** no criterion asks to launch the app, click through, capture a screenshot, run under xvfb or open a browser. Why: a headless run stalls on a rendered frame and is SIGTERM'd uncommitted; recommend manual visual confirmation in the report instead.
- [ ] **Contract consumers gated:** a PRD that changes a return shape, IPC payload or remote contract greps `tests/` (and `src/**/__tests__`) for every spec using it and puts each in its gate and files. Why: scoped gates let other specs go red unseen until the release gate.
- [ ] **Doc links gated:** a PRD that adds, moves or renames a markdown file runs the project's doc-link check in its gate when the project has one (in session-manager: `timeout 120 npm run lint:docs`). Why: PRD kit-cast-playbook added `src/main/lib/demo-video-kit/cast.md` with only the kit tests in its gate, so the orphan doc landed on 2026-11-23 and turned lint:docs red for the next PRD.
- [ ] **Size budgets gated:** a PRD that edits a file the project caps by size runs that cap's check in its gate when the project has one (in session-manager: README.md gates `timeout 120 npm run lint:readme`). Why: PRD 4105-web-remote-label-leftovers edited README.md with only lint:docs and typecheck in its gate, so README.md reached 24,026 bytes on 2026-11-24, over its cap, and npm run lint turned red for every later PRD.
- [ ] **Gate purity:** a gate command must not create or modify tracked files; outputs go to the per-gate TMPDIR or a gitignored path. Why: a dirtied tree fails the clean-tree check.
- [ ] **Plan-review checklist** (the independent reviewer checks each queued PRD; check them yourself first): every criterion is provable from the tree or a read-only probe; a failure path is covered; one edge case is covered; no criterion is vacuous because a sibling PRD already satisfies it; every `dependsOn` is real (the PRD needs that PRD's output); the gate is green at base; a live-behavior change has an `http` criterion; a doc PRD depends on the code PRD it describes.
