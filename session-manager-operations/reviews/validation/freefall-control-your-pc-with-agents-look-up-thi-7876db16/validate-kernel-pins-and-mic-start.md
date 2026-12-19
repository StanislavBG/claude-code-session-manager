# Validation: interpreter pins + pending mic start (5951)

Feedback: fb_mxthcw4t_ppqo2xp3, fb_mxtf5mfk_bcp4ljlc. The PRD has no `Base:` line. The base was inferred as
`b16707884`, the commit just before both PRDs' commits (`a3fad9c76`, `2a236a84b`). Neither commit carries a `Follow-up:` trailer.

## 5949-desktop-kernel-pin-interpreters — VERIFIED

Commit `a3fad9c76`. Each workflow hash was compared with the value in the PRD (grep of each hash → matrix leg):

- ac-1: `.github/workflows/desktop-kernel.yml:50`: linux/x64 `pySha256: b56ceb4f…ee36692`, URL `…x86_64-unknown-linux-gnu-install_only_stripped`. Matches the PRD.
- ac-2: `:51` linux/arm64 = `300d388c…1d9703a7`; `:54` darwin/x64 = `bb16e167…7747f78a`; `:53` darwin/arm64 = `296f0903…7b1c0967` (unchanged). The diff shows no pyUrl changes.
- ac-3: `grep -c UNPINNED_` = 0. `scripts/__tests__/desktopKernelWorkflow.test.cjs:114` asserts `/^[0-9a-f]{64}$/` for each leg. `:123-124` keep the refusal guard (the hex check plus `bad pySha256 … exit 1`, workflow `:123`).
- ac-4: `desktop-control-embedded.md:130-133`: the "no upstream pin" text is gone. The doc names release `20261124` `SHA256SUMS`, all 3.13.18, and says upstream AppImage pins 3.12.16 (`build-appimage.sh:28`).
- Gate: `vitest run scripts/__tests__/desktopKernelWorkflow`: 8/8 passed, exit 0. `npm run lint:docs`: `doc-hierarchy: ok`, exit 0.

## 5950-voice-pending-mic-start-no-overwrite — VERIFIED

Commit `2a236a84b`.

- ac-1: `src/renderer/state/voice.ts:631-639`: while a check is in flight and a start is pending, a press on the same tab with the same sink returns without change. Any other press clears `pendingMicStart`, logs `mic.check.pending-replaced {fromTabId,toTabId}` and sets `statusPill` to idle. Only then does the new start take the single slot (`:640`).
- ac-2: `voiceEnsureMic.test.ts:121-164`, with a deferred ensureMic:
  - A (button, sink) then B (hotkey): pill is idle, the log names A and B, one recognition is created, one ensureMic call is made, and sinkA is never called.
  - A then A: one recording and one ensureMic call.
- Gate: `vitest run src/renderer/state/__tests__`: 45 files, 518/518 passed. `typecheck` passed, and `lint:selectors` reported `OK (975 files scanned)`.

## Findings

### Critical
none

### Important
none

### Minor
1. `.github/workflows/desktop-kernel.yml:50-54`: the three new hashes were checked against the PRD only, not against upstream `SHA256SUMS` (jobs have no network, and the workflow cannot run in a job). The first host `workflow_dispatch` run is their real check (missKind not-checked-live).
2. `src/renderer/state/__tests__/voiceEnsureMic.test.ts:136`: the test sets `statusPill: 'listening'` by hand before B's press. "A's pill idle" is therefore shown against a stubbed state, not a pill reached through the real flow. `statusPill` is global, not per tab. "Only B records" is inferred: exactly one recording and sinkA never called. No tab-identity assertion exists (missKind other).
3. `src/renderer/state/voice.ts:635`: a repeat press on the same tab with a different sink (for example, a button sink after a hotkey) counts as a replacement. That is a literal reading of "tab or sink". It logs from==to and resets the pill, which is harmless (missKind other).
4. The validate PRD has no `Base:` line, so the base was inferred as `b16707884` (missKind other).
