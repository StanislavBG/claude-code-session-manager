# Validation — 5812-voice-cold-start-spec-reuse-parser

Validator PRD: 5813-validate-voice-cold-start-spec-parser · 2026-12-17
Base: no `Base:` line in the validator PRD; used `git log -5 -- <paths>`. Landed commit: a5c2a1d96.

## 5812-voice-cold-start-spec-reuse-parser — VERIFIED

- ac-1 met: `src/main/voiceHotkey.cjs:444` already exports `parseAccelerator` (no change needed).
  `tests/e2e-release/voice-cold-start.spec.ts:22` loads it via `createRequire(import.meta.url)`;
  `toInput` (spec:27-40) now only maps the parsed `{mods,key}` to an Electron Input (key/code
  shaping consistent with `keyMatches`, voiceHotkey.cjs:94-109) and throws on a null parse. The
  hand-written token loop was deleted.
- ac-2 met: `src/main/__tests__/voiceHotkeyParseAccelerator.test.cjs:11-17` asserts
  `CommandOrControl+Shift+Space` → `{mods:{ctrl:!mac,meta:mac,alt:false,shift:true},key:'Space'}`.
- ac-3 met: `npm run typecheck` exit 0; `npx playwright test --list --config playwright.release.config.ts`
  → "voice-cold-start.spec.ts:45:1 … Total: 1 test in 1 file", exit 0.

Gate (re-run, foreground):
1. `npx vitest run src/main/__tests__/voiceHotkey` — 2 files, 4 tests passed.
2. `npm run typecheck` — exit 0.
3. `npx playwright test --list --config playwright.release.config.ts` — 1 test listed, exit 0.

Diff review (a5c2a1d96, 2 files, +39/-14): test-only change; no input handling, secrets or path
issues. No `Follow-up:` trailers.

## Findings

### Critical
- none

### Important
- none

### Minor
- `tests/e2e-release/voice-cold-start.spec.ts:27-40` — a small key→Input `key`/`code` mapping
  (Space/letters) still lives in the spec; it mirrors `keyMatches` rather than reusing it. Acceptable
  (main exposes no Input builder), but key-shape drift remains possible for non-letter keys.
- Validator PRD carried no `Base:` line; base inferred from path history.
- The e2e itself was not run (out of scope by PRD); architect runs `npm run test:e2e:release` at PLAN SETTLED.
