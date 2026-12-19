# Validation: desktop-capture-refusal-tidy (5955)

Validator PRD: 5956-validate-desktop-capture-refusal-tidy. Date: 2026-12-18.
Base: no `Base:` line in the validate PRD; used `git log -30` over the PRD's Files paths. Effective base = `edb829f3d` (parent of the only landed commit).
Commit judged: `18683d008` refactor(desktop): hoist desktopContract require, single format match, renumber cosmic patch to 0007. No `Follow-up:` trailers.

## 5955-desktop-capture-refusal-tidy — VERIFIED

- **ac-1** met — `src/main/lib/desktop/freefallRuntime.cjs:22` `const { withMessage } = require('./desktopContract.cjs');` sits with the other top-level requires; the inline `require('./desktopContract.cjs')` in the exit handler is gone (line 454 calls `withMessage`). No cycle: `desktopContract.cjs:9-10` loads only `zod` and `desktopSettings.cjs` at load time; its other requires (lines 65, 70, 79-80) are freefallInstall/freefallPin/json, none of which require freefallRuntime. desktopSettings' `desktopAdminRoutes` require is lazy inside a function (desktopSettings.cjs:137).
- **ac-2** met — `freefallRuntime.cjs:25` defines `NO_OUTPUT_FORMATS_LINE = /^.*no more output formats.*$/m` (non-global, stateless `exec`); line 452 runs one `exec` on stdout, else stderr, and `fmt[0]` feeds reason/message (via `withMessage`)/detail. Test `freefallRuntime.test.cjs:300` is untouched by the commit (`git diff edb829f3d..HEAD -- src/main/lib/desktop/__tests__` empty) and passes.
- **ac-3** met — `git show 18683d008 --summary`: `rename .../{0006-pipewire-framerate-cosmic.patch => 0007-pipewire-framerate-cosmic.patch} (100%)`; references updated at `scripts/desktop-kernel/rename-rules.cjs:19,166` and `scripts/__tests__/desktopKernelPatches.test.cjs:197`; `git grep 0006-pipewire` outside `session-manager-operations/reviews` returns nothing. `apply-patches.cjs --check ... v0.3.0` → `CHECK v0.3.0: 7 patches apply`, exit 0.

### Gate (re-run, foreground)

1. `timeout 300 npx vitest run src/main/lib/desktop/__tests__ scripts/__tests__/desktopKernelPatches` → 14 files, 147/147 passed, exit 0.
2. `timeout 300 npm run typecheck && timeout 120 node scripts/desktop-kernel/apply-patches.cjs --check --skip-if-missing /home/bilko/Projects/freefall v0.3.0` → typecheck clean; `ok 0001..0007`, `CHECK v0.3.0: 7 patches apply`, exit 0.

### Diff review

4 files, +11/-7. No unsafe input handling, secrets or path traversal; the regex is linear (`.*` anchored per line, no nested quantifiers) over already-captured child output, and the detail stays capped at 200 chars. No duplicated helper.

## Findings

### Critical
- none

### Important
- none

### Minor
- `src/main/lib/desktop/freefallRuntime.cjs:24-26` — the new regex constant is inserted between the requires and `const { MAC_PROVIDERS, LOCAL_MAC_PROVIDERS } = desktopSettings;`, splitting that destructure from its require block. Cosmetic.
- Validate PRD 5956 carries no `Base:` line; base inferred as `edb829f3d`.
