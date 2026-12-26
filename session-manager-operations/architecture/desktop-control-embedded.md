# Desktop control: Freefall's kernel embedded in Session Manager, every OS

Design for feedback item `fb_mxthcw4t_ppqo2xp3`. SM ships Freefall's open-source (MIT) kernel under
**its own name**. No Freefall app, window, prefs, logs folder or Privacy entry ever appears. SM's
settings and readiness are the only ones. This doc **supersedes the recommendation** in
[desktop-control-macos.md](desktop-control-macos.md). That doc keeps the TCC and signing facts, with
their labels; they are linked from here and not restated.

**Status: built and pinned for linux-x64, win32-x64 and darwin-arm64** (`desktop-kernel-v0.3.0-sd6`). This doc
keeps the design and its reasons; current behaviour is in [desktop-control.md](desktop-control.md).

Upstream pin: `v0.3.0` (`src/main/lib/desktop/freefall.lock.json`; `git describe --tags` in
`~/Projects/freefall` = `v0.3.0`). Paths below are in that tag.

## Upstream pieces at v0.3.0

| piece | where | what it is |
| --- | --- | --- |
| brain | `src/freefall/` (Python ≥3.11, `pyproject.toml`; server, brain loop, MCP tools), locks `scripts/brain-lock.txt`, `scripts/brain-lock-windows.txt` | the planner + WebSocket session + MCP server. Needs a bundled Python runtime. |
| Rust clients | `clients/` workspace: `core` (OS-neutral), `linux` (`freefall-linux`), `windows` (`freefall-windows`), `protocol` | capture, accessibility, input per OS; talk to the brain |
| `clients/brain` | crates `gate`, `lines`, `pycompat` | **not a standalone brain**: Rust ports of the brain's safety gate and command-line grammar, kept verdict-for-verdict with Python (crate descriptions), plus Python `str`/`re` compat tables. The Python brain is still required. |
| macOS Swift capture/input | `app/Sources/FreefallClient` + `FreefallCore`, product `freefall-client` (`app/Package.swift`, macOS 14+) | ScreenCaptureKit capture, CGEvent input, AX. `FreefallApp/` is UI and is never built. |
| protocol | `protocol/freefall-protocol.v1.json` + `clients/protocol` | the client ↔ brain wire contract SM pins as `protocol: v1` |
| license | `LICENSE` (MIT, "Freefall contributors") | see [License](#license) |

## Support per SM-shipped arch

| arch | status | why / what the user sees when unsupported |
| --- | --- | --- |
| linux-x64 | built-from-source | Rust `freefall-linux` + brain; upstream's AppImage script is x86_64-only (`build-appimage.sh:22`), SM builds its own bundle instead |
| linux-arm64 | built-from-source | same crates cross-build; no upstream artefact exists. Until the CI job is green: "Desktop control is not available on Linux ARM yet." |
| win32-x64 | built-from-source | Rust `freefall-windows` + embeddable Python (upstream `build-msi.ps1` recipe, minus the MSI) |
| win32-arm64 | unsupported | upstream builds and tests only x64; the Windows backends are unverified on ARM. User sees: "Desktop control is not available on Windows on ARM." |
| darwin-arm64 | built-from-source | Swift client (`sm-desktop-mac`) + brain, macOS 14+, no Apple Developer ID; TCC behaviour per [TCC under npx](#tcc-under-npx) |
| darwin-x64 | **dropped** | no cryptography 51 wheel for Intel Macs; re-add the workflow row once upstream ships one. |

## Per piece: CI build and delivery

| piece | toolchain | runner | approx. artefact | delivery |
| --- | --- | --- | --- | --- |
| brain runtime (per OS/arch) | python-build-standalone (Linux/mac) or python.org embeddable (Windows) + `pip install --require-hashes` from the upstream locks | same OS as target | 40–60 MB compressed (estimate, to measure in PRD 1) | GitHub Release asset on **SM's** repo, SHA-256 pinned in SM's lock |
| Rust client linux-x64 / arm64 | Rust `1.98.1` (upstream `RUST_TOOLCHAIN`), `libpipewire-0.3-dev` | `ubuntu-latest` / `ubuntu-24.04-arm` | ~10 MB | GitHub Release asset, SHA-256 pinned |
| Rust client win32-x64 | Rust `1.98.1`, msvc target | `windows-latest` | ~8 MB | GitHub Release asset, SHA-256 pinned |
| Swift client darwin-arm64 | Swift via Command Line Tools (`app/Package.swift`) | `macos-latest` | ~5 MB | GitHub Release asset for every user, SHA-256 pinned |
| protocol json | none | any | <100 KB | inside the npm tarball (pinned with the lock) |

Why not the npm tarball for binaries: one tarball serves every OS, so carrying ~60 MB × 6 arches
would bloat every install. Release assets are fetched on first use, per arch, like today.

### TCC under npx

On macOS an npx run launches Electron's stock `Electron.app`; the facts and their labels are in
[desktop-control-macos.md § TCC](desktop-control-macos.md#tcc-who-gets-the-accessibility-and-screen-recording-grant).
The Swift helper is **downloaded** and has no Apple Developer ID signature, so the entry may be named
Session Manager, Electron or the terminal app, and macOS may ask again after an update.
Unverified-needs-Mac-test. The refusal sentences name all three.

### Failure path

Missing asset, 404, or SHA-256 mismatch → the install returns `{ ok:false, reason }`
(`artifact-missing` / `checksum-mismatch`), the partial download is deleted, desktop control shows
unavailable with that sentence in SM's readiness, and **SM still starts**. Same contract as today's
`freefallInstall.cjs` `fail()`; no retry loop, no fallback to an upstream Freefall artefact.

## Rename list (all OS)

| upstream name | SM name |
| --- | --- |
| processes `freefall-brain`, `freefall-linux`, `freefall-windows`, `freefall-client` | `sm-desktop-brain`, `sm-desktop-linux`, `sm-desktop-windows`, `sm-desktop-mac` |
| portal / app id `ai.freefall.app` (Wayland portals, macOS bundle id, Windows AUMID) | `run.bilko.session-manager.desktop` |
| `FREEFALL_APP_ID`, `FREEFALL_CONFIG`, `FREEFALL_DATA_DIR`, `FREEFALL_INSTALL_DIR`, `FREEFALL_MODELS_DIR`, `FREEFALL_MCP_TOKEN`, `FREEFALL_KEYCHAIN_SERVICE`, `FREEFALL_PYTHON`, `FREEFALL_CLIENT` | set by SM's runtime to SM values; SM never reads a user's own `FREEFALL_*` |
| `~/.config/freefall` | SM's own config dir `desktop/` |
| `~/.freefall/` (incl. `memory`, `control-*` sockets) | SM data dir `desktop/data/` |
| consent file `~/.freefall/client-consent` | `desktop/data/consent.json`, written only by SM's consent UI |
| logs / `~/Library/Application Support/Freefall` (incl. `readiness.json`) | SM log dir `desktop/logs/`; readiness produced by SM |
| `Freefall-linux-x86_64.AppImage`, `Freefall-windows-x64.msi`, `Freefall-macOS.dmg` | dropped; SM assets `sm-desktop-<os>-<arch>.tar.gz` / `.zip` |

Env vars that upstream reads but cannot be overridden from outside become a small patch set in SM's
build job (one `sed`/patch file per tag, failing the build if a hunk no longer applies).

## Mac patches

Both are entries in `scripts/desktop-kernel/rename-rules.cjs`, shipped since `desktop-kernel-v0.3.0-sd4` and carried by the pinned `desktop-kernel-v0.3.0-sd6`.

| patch | adds to `sm-desktop-mac` |
| --- | --- |
| `0011-mac-supervised-run.patch` | the supervised contract of 0008: `connect --supervised` allows `drive` and relays each risky step over stdout/stdin (no answer = deny); proves `FREEFALL_OWNER_TOKEN` to the brain without sending it; `--exit-on-task-end` exits with its task; `--once` bounds a run |
| `0012-mac-permissions.patch` | `doctor --json` prints the permissions as one JSON line and prompts for nothing; `permissions --request` makes macOS ask for the missing ones (never the microphone) |

How SM calls them, and what CI tests on a Mac: [desktop-control.md § macOS](desktop-control.md#macos).

## Linux patches

`0013-supervised-stop.patch` lets a supervised Linux client start without an OS stop (Esc twice or a portal shortcut) and makes it stop when its stdin closes. SIGTERM already ended the client before this patch. It is carried by `desktop-kernel-v0.3.0-sd6` (pinned), the first release with it; sd4 and sd5 do not have it.

## License

MIT requires the copyright and permission notice in all copies. SM ships upstream `LICENSE` verbatim
as `THIRD_PARTY_NOTICES/freefall-LICENSE` inside every desktop asset and the app's
`resources/licenses/`, and lists "Freefall kernel (MIT, Freefall contributors), tag vX.Y.Z" in the
About/licenses view. Renaming is allowed by MIT; the notice is not removed.

## freefall:bump when SM builds from source

Today `npm run freefall:bump` checks the upstream release's tools, protocol and `SHA256SUMS`
(`scripts/freefall-bump.cjs:1-19`). New flow:

1. Find the newer upstream tag; run the existing protocol + MCP tool checks.
2. Dispatch SM's kernel-build workflow at that tag for every supported arch.
3. All green → write the SM-built asset names + SHA-256s into the lock: `PINNED`.
4. Any arch fails to build → **pin stays on the last good tag, no new kernel ships**, and bump prints
   `freefall-bump: HOLD <tag> build-failed <arch>: <first error line>`.

## Signing (SM repo facts)

- SM's `release.yml` signs and notarizes only when `CSC_LINK` and `APPLE_API_KEY` / `_ID` / `_ISSUER`
  secrets are set, and builds unsigned otherwise (`.github/workflows/release.yml:57-90`;
  `electron-builder.yml:21` `notarize: false` is overridden by `-c.mac.notarize=true` only then).
  Verified (repo).
- Whether those secrets are configured: Unverified-owner-check.
- What a Developer ID changes for TCC across updates: a stable designated requirement keeps grants
  across re-signed updates (TN3127, linked with its label in
  [desktop-control-macos.md](desktop-control-macos.md#signing-and-notarization-of-a-bundled-helper));
  whether that holds for SM's helper spawned by SM's `.app`: Unverified-needs-Mac-test.
- The `desktopCleanup` quit-wait polls `pgrep -x Freefall`; that macOS process name: Unverified-needs-Mac-test.

## Recommendation

Build the kernel from source in SM's CI for every supported arch, rename it, ship it as SM-owned
pinned assets, and retire every upstream artefact and the Freefall.app bridge. Linux and Windows need
no owner action. **The single owner decision is the Apple Developer ID.** Without it, macOS grants may
need re-approving after an update (Unverified-needs-Mac-test).

### PRD outline (in order)

1. **Build pipeline** — kernel-build workflow (brain runtime + Rust/Swift clients per arch), rename
   patch set, MIT notice, assets + SHA-256 on SM releases; `freefall:bump` HOLD on build failure. — **done**, all three
   pinned arches. Archive contract (asset names,
   format, required root entries: client, `sm-desktop-brain` launcher, bundled `python/`,
   `brain/site-packages/freefall`, protocol, notice) lives only in
   [`smArchiveLayout.cjs`](../../src/main/lib/desktop/smArchiveLayout.cjs); the workflow, pin,
   installer and runtime all read it. The three python-build-standalone interpreter hashes
   (linux x64/arm64, darwin arm64, all 3.13.18; no darwin x64: no cryptography 51 wheel for Intel Macs) come from release `20261124` `SHA256SUMS`;
   the workflow refuses any non-hex `pySha256`. Upstream's own AppImage pins 3.12.16
   (`build-appimage.sh:28`).
2. **Runtime per OS** — `freefallRuntime.cjs` spawns `sm-desktop-*` from SM dirs on linux/win32/darwin;
   `mac-embedded-kernel-pending` now only answers a pin with no usable Mac kernel. — **done**: linux/win32
   2026-12-18 (5935-5939), darwin-arm64 with sd4.
3. **Readiness from the embedded kernel** — permission checks from the helper, no Freefall
   `readiness.json`. — **done** (patch 0012, `macPermissions.cjs`).
4. **Settings applied on macOS** — SM settings passed to the helper/brain via env and flags; no
   `defaults write`. — **done** (`freefallRuntime.cjs`).
5. **Remove the Freefall.app bridge and DMG pin** — control socket, prefs. — **done**. The DMG
   stays listed only in the lock's unused upstream `assets`; `desktop.remove` still cleans an old Freefall.app.
6. **Docs** — [desktop-control.md](desktop-control.md) and the manual chapter, including
   `desktop.remove`. — **done**, Mac included.
