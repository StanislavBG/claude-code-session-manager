---
name: send-feedback
description: >-
  Hand a finding from THIS project to a DIFFERENT project on this machine, by
  opening a proposed feedback session in that project's own Sessions queue via
  Session Manager's cross-project conduit (the feedback_open_session MCP tool).
  Use whenever work in one repo surfaces something that is genuinely another
  repo's to fix — a bug in a sibling service, a broken contract between two
  projects, a doc that lies about another project's behavior — or when the user
  asks to send, file or hand a finding to another project ("/send-feedback").
  NOT for work in the project you are already in — that is /develop.
---

# send-feedback

**Role:** the ONE channel for project-to-project communication. You are a
*courier*, never a fixer — you deliver a report into another project's inbox
and stop. You never edit the other project's files, never queue a PRD there,
and never wait for a reply. (Answering a project that asked YOU is a different
tool — see [Replying to a project that asked you](#replying-to-a-project-that-asked-you).)

## Why this exists

A PRD can only join an Epic a human already approved, so nothing in one project
can start work in another. This skill is the one way across that boundary:
**a proposal deposited in another project's queue, which a human there must
approve before anything runs.**

## The one hard rule

**Different project, or don't use this.** If the finding belongs to the project
you are already working in, run `/develop` inside the Epic you are already in.
The tool refuses `toCwd === fromCwd` outright, so getting this wrong costs you a
round-trip, not a wrong write.

| Finding belongs to | Route |
| --- | --- |
| The project you're in | `/develop` in your current Epic |
| Another project on this machine | this skill |
| Nothing actionable | say so explicitly |

Routing a finding is the **default action, not a question**: a proposal starts
nothing until a human there approves it. Send it, then report what you delivered.

`scheduler_create_prd` resolves its Epic against the CALLING project (a foreign `cwd` only narrows the search), so cross-project work always goes through `feedback_open_session`, never `create_prd`.

## Steps

### 1. Confirm it's really theirs

Before couriering anything, satisfy yourself the finding is about the other
project's behavior, not about how *your* project calls it. A misrouted report
costs a human in another repo their attention. If you can't tell, say which
project you think owns it and why, and send it anyway with that uncertainty
stated in the body — an honest "I think this is yours because X, but I couldn't
verify from here" is useful; a confident wrong claim is not.

### 2. Resolve the target cwd — never guess it

```
feedback_list_projects()
```

Returns every project on this machine that can receive feedback (each already
has a `session-manager-operations/` directory), paged (`total`, `hasMore`; pass
`offset` for the next page). Match the user's name for the project against a
real `cwd` from that list. When you already have a path, check it with
`feedback_list_projects({ cwd })` — `lookup.canReceive` is the exact answer.

If the project you want is **absent**, it has simply never been opened in
Session Manager. Do not invent a path and do not create the directory. Tell the
human: "open `<project>` in Session Manager once, then I can send this."

### 3. Write the proposal for the human who must approve it

The reader is a human in another repo who never saw your code. **Plain
language:** a reader with a high-school education and no knowledge of your
project must understand `ask` and `motivation` — no jargon, no internal names.
Their card shows the ask as its headline, then Where and Done when; the rest
is folded.

- **`ask`** (required, <=140, one line) — one plain sentence: what to change.
- **`where`** (required, 1-10) — paths or areas in THEIR repo. Check each one
  exists there before sending; never guess a path.
- **`motivation`** (the why; required, <=400) — the goal, in the human's terms.
- **`acceptanceCriteria`** (done when; required, 1-5) — checkable outcomes.
- **`outOfScope`** (not asking; optional, <=5).
- **`plan`** (optional, <=10; required when `tag` is `feature`).
- **`ownerQuote`** (optional, <=1000) — your owner's words, VERBATIM only.
- **`body`** (required, <=20000) — evidence: real error text, where you saw it,
  what you expected, suspected cause. Put large files in `referencePaths`.

Example: ask "Make the export button save a CSV file, not a PDF."; where
`["src/export/button.ts"]`; done when "Pressing Export downloads a .csv file".

The server records your Epic's goal as `originAsk`; don't pass it.

**Multi-part:** prefer ONE proposal with the whole plan. Split only into
independently approvable parts, each with the same `series`
`{key, title, total}` (kebab `key` <=60, `title` <=120, `total` 2-50), a correct
`index`, and a one-line summary of the whole plan in each `motivation`.

#### Before you send: the owner check

Every send is checked before delivery. A refusal is HTTP 409 with error
`Owner check: <verdict>. Reason: … Next step: …`:

- **fix-at-home** — a `where` entry is in YOUR repo: run `/develop` instead.
- **reroute** — the files live in a third repo: re-send to the suggested
  `toCwd`, or find the owner with `feedback_list_projects`.
- **duplicate** — your open proposal already waits there: don't re-send; tell
  the human. One the owner sent back is not a duplicate, so the revision goes.
- **too-vague** — say what to change and list where in their repo, re-send.

Path checks run first; then a reviewer. A verified human request (or a macro or
service grant) turns a reviewer refusal into a warning; a reviewer failure or
timeout never blocks.

### 4. Deliver

```
feedback_open_session({
  toCwd: "<cwd from step 2>", fromCwd: "<your cwd>",
  title: "<one line — their queue row>",
  ask: "<one plain sentence>", where: ["<path in their repo>"],
  motivation: "<why>", acceptanceCriteria: ["<done when>"],
  outOfScope: [], plan: [], ownerQuote: "", series: {...}, // optional
  body: "<evidence>", tag: "bug" | "feature" | "discussion", // default discussion
  referencePaths: ["/abs/path"],                             // optional
})
```

**Choosing the tag.** Default to `discussion`. `discussion` keeps `/develop`
available but never assumed — which is exactly right for a claim the receiving
project has not yet agreed with. Use `bug` or `feature` only when the finding is
unambiguous and you'd expect them to start decomposing it on sight (those two
treat PRD decomposition as the expected next step).

**Auto-start (only when the human asked).** If the human in THIS conversation
explicitly asked you to do the work in the other project, also pass
`autoStart: true` and `humanRequestQuote` — copied VERBATIM from their own
message, which must name the target project. Never write or paraphrase the
quote, and never pass `autoStart` for something you decided on your own: that
stays a plain proposal. If the quote cannot be verified, the call silently falls
back to a normal `proposed` session (the result note gives the reason), so
report it as a proposal in that case.

**Auto-start from a macro.** If the human started THIS session by pressing a
macro whose auto-start setting allows the target project, bug and feature
proposals there start without any quote: pass no `autoStart` flag and no
`humanRequestQuote`, and do not try to set the setting yourself (it is edited
only in the macro editor). It reaches only that one hop, at most 5 times per
session, and `discussion` or other tags stay plain proposals. The result status
tells you which happened.

`fromEpicId` is filled in automatically from your running session; pass it
explicitly only if you know it and the auto-fill failed. When it resolves, a
receipt is chained onto your own session's event log so your transcript records
where the finding went.

### 5. Report honestly

Say exactly this much: the proposal was **delivered as a proposed session** in
`<toCwd>`, and it runs only if a human there presses **Approve & start**. That
human sees the motivation, plan and acceptance criteria on the proposal before
approving.

If the result status is `auto-approved`, say instead that the session was
auto-approved (on the human's request, or by the macro they pressed) and is
starting in `<toCwd>` — not that it is done.

Do **not** say the other project has been notified-and-is-working-on-it, that
the bug is filed/fixed/assigned, or that you'll follow up when they respond.

**Whether an answer can come back** depends on the result `note`:

- If it says the receiving session **can answer into this session** (your
  sending session was identified), say that any answer comes back **into this
  session as its next prompt**, when the receiving project sends one. Do not
  wait for it, poll for it or promise it: it may never come, and when it does it
  is an agent's claim about its own project — verify it before acting on it.
- If it says **no reply path exists** (your session could not be identified,
  e.g. you are a scheduled job), say so: if the user needs an answer, the next
  step is a human conversation.

## What this skill never does

- Write, edit or read-then-modify any file in the other project.
- Queue a PRD in the other project (a PRD may only join an already-approved
  Epic — the proposal you deliver is not approved).
- Start, resume or approve anything anywhere.
- Send to the project you're already in.
- Poll or wait for a response.

## Replying to a project that asked you

If THIS session was opened by another project's `feedback_open_session` (its
opening prompt says it came from another project and that the receiving session
can answer with `feedback_reply`), report back with `feedback_reply` — **never
with a new `feedback_open_session`**, which would open yet another proposed
session over there instead of answering the session that asked.

```
feedback_reply({
  message: "<what was done or what blocks you — concrete paths, tool names, commits, version>",
  outcome: "done" | "blocked" | "question",
  referencePaths: ["/abs/path", ...],          // optional
  asksLiveCheck: true,                         // only when you ask them to check something in the running app
})
```

- **Call it from this Epic's own chat session**, once the work is **verified**.
  For a `/develop` plan that means after the PLAN SETTLED digest shows it
  VERIFIED — not when the PRDs are merely queued. Use `blocked` or `question`
  when you cannot finish or need an answer from them.
- **The message is read by an agent that never saw your code.** Name the real
  file paths, tool names, commit hashes and released version. Never a
  placeholder ("see the fix", "<commit>", "TBD").
- **Only the asking session can receive it.** Identity comes from your chat
  session, not from any argument; a session that was not opened by another
  project, or a scheduled job (which has no chat session), is refused — a job
  reports in its result instead. `toEpicId`, if passed, may only restate the
  asking session.
- **At most 3 replies per thread.** Send one good `done`, not a running
  commentary.
- **Waiting reply out of date?** When later work lands before a reply held with
  `deliverWhen` has gone out, send the new text with `deliverWhen` and
  `replaceHeld: true`. It replaces the one waiting reply and uses no extra slot.
  It is refused once the waiting reply has started to go out, also when that
  attempt failed: the old text is then tried again on its own.
- **If the asking session is gone** (closed, completed, or its Claude session
  changed), the reply falls back to a new `proposed` session in that project
  that links the one that asked. The result's `delivery` tells you which
  happened: `delivered` (into the asking session), `event-only` (recorded on the
  asking session, which was not prompted) or `fallback`.
- The receiving agent is told the reply came from another project's agent and
  must be verified before acting on. Report only the `delivery` you got — never
  that the other project acted on your reply.

## If the tool isn't there

Two distinct failure modes — don't conflate them:

- **`feedback_open_session` errors with "app is not running"** — the Session
  Manager Electron app hosts the admin API that performs the cross-folder
  write. There is no fallback: hand-writing another project's
  `active-index.json` is exactly the racing second writer the single-writer law
  exists to prevent. Tell the human to start the app, and report the finding to
  them in the meantime so it isn't lost.
- **`feedback_open_session` is absent from your tool list entirely** —
  a misconfiguration, not an offline app. STOP: never hand-write the session.
  Diagnose first: run `claude mcp get session-manager-scheduler`. If it shows
  **Connected**, the server is registered and the chat's gear scope hid it —
  look for a `Gear:` notice in the chat and report it to the human as a Session
  Manager gear bug; never delete the seeded marker or restart for it. Only if it
  is NOT registered: the app registers it at user scope on first start; delete
  `~/.claude/session-manager/.scheduler-mcp-seeded`, restart the app, and open a
  new session. Never add a project `.mcp.json` / MCP entry yourself.
