# Ambient Agent — API spec (v1 core landed 2026-12-19)

Kind: REFERENCE. The contract for Session Manager's **Ambient Agent**: a voice-first agent the owner
switches on from the voice controls, that lives in a floating widget above every window and operates the
machine — Session Manager included — through pluggable **drivers**. Desktop control (FreeFall,
[desktop-control.md](desktop-control.md)) is the first desktop driver, not the framework: over time SM's own
drivers replace FreeFall piece by piece (screen read, pointer, keyboard), behind the same driver contract.

Source request: customer feedback `fb_mxv7eek7_o21vijh2` (Epic `review-feedback-ambient-agent-wriet-out-a-propse-be069d43`).
Code home: `src/main/lib/ambient/` (main process). Widget: `src/renderer/ambient/`.

## Domain mapping (no new unit)

- **Machine-global, never an Epic and never a TAB.** The agent has no project, worktree, git or PRD. It acts on
  TABs and Epics only through **agent ops** (`lib/agentOps`) and session drivers, exactly like any other caller.
- **Its "brain" is an app-internal one-shot** (RULE-17, [llm-call-sites.md](llm-call-sites.md)): one
  `runClaudeP` turn per human turn, no tools, pinned `--model claude-haiku-5-5`, JSON out, ledgered in
  SM's own Tasks ledger as step `ambient-intent`, slot from `sessionSlots`. **Plain code decides and executes;
  the model only judges what the human asked for.** It never gets tools, so it can never act on its own.
- **Single-creator law unchanged.** The agent never mints an Epic. "New session" by voice is spoken back for
  `confirm`; only then does the `session` driver call `chatRunner.startExternalNewSession` (the same path a
  macro press uses), so the renderer mints through the New Epic IPC. `MINT_AUTHORITIES` is not edited.
- **Human evidence = the human's own turn.** A voice final from SM's mic, or text typed into the widget, is a
  *human turn* recorded in the turn ledger (below). A set op the agent runs must cite one turn id; the
  transcript is the go-ahead (replaces the typed humanQuote for this caller only). Jobs, Tasks and agents can
  never create a human turn.

## State machine

`off → arming → listening ⇄ thinking → acting → speaking → listening`; `stop` from any state → `listening`;
`off` from any state stops everything. `arming` checks mic (and, for desktop drivers, the driver's own
readiness), then speaks the acknowledgement ("Ambient is on."). One turn at a time; a new human turn while
`thinking/acting` is queued (max 3, oldest dropped with a spoken "dropped").

## Turn pipeline (`ambientService.handleTurn`)

1. **Record** the human turn: `{ turnId, at, source: 'voice'|'typed', text }` → turn ledger.
   On a voice turn the agent's own words heard back by the mic are stripped first (`turnParse.stripEcho`), so the ledger, `lastTurns` and the "you" line hold only the owner's words. A turn that is all echo is not recorded or shown; it only writes one `echo-dropped` audit line, whose `say` keeps the dropped words (≤ 500 chars), so an owner sentence wrongly taken for echo can still be found.
2. **Fast path (plain code, `turnParse.parseTurn`)**, no model:

   | utterance (case/punctuation-insensitive) | result |
   | --- | --- |
   | whole turn is a stop word (`isStopUtterance`: stop / cancel / never mind) | `{ kind:'stop' }` |
   | `confirm` / `yes do it` / `approve` (whole turn) | `{ kind:'confirm' }` — answers the pending confirmation |
   | `deny` / `no` (whole turn) | `{ kind:'deny' }` |
   | starts with `prompt` + words | `{ kind:'dictate', text }` into the **target session** |
   | starts with `prompt to <name>` + words | `{ kind:'dictate', target:<name>, text }` |
   | anything else | `{ kind:'agent' }` → step 3 |

   A confirm or deny with nothing pending answers the model's own question when its last reply (action `none`) ended with `?`, was the last thing said, and is at most 120 s old. Confirm goes to step 3 as an agent turn with its own text, and any action it returns still passes the confirm gate. Deny says "Okay, I won't." without a model call. Otherwise both say "Nothing to confirm.". Any other speech, a settled confirmation or stop closes the question.
3. **Intent (model judges, `intent.judgeTurn`)**: framed as a voice agent that operates the owner's *whole machine* (Session Manager is one driver). Routing rule: apps, browser, websites, web lookups, files and windows are `desktop` — `drive` to act, `guide` to look up or answer, never `background` (needs an app name); `desktop.text` ≤ 500 chars; ops only for SM's own state. Web fallback: when desktop is not ready or lacks `drive` but the `session` driver is ready, web lookups, research and browser tasks go to `new_session` (cwd from PROJECTS, prompt = the task, `fallbackFor: 'desktop'`); the service then prefixes the confirm question with "Desktop control is not available here, so I can start a session for that." and keeps the gate. With the session driver not ready, the plain desktop refusal stays. Drivers are passed with titles and action summaries. Input = the turn text, the last 6 turns/replies, the
   ops catalog subset the agent may use (names, summaries, args JSON schema), open sessions
   (`{epicId, title, project}` ≤ 40), `PROJECTS` (known project `{name, cwd}` list, ≤ 60 — `new_session.cwd` must be copied from it, else `none` + ask which project) and driver list. Output (zod-validated, else fail-safe `none`):

   ```json
   { "say": "string ≤ 400 chars", "action":
     { "kind": "none" }
   | { "kind": "ignore" }
   | { "kind": "op", "op": "settings.set", "args": { } }
   | { "kind": "focus", "epicId": "…" }
   | { "kind": "dictate", "epicId": "…", "text": "…", "unsure": true }
   | { "kind": "new_session", "cwd": "…", "agentType": "…", "tag": "…", "prompt": "…" }
   | { "kind": "new_project", "name": "…", "prompt": "…" }
   | { "kind": "desktop", "text": "…", "mode": "guide|background|drive" } }
   ```
   `ignore` (the only kind whose `say` may be `""`) is for fragments, background chatter or speech clearly not addressed to the agent — never for a short addressed request. On a voice turn the service stays silent: no TTS, no agent entry, audit action `ignore`, state back to `listening`, and the turn is left out of the next judge's HISTORY. A typed turn judged `ignore` answers "I didn't catch that.". Confirm/deny answers and the stop word are consumed before the judge.
   `unsure` (optional, only `true`) on `dictate` means the judge is not sure the words were a request to send; the service then asks before sending, even to the target session.
4. **Plan check (plain code)**: an `op` must be on `AMBIENT_OPS` (allow-list, below) and its args must pass the
   op's own zod schema; an unknown op, bad args or unknown `epicId` becomes `none` + a spoken reason.
   **Confirm gate**: every `set` op, `new_session`, `new_project`, `desktop` with mode `drive|background`, any dictation
   into a session other than the target, and any `unsure` dictation is spoken back with the suffix ' — say confirm or deny.' ("Set theme to dark — say confirm or deny.") and waits ≤ 30 s for
   `confirm`; `deny` = "Cancelled.", silence = "No answer, so I cancelled. Say it again when ready." `get` ops, `focus` and dictation into the target session without `unsure` run at once.
5. **Execute** through the driver; result → `say` text. `get` ops and desktop tasks speak a result summary (`resultSay.cjs`, ≤ 300 chars, secrets omitted) instead of "Done.".
6. **Reply**: the `say` text is shown in the widget and spoken (TTS); state returns to `listening`.

## Drivers (pluggable capabilities)

```js
/** @typedef {{
 *   id: string,                              // 'sm' | 'session' | 'desktop' | future ids
 *   title: string,
 *   actions(): Array<{ name: string, summary: string, args: import('zod').ZodTypeAny }>,
 *   status(): Promise<{ ready: boolean, reason?: string }>,
 *   run(action: { name: string, args: unknown },
 *       ctx: { turnId: string, signal: AbortSignal, confirm(summary: string): Promise<boolean>, say(text: string): void })
 *     : Promise<{ ok: boolean, say: string, detail?: unknown }>,
 *   stop(): Promise<void>,                   // must return within 1 s; never throws
 * }} AmbientDriver */
```

`drivers.cjs`: `createDriverRegistry()` → `{ registerDriver(d)` (duplicate id throws), `getDriver(id)`, `listDrivers()`, `stopAll()` (calls every
`stop()` in parallel, each capped at 1 s, never throws) }`. Built-ins (`createBuiltinDrivers`, (`builtinDrivers.cjs`):

| driver | actions | backed by |
| --- | --- | --- |
| `sm` | `op` — run one allow-listed agent op | `agentOps.runOpForAmbient` (in-process entry; deps wired once by `adminRouteRegistry.cjs` via `agentOps.setAgentOpsDeps`) |
| `session` | `focus`, `dictate`, `new_session` | renderer push `ambient:focus-epic`; `chatRunner.enqueueExternalPrompt(epicId, text, { relay:'ambient' })` → the renderer sends it with origin `human` (human-prompt ledger + `human.message` `via:'ambient-voice'`); `chatRunner.startExternalNewSession` after confirm |
| `desktop` | `task` | `desktopAdminRoutes.runDesktopTask(..., origin 'ambient:<turnId>', { supervised:true })`; its `SM-CONFIRM` steps go to `ctx.confirm` |

A future driver adds one file and one `registerDriver` call; nothing else changes.

## Human-turn ledger (`turnLedger.cjs`)

- In memory, last 200 turns, TTL 10 min. `recordTurn({source, text}) → turnId` is callable **only** from the
  ambient IPC handlers (widget/main-window mic and widget text box) — never from ops, HTTP or MCP.
- `claimTurn(turnId, opName)` → `true` once per (turn, op), only within TTL; a refused or thrown op frees it
  (`releaseTurn`), mirroring agentOps' humanQuote reuse rule.
- `createTurnLedger()` → `recordTurn`, `claimTurn`, `releaseTurn`, `audit`. Every turn and every action outcome
  appends one JSON line to `~/.claude/session-manager/ambient-audit.jsonl` (dir 0700, file 0600, never throws).
  **Retention:** spoken text only (each field ≤ 500 chars), no audio; rolls past 1 MB to `ambient-audit.1.jsonl`,
  so about 2 MB across `ambient-audit.jsonl` and `ambient-audit.1.jsonl`.

## agentOps in-process entry (`agentOps.runOpForAmbient`)

`runOpForAmbient(name, rawArgs, { turnId, ledger, cwd?, epicId? }) → { ok:true, result } | { ok:false, error, reason?, issues? }` — same
registry, args validation, `succeeded()` and `agent_op` audit (with `origin:'ambient'`, `turnId`) as the
HTTP routes, using the deps set by `setAgentOpsDeps(deps)`; replaces the Epic + typed-quote check with `claimTurn(turnId, name)`. Refusals:
`unknown_op`, `not_allowed` (not in `AMBIENT_OPS`), `invalid_args`, `turn_unverified`, `turn_already_used`, `op_failed`.

`AMBIENT_OPS` (v1, `ambient/ambientOps.cjs`, `isAmbientAllowed(opName, op)`): every `get` op not marked
`sensitive`, plus exactly these `set` op names (`AMBIENT_ALLOW_SET`):

- `app.settings_set`
- `app.option_set`
- `voice.set_engine`
- `voice.set_tts`
- `voice.set_turn_detector`
- `desktop.run_task`
- `epic.comment`
- `epic.approve`

`AMBIENT_DENY` substrings win over both: `mint`, `purge`, `publish`, `delete`, `remove`, `task_switch`,
`install`, `uninstall`, `merge`, `discard`. A test pins every allowed name to the real op registry.

## Agent ops (outside API — `sm_get` / `sm_set`)

| op | kind | args | result |
| --- | --- | --- | --- |
| `ambient.status` | get | `{}` | `{ enabled, state, drivers:[{id,ready,reason?}], lastTurns:[{at,source,text,say}] ≤ 10 }` |
| `ambient.set_enabled` | set (humanQuote) | `{ enabled: boolean }` | `{ ok:true, status }` \| `{ ok:false, reason:'settings-write-failed' }` (same persist + enable path as IPC) |
| `ambient.stop` | set (`humanQuote:false`) | `{}` | `{ ok:true }` — like `desktop_stop`, any session may stop it |
| `ambient.say` | set (humanQuote) | `{ text ≤ 400 }` | `{ ok:true }` — an Epic agent speaks to the owner through the widget |

With no ambient service/runtime, `ambient.status` reports `{ enabled:false, state:'off', drivers:[], lastTurns:[] }` and every set op returns `{ ok:false, reason:'ambient-unavailable' }`. No new admin route or MCP tool (law: add an op).

## IPC (preload `window.api.ambient`, mirrored in `api.d.ts` + `ipcSchemas.cjs`)

Every handler replies `{ ok:false, reason }` on failure and never throws: a payload that fails its zod
schema (or a non-empty payload on a no-arg channel) → `invalid-input`; a thrown handler → `internal-error`.

| channel | dir | payload → reply |
| --- | --- | --- |
| `ambient:set-enabled` | invoke | `{ enabled: boolean }` → `{ ok:true, status }` (writes `ambient.json`, then the runtime enable path; write failure → `{ ok:false, reason:'settings-write-failed' }`) |
| `ambient:turn` | invoke | `{ source:'voice'|'typed', text ≤ 2000 }` → `{ ok:true, turnId }` (an all-echo voice turn returns `{ ok:true }` without `turnId`) \| `{ ok:false, reason:'ambient-off'|'invalid-turn' }` |
| `ambient:stop` | invoke | `{}` → `{ ok:true }` |
| `ambient:answer` | invoke | `{ confirmId, approved }` → `{ ok:true }` \| `{ ok:false, reason:'no-pending' }` (button equivalent of spoken confirm/deny) |
| `ambient:status` | invoke | `{}` → `{ ok:true, status }` where `status` = the service `status()` (below; the widget seeds itself with it on mount) |
| `ambient:focus-report` | invoke | `{ epicId }` → `{ ok:true }` — the main window reports the Epic you selected (default dictation target) |
| `ambient:state` | push | the service `status()` (below), plus `entry` only on a transcript-line push |
| `ambient:fit` | invoke | `{ width: int 160–480, height: int 40–680 }` → `{ ok:true, bounds }` \| `{ ok:false, reason:'no-window' }` — resize the widget to the rendered capsule/panel; the saved corner stays anchored |
| `ambient:set-mode` | invoke | `{ mode:'mini'|'panel' }` → `{ ok:true, mode }` \| `{ ok:false, reason:'settings-write-failed' }` — persists `widget.mode`, then `service.refresh` |
| `ambient:speak-state` | invoke | `{ speaking: boolean }` → `{ ok:true }` — renderer TTS state; `false` (playback finished) ends every live utterance (`service.speakState`) |
| `ambient:speak` | push → widget | `{ text }` — the widget speaks it (TTS lives in the renderer) |
| `ambient:stop-speaking` | push → widget | `{}` — cut speech now (Stop / spoken stop) |
| `ambient:focus-epic` | push → main window | `{ epicId }` only — select that Epic |

**Status shape** (`ambientService.status()`, pushed as `ambient:state`):

```
{ enabled, state,                       // state: off|listening|thinking|acting|speaking ('speaking' while speech is live)
  drivers: [{ id, ready, reason? }],
  lastTurns: [{ at, source, text, say }] ≤ 10,
  speaking?: { text },                  // only when state === 'speaking'
  activity?: { summary, driver, step?, steps? },  // only when state === 'acting'
  needs: [{ epicId, title, question }], // sessions that need you
  widget?: { corner, offsetX, offsetY, mode },    // from ambient.json
  pending?: { confirmId, summary, countdownS } }
```

`entry` (transcript-line pushes only): `{ at, who:'you'|'agent', kind:'you'|'agent'|'system'|'error', text,
code?, source? }` — `code` only on `kind:'error'`; `source:'typed'|'voice'` only on `kind:'you'`.

**Desktop confirms.** While Ambient is on, `wireDesktopConfirm` turns each desktop confirm-broker request into a
pending confirmation (`<summary> — confirm?`, the broker's own countdown). An answer from the widget or by voice
calls `broker.answer({ confirmId, approved })` with no `source`, so the broker treats it as non-window and
broadcasts `desktop:confirm-cancel { confirmId }` to every live window, closing the main window's dialog;
only `source:'window'` (the dialog itself) skips that broadcast. A broker settle from elsewhere (`onSettle`)
drops the widget's pending entry without answering.

## Boot (`ambientBoot.cjs`)

`createAmbientRuntime(mainDeps)` (called once from `index.cjs`) builds the turn ledger, driver registry with the
built-in drivers, intent judge, settings and service, and registers the service singleton (`setAmbientService`).
`ambientIpc.cjs` (`registerAmbientIpc`, `makePush`) attaches the push function; pushes before that drop.
`bootEnable()` re-applies a persisted `enabled:true` silently (no "Ambient is on."). **Session warm-up:**
without an injected `listSessions`, the project-cwd cache is warmed once at creation (async, via
`agentLibrary.openProjects`, never `activeSessions`); each later read refreshes it in the background, and a turn
judged before the warm-up resolves sees the sessions loaded so far (possibly none). A failed warm-up logs
`[ambient] session warm-up failed` once.

## Widget window (`ambientWindow.cjs`)

Separate `BrowserWindow` loading the `ambient.html` Vite entry, own preload: 360×420, frameless, shown with `showInactive()` (never steals focus; clicking its text box focuses it), `alwaysOnTop`
at level `'floating'`, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`, `skipTaskbar:true`. Created on enable, destroyed on disable; independent of
the main window, so minimising the main window changes nothing. No `process.platform` branch (law: no per-OS
chrome). Renders `AmbientWidget.tsx`: the **mini capsule** (`AmbientCapsule.tsx`, default) or the expanded
**panel** (`AmbientPanel.tsx`), switched by `ambient:set-mode`. The phase comes from one derivation,
`phase.ts derivePhase` (off > confirm > needs > error > state; an error entry holds for `ERROR_SHOW_MS` = 8000 ms),
so the capsule grows by itself for a confirm, a session that needs you, or an error, and shrinks back. A
`ResizeObserver` reports the rendered size through `ambient:fit`. **Position:** placed at `widget.corner` +
offsets inside the display's work area; after a drag (`move`, debounced `DRAG_DEBOUNCE_MS`) it snaps to the
nearest corner with a 24 px offset (`SNAP_OFFSET`) and persists corner + offsets to `ambient.json`.

## Voice in and out

- **In:** while Ambient is on, the widget owns the mic: continuous capture through the existing
  `speechRecognition.ts` engine (`createRecognition`, Silero VAD end-of-turn, silence gate, early
  transcription); each finished utterance becomes one `ambient:turn` (no `submitDelayMs` 8-second auto-send,
  nothing typed into a terminal). While Ambient is on, `onFinal` in `state/voice.ts` routes the main window's
  mic/hotkey finals to `ambient:turn` before its desktop/terminal routes.
- **Out:** every `say` is spoken in the widget with `lib/speechSynthesis.ts` `speak` / `stopSpeaking` (Web
  Speech API, OS voices, offline); a new utterance or Stop cancels the current one. The widget mutes its mic
  while speaking so it never hears itself. On Linux, main appends the Chromium switch `enable-speech-dispatcher`
  (`process/speechSwitches.cjs`) so speech-dispatcher voices are visible. With no voice at all, the widget shows a
  `tts-unavailable` error: "No speech voice on this computer — replies are shown as text only." Kokoro voices (`voicePreview.cjs`) and speech-to-speech are out of v1.
- **Stop:** spoken stop words, the widget Stop button, and a global hotkey (`CmdOrCtrl+Alt+Escape`, through
  the existing `globalShortcutPlan`) all call `ambientService.stop()`: abort the in-flight intent call,
  `drivers.stopAll()`, cancel speech, deny any pending confirmation — target ≤ 1 s.

## Settings and storage

`~/.claude/session-manager/ambient.json` (`ambientSettings.cjs`, atomicFs): `{ enabled:false, model:'claude-haiku-5-5',
voiceName?, stopHotkey, projectsDir, widget }`, `widget` defaulting to
`{ corner:'bottom-right', offsetX:24, offsetY:24, mode:'mini' }` (corner: top-left|top-right|bottom-left|bottom-right;
offsets int 0–400; mode mini|panel). `projectsDir` (absolute path or null) is where `new_project` creates folders;
null = the parent folder shared by most known projects. Global, not per project, so no ops-root namespace. `enabled` defaults to **false**.

## Refusals (`{ ok:false, reason }`, never a throw)

Reason strings exactly as the code returns them:

| reason | returned by | when |
| --- | --- | --- |
| `invalid-input` | `ambientIpc.cjs` | payload fails the channel's schema |
| `internal-error` | `ambientIpc.cjs` | a handler threw |
| `settings-write-failed` | `ambientBoot.persistAndApplyEnabled` (IPC + `ambient.set_enabled`) | `ambient.json` write failed |
| `ambient-off` | `ambientService.handleTurn` | a turn while Ambient is off |
| `invalid-turn` | `ambientService.handleTurn` | the turn ledger refused the turn (bad source/text) |
| `no-pending` | `ambientService.answer` / `cancelExternalConfirm` | no matching pending confirmation |
| `ambient-unavailable` | `ops/ambient.cjs` | set op with no ambient service/runtime |

`runOpForAmbient` refusals (`error` field) are listed in its section above. Inside a turn, failures are
**spoken**, not returned: an unknown or disallowed op, bad target, unconfirmed (30 s silence or deny →
"Cancelled."), driver failure or model error ("I didn't catch that." / "Sorry, I couldn't reach the model.").
Named `new_session` / `new_project` refusals (spoken):

- "I could not understand that session request." · "The new session did not start." · "I don't know a project called <name>." · "There is no agent called <x>." · "There is no tag called <x>." · "I could not check the project list."
- "I can't use that name: <error>" · "I don't know where to put new projects." · "A folder named <name> already exists, so I did not create it." · "I could not create <name>: <error>" · "I created <name> but the session did not start."

Driver readiness reasons (e.g. `mac-intel-unsupported` or `mac-os-too-old`, rendered as its `desktopRefusals.json` sentence) appear in `drivers[].reason`. When desktop is unavailable and the session driver is ready, the judge routes web tasks to `new_session` instead of only speaking that reason.

## Delivery plans

| plan | scope |
| --- | --- |
| Ambient core | turn parser, turn ledger, driver registry, intent judge, `runOpForAmbient`, built-in drivers, service, ops, IPC |
| Ambient widget + voice | widget window + Vite entry, widget UI, voice routing, speech out, stop hotkey, Field Manual chapter |
| Ambient sessions | spoken New Epic card + confirm, spoken Needs-you announcements |

## Mac driver status

The `desktop` driver works on Apple Silicon Macs with macOS 14 or later; which Macs are refused, and how the
permissions are read: [desktop-control.md § macOS](desktop-control.md#macos).

- Refused Mac, not installed, or desktop control off: `ready: false` with that sentence as `reason`.
- Installed with a permission missing: still `ready: true`, plus `permissionNote` (the first missing
  permission's sentence). The judge still returns the `desktop` action, because only a run that reaches the
  runtime makes macOS ask. That run is refused and the sentence is spoken.
- Every SM operation runs through the API, so it works on any Mac.
