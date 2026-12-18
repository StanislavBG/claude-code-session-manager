# Validation — 5801 validate-shots-retention-hint

Base: 94150ed58 (from the git log; the PRD has no `Base:` line). Validated commit: 9b5039091 `fix(app-settings): mock opsRetention in shots preview; name vllm: in Model hint`.
Diff: 3 files changed, +7/−2 (`appSettingsPreview.tsx`, `DesktopControlSection.tsx`, `DesktopControlSection.test.tsx`).

## 5800-app-settings-shots-retention-mock-and-hint — VERIFIED

- ac-1: MET. `src/renderer/preview/appSettingsPreview.tsx:43-47` mocks `opsRetention.get`, `.set` and `.preview`. These are the only calls in `SettingsOpsRetention.tsx:57,66,92`, and their shapes match `src/preload/api.d.ts:4-20`. I opened PNG `/tmp/smj-n1iHJD/claude-1000/app-settings-shots/app-settings-updates.png` (written by the no-argument run). It shows the Ops data retention card with these fields:
  - Run logs 30 days
  - Runs archive 90 days
  - Audit log 12 months
  - Reserved markers 5000

  It also reads "Current policy would free 59.0 MB in 260 files" and lists the per-store breakdown.
- ac-2: MET. The hint reads `Local models (ollama:, lmstudio:, vllm:)` at `src/renderer/components/DesktopControlSection.tsx:140`, and the test asserts that wording at `__tests__/DesktopControlSection.test.tsx:57`. This matches `src/main/lib/desktop/freefallRuntime.cjs:37` `LOCAL_PROVIDER_RE = /^(ollama|lmstudio|vllm):/`. vitest: 15/15 passed.
- ac-3: MET. `timeout 300 node scripts/app-settings-shots.mjs` printed "ok: 7 pages, 0 page/console errors".

Gate (re-run in order): shots script ok; vitest DesktopControlSection 1 file / 15 tests passed; `npm run typecheck` exit 0.

## Findings

- Critical: none.
- Important: none.
- Minor: none. The commit has no `Follow-up:` trailer, and the diff touches no input handling, secrets or paths.
