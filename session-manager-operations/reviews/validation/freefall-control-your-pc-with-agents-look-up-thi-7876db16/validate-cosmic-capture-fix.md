# Validation: COSMIC capture cherry-pick + capture-format refusal (5954)

Base: no `Base:` line in the validate PRD; inferred `adb6da5ac` (commit before the plan). Plan commits: `a4c64d846` (5952), `97023fe0a` (5953). Electron not run (per PRD); the live COSMIC capture check is the architect's after the lock flips.

## 5952-desktop-kernel-cosmic-framerate-patch — VERIFIED

Gate (re-run):
- `npx vitest run scripts/__tests__/desktopKernelPatches` → 12/12 passed, exit 0; verbose shows `coverage on the real v0.3.0 clone > cherry-pick 0006-pipewire-framerate-cosmic widens the framerate max to 360/1` ran (not skipped).
- `node scripts/desktop-kernel/apply-patches.cjs --check --skip-if-missing ~/Projects/freefall v0.3.0` → `CHECK v0.3.0: 7 patches apply`, exit 0.

Criteria:
- ac-1 met — `scripts/desktop-kernel/patches/v0.3.0/0006-pipewire-framerate-cosmic.patch:9-21`: single hunk in `clients/linux/src/pw.rs` format_pod, one line `num: 30` → `num: 360`; context keeps `num: 5` default and `num: 0` min (matches `git show v0.3.0:clients/linux/src/pw.rs`). Header :1-7 credits #1977 and PR #1999 by igorgomes3 and oliverhees. Touches only the framerate range.
- ac-2 met — apply-patches --check exit 0 with all 7 patches; new test `scripts/__tests__/desktopKernelPatches.test.cjs:197-205` asserts `num: 360`, inside `describe.skipIf(!cloneReady)`.
- ac-3 met — `scripts/desktop-kernel/rename-rules.cjs:15-21` "Cherry-picked fixes" list: issue #1977, PR #1999, dropped at first tag merging PR #1999; entry also carries `cherryPick.dropAt`.
- ac-4 met — run report (Epic transcript .md:11580): "your machine won't capture on COSMIC until … a release ships `desktop-kernel.yml`, the architect starts the kernel build, and the lock changes to `kernelSource: sm`."

## 5953-desktop-capture-format-refusal — VERIFIED

Gate (re-run):
- `npx vitest run src/main/lib/desktop/__tests__` → 13 files, 135/135 passed, exit 0.
- `npm run typecheck` → exit 0.

Criteria:
- ac-1 met — `src/main/lib/desktop/desktopRefusals.json:24` sentence verbatim; key-parity test `desktopRefusals.test.cjs:10` (scans runtime for `reason: '…'`) passes.
- ac-2 met — `src/main/lib/desktop/freefallRuntime.cjs:446-453`: non-zero exit with the phrase in stdout (or stderr) → `withMessage({ ok:false, outcome:'error', reason:'capture-format-unsupported', detail })`, detail = matching line trimmed to 200; otherwise unchanged `{ ok:false, outcome:'error', output }`. Detail is the first line *containing* the phrase rather than the first output line — equal for the client's real output; acceptable.
- ac-3 met — `src/main/lib/desktop/__tests__/freefallRuntime.test.cjs:300-312`: fake client stdout = exact line → refusal with detail + message; unrelated error → old shape, `reason` undefined.

## Findings

### Critical
- none

### Important
- none (no http criteria; the live COSMIC capture check is explicitly the architect's post-lock-flip job, so no not-checked-live finding is raised beyond that note).

### Minor
1. `scripts/desktop-kernel/patches/v0.3.0/` — two patches share number `0006` (`0006-log-dirs.patch`, `0006-pipewire-framerate-cosmic.patch`). Order is still deterministic by name (l < p), but the numbering prefix no longer identifies a patch uniquely; the PRD prescribed the name. (5952)
2. `src/main/lib/desktop/freefallRuntime.cjs:450` — `require('./desktopContract.cjs')` inline inside the exit handler instead of a top-level import alongside the other requires. (5953)
3. `src/main/lib/desktop/freefallRuntime.cjs:446-449` — the phrase regex is evaluated up to three times on the same text; cosmetic duplication. (5953)

No `Follow-up:` trailers on either commit. No secrets, path traversal or unsafe input handling in the diff (detail is capped at 200 chars and only returned to the caller).
