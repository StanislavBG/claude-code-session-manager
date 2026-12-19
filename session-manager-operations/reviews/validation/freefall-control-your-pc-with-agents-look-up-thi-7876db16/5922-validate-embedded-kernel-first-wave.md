# Validation — no-Freefall-app wave (fb_mxthcw4t_ppqo2xp3), plan pl-mxtp7y6y-944490

Validator PRD 5922. No `Base:` line in the PRD; base taken as `25ba75e84^` (the first plan commit's parent).
Plan commits: `25ba75e84` (5919), `39b1b4b7c` (5920), `7f29b343f` (5921). Linux host: darwin paths judged through tests.

| PRD | verdict |
| --- | --- |
| 5919-mac-stop-installing-freefall-app | VERIFIED |
| 5920-desktop-control-leaves-nothing | VERIFIED |
| 5921-embedded-kernel-design | VERIFIED |

## 5919-mac-stop-installing-freefall-app — VERIFIED

Gate: `vitest run src/main/lib/desktop/__tests__ src/main/lib/agentOps/__tests__ src/renderer/components/__tests__/DesktopControlSection.test.tsx` (run as part of the 31-file superset) → 424/424 pass; `npm run typecheck` → exit 0.

- ac-1: `freefallInstall.cjs:164-165` darwin early return; test `freefallInstall.test.cjs:141-149` asserts fetchImpl and spawnImpl (the install's process launcher) never called and nothing written.
- ac-2: `freefallRuntime.cjs:254,356,413-415` (start/runTask/status darwin returns); `freefallInstall.cjs:199`; tests `freefallRuntime.test.cjs:287-293`, `freefallInstall.test.cjs:151-155` (pre-seeded `.verified`).
- ac-3: `desktopRefusals.json:4` exact sentence; enumeration test in the passing suite.
- ac-4: `DesktopControlSection.tsx` darwin guards on install/problems/restart hint, `desktop-control-darwin` line removed; test `DesktopControlSection.test.tsx:143-154` asserts the three testids are null.
- ac-5: diff shows darwin bridge tests in freefallRuntime/desktopApplySettings/desktopContract/freefallInstall/desktopAdminRoutes/desktopOps/remainingOps rewritten to assert the pending reason; linux/win32 tests pass.
- ac-6: `desktopContract.cjs:50-51` darwin early return, socketUp removed (also from `desktopIpc.cjs`, `desktopAdminRoutes.cjs`); tests `desktopContract.test.cjs:62-71`, `desktopAdminRoutes.test.cjs:208-213`, `desktopOps.test.cjs:124-129`.
- ac-7: `desktopSettings.cjs` darwin branch only calls `writeDesktopSettings`, restartNeeded:false; test `desktopApplySettings.test.cjs:27` (zero execFile calls), `:42` non-darwin.

## 5920-desktop-control-leaves-nothing — VERIFIED

Gate: vitest over desktop, agentOps, preload, DesktopControlSection, agentOpsParity → 31 files, 424 tests pass; `npm run typecheck` exit 0; `npm run lint:selectors` OK.

- ac-1: `desktopSettings.cjs:133-141` wrapper calls `opts.stopAll` (default runtime stopAll) on enabled:false, swallows throw; tests `desktopCleanup.test.cjs` (IPC, rejecting stopAll still ok, n stays 1) and `remainingOps.test.cjs` (op).
- ac-2: `desktopCleanup.cjs` `targetsFor` three common targets, rm `{recursive:true, force:true}`; test linux/win32 cases.
- ac-3: darwin targets + order stopAll → osascript → isRunning/sleep loop (3000 ms cap) → rm ×6 → defaults/tccutil/security; test "darwin: exact argv order" and "waits up to 3 s" (sum of sleeps = 3000).
- ac-4: outer try/catch, returns `{ok, removed, failed}`; argv asserted per platform.
- ac-5: button `desktop-control-remove` + `window.confirm` + toast (`DesktopControlSection.tsx`); IPC `desktopIpc.cjs` `desktop:remove`; `apiSurface.json` remote `deny`; op `desktop.remove` kind `set` (humanQuote defaults true per `agentOps.cjs:56`); `grep -rn admin/desktop/remove src` → no hits.
- ac-6: `writeDesktopSettings({enabled:false})` + `clearMacPrefsWrittenAt`; test asserts provider kept, enabled false, macPrefsWrittenAt null.
- ac-7: tests cover disabled + stopAll throwing, empty/relative home → invalid-input with zero calls, one rm throwing → failed[], 3 rm attempted, desktop.json enabled:false; `inside()` check.

## 5921-embedded-kernel-design — VERIFIED

Gate: `npm run lint:docs` → ok (27 junctions, 60 files); all six greps exit 0.

- ac-1: `desktop-control-embedded.md:17-37` pieces table (clients/brain settled as gate/lines/pycompat ports — matches `~/Projects/freefall/clients/brain`, upstream `git describe` = v0.3.0 = lock tag) and the six-arch table with user sentences.
- ac-2: `:39-81` CI build/delivery table, TCC under npx, failure path (SM still starts), all-OS rename list.
- ac-3: `:83-99` License + bump flow with HOLD line.
- ac-4: `:101-111`; checked `release.yml:62-92` (CSC_LINK / APPLE_API_* gating, "building unsigned"), `electron-builder.yml:21` `notarize: false`; labels Unverified-owner-check and Unverified-needs-Mac-test present.
- ac-5: `:113-133` Recommendation, single owner decision (Developer ID), 6-step outline ending in docs incl. desktop.remove.
- ac-6: `desktop-control-macos.md` top superseded note; README row added as REFERENCE, macos row "facts only; recommendation superseded".
- ac-7: TCC/signing link to macos doc anchors (`#tcc-who-gets-…`, `#signing-and-notarization-…` both exist); only new material added.

## Combined diff review

`git diff 25ba75e84^..HEAD --stat` covers the three commits above plus unrelated plan commits (voice, chat) not judged here. No secrets, execFile always argv (no shell), cleanup paths are built from an absolute home and checked to be inside it. No `Follow-up:` trailers.

## Findings

### Critical
- none

### Important
1. 5919/5920 — not checked live (missKind not-checked-live): no http/live criterion; `desktop.status` on darwin and the `desktop.remove` op / IPC are judged on tests only. Needs a live http criterion (or the architect's planned desktop.status probe after Remove at PLAN SETTLED).

### Minor
1. 5920 — `src/main/__tests__/agentOpsParity.test.cjs:264` commit `39b1b4b7c` also adds `'voice:ensure-mic'` to UI_LOCAL, unrelated to this PRD (another plan's channel); harmless but out of scope.
2. 5919 — `src/main/lib/desktop/freefallRuntime.cjs:255,319,357` and `desktopSettings.cjs` darwin bridge branches are now unreachable after the new early returns (kept by design; deletion is outline step 5 of 5921).
3. 5920 — `src/main/lib/desktop/desktopCleanup.cjs` default darwin quit-wait uses `pgrep -x Freefall`; the process name, like the Keychain service, is Unverified on a Mac.
4. 5922 — PRD has no `Base:` line; base inferred as `25ba75e84^`.
