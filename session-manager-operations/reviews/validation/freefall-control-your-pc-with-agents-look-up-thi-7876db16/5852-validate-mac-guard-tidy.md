# Validation: macOS guard tidy + ledger dedupe (5852)

Base: `6ff169feb` (no `Base:` line in the PRD; taken as the parent of the plan's two commits). HEAD at validation: `54869562e`.
Commits: `b07fcec77` (5851 ledger), `54869562e` (5850 desktop). No `Follow-up:` trailers.

Gates re-run (foreground):
- `npx vitest run src/main/lib/desktop/__tests__ src/main/lib/agentOps/__tests__ src/main/lib/feedback-remote/__tests__ src/main/lib/tasks/__tests__` → 83 files, 1526 tests passed.
- `npm run typecheck` → both tsc passes clean.
- This PRD's gate `npx vitest run src/main/lib/desktop/__tests__ src/main/lib/feedback-remote/__tests__` → green (see end).

## 5850-mac-provider-guard-tidy — VERIFIED

- ac-1 met: `desktopSettings.cjs:148-150` returns `{restartNeeded:false, macPrefs:{written:false, unchanged:true}}` with no execFile when readiness provider+model equal the mapped prefs; `desktopApplySettings.test.cjs` loops enabled/hostedConsent/defaultMode, asserts no calls, no write time, and runTask not `restart-needed`.
- ac-2 met: `desktopSettings.cjs:37,90-99` FileSchema + persisted `macPrefsWrittenAt` in desktop.json (stripped from readDesktopSettings); `freefallRuntime.cjs:191-192` reads it per call; test "prefs write time persists: a fresh runtime refuses restart-needed until Freefall relaunches" uses two fresh runtimes.
- ac-3 met: `desktopSettings.cjs:158` `defaults delete ai.freefall.app model` when no model; test asserts exact argv `[write provider -string OpenAI], [delete model]`.
- ac-4 met: `freefallRuntime.cjs:81,92-105` 2 s cache keyed on settings generation; test counts execFile: status+runTask = 5, t=1500 still 5, after write 10, t=4000 15. Generation bumped at `desktopSettings.cjs:77,159`.
- ac-5 met: `desktopContract.cjs:90-96` appends detail for provider-not-local; `agentOps/ops/desktop.cjs:35` passes `out.detail`; `desktopOps.test.cjs` asserts op message matches /OpenAI/.

## 5851-human-quote-ledger-dedupe-and-callers — REFUTED

- ac-1 NOT met (missing-test): implementation is right (`humanPromptLedger.cjs:72-81` folds a non-queued record into a pending `queued` entry; `chatRunner.cjs:1755` passes `queued:true`), but the test "queued then delivered 5 s later = one ledger entry" does not detect two entries. Scratch probe running the test's exact sequence against the real module with the queued flag OFF (two entries, the original bug) gives the same assertion results `{assert1:true, assert2:true}` as with it ON: with 2 entries, the 9 fillers evict the queued copy and the delivered copy survives, then the 11th filler evicts that too. The criterion requires a test that "finds one ledger entry"; this one passes with the bug present.
- ac-2 met: `humanPromptLedgerQueuedCallers.test.cjs` calls real `verifyAutoStart` (now exported, `crossProjectFeedback.cjs:1600`) → `granted:false`, reason /not found/; real agentOps route `/admin/ops/set` → 200; `taskSwitchRoute.test.cjs:631-643` calls the real route with a 19-char whole message → status ≥400, ok:false, no write.

## Findings

### Important
- `src/main/lib/feedback-remote/__tests__/humanPromptLedgerQueuedCallers.test.cjs:14-28` (5851, missing-test): the one-entry test is non-discriminating — it passes on the pre-fix two-entry behavior. Needs a check that actually counts entries (e.g. exactly 9 fillers then the find must still succeed only if one slot was used, or an exported count helper).

### Minor
- `src/main/lib/feedback-remote/humanPromptLedger.cjs:72-81` (5851, behavior-wrong): a `queued` flag never expires. A prompt removed from the queue before delivery leaves a pending entry; a later fresh send of the same text is folded into it and keeps the old enqueue `at`, which can make a time-windowed check (e.g. taskSwitch `request_older_than_switch`) judge it older than it is.
- `src/main/lib/desktop/desktopSettings.cjs:37,44-47` (5850, other): FileSchema is `.strict()` and includes `macPrefsWrittenAt`; a malformed stored value makes the whole desktop.json read as DEFAULTS (desktop control off) instead of dropping just that field.
- (5850, not-checked-live): darwin `defaults write/delete` and the readiness cache were judged only through injected execFile fakes on this Linux host; no real-Mac run.
