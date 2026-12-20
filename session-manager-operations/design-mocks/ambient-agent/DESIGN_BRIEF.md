# Ambient Agent — design brief

For: the designer of the Ambient Agent experience in Session Manager.
Companion: `ambient-agent-api-spec.md` (the technical contract: what the UI can read and call).
Status (2026-12-19): the engine and a plain, functional widget are being built now. Your design replaces
the plain widget's look and flow; anything it needs that the API below can't give, ask for (see the end).

## What it is

A voice-first assistant that floats above every window. The owner switches it on from Session Manager's
Voice window, then minimises Session Manager and just talks: "open the burrow session", "prompt to burrow:
add tests for the parser", "turn dark mode on", "stop". It answers out loud and in text. Over time it
will also drive other apps on the computer (mouse and keyboard), not just Session Manager.

The owner is at the computer and watching, but wants to touch fewer screens. The widget is the one
surface they keep in view.

## Who and where

- One user: the owner, at their own desktop (Mac first; Linux and Windows too).
- The widget sits above other apps, on every desktop/space and over full-screen apps.
- It must never steal keyboard focus from the app the owner is working in, except when they click into it.
- Same look on every OS (product rule: no per-OS chrome). Light and dark both required.

## Core flows to design

1. **Switch on.** Voice window → "Ambient Agent" toggle. The widget appears and says "Ambient is on."
   First run may need microphone permission (and, for desktop control, more permissions later).
2. **Talk, get an answer.** Owner speaks → widget shows it heard ("you" line) → thinking → answer spoken
   and shown ("agent" line) → back to listening.
3. **Dictate into a session.** "prompt <words>" types into the current session; "prompt to <session>: <words>"
   picks a session by name. The agent confirms where it went ("Sent." / "Queued behind the running turn.").
4. **Confirm a risky action.** Changing a setting, starting a new session, or letting it drive the mouse
   is read back ("Set theme to dark — confirm?") and waits up to 30 s. Owner says "confirm"/"yes" or
   "deny"/"no", or clicks Confirm/Deny. Silence = cancelled ("Cancelled.").
5. **Stop.** Three ways, all instant: say "stop", click Stop, or press the stop hotkey
   (default Ctrl+Alt+Esc / Cmd+Option+Esc). Speech cuts off immediately.
6. **Type instead of talk.** A text box in the widget sends the same as speaking.
7. **"A session needs you."** When a session asks the owner a question, the agent says
   "<session> needs you." The owner can answer by voice ("prompt to <session>: …").
8. **Desktop step confirmations.** While it drives an app, each risky step asks "confirm?" with a countdown.
9. **Switch off.** Toggle off in the Voice window (or by voice); widget disappears.

## States the widget must show

| state | meaning |
| --- | --- |
| Off | not running (widget closed) |
| Listening | waiting for speech (mic live — must be obvious, privacy rule) |
| Thinking | working out what was asked (1–5 s typical) |
| Acting | doing it (running an action, driving an app) |
| Speaking | reading the answer aloud (mic is ducked so it doesn't hear itself) |
| Waiting for confirm | a question with a countdown and Confirm / Deny |

Plus error lines: no microphone / permission denied, "Sorry, I couldn't reach the model.",
"I didn't catch that.", "Stop hotkey unavailable: <reason>. Say stop or press Stop.",
"Desktop control is not available on Mac yet."

## Fixed words it says (copy you may restyle, not reword without telling us)

"Ambient is on." · "Nothing to confirm." · "Which session?" · "Cancelled." · "Dropped one request."
· "Sent." · "Queued behind the running turn." · "I cannot start a session there." · "That failed."
· "I'm busy right now, try again in a moment."

## Current plain widget (to replace)

360×420 px floating panel, no window frame: status pill · scrolling transcript (last 30 lines, you/agent)
· confirm row (summary, seconds left, Confirm, Deny) · text box · Stop button.
Size, layout, collapsed/mini modes, waveform/level meter, placement and animation are yours to decide.

## Constraints

- Built in React + Tailwind (same design tokens as the app). The widget is its own small window.
- Speech output uses the computer's built-in voices for now (voice choice is a setting).
- Every action must be visible and stoppable; nothing irreversible happens without "confirm".
- No paywalls, nags or upsell anywhere (product rule).

## Data the UI gets and can call (summary — details in the API spec)

Reads, pushed live: `{ enabled, state, pending?: { confirmId, summary, countdownS }, entry?: { at, who: you|agent, text } }`,
plus `status()` → `{ enabled, state, drivers: [{ id, ready, reason? }], lastTurns: [≤10 { at, source, text, say }] }`.
Actions: switch on/off, send a typed turn, stop, answer a confirm, report which session is selected.

## Needs more API?

Ask. Examples we expect might come up: a mic level stream for a waveform, the list of open sessions with
"needs you" badges, history beyond 30 lines, per-step progress while driving an app, a "mini" mode
setting. Each becomes a small addition to this contract — tell us what the screen needs, not how to build it.

## Deliverables we'd love

Light + dark frames for every state above, the 9 flows as a sequence, the mini/expanded variants if any,
and the first-run permission moment. Drop them in `session-manager-operations/design-mocks/ambient-agent/`
(or send them back and we'll put them there).
