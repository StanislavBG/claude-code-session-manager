# Validation — voice-first desktop control (plan pl-mxtp7y6y-944490, fb_mxtf5mfk_bcp4ljlc)

Validator PRD: 5926-validate-voice-first-desktop. Date: 2026-12-18 (PST).
Base: no `Base:` line in the validator PRD; used 59174a561 (parent of the first plan commit).
Range 59174a561..HEAD also holds 25ba75e84 (macOS Freefall.app fix) from another plan; not judged here.

| PRD | Commit | Verdict |
| --- | --- | --- |
| 5923-agent-quote-kept-on-refusal | 6f09e5af1 | VERIFIED |
| 5924-typed-computer-command | b5f298d7b | VERIFIED |
| 5925-mac-mic-and-global-talk-key | db48c3030 | VERIFIED |

## 5923-agent-quote-kept-on-refusal — VERIFIED

- ac-1: `src/main/lib/agentOps/agentOps.cjs` set branch (~l.209-219): `succeeded(result)` false -> `usedQuotes.delete(quoteKey)`, 200 `{ok:true, op, result}` unchanged, no audit; true -> mark used + `agent_op` audit. Throw path unchanged (still frees).
- ac-2: `defineOp` takes optional `succeeded` (type-checked), `defaultSucceeded` = not `{ok:false}` object; `ops/desktop.cjs` `succeeded: r => !!(r && r.ok === true)`.
- ac-3: `__tests__/quoteRefusal.test.cjs` covers (a) not-installed refusal then retry runs, (b) 409 request_already_used, (c) concurrent 409 + retry after throw, (d) undefined/null = success. desktopOps.test.cjs passes.
- Header comment + ops.list summary updated; `grep 'freed only if run throws'` over the repo -> no hits.
- Gate: `vitest run src/main/lib/agentOps/__tests__` -> 15 files / 271 tests passed; `npm run typecheck` -> exit 0.

## 5924-typed-computer-command — VERIFIED

- ac-1: `src/renderer/lib/desktopRoute.ts` exports `routeDesktopTask(task,{onDisabled})`; voice.ts uses `'fallthrough'` and delivers on `'pass'`; voice tests pass unchanged.
- ac-2: `EpicComposer.submit()` runs `matchDesktopCommand` first and only falls through to send on non-match. useChat.send untouched. NewEpicCard skipped with reason in commit body (its send is the composed AIM opening prompt from `handleCreate`, not human-typed chat text; confirmed at NewEpicCard.tsx ~l.541-670) — allowed by the PRD's implementation note.
- ac-3: `DESKTOP_OFF_MESSAGE` matches; refuse mode shows `res.message` else `reason`; getSettings/runTask reject and missing API -> `toast.error`; draft kept (only `onRan` clears it).
- ac-4: EpicComposer.test.tsx: match on, "Computer: open gedit", off, refusal, getSettings rejects, API missing, non-match + bare "computer,". `state/__tests__/chatDesktopBypass.test.ts` asserts external/question-reply never call runTask/getSettings. NewEpicCard tests skipped with the component (see ac-2).
- ac-5: one `getSettings` on mount guarded by `window.api?.desktop`; hint testid `epic-composer-desktop-hint` only when enabled.
- Gate: `vitest run src/renderer/state/__tests__ src/renderer/components/epics src/renderer/lib` -> 224 files / 2464 tests passed; typecheck exit 0; `lint:selectors` OK.

## 5925-mac-mic-and-global-talk-key — VERIFIED

- ac-1: `voiceHotkey.cjs` `ensureMic` + `ipcMain.handle('voice:ensure-mic')`; non-darwin granted; darwin asks unless granted; restricted/false/reject -> denied. Preload `voice.ensureMic`, api.d.ts `VoiceEnsureMicResult`, ipcSchemas `voiceEnsureMicResult`, apiSurface row remote `deny`. voice.ts startRecording awaits it and toasts `MIC_BLOCKED_MSG`. Tests: voiceHotkeyGlobalMac.test.cjs (ensureMic cases), state/__tests__/voiceEnsureMic.test.ts.
- ac-2: `voiceSettings.validateConfig(cfg,{platform})` -> `{ok,reason}`; `chordOf` normalises aliases, order-insensitive; voiceSettingsPlatform.test.cjs covers Control+Option+Space, Alt+Ctrl+Space refused, CmdOrCtrl+Space accepted; set-hotkey throws `Error(verdict.reason)`.
- ac-3: `HOLD_GLOBAL_REASON` exact string; tests assert `globalShortcut.register` called with `Cmd+Option+V` on darwin and not called on Ctrl+Space refusal.
- ac-4: both test files exist at the named paths and ran under the gate filters.
- ac-5: voice-engines.md `## Mac setup` (Settings > Voice, global, toggle, avoid Ctrl+Space, Microphone grant); desktop-control-macos.md links `voice-engines.md#mac-setup`.
- Gate: vitest filters -> 36 files passed (1 skipped) / 311 tests; typecheck exit 0; `lint:docs` ok.

## Validator gate

`timeout 300 npx vitest run src/main/lib/agentOps/__tests__ src/renderer/state/__tests__` — see final run in the job transcript (exit 0).

## Findings

### Important

1. `src/renderer/state/voice.ts:626-641` (5925) — `stopRecording` does not cancel a pending mic check. In hold mode a press released before `voice:ensure-mic` resolves (e.g. while the first macOS consent dialog is up) starts recording AFTER key-up, with no key-up to stop it. missKind behavior-wrong.
2. 5925 — never exercised on real macOS (consent dialog, global key registration); tests stub electron. needs a live check on a Mac. missKind not-checked-live.
3. 5923 — the /admin/ops/set refusal path was judged on unit tests only; needs a live http criterion. missKind not-checked-live.

### Minor

1. `src/renderer/lib/desktopRoute.ts:43` (5924) — typed composer tasks log under the `'voice'` tag (`voice desktop-task`), mislabelling their source in logs. missKind other.
2. 5924 — ac-4 "core cases also in a NewEpicCard test" not done because NewEpicCard was skipped (justified). missKind other.
3. Validator PRD has no `Base:` line; base inferred as 59174a561. missKind other.
