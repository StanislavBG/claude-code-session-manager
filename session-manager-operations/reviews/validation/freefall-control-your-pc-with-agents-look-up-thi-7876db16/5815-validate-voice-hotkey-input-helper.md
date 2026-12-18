# Validation — 5814-voice-hotkey-input-from-accelerator

Base: `d1c89115b` (parent of landed commit `215ea0d5a`). Range `d1c89115b..215ea0d5a`, one commit:
`215ea0d5a feat(voice): inputsForAccelerator helper shared by app and release e2e`. No `Follow-up:` trailers.

## 5814-voice-hotkey-input-from-accelerator — VERIFIED

| Criterion | Met | Evidence |
| --- | --- | --- |
| ac-1 | yes | `src/main/voiceHotkey.cjs:116-133` defines `inputsForAccelerator`. It calls `parseAccelerator` (line 117) and maps Space→`' '`/`Space`, letters→`KeyX`, digits→`DigitN` and F1–F24, which are the same branches as `keyMatches` (lines 94-109). It is exported at `module.exports` (around line 471). |
| ac-2 | yes | `src/main/__tests__/voiceHotkeyInputsForAccelerator.test.cjs:11-21` loops over the four named accelerators and asserts `keyMatches(down, parsed.key)` and `modsMatch(down, parsed.mods)`. The PRD's argument order `(parsed, input)` was a spec typo; the real signature is `(input, key)`. |
| ac-3 | yes | `tests/e2e-release/voice-cold-start.spec.ts:22-23,50,55` uses `inputsForAccelerator(accel).down/.up`. `toInput` and the `Parsed` type are gone. The only remaining `code:` hit is the `InputLike` type at line 17, which is not a mapping. |
| ac-4 | yes | `timeout 120 npx playwright test --list --config playwright.release.config.ts` → `voice-cold-start.spec.ts:29:1 › window push-to-talk hotkey records from a cold (idle) model` / `Total: 1 test in 1 file`, exit 0. |

Gate (re-run, foreground):
- `timeout 300 npx vitest run src/main/__tests__/voiceHotkey` → 3 files, 9 tests passed, exit 0.
- `timeout 300 npm run typecheck` → exit 0.
- `timeout 120 npx playwright test --list --config playwright.release.config.ts` → 1 test listed, exit 0.

E2E was not run, because the PRD forbids it in jobs. The architect runs `npm run test:e2e:release` at PLAN SETTLED.

## Combined diff review

3 files, +57/−21. No unsafe input handling, secrets or path traversal. The helper reuses `parseAccelerator` and does not duplicate it. `keyMatches` and `modsMatch` are now also exported, for tests.

## Findings

### Critical
- none

### Important
- none

### Minor
1. `tests/e2e-release/voice-cold-start.spec.ts:44`: when no accelerator is configured, the spec falls back to `'F1'`. `parseAccelerator` rejects a key with no modifier (`voiceHotkey.cjs:56`), so on that path `inputsForAccelerator` throws. This failure existed before this PRD (the old `toInput` also threw), but the fallback is still dead code. It should be a valid chord such as the app default, or the spec should fail with a clear message. (missKind behavior-wrong)
2. `src/main/voiceHotkey.cjs:116-133`: the helper writes its own copy of the key/code branches instead of deriving them from `keyMatches`. Today the test covers the drift risk for the four accelerators only; named keys outside those branches (e.g. `Enter`, `Tab`) fall through to `key=code=k` and have no test. (missKind missing-test)
3. Process: the dev-lead reported no captured red run (test and helper were written together). (missKind other)
