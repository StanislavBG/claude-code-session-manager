# Ambient Agent widget — design spec (from the designer's Claude Design export, 2026-12-19)

Source: the owner's export `Session Manager · Chat and voice redesign - Ambient Agent.html` (Downloads), unpacked here.
This folder is the source of truth for the widget's look, feel and behavior. Implement it closely.

| path | what |
| --- | --- |
| `renders/NN-*.png` | Chromium renders of every board (the visual reference to match) |
| `boards/NN-*.template.html` | each board's markup + inline styles (exact sizes, colors, spacing, copy) |
| `boards/01-Clickable-prototype-try-it.template.html`, `boards/proto.body.html` | the clickable prototype markup |
| `boards/proto.dc.js` | the prototype's behavior (state machine, labels, sub-lines, countdown ring math, timings) |
| `boards/proto.tokens.css` | color tokens (`.light` / `.dark`), bar/spinner/dots animations, reduced-motion rule |
| `fonts/Inter-latin.woff2`, `fonts/JetBrainsMono-latin.woff2` | the widget fonts (OFL), bundled locally — never load fonts remotely |

Boards: 00 overview · 01 clickable prototype · 02–07 Off/Listening/Thinking/Acting/Speaking/Waiting-for-confirm light ·
08–13 the same dark · 14–22 flows 1–9 (switch on, talk, dictate, confirm, stop, type, session needs you, desktop steps,
switch off) · 23 errors and edge cases.

## The shape

- **Mini capsule is the default**: rounded pill (~340×58) with state mark (40 px circle), label + one-line sub, live
  level bars when listening, round dark Stop button, expand chevron. Confirm variant grows into a card with a 40 px
  countdown ring, summary, Confirm (clay) / Deny buttons and "or say “confirm” or “deny” · silence cancels in N s".
- **Expanded panel** (~360×500): header (state mark, label, "● Mic on" + sub, collapse chevron, ··· menu),
  conversation (you bubbles right on `--you`, agent text left, error lines, system lines like "Stopped · confirm
  denied", a keyboard mark on typed entries), confirm card with a progress bar, footer "Type instead…" + Stop.
- **Grows only when it matters** (confirm, a session needs you, an error to act on) and shrinks back by itself.
- **Position**: sits in the corner last left; drag to move; snaps to the nearest corner; remembered in ambient.json.
- **Never takes the keyboard** unless the text box is clicked. Stop is one click in every state.
- **Theme** follows Session Manager (light/dark tokens in `proto.tokens.css`).

## States (mark · label · sub — see `proto.dc.js` renderVals)

Listening (filled clay mic = mic live; sub = live partial "“open the bur…”" or last agent line or "Say “stop” any time") ·
Thinking (dots; sub = last thing you said) · Acting (spinner; label = activity summary; sub = driver · step) ·
Speaking (speaker mark, mic paused; sub = what it is saying) · Waiting for confirm (ring countdown 30 s) ·
A session needs you (bell, 1.5 px clay border; sub = the session's question) · Error (warning mark; exact words) · Off.

## What the design needs from the API (board 00)

`heard` partial transcript (widget-local: speechRecognition onPartial) · mic level 0–1 ~15 Hz (widget-local:
RecognitionHandle.getAnalyser) · `activity: { summary, driver, step, steps }` · `speaking: { text }` ·
sessions that need you `{ epicId, title, question }` · `entry.kind: 'error'` + `code` · `entry.source` (typed/voice) ·
widget settings (corner, offset, mini/expanded) in ambient.json.

## Implemented in

| board group | implemented in |
| --- | --- |
| Mini capsule, its confirm/needs/error growth (02–13, flows 14–22) | `src/renderer/ambient/AmbientCapsule.tsx` |
| Expanded panel: header, conversation, confirm card, footer (02–13, flows 15–21) | `src/renderer/ambient/AmbientPanel.tsx` |
| Shell: mini/panel switch, fit, countdown, typed turns, Stop, voice wiring (01 prototype) | `src/renderer/ambient/AmbientWidget.tsx` |
| State precedence off > confirm > needs > error (8 s) > state (01, 23) | `src/renderer/ambient/phase.ts` |
| Tokens (light/dark), bars/spinner/dots animations, reduced motion, fonts (02–13) | `src/renderer/ambient/ambient.css` |
| Window: always on top, fit to capsule/panel, drag + corner snap, remembered position | `src/main/lib/ambient/ambientWindow.cjs` |

Compare the build with `renders/`: `node scripts/ambient-widget-shots.cjs --out <dir>` (every state × light/dark ×
mini/panel; dev only, never in a job gate).

## Deliberate differences

- Board 23's **'Open microphone settings'** (panel) and **'Settings'** (mini) buttons are not built: there is no cross-platform link to the OS microphone settings, and the app adds no per-OS UI chrome (root `AGENTS.md`). The mini sub reads **'Microphone is blocked'** instead.
