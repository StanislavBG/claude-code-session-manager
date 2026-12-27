# Prompt sessions (Epics) — session-manager

This folder is the durable store for **Epics** — the app's term for a `PromptSession`: one
top-level unit of work, promoted to its own independent Claude session (`claudeSessionId`,
never shared with or derived from any Terminal tab's `sessionId`). Chat and Terminal are two
views over that one session; the Epics list is the user's list of tagged sessions they iterate
in. See `CLAUDE.md`'s "Domain model (TAB / EPIC)" section for the full hierarchy this folder sits
under.

## Storage layout

```
session-manager-operations/prompt-sessions/
  active-index.json          — every Epic in this cwd that is 'proposed' or 'active'
  <archiveId>.json            — one archive file per COMPLETED Epic. Two id conventions coexist:
                                 the promptSessionId itself (e.g. psess-ms9x7241-9.json) for
                                 older/human-minted Epics, and a slug derived from the Epic's
                                 goal text (e.g. builder-check-git-vs-the-published-package-for-t-7fe0df63.json)
                                 for others. Both are valid archive filenames; readers must not
                                 assume one shape.
  attachments/                 — pasted images referenced from an Epic's goalText/openingPrompt
  transcripts/                 — durable per-Epic transcript store (promptSessionTranscript.cjs)
```

Path helpers: `promptSessionActiveIndexPath(cwd)` and `promptSessionArchivePath(cwd, id)` in
`src/renderer/state/promptSessions.ts` are the single source of truth for both — don't
reconstruct these paths ad hoc.

## Retention policy

This namespace holds three growing, unbounded categories. Unlike `scheduler/prds-archived/` and
`feedback/archived-*/` (both settled by PRD 948 as "keep indefinitely"), none of the three had a
stated answer before this section — each gets one now, and each is allowed to differ.

### Archived Epic JSON files (top level, `<promptSessionId>.json`)

**The JSON is slim; the transcript lives in a gzip sidecar.** An archived Epic is still the durable
audit record of what was asked and what the session did (`events`), but its full transcript is no
longer embedded. On archive, the transcript is written to
`prompt-sessions/transcripts-archive/<epicId>.jsonl.gz` (`lib/epic/archivedTranscript.cjs`) and the
Epic JSON stores a `transcriptRef` pointing at it. **Archived transcripts are always kept**
(fixed policy, not configurable — the gzip sidecar may be the only raw copy). The embedded `transcript`
field is **legacy**: older archives that still carry it are migrated to a sidecar on boot, so new code
reads via `transcriptRef` and never writes `transcript` inline. `hydrateArchived(cwd)` and
`reopenEpic` (`lib/epic/epicReopen.cjs`, which restores the transcript from this sidecar when needed)
still read these files; deleting one still destroys that Epic's history, so no
code prunes the Epic JSONs themselves. Knob: `ops-retention.json` (Settings → App → Ops data
retention) — see `scheduler/README.md`.

### `attachments/`

**Keep indefinitely, for now — but this is the namespace's best candidate for a future
time-boxed rule.** Pasted images are referenced by path from an Epic's `goalText`/`openingPrompt`,
including archived Epics kept indefinitely per above — deleting an attachment while its owning
Epic archive still references it would leave a broken link in an otherwise-permanent record, so
today's answer has to match the archive's. This is also the largest and fastest-growing category,
by a wide margin over the other two combined, and the one where "keep forever" is least
obviously right: images add little value once their owning Epic is old and unlikely to be
resumed, unlike the JSON archive itself. **Follow-up (out of scope here):** a time-boxed prune
rule for attachments belonging only to Epics archived past some age, with orphan-reference
detection so a prune never breaks a still-relevant archive — this needs its own Epic, opened by a
human, per `ops-maintenance-protocol.md`'s rule against unilateral file-age/size-based deletion,
not an ad hoc script.

### `transcripts/`

**Keep indefinitely.** This is `promptSessionTranscript.cjs`'s durable per-Epic transcript store —
the fallback source for an archive's `durableTurns` when the one-shot copy of the raw
`~/.claude/projects/.../<sessionUuid>.jsonl` came back empty (see the archive shape below). It is
also the smallest of the three categories today, and the plain-text/JSONL content compresses far
better than the image attachments above, so there is no size pressure forcing a different answer
yet. No code prunes these today, and none should be added without a proposed Epic if that changes.

## Required shape

### `active-index.json`

```ts
{
  sessions: Record<string, PromptSession>,
  events: Record<string, PromptSessionEvent[]>,
}
```

Intended contents: every **not-yet-archived** Epic for this cwd — i.e. `proposed` *and* `active`.
Completed Epics move to their own archive file (below) and drop out of here. Both writers agree:
`lib/epic/epicMint.cjs` (main) and `persistActiveIndex` (renderer) both keep `proposed` and `active`
rows for this cwd (gaps 1–3 closed by 2026-09 — see git history).

`PromptSession` (real fields, from `src/renderer/state/promptSessions.ts:10-40`):

```ts
interface PromptSession {
  id: string
  cwd: string
  goalText: string                       // the original top-level prompt; fixed for the Epic's life
  claudeSessionId: string                // independently minted (adopted when restoredSession), never shared with a SessionTab
  status: 'proposed' | 'active' | 'completed'
  createdAt: string
  completedAt: string | null
  resumedFromId?: string | null          // LEGACY: written only by the retired resumeArchived(); reopenEpic never sets it
  tag?: EpicTag                          // Epic-level MISSION (Tag Library), full closed 7-tag union — the "what"; absent = No mission
  openingPrompt?: string | null          // full first-prompt body, when it differs from goalText
  source?: EpicSource                    // which automated producer minted this Epic (absent if human-created)
  agentType?: string                     // Agent Library persona name chosen to run this Epic — the "who"; absent = None (named to match Claude Code's own agent_type/subagent_type vocabulary, not a new one)
  developLoop?: false                    // false = plain session: dev plugin off, no PRDs accepted, inline edits allowed; fixed for the session
  restoredSession?: true                 // literal true or absent, never false; set only by the New Epic mint given restoreSessionId: claudeSessionId adopts an existing CLI session of this project
}
```

`restoredSession` marks the one exception to minting a fresh `claudeSessionId` — see the
[domain model](../architecture/domain-model.md#hierarchy) for the adoption rule and why such an Epic
runs in the project checkout instead of a worktree.

`PromptSessionEvent` (`promptSessions.ts:86-99`) — one step in the Epic's
`prompt → prd_created → response → closed` chain, FK-linked via `causedByEventId` (must reference
the session's current *tail* event — a chain, not a tree; `null` only for the first event):

```ts
interface PromptSessionEvent {
  id: string
  promptSessionId: string
  kind: 'prompt' | 'prd_created' | 'response' | 'closed'
  causedByEventId: string | null
  at: string
  prdSlug?: string   // required when kind === 'prd_created'
  text?: string       // free-form payload (prompt text, response text, closing note)
}
```

### `<promptSessionId>.json` (archive)

Written once, at completion, by `markCompleted()`. `PromptSessionArchive`
(`promptSessions.ts:44-56`):

```ts
{
  session: PromptSession,        // status: 'completed', completedAt stamped
  events: PromptSessionEvent[],  // the full chain at the moment of archiving
  transcript: string,             // one-shot best-effort copy of the raw ~/.claude/projects/... JSONL
  archivedAt: string,
  durableTurns?: Array<{ role: 'user' | 'assistant'; text: string; at: string }>,
  // ^ populated from the transcripts/ store below, only when `transcript` came back empty
}
```

## Ownership

Sole writer per `src/main/lib/opsOwnership.cjs`'s `OWNERS` table: **`epics`**. Every write from
the renderer declares this writer id through the IPC payload (`config.writeJson(path, data,
'epics')`); `lib/epic/epicMint.cjs` writes `active-index.json` directly via `fs` for the same reason.

**Declared delegation** (`opsOwnership.cjs`'s `DELEGATIONS` table): the **`scheduler`** writer may
write `active-index.json` — and only that one file, at its top level — because the scheduler
appends `prd_created`/`response` events to the Epic that spawned a job
(`promptSessionEvents.cjs`) and mints/joins an Epic when a PRD is created (`epicMint.cjs`), both
in the main process with no renderer attached to do it as `epics` instead. No other file in this
namespace, and no other writer, is permitted — a write from anything else throws
(`assertOpsWrite`).

## Lifecycle

> **This section is the functional requirement for the Epic object's lifecycle.** It is the one
> place the states and their transitions are defined — do not restate them in PRDs, skills or
> other docs; link here instead. Where the shipped code does not yet match, that is called out
> inline as a **GAP** rather than silently documented as if it worked.

### The single status field

An Epic has exactly **one** status field, `PromptSession.status`, and changing it IS the
lifecycle. Nothing else — no second flag, no derived "is it started" boolean, no separate
approval record — may encode where an Epic sits in its life. Any surface that needs to know the
Epic's stage reads this field.

**There are exactly three states.** No fourth.

| Status | Meaning | Entered by | Spends tokens |
| --- | --- | --- | --- |
| `proposed` | Not started — the human opened the Epic (including a draft they saved or switched away from, still editable), or a cross-project finding was routed here, but it has not started. | One of the two declared mint authorities (`lib/epic/epicMint.cjs`'s `MINT_AUTHORITIES`), both going through `ensureEpic(..., { mintAuthority })`: the New Epic IPC handler (`lib/epic/promptSessionsCreateEpic.cjs`, `mintAuthority: 'new-epic-ui'`), or `src/main/lib/feedback-remote/crossProjectFeedback.cjs` (`mintAuthority: 'cross-project-feedback'`) landing feedback from another project | No |
| `active` | The Epic's session is running. It authors PRDs and receives scheduler updates. | Human presses **Approve & start**, or finishes the draft — the same transition | Yes |
| `completed` | Archived. The session and its transcript are kept, so **Resume / Reopen** can bring the same Epic back to `active`. | `markCompleted()` (also [by itself](#closing-by-itself)), or **Discard** on a proposal | No |

**There is no `draft` state.** A half-typed Epic is simply `proposed`: it has not started and has
spent nothing, which is exactly what `proposed` already means. "The human is still typing" and
"an agent is asking" need no distinction at the state level — both are *not started, awaiting a
human to commit*. Adding a fourth state to encode who authored it would put authorship in the
status field, where it does not belong.

### Every Epic is born `proposed`

`proposed` is the birth state for **every** Epic, whoever authored it. Nothing is ever created
directly as `active`. An Epic becomes `active` only by an explicit start transition — never as a
side effect of being created.

### The one way an Epic starts

There is one transition, `proposed → active`, reached by two equivalent human acts:

- **Approve & start** on an agent's proposal (`EpicApprovalBar`)
- **Submitting the first prompt** in the New Epic flow — giving it a title and starting prompt and
  hitting send IS the transition, not a separate kind of creation

Both must run one code path: send the Epic's `openingPrompt` (falling back to `goalText`) as the
first message of its own `claudeSessionId`. Today that is
`useChat.send({ tabId: epic.id, sessionId: epic.claudeSessionId, cwd, prompt: openingPrompt || goalText })`,
which is the behavior to preserve. An Epic can never begin two different ways. A restored Epic
(`restoredSession: true`) runs this same path, but its adopted session already has history, so the
opening prompt is sent as that session's next message (`planEpicSpawn` resumes it from the project
cwd) rather than its first.

### A `proposed` Epic is a minimal row, and is never erased

A `proposed` Epic needs only **`id` and `claudeSessionId`** (plus `cwd` and `status`) to be a
valid, durable row — an Epic reserved and ready to be spawned. `goalText`, `openingPrompt` and
`tag` may be empty and fill in later; they are not required for the row to exist or to persist.

This is what makes "no `draft` state" work without losing anything. The New Epic flow can mint the
minimal `proposed` row up front and fill fields in as they are typed: what is *not* persisted is a
separate draft **state**, not the Epic itself. There is still one birth state and one start path,
and a human Epic can be parked as a proposal indefinitely without being started.

**Human drafts.** A human parks unfinished work as this same `proposed` row, filled in as typed — no
new state, flag or field. `NewEpicCard`'s **Save draft** button saves it, and leaving the card
(switch-out) auto-saves it. `EpicsWorkspace` reopens it in the card's edit mode when
`isEditableDraft` (`src/renderer/lib/epicDraft.ts`) says so. Edits go through `updateProposedDraft`,
legal only while the Epic is `proposed`. **Start Session** is the one `proposed → active` transition
(see above); **Discard draft** is `markCompleted`. Title and objective become fixed when the
session starts, not when the draft is saved.

Because such a row is legitimate, **nothing about a `proposed` Epic is ever erased** — a
persister that cannot see a use for a sparse row must still keep it (`persistActiveIndex` keeps
both `'proposed'` and `'active'` rows for the cwd, per the storage-layout note above).

Once `active`, the Epic's session is what authors PRDs (via `scheduler_create_prd` / `chat:create-prd`,
carrying `sourcePromptId` = this Epic's id) and what the scheduler reports back into as
`prd_created` / `response` events on the Epic's chain. The Epic is the context root: PRDs are
never authored outside an `active` Epic.

### Persisted state vs. derived display

**Only the actual state may be shown as the Epic's state.** `status` is the only persisted
lifecycle value; anything else the UI computes is a *view*, never a state, and must never be
written back onto the Epic. Equally, nothing persisted may be silently recomputed — if a badge
says `proposed`, that is because the field says `proposed`.

Activity signals (is a run in flight, is it queued behind the session-slot pool, is it waiting on
an answer) are real and worth showing — but they are **not Epic state**. They belong to the
entity that owns them, and are displayed as that entity's status, beside the Epic's own.

### The three entities

The workflow has three objects, each owning its own properties. Keeping the boundary clean is
what stops one badge from meaning three different things.

| Entity | Owns | Purpose |
| --- | --- | --- |
| **EPIC** (`PromptSession`) | `id`, `cwd`, `goalText`, `openingPrompt`, `tag`, `status`, `createdAt`, `completedAt`, `resumedFromId` | The unit of work and the human gate. Its properties **control the session**: what it is about, where it runs, and what first prompt starts it. |
| **SESSION** (the claude session, 1:1 with its Epic) | `claudeSessionId`, attachment/view (Chat vs Terminal — mutually exclusive), running / queued / needs-input, queue position, model + effort, token usage, transcript, event chain | The thing that actually executes. Its properties **write the PRDs**. |
| **PRD** | `slug`, `title`, `cwd`, `estimateMinutes`, `dependsOn`, `sourcePromptId`, `sourceTabId`, `parallelGroup`, `tag`, and its queue-row `status` (`pending` / `running` / `completed` / `failed` / `needs_review`) | One dispatched piece of work, authored by a session and executed by the scheduler. |

A property goes on the entity whose lifecycle it shares. If a new field is needed to track or
display run activity, it goes on the **session**, not the Epic — an Epic outlives any one run,
and an Epic that is `active` says nothing about whether a run is in flight right now.

Gaps 1–3 closed by 2026-09 (see git history): `createPromptSession` only ever mints `'proposed'`
and takes the shared `proposed → active` transition, `epicDisplayStatus` no longer returns
`'draft'` for an idle `active` Epic, and `persistActiveIndex` keeps both `'proposed'` and
`'active'` rows for the cwd.

### Transitions in detail

1. **Proposed** — every Epic is born `proposed`, minted through `ensureEpic(...,
   { mintAuthority })` by one of the two declared mint authorities (`lib/epic/epicMint.cjs`'s
   `MINT_AUTHORITIES`): the New Epic UI, or `crossProjectFeedback.cjs` landing a finding from
   another project. Nothing runs and nothing is spent until **Approve & start**. **Discard**
   archives the proposal (`markCompleted`) instead of deleting it, so a rejection stays auditable.
2. **Active** — `active-index.json` carries the Epic and its event chain. Every
   create/append mutation re-persists the full active slice for this cwd (fire-and-forget,
   serialized per-path so concurrent writes to the same file can't race each other out of order).
3. **Completed** — `markCompleted()` kills the Epic's live process, appends a `closed` event,
   flips `status` to `'completed'`, writes the full archive to `<id>.json`, and the Epic drops out
   of `active-index.json` (persist keeps only `'proposed'` and `'active'` rows for the cwd — a
   completed Epic matches neither). The session and its transcript are kept (gzip
   sidecar), so the Epic can be reopened (next item).
4. **Reopen** — `completed → active`, a transition, not a state (still exactly three states). A human uses
   EpicDetail's **Resume** button or the Sessions row menu's **Reopen**. The scheduler reopens a closed session
   itself on a [bad late result](#late-results-on-a-closed-session). Main-side
   `reopenEpic({ cwd, epicId })` (`src/main/lib/epic/epicReopen.cjs`), reached over IPC
   `promptSessions:reopen` from the renderer store's `reopenEpic` (`src/renderer/state/promptSessions.ts`).
   It keeps the same `id`, `claudeSessionId`, `tag`, `agentType`, model/effort and event chain; clears the
   id's removal tombstone; re-provisions the worktree (`createEpicWorktree` at the same derived path so the
   transcript's `~/.claude/projects` encoding still matches, or re-attaches an unmerged branch); makes the
   transcript reachable (copy, or gzip-sidecar restore — `epicTranscriptRestore.cjs`) or refuses; and
   rewrites `<id>.json` from an archive back to a live status mirror. It never sends an opening prompt
   and never mints, so the SINGLE-CREATOR LAW is untouched. The next Chat or Terminal turn continues via
   `--resume` (`planEpicSpawn` decides the flag and cwd). **Duplicate as new session** is the way to start
   fresh.
5. **Hydration** — `hydrate(cwd)` reads `active-index.json` back on load (in-memory always wins on
   id collision; disk-deleted Epics are reconciled out, but only once no write to that path is
   still in flight). `hydrateArchived(cwd)` separately walks every `*.json` file in this folder
   (excluding `active-index.json`) to backfill completed Epics.

### Closing by itself

`active → completed` also happens without a human when only outside waits are left. It is the same
transition, not a new state. An outside wait is a pending PRD held by its own red `preflight`, or one whose
every unmet dependency is such a PRD (`lib/epic/outsideWaits.cjs`). The held PRDs stay in the queue and run
when their wait ends. How they wait, and the two settings for this rule:
[scheduler-operations.md §4b](../architecture/scheduler-operations.md#4b-preflight-holds--waiting-on-a-person-not-a-park).

A sweep in the main process (`autoCloseSweep.cjs`) gathers the facts and `autoCloseDecision.cjs` decides. The
app window then runs `markCompleted()`, and the `closed` event names the PRDs that still wait.

Any one of these keeps the session open:

- Another PRD of the session is not over. Over means completed, skipped or cancelled.
- A question, a Needs you note or a video script waits for the human.
- The chat is busy, or was active recently.
- A report is still on its way to the chat, or the newest results were not given to it yet.
- A PRD failed its check and has no finished repair, or no waiting validator covers that repair.
- A finished PRD was not checked, and no waiting validator covers it.
- The session was reopened and nothing has dealt with that yet.
- Its worktree has uncommitted edits, or its branch does not merge.
- A fact is missing or cannot be read. A session left open costs little; a wrongly closed one hides work.

### Late results on a closed session

PRDs that still ran after the close are judged like any others (`runEpicSettle` in
`epicValidationHook.cjs`). This holds for every closed session, whoever closed it.

- **Good result.** It is recorded on the archive and the session stays closed. When no wait is left, a reply the
  session owes another project is sent. If that fails, the session reopens to send it.
- **Bad result.** The same session reopens, with the reason on its timeline, and gets the normal digest. Bad means
  a failed check, a check with a finding, a failed or parked PRD, a wait that ran out, or a PRD that could not be
  checked. Only news from after the close and after the last digest counts.
- **Reopen fails.** A Needs you note says what went wrong.
