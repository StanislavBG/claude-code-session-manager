# Desktop control on macOS: running Freefall's kernel from Session Manager

> **Superseded recommendation.** [desktop-control-embedded.md](desktop-control-embedded.md) replaces the Recommendation and PRD outline below; the TCC and signing facts here still stand.

Design + decision for feedback item `fb_mxtcnf36_lld8msfx`: users should see **Session Manager**,
not a separately branded Freefall app. Today (see [desktop-control.md](desktop-control.md)) SM drives
Freefall.app over its control socket. Two options:

- **A — embed:** SM spawns the Python brain and a capture/input helper itself, so permission prompts
  name Session Manager.
- **B — hide:** Freefall.app stays, but runs with no Dock icon or menu bar item.

Upstream pin: Freefall `v0.3.0` (`src/main/lib/desktop/freefall.lock.json`). Paths below are in that
tag (local clone `~/Projects/freefall`).

Labels: **Verified** = backed by an Apple doc URL or upstream `file:line`. **Unverified-needs-Mac-test**
= reasoned, but must be proven on a real Mac before code depends on it.

Voice-driving desktop control on a Mac also needs the global talk key and the Microphone grant: see [Mac setup in voice-engines.md](voice-engines.md#mac-setup).

## Upstream pieces needed headless

| piece | where (v0.3.0) | role |
| --- | --- | --- |
| Python brain | `src/freefall/server/` (`session.py`, `dispatch.py`, `routines.py`) | WebSocket session, model calls, planning |
| bundled Python runtime | `scripts/dmg_brain.py` (`stage` → `Freefall.app/Contents/Resources/brain`), locks `scripts/brain-lock.txt` | pinned interpreter + wheels |
| brain launch logic | `app/Sources/FreefallCore/BrainLaunch.swift` | provider spec, restart on model change |
| capture | `app/Sources/FreefallClient/Capture.swift`, `Displays.swift`, `FrameGate.swift` (ScreenCaptureKit, linked in `app/Package.swift`) | screen frames |
| input | `app/Sources/FreefallClient/EventPoster.swift`, `InjectedInput.swift`, `Executor.swift`, `AX.swift`, `InputTap.swift` | clicks, keys, Accessibility tree, kill switch |
| brain connection | `app/Sources/FreefallClient/BrainConnection.swift`, `BrainProcess.swift`, `ClientSession.swift` | client ↔ brain |
| headless CLI | product `freefall-client` (`app/Package.swift`), signed alone at `app/scripts/bundle.sh:138` | a non-UI executable that already links FreefallClient |
| readiness | `app/Sources/FreefallCore/InputReadiness.swift:178` writes `~/Library/Application Support/Freefall/readiness.json` | what SM's readiness reads today |

Everything in `app/Sources/FreefallApp/` (onboarding, popover, settings) is UI and is **not** needed
for option A. Verified (directory listing at v0.3.0).

## TCC: who gets the Accessibility and Screen Recording grant

- macOS attributes a TCC request to the **responsible process** — for a child spawned by an app, the
  app bundle that launched it, not the child binary. Unverified-needs-Mac-test (Apple does not document
  "responsible process"; this is observed behavior, e.g. Terminal is the one asked for its shells).
- So a helper spawned by SM's Electron app should show "Session Manager" in the Accessibility and
  Screen Recording prompts and lists. Unverified-needs-Mac-test.
- Today the grant names Freefall because Freefall.app (`CFBundleIdentifier ai.freefall.app`,
  `app/Resources/Freefall-Info.plist:13-14`) launches the brain and owns capture/input. Verified
  (upstream file:line).
- Screen Recording is gated per app and the user turns it on in System Settings > Privacy & Security.
  Verified: https://support.apple.com/guide/mac-help/control-access-to-screen-and-system-audio-recording-mchld6aa7d23/mac
- Accessibility is gated the same way. Verified:
  https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/mac
- A grant is tied to the code signature's designated requirement; re-signing with a different identity
  (or ad-hoc) loses it. Verified: https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements
- If SM runs under `npx` / Electron's default bundle, the responsible app is **Electron.app**, not
  "Session Manager", unless SM ships its own signed `.app`. Unverified-needs-Mac-test. This is the
  biggest risk for option A.

## Signing and notarization of a bundled helper

- Anything executable that ships inside a notarized app must be signed with the hardened runtime and
  a secure timestamp. Verified: https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
- Upstream already signs the brain inside out then the app (`scripts/dmg_brain.py sign`), hardened
  runtime with no extra entitlements (`app/Resources/Brain.entitlements:5-10`), and the client alone
  (`app/scripts/bundle.sh:124`, `:138`). Verified (upstream file:line).
- SM would have to re-sign the brain runtime and helper with **its own** Developer ID and notarize
  them, because a downloaded, Freefall-signed helper runs under Freefall's team ID and may be
  attributed to Freefall. Unverified-needs-Mac-test.
- Ad-hoc builds need `com.apple.security.cs.disable-library-validation` for the brain
  (`app/Resources/Brain.entitlements:8-10`). Verified (upstream file:line).
- SM has no Apple Developer ID today; it trusts the macOS asset by SHA-256 only
  ([desktop-control.md#macos-trust](desktop-control.md#macos-trust)). Verified (repo).

## Can Freefall.app run without Dock or menu bar (option B)

- `LSUIElement = true` hides the Dock icon and app menu. Verified:
  https://developer.apple.com/documentation/bundleresources/information-property-list/lsuielement
- Freefall.app **already** sets `LSUIElement` true (`app/Resources/Freefall-Info.plist:29-30`), so it
  has no Dock icon today; what users see is its **menu bar status item** and onboarding windows.
  Verified (upstream file:line).
- Editing `Info.plist` to change `LSUIElement` (or anything else) invalidates the signature: the app
  needs a re-sign, which changes its identity and drops existing TCC grants. Verified (TN3127 above).
- Hiding the status item needs an upstream switch (no such pref in v0.3.0's `SettingsView.swift`).
  Unverified-needs-Mac-test.
- Even hidden, prompts and the Privacy lists still say "Freefall". So option B does **not** meet the
  goal. Verified by the TCC attribution above (prompt names the app bundle).

## What to ask upstream

1. A documented headless entry: `freefall-client --serve` (or similar) that owns capture + input and
   talks to a brain on loopback, no UI, with a stable JSON readiness file.
2. Brain runtime as a standalone signed artifact (tarball) per release, not only inside the DMG.
3. A pref to hide the menu bar item (for option B as a fallback).
4. Permission checks exposed by the helper (`CGPreflightScreenCaptureAccess`, `AXIsProcessTrusted`)
   so SM can show readiness without Freefall.app.

## Recommendation

**Option A**, gated on a Mac test. Option B cannot rename the prompts, so it fails the goal. Option A
does if SM's responsible app is a signed Session Manager bundle. Until it is proven, keep the current
Freefall.app bridge (readiness, provider guard, refusal sentences).

### PRD outline (option A)

1. **Mac test of the Unverified items** (owner on a Mac, no product code): spawn `freefall-client` and
   the bundled brain from SM (npx run, and a packaged SM `.app`); record which name the Accessibility
   and Screen Recording prompts show, whether grants survive SM updates, and whether a Freefall-signed
   helper is attributed to SM. Write results into this doc, flipping each label.
2. **Signing path decision**: if step 1 needs SM's own Developer ID, decide the account + notarize
   pipeline (`notarytool`), or stop here and keep the bridge.
3. **Upstream asks** sent as issues (list above); pin the release that ships them.
4. **Runtime**: `freefallRuntime.cjs` darwin path spawns brain + helper like Linux (loopback, owner
   token, `--yes` only per the provider guard); readiness from the helper's permission checks.
5. **Remove** the Freefall.app bridge (control socket, `defaults write` prefs) and its refusals once
   step 4 is green; update [desktop-control.md](desktop-control.md) and the manual chapter.
