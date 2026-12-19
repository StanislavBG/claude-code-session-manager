# Validation: embedded kernel build, Linux/Windows wave (fb_mxthcw4t_ppqo2xp3)

PRD 5940. Base: not stated in the PRD; used `1c43fb827` (parent of the wave's first commit `0cb966031`).
Wave commits: 0cb966031 (5935), 3c54d4619 (5936), 44c2bae57 (5937), 1dec3aeb8 (5938), a6b017f7e (5939).
Workflow judged by reading it and its YAML test (no job can run it). Electron not run.

| PRD | Verdict |
| --- | --- |
| 5935-desktop-kernel-rename-patches | VERIFIED |
| 5936-desktop-kernel-build-workflow | **REFUTED** — archives it builds cannot be pinned or installed by 5937/5938 |
| 5937-desktop-kernel-lock-and-runtime | VERIFIED |
| 5938-desktop-kernel-bump-builds | VERIFIED |
| 5939-desktop-kernel-docs | VERIFIED |

## 5935 desktop-kernel-rename-patches — VERIFIED

Gate: `vitest desktopKernelPatches package-files` → 2 files, 15 tests passed; `apply-patches.cjs --check --skip-if-missing ~/Projects/freefall v0.3.0` → `ok` ×6, `CHECK v0.3.0: 6 patches apply`, exit 0.

- ac-1: patches/v0.3.0/0001-process-names … 0006-log-dirs.patch (6 patches, one per Rename-list row); test "patches/v0.3.0 has one patch per Rename-list row" passes.
- ac-2: apply-patches.cjs:8-13 usage (--check, --skip-if-missing, --out, $FREEFALL_SRC default); returns 0/1/2/3 at :77-116; `git apply` via execFileSync argv (:97) into a copy.
- ac-3: verbose run: fixture tests for exit 0, 0 --check, 1 (names patch+hunk), 2, 3 (not git), 3 (not at tag), SKIP, $FREEFALL_SRC — all ✓.
- ac-4: "coverage on the real v0.3.0 clone > every remaining upstream name is allowlisted with a reason" ✓ (ran against the real clone, not skipped); ALLOWLIST.txt 28 lines.
- ac-5: THIRD_PARTY_NOTICES/freefall-LICENSE added; "THIRD_PARTY_NOTICES/freefall-LICENSE is the MIT notice" ✓; package-files test passes.
- ac-6: report item; renames by patch = rename-rules.cjs rows; env-var renames recorded as the commit's Follow-up trailer (FREEFALL_APP_ID, CONFIG, DATA_DIR, MODELS_DIR, KEYCHAIN_SERVICE), implemented in 5937's smKernelEnv.

## 5936 desktop-kernel-build-workflow — REFUTED

Gate: `vitest desktopKernelWorkflow` → 6 tests passed. The YAML test asserts shape only; reading the workflow against the installer and pin it feeds shows the produced assets are unusable.

- ac-1 met: desktop-kernel.yml:31-36 regex-validates TAG/RELEASE_TAG via env; no `${{ }}` inside `run:` (test line 34); matrix :47-51 = 5 targets; first run step :77-81 is apply-patches with `set -euo pipefail`.
- ac-2 **not met (behavior-wrong)**: :111-119 installs only hash-locked site-packages for the runner's python — no interpreter and no `sm-desktop-brain` entry; :95/:103 put the client under `bin/`. 5937's installer (freefallInstall.cjs smBinaries + extractSm) requires `sm-desktop-brain` and `sm-desktop-linux`/`sm-desktop-windows.exe` at the archive root, and the runtime spawns `python/bin/python3` / `python/python.exe` (freefallRuntime.cjs SM_BINS). Every archive this workflow builds fails install with `extract-failed: missing sm-desktop-brain`. The commit's own Follow-up admits the missing interpreter.
- ac-3 met: :82-87 sed reads RUST_TOOLCHAIN from upstream ci.yml, exit 1 if empty; test :62-67 forbids hard-coded versions.
- ac-4 met: only the three pinned SHAs (:65, :70, :140, :158); `permissions: contents: write` (:21-22).
- ac-5 met: fail-fast false (:44), name `build-${{ matrix.os }}-${{ matrix.arch }}` (:40), publish needs [validate, build] (:148), prerelease-if-missing + `--clobber` + SHA256SUMS (:163-178).
- ac-6 met: test parses with js-yaml, asserts ac-1..ac-5; 6/6 pass.
- ac-7 met: header comment :4-5 and commit Follow-up state the architect dispatches it after merge.

## 5937 desktop-kernel-lock-and-runtime — VERIFIED

Gate: `vitest src/main/lib/desktop/__tests__ src/main/lib/agentOps/__tests__` → 28 files, 408 tests passed; `npm run typecheck` exit 0.

- ac-1: freefallPin.cjs PinSchema `.strict().superRefine` requires smRepo, smReleaseTag, each SM_SUPPORTED asset with `smAssetName(key)`; assetFor sm URL `https://github.com/${smRepo}/releases/download/${smReleaseTag}/<name>`; smKernel.test.cjs:63-81. Shipped lock unchanged (upstream).
- ac-2: installDir → `~/.claude/session-manager/desktop/<smReleaseTag>`; inflight key includes kernelSource; 404 → artifact-missing; tests :85-116 (marker per source flip, checksum-mismatch, artifact-missing, no .part, single-flight).
- ac-3: extractSm `tar -tf` then `tar -xf … -C dir` via run(spawnImpl) argv; escapes() + walkNoLinks; missing bins → error → clearDir + extract-failed; tests :134 per case.
- ac-4: smKernelEnv + childEnv deletes every inherited FREEFALL_*; test :153-197 asserts exact env key set and that a user FREEFALL_DATA_DIR / FREEFALL_STRAY are not forwarded.
- ac-5: desktopRefusals.json gains both sentences verbatim; desktopContract maps every JSON key via REFUSAL_TEXT (desktopContract.cjs:79); test :142-146.
- ac-6: desktopCleanup.cjs targetsFor adds `~/.claude/session-manager/desktop`; test :149.
- ac-7: fixture lock v9.9.9 (test :24-28), loops over linux and win32 × upstream/sm.

## 5938 desktop-kernel-bump-builds — VERIFIED

Gate: `vitest scripts/__tests__/freefall-bump` → 2 files, 23 tests passed. `git log 1c43fb827..HEAD -- scripts/__tests__/freefall-bump.test.cjs` → empty (unmodified).

- ac-1: freefall-bump.cjs smBuild: gitRunner `clone --depth 1 --branch <tag>` into mkdtemp; apply-patches --check; exit 1 → `patches-stale <patch>`, 2 → `patches-missing`, failed `build-*` job → `build-failed <arch>: <line>`; clone/gh/auth failures → Skip; Hold/Skip thrown before any write.
- ac-2: all gh calls via injected ghRunner; WAIT_CAP_MS = 60 min, `watch` timeout → SKIP.
- ac-3: `if (!write) return { wouldDispatch: true }` before any gh call → `WOULD DISPATCH <tag>`; test asserts gh never called.
- ac-4: upstream test file untouched and passing.
- ac-5: header outcome table gains the 6 sm rows; freefall-bump-sm.test.cjs covers the listed cases (passing).

## 5939 desktop-kernel-docs — VERIFIED

Gate: `npm run lint:docs` → `doc-hierarchy: ok`; all three grep/node gate lines exit 0.

- ac-1: desktop-control.md:19-40 documents kernelSource/smRepo/smReleaseTag/asset names/env; Remove list with desktop.json kept `enabled:false` (:135); support table with verbatim refusals (:148-149); macOS pending (:52).
- ac-2: manual chapter: support table rows :48-50 (incl. Mac pending sentence), `Remove desktop control` section :61; Freefall.app only on the Remove line :68 (gate node check exit 0).
- ac-3: desktop-control-embedded.md outline: step 1 and step 2 (linux/win32) and step 6 marked done 2026-12-18 (5935-5939); darwin, 3, 4, 5 open.

## Combined diff review

`git diff 1c43fb827..HEAD --stat` (wave paths): 30 files, +2244/−113. No secrets; all subprocesses use argv arrays (execFileSync/spawnSync/spawnImpl), no `shell: true`. Workflow inputs regex-gated before use; `ref: ${{ inputs.tag }}` is in `with:` behind the validate job. Tar extraction rejects escaping names and symlinks. No helper duplication found (bump reuses writeJsonAtomicSync, freefallPin exports).

## Findings

### Critical
- none

### Important
1. `.github/workflows/desktop-kernel.yml:138,168` (5936) — win32 archive is `sm-desktop-win32-x64.tar.gz`, but freefallPin.cjs smAssetName and freefall-bump.cjs look up `sm-desktop-windows-x64.zip` (design doc desktop-control-embedded.md:78 says `.zip`). A real all-green bump will always HOLD `missing sm asset sm-desktop-windows-x64.zip`; the lock can never flip to `sm` from this workflow. (behavior-wrong)
2. `.github/workflows/desktop-kernel.yml:95,103,111-119` (5936) — archive layout (`bin/<client>`, `brain/site-packages`, no interpreter, no `sm-desktop-brain`) does not match what freefallInstall.cjs extractSm requires at the root and what freefallRuntime.cjs SM_BINS spawns (`sm-desktop-brain`, `python/bin/python3`). Install of every built asset fails `extract-failed`. (behavior-wrong)
3. `src/main/lib/desktop/freefallRuntime.cjs` (5937) — brain `serve --host` subcommand and `FREEFALL_PYTHON` path are unverified assumptions (commit Follow-up); no real asset exists to check them against. (not-checked-live)
4. `scripts/freefall-bump.cjs` (5938) — sm all-green path is tested only with a fake SHA256SUMS using the pin's names, so the workflow/pin name mismatch (finding 1) passes tests. (not-checked-live)

### Minor
5. 5935 Follow-up trailer: "SM runtime must export SM_DESKTOP_HOME and FREEFALL_* (APP_ID, CONFIG, DATA_DIR, MODELS_DIR, KEYCHAIN_SERVICE) when launching the kernel" — FREEFALL_* landed in 5937; SM_DESKTOP_HOME is not set anywhere. (other)
6. 5936 Follow-up trailers: "bundle a standalone Python interpreter (python-build-standalone / embeddable) in the brain runtime; …" and "architect dispatches desktop-kernel.yml from the host after merge (tag=v0.3.0) and checks all 5 archives + SHA256SUMS land". (other)
7. 5937 Follow-up trailer: "sm brain subcommand ('serve --host') and FREEFALL_PYTHON path are assumptions until the kernel-build workflow ships real assets; verify against them before flipping the lock." (other)
8. 5938 Follow-up trailer: "CLI main() has no way to report CHECK status distinctly from PINNED in npm script docs; builder SKILL.md may want the WOULD DISPATCH row". (other)
9. 5939 Follow-up trailer: "desktop-kernel.yml packs win32 as sm-desktop-windows-x64.tar.gz but freefallPin.cjs smAssetName expects .zip — align one side" (desktop-control.md:33-35 documents the mismatch). (other)
10. 5940 PRD has no `Base:` line; base inferred as 1c43fb827. (other)
11. desktop-control-embedded.md step 1 marked done although the pipeline cannot yet pin a real build (findings 1-2). (docs-drift)
