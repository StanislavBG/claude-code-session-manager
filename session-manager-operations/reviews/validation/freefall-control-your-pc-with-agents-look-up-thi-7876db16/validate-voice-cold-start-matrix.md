# Validation — voice-cold-start-entry-matrix (5802)

Base: none on the validate PRD; plan = one commit `69313b6c2` (on top of the fix `4be7df41c`). Combined diff: `git show 69313b6c2 --stat` — `EpicComposer.tsx` (+2/-1), `voiceColdStartMatrix.test.ts` (+228), `voiceIdleModelPress.test.ts` (-95, folded in).

## 5802-voice-cold-start-entry-matrix — VERIFIED

- ac-1: `src/renderer/state/__tests__/voiceColdStartMatrix.test.ts:92-115` seeds `modelStatus: 'idle'`. Then `expectColdStartRecords` asserts `preloadModel` was called, `createRecognition` was called, `modelStatus` is 'ready' and `isRecording` is true. There is one row per entry point: hotkey hold :142, hotkey toggle :148, global toggle :154 (`source: 'global'`, the document has no focus), VoiceButton click :161, wake word :173 (`onFinal('computer, open gedit')` → `desktop.runTask`), Epic composer sink :182 (the dictated text lands in the textarea).
- ac-2: `:60,:114` — every row asserts that no log matches `/miss-model-loading|click_rejected|did not engage|no-active-tab/`.
- ac-3: `:204-227` walks `src/renderer` (skipping tests) and compares the files that call `selectCanRecord` with `COVERED_CALLERS`. A mutation check passed: a scratch copy with an added `lib/zzFakeCaller.ts` failed that row (`+ "lib/zzFakeCaller.ts"`).
- ac-4: In a scratch copy under $TMPDIR, `patch -R` of `4be7df41c`'s VoiceButton.tsx and voice.ts hunks gave `Tests 5 failed | 2 passed`. The failing rows were hotkey hold, hotkey toggle, global toggle, VoiceButton click and wake word, each with `AssertionError: expected "vi.fn()" to be called at least once`. Reverting 69313b6c2's EpicComposer hunk also turns the Epic composer row red. Nothing was reverted in the worktree.
- Gate: `timeout 300 npx vitest run src/renderer/state/__tests__ src/renderer/components/__tests__/VoiceButton` → 41 files and 481 tests passed. `timeout 300 npm run typecheck` → exit 0.

## Findings

### Critical
- none

### Important
- none

### Minor
1. `src/renderer/components/epics/EpicComposer.tsx:85-86` — this production file is outside the PRD's `# Files` (`src/renderer/state/__tests__/`). The change is justified: the matrix found that the Epic composer mic still refused 'idle', and the commit message says so. The fix copies the VoiceButton idle bypass (`reason !== 'idle'`) a second time; the gate check is now written out in two components.
2. `src/renderer/state/__tests__/voiceColdStartMatrix.test.ts:60` — refusal detection depends on a hand-kept regex of log messages. A new refusal message with different wording would pass unnoticed.
3. The 5802 outcome record holds no run report text, so the PRD's "stated in the run report with the output" for ac-4 could not be read. This validation's scratch revert above supplies that output instead.
4. All coverage is jsdom with mocked recognition. No live Electron mic or hotkey check from a cold model exists in this plan.
