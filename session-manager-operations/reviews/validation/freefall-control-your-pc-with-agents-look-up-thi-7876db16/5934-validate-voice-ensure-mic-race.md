# Validation — voice-ensure-mic-release-race (5933)

Validator PRD 5934. No `Base:` line in the validate PRD; base taken as `4aa4ad3aa` (parent of the only
landed commit `f4ff2c083` "fix(voice): release during ensure-mic cancels pending start; desktop task log tag per caller").

## 5933-voice-ensure-mic-release-race — REFUTED

The hold-mode hotkey key-up path still never cancels a pending ensure-mic start.

| Criterion | Met | Evidence |
| --- | --- | --- |
| ac-1 | no | `stopRecording` clears `pendingMicStart` (voice.ts:909), and the `.then` bails when it is null (voice.ts:639-644), so a direct `stopRecording()` cancels. **The hold-mode hotkey path does not reach it:** on `down`, `s.startRecording(tabId)` returns early while ensureMic is pending, `isRecording` stays false, so the hotkey logs `did-not-engage` and sets `hotkeyState: 'idle'` (voice.ts:1103-1119). On `up`, only `hotkeyState === 'armed'` or `'recording'` act (voice.ts:1128-1150); with `'idle'` nothing calls `stopRecording`, `pendingMicStart` survives, and the granted resolve starts a recording after key-up that no key-up will stop. That is the reported bug (fb_mxtf5mfk), still present for the hotkey. |
| ac-2 | yes | voiceEnsureMic.test.ts:74-119 has the three deferred-ensureMic cases (press/release/resolve → no recognition; press/resolve held → one; press/release/press/resolve → exactly one). They drive `startRecording`/`stopRecording` directly, not the hotkey down/up path, so they don't catch the ac-1 gap. |
| ac-3 | yes | desktopRoute.ts:13-14 adds a required `tag: 'voice' \| 'desktop'`; desktopRoute.ts:44 `log.info(opts.tag, …)`; EpicComposer.tsx:132 passes `'desktop'`; voice.ts:836 passes `'voice'`; desktopRouteTag.test.ts:21-26 asserts the `'desktop'` tag. |
| ac-4 | yes | desktop-control-embedded.md:112 "The `desktopCleanup` quit-wait polls `pgrep -x Freefall`; that macOS process name: Unverified-needs-Mac-test." |

Gate (re-run):
- `timeout 300 npx vitest run src/renderer/state/__tests__ src/renderer/lib src/renderer/components/epics` → 225 files, 2469 tests passed, exit 0.
- `npm run typecheck && npm run lint:selectors && npm run lint:docs` → exit 0 (selectors OK, 974 files; doc-hierarchy ok).

## Findings

### Critical
- `src/renderer/state/voice.ts:1103-1150` — (behavior-wrong) Hold-mode hotkey press during the ensure-mic check sets `hotkeyState` to `idle` (`did-not-engage`), so its key-up never calls `stopRecording` and the pending start is not cancelled. The recording starts after the key is released, and nothing stops it. Fix: have the hotkey treat a pending mic check as engaged (e.g. a `'pending'`/`armed`-like state whose `up` clears `pendingMicStart`), or clear `pendingMicStart` on every hold `up`.

### Important
- `src/renderer/state/__tests__/voiceEnsureMic.test.ts:74` — (missing-test) No test drives `handleHotkey`/armHotkey `down` → `up` → resolve 'granted'; ac-1 names that path explicitly.

### Minor
- `src/renderer/state/__tests__/voiceEnsureMic.test.ts:89` — (missing-test) ac-1 says "status pill stays idle"; the cancel test asserts `isRecording === false` only, not `statusPill`.
- `src/renderer/state/voice.ts:909` — (other) `stopRecording` clears the pending start globally, not "for that tab" as ac-1 words it; harmless in practice since only one pending start exists, but it differs from the spec text.
