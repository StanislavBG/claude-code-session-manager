# Validation: queued-prompt-removal-wired (5855)

Base: none given in the validate PRD; used `git log -5 -- <files>`. Landed commit: `d04ad029d` (fix(chat): clear ledger queued mark on queued-prompt removal; drop 10-min queued TTL).

## 5855-queued-prompt-removal-wired: VERIFIED

- ac-1, met. `src/renderer/state/chat.ts:423-429` `removeQueued` plus `resetThread`/`dropTab` (:431, :454) call `noteQueuedRemoved` (:481-489). It sends only for `origin === 'human'`, with the same `{sessionId, prompt: text}` that the enqueue path records (:410). IPC `chat:note-queued-human-prompt-removed` is in `src/main/chatRunner.cjs:1759-1761` and calls `humanPromptLedger.removeQueuedPrompt`. The schema reuses `chatNoteQueuedHumanPrompt` (`ipcSchemas.cjs`). The preload, `api.d.ts` and the `apiSurface.json` row use `remote: "deny"`. `chat.test.ts:1651-1675` checks that the call happens on removal and on reset, does not happen for an external prompt, and is not repeated on delivery. The only other place that drops a ticket is dequeue (chat.ts:660), which is delivery.
- ac-2, met. `QUEUED_TTL_MS` and its expiry loop are removed from `humanPromptLedger.cjs:69-80`; the mark now stays until delivery or `removeQueuedPrompt` (:280-291), within the 24 h `TTL_MS`. Test `humanPromptLedgerQueuedCallers.test.cjs:64-71`: queue, advance 30 min, deliver, `__entryCountForTest` = 1. Test :73-83: remove, then fresh send gives 2 entries with `at` = t1.
- ac-3, met. `desktopMalformedPrefsAt.test.cjs:8-9` has an `afterEach` that runs `rmSync` on each temp dir, and both `mkdtempSync` calls push to `dirs`. No other test touched by this PRD calls `mkdtempSync` (grep).

Gate (re-run):
- `npx vitest run src/main/lib/feedback-remote/__tests__ src/main/lib/desktop/__tests__ src/renderer/state/__tests__/chat.test.ts src/preload`: 59 files, 1022 tests passed, exit 0.
- `npm run typecheck && npm run lint:selectors`: exit 0 (`check-unstable-selectors: OK (942 files scanned)`).
- Validator gate `npx vitest run src/main/lib/feedback-remote/__tests__`: 45 files, 812 tests passed.

## Findings

### Critical
none

### Important
none

### Minor
1. `src/renderer/state/chat.ts:423`: commit trailer: "Follow-up: no UI calls useChat.removeQueued yet — add a remove button to EpicQueuePanel". Nothing in production calls the single-ticket remove path yet; only reset and drop reach main. (other)
2. `src/renderer/state/chat.ts:660`: when a queued human ticket is dispatched to a PRD at dequeue instead of being delivered to chat, its queued mark is not cleared. A fresh send of the same text within 24 h is then absorbed into the old entry and keeps the old `at`. This is a documented judgment call by the implementer. (behavior-wrong)
3. `src/main/lib/feedback-remote/humanPromptLedger.cjs:286`: `removeQueuedPrompt` clears only the first queued entry with the same text. Two identical queued prompts, with one removed, behave correctly only because enqueue dedupes within 1 s. This is an edge case, recorded for completeness. (other)
