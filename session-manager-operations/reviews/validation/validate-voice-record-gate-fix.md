# Validation — voice-record-gate-single-source-fix (5806)

Validator PRD: 5807-validate-voice-record-gate-fix. No `Base:` line in the validate PRD; commits
taken from `git log -30` over the PRD's files: **618dedefd** `fix(voice): route all record refusals
through logRecordRefusal; release-only cold-start e2e via main key hook` (no `Follow-up:` trailers).
Electron / e2e not launched (the live `test:e2e:release` run is the architect's at PLAN SETTLED).

## 5806-voice-record-gate-single-source-fix — VERIFIED

| Criterion | Met | Evidence |
| --- | --- | --- |
| ac-1 | yes | `src/renderer/state/voice.ts:654` `logRecordRefusal('draining','start-recording',…)`; `:1076` `logRecordRefusal('no-active-tab','hotkey',{…phase:'armed-promote'})`; `voiceColdStartMatrix.test.ts:215-230` adds both cases asserting the spy sees `['no-active-tab','hotkey',…]` / `['draining','start-recording',…]` (pass). Grep of `log.warn/info` for refusal wording in voice.ts, VoiceButton.tsx, EpicComposer.tsx: only hit is the sink itself (`voice.ts:1203`). |
| ac-2 | yes | `voice.ts:1174-1178` selectCanStartRecording has its own JSDoc; `voice.ts:1215-1219` "Pure predicate…" JSDoc directly above `selectCanRecord`. |
| ac-3 | yes | `src/main/voiceHotkey.cjs:189-199` `fireWindowInputForTest` calls the live `beforeInputHandler`; `globalThis.__smVoiceHotkeyE2E` set only when `process.env.SM_E2E === '1'` (the flag `launchApp.ts:168` sets and `index.cjs`/`usage.cjs` already use). `voiceHotkeyE2EHook.test.cjs` covers absent-without-flag + keyDown/keyUp + wrong-modifier rejection (pass). |
| ac-4 | yes | `tests/e2e/voice-cold-start.spec.ts` gone; `tests/e2e-release/voice-cold-start.spec.ts` fires keyDown then keyUp through the hook, asserts `modelStatus==='idle'` then `isRecording` true. `playwright.config.ts` testMatch is `tests/e2e/**` (does not match `tests/e2e-release/`). `node scripts/check-e2e-budget.cjs` → `e2e budget ok: 18/19`. |
| ac-5 | yes | `package.json` `"test:e2e:release": "xvfb-run -a playwright test --config playwright.release.config.ts"`; `playwright.release.config.ts` testDir `tests/e2e-release`; `tests/README.md:153` documents it as architect release-time check, main checkout, no live jobs. |
| ac-6 | yes | `tests/e2e/_helpers/launchApp.ts:97` `export const FAKE_AUDIO_ARGS`; spec imports it and passes `extraArgs: FAKE_AUDIO_ARGS`. |

Gate (re-run, foreground):
- `timeout 300 npx vitest run src/renderer/state/__tests__ src/renderer/components/epics src/main/__tests__/voiceHotkey` → 81 files / 1066 tests passed, exit 0.
- `timeout 300 npm run typecheck && timeout 120 npm run lint:selectors` → exit 0 (`check-unstable-selectors: OK (938 files scanned)`).
- Validator gate `timeout 300 npx vitest run src/renderer/state/__tests__` → 41 files / 485 tests passed, exit 0.

## Findings

### Critical
- none

### Important
- none

### Minor
1. `tests/e2e-release/voice-cold-start.spec.ts` (not-checked-live) — the spec's real-Electron run is unverified here by design; the architect must run `npm run test:e2e:release` from the main checkout at PLAN SETTLED with no jobs live.
2. `src/main/voiceHotkey.cjs:450-451` (other) — `fireWindowInputForTest` and `__attachBeforeInputForTest` are exported from `module.exports` unconditionally; only the `globalThis` hook is SM_E2E-gated. Harmless (main-process require only, no IPC route), but the test seam is wider than the flag implies.
3. `tests/e2e-release/voice-cold-start.spec.ts:21-36` (other) — `toInput` re-parses Electron accelerators by hand, duplicating `parseAccelerator` in `voiceHotkey.cjs`; the two could drift (e.g. a new key family). Could reuse the main parser via `createRequire`.

Security: no secrets, no new IPC/route; the hook is main-process-global only and gated on SM_E2E=1. No path or input handling added.
