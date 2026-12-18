# Validation — App Settings shots complete + Voice/Desktop cards polish (5799)

Base: none given in the PRD; used fb4058a19 (the prior validation commit, parent of both landed commits).
Commits: 6539fee80 (5797), 442facf00 (5798).
Shots: `node scripts/app-settings-shots.mjs` (no argument) → exit 0, `out dir: /tmp/smj-YPXNId/claude-1000/app-settings-shots` ($TMPDIR), `ok: 7 pages, 0 page/console errors`.
PNGs inspected: `$TMPDIR/app-settings-shots/app-settings-telemetry.png`, `app-settings-updates.png`, `app-settings-voice.png`, `app-settings-voice-desktop.png`, `app-settings-storage.png`.

## 5797-app-settings-shots-complete — VERIFIED

- ac-1: `src/renderer/preview/appSettingsPreview.tsx` mocks `otel.getConfig/status/configPath`, `telemetry.getConfig/status/recentRecords`, `updater.status/onStatus`, `voice.getDevicePref` + `navigator.mediaDevices.enumerateDevices`. telemetry.png shows OTEL form + "Send anonymous product telemetry: on" (no "loading…"); updates.png shows the Updates card (Current/Latest v0.148.0, Update automatically, Check for updates); voice.png shows Input device "USB Microphone"; script reported 0 console errors.
- ac-2: `src/renderer/components/tabs/DataModel.tsx:64` wraps the Panel in `data-testid="data-model"`; script waits on `[data-testid="app-settings-storage"] [data-testid="data-model"]`. storage.png renders the ERD.
- ac-3: script writes `app-settings-voice.png` then scrolls the nearest overflow ancestor and writes `app-settings-voice-desktop.png`; that PNG shows Install, Enable desktop control, Model, Default mode rows in full.
- ac-4: script default `path.join(os.tmpdir(), 'app-settings-shots')`, prints `out dir: …`; PRD gate calls it without argument.
- ac-5: failures still `process.exit(1)` (script tail unchanged); run report "0 page/console errors".
- Gate: shots exit 0; `npm run typecheck` exit 0.

## 5798-voice-desktop-cards-polish — VERIFIED

- ac-1: `DesktopControlSection.tsx` `LOCAL_PROVIDER_RE = /^(ollama|lmstudio|vllm):/` equals `src/main/lib/desktop/freefallRuntime.cjs:37`; test asserts ollama:, lmstudio:, vllm:.
- ac-2: consent row gated on `settings &&`; test "consent row not rendered while settings are loading" (never-resolving getSettings).
- ac-3: `ui/Choice.tsx` role="group" + aria-label prop, `aria-pressed` per pill (+ `type="button"`); `ui/__tests__/Choice.test.tsx` asserts both.
- ac-4: both Desktop Toggles pass `ariaLabel`; test "every toggle has an accessible name" checks all `[role=switch]`. Required `ui/Toggle.tsx` (outside # Files) to gain an `ariaLabel` prop — justified.
- ac-5: `HotkeyModeToggle page` renders Choice Hold/Toggle (`hotkey-mode-choice`); new `layout/__tests__/VoiceModal.hotkey.test.tsx`; visible in voice.png.
- ac-6: `DesktopControlSection` imports `VoiceRow as Row, VOICE_BTN as BTN` from `layout/VoiceModal`; local copies removed.
- ac-7: overlay uses `busy` (VoiceModal.tsx:321, :376, :380); Engine header back to `<div className="text-fg-dim">Engine</div>`, identical to ac085f90c (pre-5793).
- ac-8: voice-desktop.png shows the Model hint on exactly two lines at 1440px.
- ac-9: shots exit 0; report lists `app-settings-voice.png` and `app-settings-voice-desktop.png`.
- Gate: vitest 177 files / 1691 tests passed; typecheck exit 0; lint:selectors OK.

## Findings

### Important
- scripts/app-settings-shots.mjs / src/renderer/preview/appSettingsPreview.tsx (5797, spec-gap): `opsRetention.get/preview` are not mocked, so updates.png shows the "Ops data retention" card with only its description and no controls — the Updates page still does not look as it really does.

### Minor
- src/renderer/components/DesktopControlSection.tsx (5798, docs-drift): Model hint still reads "Local models (ollama:, lmstudio:)" though vllm: is now local.
- src/renderer/components/tabs/DataModel.tsx:64 (5797, other): extra `div.h-full` wrapper around Panel (testid only); no visible regression in storage.png, but a `data-testid` on Panel would avoid the extra box.
- 442facf00 (5798, other): commit trailer "Follow-up: run scripts/app-settings-shots.mjs outside a live-jobs window to confirm voice PNGs (ac-9)" — done here (exit 0, both voice PNGs written).
