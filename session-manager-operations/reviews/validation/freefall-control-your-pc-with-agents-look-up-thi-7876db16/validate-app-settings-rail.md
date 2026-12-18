# Validation — App Settings left rail + readable Voice page (5794)

Plan `pl-mxs9709d-0d0886`. PRDs: 5791-app-settings-shots, 5792-app-settings-left-rail, 5793-voice-page-readable-cards.
Base: no `Base:` line in 5794; used `7ae6c1904` (parent of the plan's first commit `ac085f90c`, v0.153.2 bump).
Commits: `ac085f90c` (5791), `bc6d11360` + `286435982` (5793 + its fix), `3167a9ee2` (5792). 19 files, +619/-160.

Sandbox note: `/tmp` is read-only in this job (`mkdir /tmp/app-settings-shots-validate` → "Read-only file system").
Shots therefore went to `$TMPDIR/app-settings-shots-validate` = `/tmp/smj-QgP8DK/claude-1000/app-settings-shots-validate/`.

## Gates re-run (all exit 0)

- `node scripts/app-settings-shots.mjs $TMPDIR/app-settings-shots-validate` → 7 paths printed, `ok: 7 pages`, exit 0; each PNG `test -s` ok, 1440x900 (PNG header).
- `npm run typecheck` → 0. `lint:selectors` OK (937 files), `lint:hooks` OK (510), `lint:page-stewards` clean.
- 5794 gate vitest (tabs, claudeConfig, layout, ui, lib, DesktopControlSection, screenMemoization, screenBareFrames) → 317 files, 3046 tests passed, exit 0. Superset of the 5792 and 5793 vitest gates.

## Screenshots judged

- `.../app-settings-voice.png` — dark left rail (eyebrow "Session Manager", serif "App Settings", `~/.claude/session-manager`, "Search settings" field with `/` key, 7 icon rows, LEARN at bottom), same look as Claude config's rail. Voice page: titled cards Microphone (Record / Input device / Read replies aloud / Mic check), Push-to-talk (Hotkey `Ctrl+Shift+Space`, Hotkey behavior), Engine (Fast/Accurate pills, "Accurate engine — Not installed + Download"), Desktop control (FreeFall) header with chevron + hint, expanded status "Installed · Idle" + pill "Installed v0.3.0". Label left, dim hint below, control right. Readable.
- `.../app-settings-voice-scrolled.png` (one-off scroll of the content scroller, extra to the script) — expanded Desktop control rows: Install/Stop real buttons, "Enable desktop control" Toggle (on), Model text field + local-model hint, Default mode Choice (dry-run / **guide** / background). Hosted-provider row correctly hidden for an ollama provider.
- `.../app-settings-appearance.png`, `-remote.png`, `-startup.png`, `-storage.png` — rail identical on every page, active row highlighted; page bodies render.
- `.../app-settings-telemetry.png` — body shows only "loading…" twice; `.../app-settings-updates.png` shows only the Ops data retention card (no updater card). Mock gap, see findings; the rail is still correct.

## 5791-app-settings-shots — VERIFIED

- ac-1: `scripts/app-settings-shots.mjs:32-53` Vite `createServer` + `@playwright/test` chromium; outDir `argv[2] ?? os.tmpdir()/app-settings-shots` (:40).
- ac-2: `src/renderer/preview/appSettingsPreview.tsx:43-44` `?tab=` → `useLayout.getState().openPanel('app-settings', tab)`; script only `goto ...?tab=` (:63), never clicks rail rows.
- ac-3: `appSettingsPreview.tsx:623-631` voice getEngineStatus/getHotkeyConfig values, on* → unsub, app.homeDir, loginItem.status, config.readJson/readText/onChanged.
- ac-4: `appSettingsPreview.tsx:632-635` desktop status/getSettings values as specified; Proxy fallback `:639-641`.
- ac-5: script `:60-61` pageerror + console errors; markers `:66`, voice-engine `:68`, storage `erd-box-*` `:76` (DataModel has no root testid — Follow-up trailer).
- ac-6: script `:69-73` clicks toggle when present, waits for desktop-control-body.
- ac-7: script `:78-87` catch → failure, screenshot still written; `:95-98` exit 1.
- ac-8: run output: 7 `app-settings-<tab>.png` paths, `ok: 7 pages`, exit 0, 1440x900.
- ac-9: `appSettingsPreview.html` has no `https://` / fonts link (grep exit 1).
- ac-10: `package.json` `preview:app-settings`; `scripts/README.md:76` line; `files` list has no scripts/app-settings-shots or preview entry; no new dependency.
- Gate as written uses `/tmp/ass-gate` (read-only here); equivalent run into `$TMPDIR` passed.

## 5792-app-settings-left-rail — VERIFIED

- ac-1: `AppSettings.tsx` renders `ClaudeConfigShell` eyebrow/title/scopePath as specified, 7 TABS same order+labels with icons mic/eye/usage/wifi/reload/play/folder; no `ViewTabs` (grep exit 1). Screenshot confirms.
- ac-2: `configSearch.ts` `ConfigSearchItem<T extends string = ConfigSearchTab>`, `searchConfig(..., order = CONFIG_SEARCH_TAB_ORDER)`; `configShared.tsx` `useConfigSearch` `tabOrder` forwarded (default CONFIG_SEARCH_TAB_ORDER).
- ac-4: `lib/__tests__/configSearch.test.ts` new describe "custom tab order" (group order + rank + drop); vitest green.
- ac-5: `AppSettings.tsx` `tabOrder: TAB_KEYS`, `loadKey: 'app-settings'`, static `APP_SETTINGS_SEARCH_ITEMS` covers microphone, push-to-talk, desktop control, density, telemetry, relay, retention, login; `choose` → `setTab(it.tab)`.
- ac-3: testids `app-settings` (shell testId) and `app-settings-${tab}`, CHIPS, `usePanelTabHint`, CollapsibleColumn id `config-rail` kept.
- ac-6: `ClaudeConfigShell.tsx` `searchLabel = 'Search all config'`, `railLabel = 'Config'` defaults; ClaudeConfigShell.test.tsx passes.
- ac-7: `searchLabel="Search settings"`, `learn={LEARNING_CONTENT['app-settings']}` (`learningContent.ts:412`); LEARN visible in shots.
- ac-8: shell wraps LEARN in `{learn && ...}`; test `it.each([null, undefined])('renders no LEARN button...')`.
- ac-9/10/11: `AppSettings.test.tsx` rail-order test, per-key select cases with chips, search test (telemetry → focus → native setter + input → first option → voice selected, stub-voice), `config-search-empty` no-match test; testid selectors.
- ac-12: screenMemoization/screenBareFrames untouched (not in diff stat) and pass.
- ac-13: shots run exit 0, 7 PNGs (paths above); script/preview unchanged by 5792.

## 5793-voice-page-readable-cards — VERIFIED

- ac-1: `VoiceModal.tsx` page branch: cards Microphone, Push-to-talk, Engine, DesktopControlSection; `VoiceRow` label + `text-fg-dim` hint + right control; Engine converted by fix `286435982`. Test `VoiceModal.desktop.test.tsx` "page shows cards in order".
- ac-2: status strip (MicActivityPanel, SubmitCountdown, MicLevelMeter) top of Microphone card; `HotkeyHint` `if (isRecording || !cfg) return null` (:131).
- ac-3: toggle is the full-width header button with chevron/title/hint; collapsed-by-default test (`DesktopControlSection.test.tsx:42-47`) unchanged.
- ac-4: Install/Stop `BTN` buttons, Enable row `Toggle`, Model row input + hint, Default mode `Choice`; scrolled PNG confirms.
- ac-5: `Choice.tsx` `testId`, `disabled` (opacity-40 cursor-not-allowed); new `ui/__tests__/Choice.test.tsx` covers defaults + both props.
- ac-6: empty modes → disabled `aria-disabled="true"` pill "Not available on this computer" testid `desktop-control-mode`; test updated accordingly.
- ac-7: pills `desktop-control-installed` "Installed {tag}", `desktop-control-tag` "Pinned release {tag}"; existing test asserts exact text.
- ac-8: status text Not installed / Running a task / "Installed · Idle" + reasonText; new Idle test.
- ac-9: exported `isLocalProvider` + unit test; consent row only when not local; darwin test uses `openai:gpt-5`.
- ac-10: tests pass unchanged on sentences; darwin + retry kept.
- ac-11: overlay branch `voice-overlay-body`, test asserts no `voice-page-cards`, no `section.rounded-xl`.
- ac-12: no hex in the three files (grep empty); literal classes; only new file is the required Choice test.
- ac-13: voice PNG written; visible cards Microphone, Push-to-talk, Engine, Desktop control expanded (body rows visible only in the scrolled shot).

## Findings

### Critical
- none

### Important
- none

### Minor
1. (5791) `ac085f90c` Follow-up: "give DataModel a root data-testid so the storage marker need not rely on erd-box-*" — `scripts/app-settings-shots.mjs:76`.
2. (5791) Mock gap: `app-settings-telemetry.png` shows only "loading…", `app-settings-updates.png` lacks the updater card, and the preview logs "[voice] device-picker init failed" — the Proxy fallback returns `undefined` for telemetry/updater/voice-prefs reads, so those shots do not show the real page — `src/renderer/preview/appSettingsPreview.tsx:622-641`.
3. (5791) The voice shot is a 900px viewport of an unscrolled container, so the expanded Desktop control rows (Install/Enable/Model/Default mode) are below the fold; ac-6's click+wait does not make them visible in the PNG — `scripts/app-settings-shots.mjs:67-82`.
4. (5791/5792/5793) The gates hardcode `/tmp/...` output dirs, which are read-only in job sandboxes (also this PRD's `/tmp/app-settings-shots-validate`); re-run under `$TMPDIR`.
5. (5793) `bc6d11360` Follow-up: "Engine card still uses the radio list, not label/hint rows; convert it to VoiceRow + Choice" — resolved by `286435982`.
6. (5793) `286435982` Follow-up: "DesktopControlSection isLocalProvider should match main's LOCAL_PROVIDER_RE (add vllm:) and hide the Hosted provider row until settings load" — `src/renderer/components/DesktopControlSection.tsx` isLocalProvider + Hosted provider row (shows briefly while `settings` is undefined since `''` is not local).
7. (5793) `286435982` Follow-up: "ui/Choice buttons lack aria-pressed/group role, and Toggle in DesktopControlSection rows has no accessible name" — `src/renderer/components/ui/Choice.tsx`.
8. (5793) Duplicated helpers: `Row` + `BTN` in `DesktopControlSection.tsx` duplicate `VoiceRow` + the `MicCheckButton`/Download button class in `layout/VoiceModal.tsx`.
9. (5793) The Model row hint wraps to three lines at 1440px (`app-settings-voice-scrolled.png`), longer than the "short hint" the row rule asks for — `DesktopControlSection.tsx` Model `Row` hint.
10. (5793) Overlay Engine header gained an install-state span ("— Accurate not installed"), a small text change to the overlay the PRD said keeps its layout — `layout/VoiceModal.tsx` non-page `VoiceEngineChoice`.
