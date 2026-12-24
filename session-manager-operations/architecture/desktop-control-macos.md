# Desktop control on macOS: permission and signing facts

> **Option A shipped.** SM runs its own embedded kernel on Apple Silicon Macs; the Freefall.app bridge is gone.
> Current behaviour: [desktop-control.md § macOS](desktop-control.md#macos). Design: [desktop-control-embedded.md](desktop-control-embedded.md).
> This doc keeps the TCC and signing facts and why option B was rejected.

Background, feedback item `fb_mxtcnf36_lld8msfx`: users should see **Session Manager**,
not a separately branded Freefall app. The two options were:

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
| readiness | `app/Sources/FreefallCore/InputReadiness.swift:178` writes `~/Library/Application Support/Freefall/readiness.json` | not used by SM; it asks its own client (patch 0012) |

Everything in `app/Sources/FreefallApp/` (onboarding, popover, settings) is UI and is **not** needed
for option A. Verified (directory listing at v0.3.0).

## TCC: who gets the Accessibility and Screen Recording grant

- macOS attributes a TCC request to the **responsible process** — for a child spawned by an app, the
  app bundle that launched it, not the child binary. Unverified-needs-Mac-test (Apple does not document
  "responsible process"; this is observed behavior, e.g. Terminal is the one asked for its shells).
- So a helper spawned by SM's Electron app should show "Session Manager" in the Accessibility and
  Screen Recording prompts and lists. Unverified-needs-Mac-test.
- With upstream's own app the grant names Freefall, because Freefall.app (`CFBundleIdentifier ai.freefall.app`,
  `app/Resources/Freefall-Info.plist:13-14`) launches the brain and owns capture/input. Verified
  (upstream file:line).
- Screen Recording is gated per app and the user turns it on in System Settings > Privacy & Security.
  Verified: https://support.apple.com/guide/mac-help/control-access-to-screen-and-system-audio-recording-mchld6aa7d23/mac
- Accessibility is gated the same way. Verified:
  https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/mac
- A grant is tied to the code signature's designated requirement; re-signing with a different identity
  (or ad-hoc) loses it. Verified: https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements
- If SM runs under `npx` / Electron's default bundle, the responsible app is **Electron.app**, not
  "Session Manager", unless SM ships its own signed `.app`. Unverified-needs-Mac-test. So SM's
  permission sentences name Session Manager, Electron and the terminal app.

## Signing and notarization of a bundled helper

- Anything executable that ships inside a notarized app must be signed with the hardened runtime and
  a secure timestamp. Verified: https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
- Upstream already signs the brain inside out then the app (`scripts/dmg_brain.py sign`), hardened
  runtime with no extra entitlements (`app/Resources/Brain.entitlements:5-10`), and the client alone
  (`app/scripts/bundle.sh:124`, `:138`). Verified (upstream file:line).
- SM builds the brain runtime and helper itself, so neither carries Freefall's team ID. Verified (repo,
  `.github/workflows/desktop-kernel.yml`).
- Ad-hoc builds need `com.apple.security.cs.disable-library-validation` for the brain
  (`app/Resources/Brain.entitlements:8-10`). Verified (upstream file:line).
- The kernel build has no Apple Developer ID signature; SM trusts the macOS asset by its pinned SHA-256
  ([desktop-control.md](desktop-control.md#pinned-release-artifacts-not-vendored-source)). Verified (repo). Because the
  signature is not tied to a stable identity, macOS may ask for the permissions again after an update.
  Unverified-needs-Mac-test.

## Can Freefall.app run without Dock or menu bar (option B)

- `LSUIElement = true` hides the Dock icon and app menu. Verified:
  https://developer.apple.com/documentation/bundleresources/information-property-list/lsuielement
- Freefall.app **already** sets `LSUIElement` true (`app/Resources/Freefall-Info.plist:29-30`), so it
  has no Dock icon; what users see is its **menu bar status item** and onboarding windows.
  Verified (upstream file:line).
- Editing `Info.plist` to change `LSUIElement` (or anything else) invalidates the signature: the app
  needs a re-sign, which changes its identity and drops existing TCC grants. Verified (TN3127 above).
- Hiding the status item needs an upstream switch (no such pref in v0.3.0's `SettingsView.swift`).
  Unverified-needs-Mac-test.
- Even hidden, prompts and the Privacy lists still say "Freefall". So option B does **not** meet the
  goal. Verified by the TCC attribution above (prompt names the app bundle).

## Still unproven on a real Mac

CI builds and tests the kernel on a Mac runner that holds no permissions
([what is tested](desktop-control.md#macos)). Not tested yet: a real click, the name the prompts show (npx run
and packaged `.app`), and whether grants survive an update.
