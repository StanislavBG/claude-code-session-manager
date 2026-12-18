# Validation — voice-record-gate-single-source (5804)

Validator PRD: 5805-validate-voice-record-gate-single-source. No `Base:` line in the validator PRD;
base taken as `6ed74416c` (parent of the only commit touching the PRD's files, `eb0738764`).

## voice-record-gate-single-source — REFUTED

Two hotkey refusal paths in voice.ts still log on their own instead of going through the single
refusal sink, so ac-2 ("every refusal in voice.ts … goes through one exported function") is not met.

Commit: `eb0738764 refactor(voice): single record gate + structural refusal sink; cold-start e2e spec` (no Follow-up trailers).

| ac | met | evidence |
| --- | --- | --- |
| ac-1 | yes | `src/renderer/state/voice.ts:1182` `selectCanStartRecording` → `{ ok: canRecord \|\| reason === 'idle', reason }`; used in `VoiceButton.tsx:16,20` and `EpicComposer.tsx:64`; `grep -rnE "reason\s*!==\s*'idle'" src/renderer` (non-test) → clean; matrix test asserts the same. |
| ac-2 | **no** | `logRecordRefusal` / `recordRefusal.log` (voice.ts:1195-1217) used at voice.ts:1025,1094,1109, VoiceButton.tsx:33, EpicComposer.tsx:86; matrix spies on `recordRefusal.log` (voiceColdStartMatrix.test.ts:98), regex removed, 9/9 pass. But `voice.ts:1076` `log.warn('voice-hotkey','armed-promote-no-tab')` (armed hotkey press refused for no tab) and `voice.ts:654` `startRecording: prior handle still draining, ignoring` bypass the sink. |
| ac-3 | yes | `tests/e2e/voice-cold-start.spec.ts` exists: header lines 4-8 say release-time, main checkout, no live jobs, never in a gate; launches via `launchApp({ openProject, extraArgs: FAKE_AUDIO_ARGS })` (Chromium `--use-fake-device-for-media-stream`/`--use-fake-ui-for-media-stream`), presses the configured accelerator, polls `__voice.isRecording` true + `recording-status` visible. Not in either gate. Not run (per PRD). |
| ac-4 | yes | `tests/README.md:149-153` "## Release-time checks" lists the spec with its command. |

Gate (re-run, foreground):
- `timeout 300 npx vitest run src/renderer/state/__tests__ src/renderer/components/epics` → 80 files, 1062 tests passed, exit 0.
- `timeout 300 npm run typecheck && timeout 120 npm run lint:selectors` → exit 0, "check-unstable-selectors: OK (938 files scanned)".
- Extra: `npm run lint:e2e-budget` → "e2e budget ok: 19/19" (at the ceiling).

## Findings

### Important
- `src/renderer/state/voice.ts:1076` — `armed-promote-no-tab` refusal (an armed hotkey press with no tab at model-ready) logs directly via `log.warn`, not `logRecordRefusal`; the matrix spy cannot see it (the old regex missed it too). Same for `voice.ts:654` (`startRecording` refusing while a prior handle drains). ac-2 unmet. (behavior-wrong)
- `tests/e2e/voice-cold-start.spec.ts` — only judged from code; never executed (needs a release-time live run by the architect, as the PRD intends). (not-checked-live)

### Minor
- `src/renderer/state/voice.ts:1174-1181` — the new `selectCanStartRecording` JSDoc was inserted between `selectCanRecord`'s JSDoc ("Pure predicate. F1 hotkey imports this directly…") and its definition, orphaning that doc block above the wrong export. (other)
- `tests/e2e/voice-cold-start.spec.ts` — matched by playwright `testMatch: tests/e2e/**/*.spec.ts`, so plain `npm run test:e2e` runs it too, contradicting the README's "never in a job or a PRD gate" unless every e2e gate excludes it; e2e budget now at 19/19. (other)
- "Chromium fake-audio pattern used by the existing mic e2e helpers": no other file in tests/ carries those flags; the spec uses standard Chromium flags, so the pattern exists only in this spec. (other)
