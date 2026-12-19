# Validation — desktop-kernel fix wave (5946, 5947)

Validator PRD: 5948-validate-desktop-kernel-fix-wave. Base: no `Base:` line in the PRD; used
4bef90a65 (the prior validation commit, parent of both fixes). Commits judged: 1e3c3ba67 (5946),
ecb8a7543 (5947). Electron/e2e not run (PRD note); the workflow was judged by its test and by reading it.

## 5946-voice-hotkey-release-cancels-mic-start — VERIFIED

Gate: `npx vitest run src/renderer/state/__tests__` → 45 files / 516 tests passed, exit 0;
`npm run typecheck` exit 0; `npm run lint:selectors` → "OK (974 files scanned)", exit 0.

- ac-1 met — src/renderer/state/voice.ts:1131-1135: the hold-mode `up` branch clears
  `pendingMicStart` and sets `statusPill: 'idle'` before the `hotkeyState` checks; the ensure-mic
  resolver (voice.ts:639-644) then sees `pending === null` and logs `mic.check.cancelled`.
- ac-2 met — voice.ts:1131 compares `pendingMicStart.tabId === (tabId ?? '')`; the only other clear
  is stopRecording (voice.ts:909). Test "key-up for another tab does not cancel" covers it.
- ac-3 met — voiceEnsureMic.test.ts (new describe block) drives `armHotkey({phase:'down'|'up'})` with
  a deferred ensureMic: down/up/resolve → no recognition, pill idle; down/resolve → starts;
  down/up/down/resolve → exactly one recognition and one ensureMic call; toggle mode unchanged.
- ac-4 met — commit 1e3c3ba67 body: "did-not-engage, src/renderer/state/voice.ts:1116-1119 ... The
  up handler (voice.ts:1124-1150) only acts on 'armed'/'recording', so the key-up was a no-op".

## 5947-desktop-kernel-archive-contract — VERIFIED

Gate: `npx vitest run scripts/__tests__/desktopKernelWorkflow scripts/__tests__/freefall-bump
src/main/lib/desktop/__tests__` → 16 files / 166 tests passed, exit 0; `npm run typecheck` exit 0;
`npm run lint:docs` → "doc-hierarchy: ok", exit 0.

Single-source check: `grep -rn "sm-desktop-\|smArchiveLayout"` over src/main, scripts/*.cjs and the
workflow (tests excluded) — freefallPin.cjs:11, freefallInstall.cjs:15 and freefallRuntime.cjs:21
require smArchiveLayout.cjs; no hard-coded asset/entry names remain in them. The workflow matrix
(desktop-kernel.yml:50-54) and verify step (:178-180) necessarily restate the names in YAML;
desktopKernelWorkflow.test.cjs asserts per leg they equal `layoutFor()`.

- ac-1 met — src/main/lib/desktop/smArchiveLayout.cjs: `// @ts-check`, `LAYOUT_KEYS`, `layoutFor`
  (asset, format, client, brain, python, entries incl. brain/site-packages/freefall, protocol,
  notice), `binsFor`, `assetName`; tsconfig.main.json lists it. Pin `smAssetName` → `assetName`;
  install `extractSm` iterates `layout.entries`; runtime `SM_BINS` built from `binsFor`.
- ac-2 met — desktop-kernel.yml: client copied to `stage/` root (:100-118); interpreter fetched by
  URL + SHA-256 compared, `UNPINNED_*` refused (:119-138); pip `--require-hashes` with the bundled
  interpreter (`PIP_PY="stage/$PYBIN"`, :139-153); launcher sets PYTHONPATH=brain/site-packages
  (:154-168); win32 packed with `7z a -tzip` as `$ASSET` = sm-desktop-windows-x64.zip (:182-189);
  `sha256sum sm-desktop-* > SHA256SUMS` (:223). Win32's embeddable python ignores PYTHONPATH, handled
  by appending `../brain/site-packages` to the `._pth` (:131-133).
- ac-3 met — desktopKernelWorkflow.test.cjs requires smArchiveLayout.cjs; test "5947 ac-3" asserts
  matrix keys = LAYOUT_KEYS, each leg's asset and verify-entry list = contract; "5947 ac-2/ac-3"
  asserts the SHA compare + UNPINNED refusal. Prior assertions kept (only `bin/$CLIENT` → `$CLIENT`).
- ac-4 met — freefallRuntime.cjs:57-62 `SM_DESKTOP_HOME: path.join(home,'.claude','session-manager',
  'desktop')`; smKernel.test.cjs asserts `s.opts.env.SM_DESKTOP_HOME` for brain and client.
- ac-5 met — freefall-bump-sm.test.cjs "5947 ac-5" builds SHA256SUMS from `LAYOUT_KEYS.map(assetName)`
  and expects `PINNED`, with every `SM_SUPPORTED` key's pinned name = `assetName(k)`.
- ac-6 met — desktop-control-embedded.md step 1 now reads "**built, not yet run** ... done after the
  architect's first real `desktop-kernel.yml` run" and links smArchiveLayout.cjs.

## Combined diff review

`git diff 4bef90a65..HEAD --stat`: 13 files, +326/-50. No secrets, no new shell spawns, no
third-party actions (same pinned actions/checkout, upload-artifact, download-artifact SHAs).
`extractSm` still lists and rejects escaping names and symlinks before checking entries.

## Findings

### Important

1. `.github/workflows/desktop-kernel.yml:50` (5947, behavior-wrong) — linux-x64 interpreter is left
   `UNPINNED_PBS_LINUX_X64_SHA256`, but upstream pins one: `~/Projects/freefall/clients/linux/packaging/build-appimage.sh:28`
   (cpython-3.12.16+20261124 x86_64 install_only, SHA-256 6774c7f4…6461). The PRD said take pins
   from upstream's packaging scripts when present. The doc line in desktop-control-embedded.md
   ("Interpreters without an upstream pin (linux x64/arm64, darwin x64)") repeats the wrong claim.
   With 3 of 5 legs unpinned and `publish` needing the whole matrix, the workflow can publish
   nothing until all three are pinned — the primary pop-os target included.

### Minor

2. ecb8a7543 (5947, other) — Follow-up trailer: "Follow-up: pin python-build-standalone SHA-256s for
   linux-x64, linux-arm64, darwin-x64 (UNPINNED_* placeholders refuse the build)".
3. `src/renderer/state/voice.ts:631` (5946, other) — pre-existing: a second `startRecording` during an
   in-flight check overwrites `pendingMicStart` (tab + opts/sink), so a button start on tab A then a
   hotkey down on tab B silently drops A's sink. Not introduced by this fix; noted for the owner.
