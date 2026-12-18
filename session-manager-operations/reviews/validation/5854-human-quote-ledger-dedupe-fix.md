# Validation: 5853-human-quote-ledger-dedupe-fix

Base: no `Base:` line in the validate PRD. Used `40c0218aa^` (the parent of the PRD's only commit).
Commit: `40c0218aa fix(feedback-remote): queued ledger flag expires; keep desktop settings on bad macPrefsWrittenAt`

## Verdict: VERIFIED

| Criterion | Met | Evidence |
| --- | --- | --- |
| ac-1 count helper + exactly-1 test, red without dedupe | yes | `humanPromptLedger.cjs:297` `__entryCountForTest`, exported at :318. The test is at `humanPromptLedgerQueuedCallers.test.cjs:55-62` (`toBe(1)`). In a scratch copy (`$TMPDIR`, since deleted) I changed :80 to `if (false && pending)`. Result: `× queued then delivered = exactly one entry (count helper)`, `AssertionError: expected 2 to be 1`, 1 failed / 5 passed. |
| ac-2 queued flag expires (10 min, or on removal), fake-time test | yes | `QUEUED_TTL_MS` is at `humanPromptLedger.cjs:40`; the expiry sweep is at :78; `removeQueuedPrompt` is at :283. The tests at `test.cjs:64-86` cover both the TTL path and the removal path, and assert count 2 with `at === t1`. Scratch mutant (the :78 sweep deleted): `expected 1 to be 2`, so the test goes red. |
| ac-3 bad macPrefsWrittenAt dropped, rest kept | yes | The pre-strip is at `desktopSettings.cjs:48-49`; FileSchema is still strict for other keys. `desktop/__tests__/desktopMalformedPrefsAt.test.cjs:8-15` stores enabled:true with 'garbage' and reads enabled:true. A second test checks that an unknown key still falls back to defaults. Scratch mutant (pre-strip deleted): `expected false to be true`, so the test goes red. |

Gate (re-run on the real tree):
- `timeout 300 npx vitest run src/main/lib/feedback-remote/__tests__ src/main/lib/desktop/__tests__`: 56 files / 927 tests passed, exit 0.
- `timeout 300 npm run typecheck`: exit 0.

This validate PRD's own gate (`npx vitest run src/main/lib/feedback-remote/__tests__`) is a subset of the gate above, and it passed.

## Diff review

`git diff 40c0218aa^..HEAD --stat`: 4 files, +92/-2. All 4 are inside the PRD's `# Files` section. The diff adds no new input surface: `removeQueuedPrompt` checks its argument types and never throws. There are no secrets and no path handling. No existing helper is duplicated: it reuses `normalize` and `ledger`.

## Findings

### Minor
- `src/main/lib/feedback-remote/humanPromptLedger.cjs:283`: Follow-up trailer on 40c0218aa: "wire renderer queued-prompt removal to humanPromptLedger.removeQueuedPrompt (no caller yet; outside this PRD's files)". Nothing in `src/` calls `removeQueuedPrompt`, so the removal path is tested but never used in production.
- `src/main/lib/feedback-remote/humanPromptLedger.cjs:78`: The TTL is measured from the enqueue time. A prompt that waits in the queue for more than 10 minutes behind a long agent turn is therefore recorded twice when it is finally delivered. The duplicate does no harm (both entries are the human's real words), but it brings back the double count this fix targets, for long queues. The spec asked for exactly this behavior; I note it so the architect can decide.
- `src/main/lib/desktop/__tests__/desktopMalformedPrefsAt.test.cjs:9`: The tests make `mkdtempSync` temp homes and never remove them, so a directory is left in the OS tmpdir on every run.
