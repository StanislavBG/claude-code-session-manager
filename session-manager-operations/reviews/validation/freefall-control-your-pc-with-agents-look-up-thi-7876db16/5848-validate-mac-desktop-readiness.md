# Validation: macOS desktop readiness, provider guard, refusals, human quotes (plan pl-mxtdnnis-d08083)

Base: `b43027255` (no `Base:` line in the validate PRD; taken as the parent of the plan's first commit `d6d87c23e`).
Commits: 5843 `d6d87c23e`, 5844 `e6d745d54`, 5846 `279b0727d`, 5845 `d4858a161`, 5847 `42c2aa2b3`.
Upstream checked: `~/Projects/freefall` tag `v0.3.0` (read with `git show v0.3.0:<path>`).

## Gates (re-run at HEAD 42c2aa2b3)

- `npx vitest run src/main/lib/desktop/__tests__ src/preload src/main/lib/agentOps/__tests__ src/renderer/components/__tests__/DesktopControlSection.test.tsx src/main/lib/feedback-remote/__tests__ src/renderer/state/__tests__/chat.test.ts` (union of every PRD's vitest gate, incl. this PRD's) → 72 files, 1287 tests passed, exit 0.
- `npm run typecheck` → exit 0. `npm run lint:selectors` → OK (942 files). `npm run build` → exit 0 (check-dist-web OK).
- `npm run lint:docs` → doc-hierarchy ok; the five 5847 `grep -q` checks → exit 0.

## Upstream key names (Freefall v0.3.0)

| cited in code | upstream | match |
| --- | --- | --- |
| readiness path | `InputReadiness.swift:178` `Library/Application Support/Freefall/readiness.json` | yes |
| keys `version, checked_at, screen_recording, accessibility, microphone` | `InputReadiness.swift:136` (`version = 1`), `:155-156` CodingKeys; microphone is a String enum (`:14-19`) | yes |
| prefs domain `ai.freefall.app` | `Freefall-Info.plist:13-14` CFBundleIdentifier; `AppState.swift:135` `UserDefaults.standard` | yes |
| `onboarded`, `provider`, `model` keys | `AppState.swift:157`, `:211`, `:467-469` | yes |
| process name `Freefall` (`pgrep -x`) | `Freefall-Info.plist:9-10` CFBundleExecutable `Freefall` | yes |
| provider names | `BrainLaunch.swift:43-60` OpenRouter, OpenAI, Anthropic, Gemini, DeepSeek, Local, ChatGPT plan, Demo | yes |
| hosted fallback | `BrainLaunch.swift:274-275` `provider(named:)` → case-insensitive, unknown falls back to `providers[0]` (OpenRouter) | guard refuses any non-exact name as provider-unknown: safe |
| brain.log path | `BrainProcess.swift:10,51` `~/Library/Logs/Freefall/brain.log` | yes |
| log strings | `loop.py:2318` "no frames captured", `SecureFieldMask.swift:48` "Accessibility is off" | yes |
| "mode unavailable on this client" | `server/session.py:433` | yes |
| LSUIElement | `Freefall-Info.plist:29-30` already `true` | doc states this correctly |

## 5843-mac-desktop-readiness-status — VERIFIED

- ac-1: `freefallMacReadiness.cjs:51-53,104` exports readMacReadiness, null off darwin; test `freefallMacReadiness.test.cjs:36`.
- ac-2: `freefallMacReadiness.cjs:37-49` version===1 and typed keys, else unreadable; path `:84`; test `:76`.
- ac-3: `:74-80` defaults read onboarded/provider/model, failure → null (unknown); providerLocal only `'Local'` `:78`.
- ac-4: `:65-72` pgrep -x Freefall, ps -o lstart=; stale only when running `:94`; test `:54`.
- ac-5: `:55-59` return shape; codes `:20,88-96`; outer try `:97-99` never throws; test `:84`.
- ac-6: `freefallRuntime.cjs:406-427` readiness + boolean ready on both paths; ready = socket up && no problems. The socket-down `reason` no longer stays macos-use-freefall-app at HEAD: 5845 ac-3 deliberately replaced it (app-not-running / onboarding-incomplete / control-socket-closed). Met at d6d87c23e, superseded by plan design.
- ac-7: non-darwin branch untouched; full desktop suite green.
- ac-8: `src/preload/api.d.ts` DesktopStatusResult gains `readiness?: FreefallMacReadiness | null`, `ready?: boolean`.
- ac-9: fixtures in `freefallMacReadiness.test.cjs:41-84` (RD_PATH under `/fx/home`, never real ~/Library) and `freefallRuntime.test.cjs` "socket down + onboarding-incomplete → ready false".

## 5844-mac-desktop-provider-guard — VERIFIED

- ac-1: `desktopSettings.cjs:63-64` MAC_PROVIDERS matches upstream; LOCAL_MAC_PROVIDERS = ['Local']; test `desktopApplySettings.test.cjs:22`.
- ac-2: `freefallRuntime.cjs:180-195` order unknown → Demo → not-local (detail names provider) → restart-needed.
- ac-3: `freefallRuntime.test.cjs` "refusal order …" and "Local allowed, hosted with consent allowed, unknown name refused".
- ac-4: `desktopSettings.cjs:100-124` applyDesktopSettings; used by `desktopIpc.cjs:35` and `remaining.cjs:35,198`.
- ac-5: `desktopSettings.cjs:75-87` mapping (ollama → Local + model; lmstudio/vllm → provider-unsupported-on-mac; hosted only with consent); test `desktopApplySettings.test.cjs:40`.
- ac-6: `:79` rejects leading '-' / control chars; execFile argv `:117-118`; exact argv tests for IPC (`desktopApplySettings.test.cjs:27`) and op (`remainingOps.test.cjs` "desktop.set_settings runs the shared applyDesktopSettings with the exact defaults argv").
- ac-7: `:121` records write time while running; guard clears it once launchedAt > write `freefallRuntime.cjs:190-193`; test "write while running → restart-needed; relaunch after the write → allowed".

## 5845-desktop-refusals-plain-sentences — VERIFIED

- ac-1: `desktopRefusals.json` (one file), `desktopContract.cjs:86-101` REFUSAL_TEXT/refusalText; `src/renderer/lib/desktopRefusals.ts` Vite JSON import; typecheck + build green.
- ac-2: `desktopRefusals.test.cjs:10,21,28` enumeration, 5843/5844 codes, generic unknown sentence.
- ac-3: `freefallRuntime.cjs:199-205,231,253,340,410` cause picker; MACOS_REASON only remains as an exported constant; test "cause picked in order, never macos-use-freefall-app".
- ac-4: `freefallRuntime.cjs:232-233` → mode-unavailable-for-provider; JSON sentence names Demo, dry-run, guide.
- ac-5: `freefallRuntime.cjs:67-79,207-214,413-416` 64 KB tail via injected readTail; test "stopped task cause from brain.log tail".
- ac-6: `desktopAdminRoutes.cjs:22-24` and `desktopIpc.cjs:49-52` add message; `buildAuditEntry` (`desktopContract.cjs:28-36`) never copies reply fields; existing tests updated.
- ac-7: `agentOps/ops/desktop.cjs:33-39` throws the sentence with `.code`; `agentOps.cjs:199` puts code in op_failed body; mcpToolCatalog lists no reason codes (grep) → unchanged.
- ac-8: `DesktopControlSection.tsx` uses refusalText; problems list `desktop-control-problems`; test file updated.
- ac-9: provider field/consent toggle no longer `disabled={darwin}`; restart hint `desktop-control-restart-needed`.

## 5846-human-quote-queued-and-short — VERIFIED

- ac-1: `humanPromptLedgerShortQueued.test.cjs:9,35` + `humanQuote.test.cjs:38` (fail at base: no opt-in, no enqueue record); commit 279b0727d body names `humanPromptLedger.cjs:35/229` and `chatRunner.cjs noteChatRunOrigin` / `chat.ts send()`.
- ac-2: only `agentOps.cjs:177` passes `allowShortWhole` (grep); test `humanPromptLedgerShortQueued.test.cjs:25`.
- ac-3: `humanPromptLedger.cjs:200-211` ≥8 chars, ≥2 words, exact whole match; test `:15`.
- ac-4: new `agentOps/__tests__/humanQuote.test.cjs:38-64` covers all five cases.
- ac-5: `chat.ts:405-409` human-only IPC; `chatRunner.cjs:1754-1756` handler records via noteChatRunOrigin.
- ac-6: `humanPromptLedger.cjs:71-78` 1 s dedupe; chat.test.ts asserts call for human, none for external/question-reply; ledger test `:35`.
- ac-7: `apiSurface.json` row `chat:note-queued-human-prompt` remote `deny`.
- ac-8: `agentOps.cjs:101` HUMAN_REQUEST_UNVERIFIED_REASON; test `humanQuote.test.cjs:64`.

## 5847-mac-desktop-embed-design-and-docs — VERIFIED

- ac-1: `desktop-control-macos.md:17-31` table of brain/runtime/capture/input paths; spot-checked at v0.3.0 (`git ls-tree`, `bundle.sh:124,138`, `Brain.entitlements:5-10`).
- ac-2: TCC `:33-51`, signing `:53-66`, LSUIElement `:68-80`, upstream asks `:82-89`.
- ac-3: every statement in those sections ends with Verified (URL or file:line) or Unverified-needs-Mac-test.
- ac-4: `## Recommendation` `:91`, PRD outline `:97-109`, step 1 = Mac test of Unverified items.
- ac-6: `desktop-control.md` readiness table, provider-not-local guard, defaults write + restart; manual `desktop-control.html` "Mac readiness" list + provider/restart text.
- ac-5: `architecture/README.md` row `desktop-control-macos.md … | REFERENCE |`.

## Findings

### Important

1. `src/main/lib/desktop/desktopSettings.cjs:100-122` (5844) — on darwin EVERY settings save (e.g. toggling `hostedConsent` or `enabled`) re-runs `defaults write` from the merged settings, not only a provider change. While Freefall is running this sets `restartNeeded` and the guard then refuses every run_task with restart-needed until Freefall is relaunched, although the provider did not change. Write only when the patch changes `provider` (or the written value differs from `defaults read`). missKind behavior-wrong.
2. 5843/5844/5845 — all darwin behavior (pgrep/ps/defaults parsing, TCC readiness, brain.log causes) is judged only through injected fixtures on Linux; nothing ran against a real Mac/Freefall.app. Needs a live check on a Mac (covered in part by 5847's Follow-up). missKind not-checked-live.

### Minor

3. `src/main/lib/desktop/freefallRuntime.cjs:406` (5843) — each darwin status() spawns 5 processes (pgrep, ps, 3× defaults read) and run_task spawns them again in the guard; fine for a manual poll, costly if status is polled often. missKind other.
4. `src/main/lib/desktop/desktopSettings.cjs:71-73` (5844) — restartPending (`macPrefsWrittenAt`) is module memory: an SM restart forgets a pending Freefall restart, so a task may run on the old provider. missKind other.
5. `src/main/lib/desktop/desktopSettings.cjs:86` (5844) — a hosted provider without `:model` writes only `provider`, leaving the previous (e.g. Local) `model` in prefs; Freefall then runs the hosted provider with an Ollama model name. missKind behavior-wrong.
6. `src/main/lib/feedback-remote/humanPromptLedger.cjs:71-78` (5846) — the 1 s dedupe never covers delivery of a prompt that waited behind a turn (usually > 1 s), so a queued prompt is still recorded twice and uses two of the 10 per-session slots. Matches the PRD's literal wording, not its intent ("delivery does not double-record"). missKind behavior-wrong.
7. `src/main/lib/feedback-remote/__tests__/humanPromptLedgerShortQueued.test.cjs:25` (5846) — ac-2's "crossProjectFeedback/taskSwitch refuse a short whole quote" is proven by a source grep plus a 3-arg ledger call, not by calling those modules. missKind missing-test.
8. `src/main/lib/agentOps/ops/desktop.cjs:35` (5845) — the op error is only the plain sentence; `refusalText` ignores `detail`, so an agent sees "uses a hosted provider" without the provider name (still in the op body's `code` only as the code). missKind other.
9. Commit `42c2aa2b3` (5847) trailer — "Follow-up: run the Mac test of the Unverified-needs-Mac-test TCC/signing items in desktop-control-macos.md". missKind other.
