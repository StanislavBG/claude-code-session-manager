# Desktop control (FreeFall)

Session Manager can let an agent drive apps on this computer through
[FreeFall](https://github.com/walidboulanouar/freefall). Code: `src/main/lib/desktop/`.

## Pinned release artifacts, not vendored source

FreeFall is consumed as **pinned release artifacts**. The pin is
`src/main/lib/desktop/freefall.lock.json`: repo, tag, protocol, the upstream MCP tool list, and one
asset per OS with its SHA-256. `freefallPin.cjs` reads it; `freefallInstall.cjs` downloads the asset
for this OS, checks the SHA-256 **before anything runs**, and unpacks it into
`~/.claude/session-manager/freefall/<tag>/`.

Why: FreeFall moves fast and ships native per-OS builds (Python brain, Rust/Swift clients). Vendoring
its source would mean building three platforms ourselves and merging a moving tree. A pin is one
reviewed file: a release bumps the tag and hashes (periodic cherry-pick of upstream releases, not a
strict live dependency), and a bad download can never execute.

### Kernel source switch (`kernelSource`)

`freefall.lock.json` (schema `PinSchema` in `freefallPin.cjs`) has an optional `kernelSource`:
`upstream` (default) or `sm`. With `sm`, `smRepo` (`owner/name`), `smReleaseTag` and `smAssets`
are required, with one entry for every key in `SM_SUPPORTED` (`linux-x64`, `win32-x64`, `darwin-arm64`). Each entry's
`name` must equal `smAssetName(key)`, and the download URL is
`https://github.com/<smRepo>/releases/download/<smReleaseTag>/<name>`. The SM asset names are:

| key | asset |
| --- | --- |
| linux-x64 | `sm-desktop-linux-x64.tar.gz` |
| win32-x64 | `sm-desktop-windows-x64.zip` |
| darwin-arm64 | `sm-desktop-darwin-arm64.tar.gz` |

**Shipped pin:** the tracked lock is `kernelSource: sm`, the SM kernel release `desktop-kernel-v0.3.0-sd6`
(GitHub run 52003732168) with the three assets above. It is the first release with patch 0013
([Linux patches](desktop-control-embedded.md#linux-patches)); the Mac asset has been pinned since sd4 (patches 0011 and 0012). `smSupervisedDrive: true`, so linux-x64 and darwin-arm64 offer drive. The upstream fields stay in the lock. An existing
upstream install is not replaced on its own: press Install again to fetch the SM kernel.

`.github/workflows/desktop-kernel.yml` builds `sm-desktop-<os>-<arch>` archives (linux x64/arm64,
win32 x64, darwin arm64; darwin x64 dropped: no cryptography 51 wheel for Intel Macs) from the upstream tag and uploads every `sm-desktop-*` asset plus
`SHA256SUMS` to SM's release, in the layout defined by
[`smArchiveLayout.cjs`](../../src/main/lib/desktop/smArchiveLayout.cjs) (win32 = `.zip`).

The SM kernel runs with SM's own env (`smKernelEnv` in `freefallRuntime.cjs`; a user's own
`FREEFALL_*` vars are never forwarded): `SM_DESKTOP_HOME` (`~/.claude/session-manager/desktop`, read by the consent-file patch), `FREEFALL_APP_ID` (`run.bilko.session-manager.desktop`),
`FREEFALL_CONFIG` (`~/.claude/session-manager/desktop`), `FREEFALL_DATA_DIR`, `FREEFALL_INSTALL_DIR`,
`FREEFALL_MODELS_DIR`, `FREEFALL_MCP_TOKEN`, `FREEFALL_KEYCHAIN_SERVICE`, `FREEFALL_PYTHON`,
`FREEFALL_CLIENT`, plus `FREEFALL_OWNER_TOKEN` and, for the client, `FREEFALL_OWNER_BRAIN`.

## Process model

`freefallRuntime.cjs` is the single owner of FreeFall processes in the main process.

- Every OS: it starts the FreeFall **brain** on loopback (`ws://127.0.0.1:<port>/v1/session`)
  with a fresh owner token. The port is 8765, or the first free one in 18765-18800 when 8765 is taken
  (`port-in-use` if none is free). It then runs **one headless task** through the per-OS client
  (Linux and Windows: `client --brain … --mode … --text … --seconds … --yes`; Mac arguments: [macOS](#macos)). One task at a time (`busy` otherwise).
  No spawn uses `shell: true`.
- **Supervised drive** (linux-x64 and darwin-arm64, SM kernel): `drive` adds `--supervised` to the client, a flag
  from SM patch 0008 (`0008-supervised-drive.patch`; 0011 for the Mac client; both are entries in `scripts/desktop-kernel/rename-rules.cjs`).
  On each risky step the client prints one stdout line `SM-CONFIRM {"confirm_id","summary","countdown_s"}`;
  SM writes one stdin answer line `{"confirm_id":"…","approved":true|false}`. No answer, EOF or a bad
  line is a deny. Who may start drive: renderer IPC / voice (a human pressed or spoke), or the
  `desktop.run_task` op (Epic + human quote) — both set `supervised` after parsing. The HTTP route
  `/admin/desktop/run-task` never does, so it answers `drive-needs-owner`; jobs and Tasks never can.
- **Owner presence** = `powerMonitor.getSystemIdleState(60) === 'active'` (`desktopAdminRoutes.cjs`;
  any error = absent). Drive starts, and each confirm is asked, only while present; otherwise
  `drive-needs-owner` / deny. Caveat (measured 2026-12-19, Pop!_OS COSMIC Wayland, nobody at the
  keyboard): it always reports `'active'`, idle time 0 (no logind/ScreenSaver/Mutter idle source), so
  the check always passes there; supervision rests on a human start (IPC press/voice or a
  human-quoted op) plus an explicit Approve per risky step (silence = deny). A session that reports
  `unknown` or throws counts as absent and drive is refused (`ownerPresentFrom`).
- Drive needs a pinned SM kernel release built with 0008 (0011 on a Mac) **and** `smSupervisedDrive: true` in
  `freefall.lock.json`; an SM pin without the flag answers `kernel-needs-update`.
- **Stopping a supervised Linux run**: the desktop's stop shortcut when the desktop lets the client bind one (Wayland GlobalShortcuts portal; Pop!_OS COSMIC has none), SIGTERM from Session Manager (`desktop_stop`, Stop), and the client's own stop when its stdin closes, which needs a kernel built with `0013-supervised-stop.patch` ([which releases carry it](desktop-control-embedded.md#linux-patches)). The `--desktop-stop` launch flag (`desktopStopCommand.cjs`), beside `--voice-toggle`, is what an OS custom shortcut runs to stop it.
- `start` and `run-task` **never download**: with nothing installed they answer `not-installed`
  until the owner presses Install.
- The same runtime backs renderer IPC (`desktopIpc.cjs`), the admin routes
  (`desktopAdminRoutes.cjs`, `/admin/desktop/*`) the agent ops (`agentOps/ops/desktop.cjs`) and the `desktop_stop` MCP tool.

### macOS

The same embedded kernel runs on Apple Silicon with macOS 14 or later; no Freefall.app is opened.

**Refused Macs.** `macRefusal` (`freefallPin.cjs`) is the one gate; install, start, run-task and status
all answer its reason, checked in this order:

| reason | when |
| --- | --- |
| `mac-intel-unsupported` | arch is not `arm64` |
| `mac-os-too-old` | Darwin kernel major below 23 (macOS 14) |
| `mac-embedded-kernel-pending` | the pin is unreadable, has no `darwin-arm64` asset, or lacks `smSupervisedDrive`; not the case with the shipped pin |

**Client arguments** (`swiftClientArgs`, `freefallRuntime.cjs`):
`sm-desktop-mac connect --brain <url> --mode <mode> --text=<text> --once <seconds> --exit-on-task-end`,
plus `--capture app --target-app=<app>` with an `app`, plus `--supervised --drive-consent` for `drive`.
Caller text is passed as `--key=value`, because the Swift parser reads a separate value that starts with
`--` as an option. There is no `--yes`; the hosted-provider check below still runs first.

**Permission check** (`macPermissions.cjs`). The installed client is asked, because the grant is not this
process's own state: `sm-desktop-mac doctor --json` prints one JSON line and prompts for nothing (5 s limit,
cached 5 s). `problemsFor` turns it into codes, in the order to fix them:

| code | client fields | needed by |
| --- | --- | --- |
| `screen-recording-off` | `screen_recording` | every mode |
| `accessibility-off` | `accessibility` and `post_events` | background, drive |
| `input-monitoring-off` | `listen_input` | drive |
| `mac-permissions-unreadable` | no valid answer | every mode |

A run with a problem is refused with the first code. It also starts `sm-desktop-mac permissions --request`
without waiting, so macOS shows its prompts (at most once per 60 s for the same missing set). The entry in
the Privacy lists may be Session Manager, Electron or the terminal app.

**Status.** An installed Mac also reports `ready` and `readiness.problems` (codes for `drive`). The read is
capped at 1 s; a late read answers `ready: false` with no `readiness`. How Ambient uses it:
[ambient-agent.md § Mac driver status](ambient-agent.md#mac-driver-status).

**What is tested.** CI builds the client on a Mac runner, runs the Swift tests of patches 0011 and 0012, and
smoke-tests the packed archive: the permission report, the refusal of unsupervised drive, and a client-to-brain
connection. The runner holds no permissions, so no real click has been tested on a Mac.

**Signing.** The build has no Apple Developer ID, so macOS may ask for the permissions again after an
update. Facts and labels: [desktop-control-macos.md](desktop-control-macos.md).

## Agent ops, the stop tool, and refusals

| surface | does |
| --- | --- |
| `desktop.status` op (`sm_get`) | enabled flag, install and process state; never downloads |
| `desktop.run_task` op (`sm_set`) | one task: `text`, `mode` (`dry-run`/`guide`/`background`/`drive`), optional `app`, `seconds` 5-300 (5-900 for `drive`) |
| `desktop_stop` MCP tool | stops the running task |

**Where they run:** `desktop.run_task` is a set op with `humanQuote` on: it needs the caller's
Epic and a quote the human typed in it, so a scheduled job or Task cannot run one — a background
job must never move the owner's mouse. Both ops call the same functions as `/admin/desktop/*`
(`desktopAdminRoutes.cjs` `desktopStatus`, `runDesktopTask`); each run is audited with origin
`op:<claudeSessionId>`. `desktop_stop` stays an MCP tool, allowed everywhere, so any session can
stop a task at once.

Refusals come back as `{ok:false, reason}`, never a throw: `desktop-control-off`, `invalid-input`
(and `invalid-text`/`invalid-mode`/`invalid-app`/`invalid-seconds`/`app-required` — `background`
needs an `app`), `busy`, `drive-unsupported-headless`, `drive-needs-owner`, `kernel-needs-update`, `hosted-provider-needs-consent`,
`not-installed`, `checksum-mismatch`, `port-in-use`, `spawn-failed`, `brain-not-ready`,
the [macOS](#macos) refusals and permission codes, `unsupported-windows-arm`, `unsupported-linux-arm`,
`capture-backend-missing` (the kernel build cannot capture a Wayland screen; it needs the PipeWire-enabled kernel) and
`kernel-failed` (the kernel stopped with an error; check the log line or reinstall it).

## Voice

`matchDesktopCommand` (`src/renderer/lib/voiceCommands.ts`) routes a final transcript that starts
with the wake word `computer` to desktop control; `state/voice.ts` also routes any final from an
unfocused-global-press (global hotkey pressed while the window lacked focus). When off, the text
falls back to the terminal. `globalShortcutPlan` (`lib/process/ozonePlatform.cjs`) decides whether
the global hotkey can register (XWayland cannot see Wayland keys; `SM_OZONE_PLATFORM=wayland` uses
the portal), and `toggleFromCommand` (`voiceHotkey.cjs`) serves the `--voice-toggle` second launch
an OS custom shortcut runs.

## Off switch

Settings live in `~/.claude/session-manager/desktop.json` (`desktopSettings.cjs`). `enabled` defaults
to **false**. While off, every run is refused with `desktop-control-off`. Install is still allowed
while off, so a user can download before turning it on.

The default `provider` is `ollama:qwen3-vl:4b-instruct` (FreeFall's own `LOCAL_DEFAULT`; its
`model_space` maps qwen3-vl to the norm1000 grid). Pull it first with
`ollama pull qwen3-vl:4b-instruct`; it needs a recent Ollama (0.18 answers the pull with 412).
On a real screenshot (2026-12-17, CPU-only, 14 cores, Ollama 0.40.23) it took 5.5 s and landed
within about 5 px, where qwen2.5vl:7b took 8.0 s and missed by about 137 px. For higher accuracy
use `qwen3-vl:8b-instruct`. Avoid the thinking variant (plain `qwen3-vl`): it is far slower
without a GPU. Existing `desktop.json` files keep whatever provider they already name.

## hostedConsent

The client is passed `--yes` only when the provider is local (`ollama:`, `lmstudio:`, `vllm:`) or
`hostedConsent` is `true`. Otherwise the run is refused with `hosted-provider-needs-consent`. Why:
`--yes` skips FreeFall's own prompt, and a hosted model receives screenshots of this screen. That
must be an explicit choice, never a default.

## Audit file

Every run, done or refused, appends one JSON line through `appendDesktopAudit` to
`~/.claude/session-manager/desktop-audit.jsonl`. At 1 MB it rolls to `desktop-audit.1.jsonl`. It
never throws.

## Remove

`desktop.remove` (set op), `desktop:remove` (IPC) and the **Remove desktop control** button in
Settings all call `removeDesktopControl` (`desktopCleanup.cjs`); allowed while off, never throws,
returns `{ ok, removed, failed }`. It stops every kernel process, then deletes (`targetsFor`):

| OS | paths |
| --- | --- |
| all | `~/.claude/session-manager/freefall`, `~/.claude/session-manager/desktop`, `~/.freefall`, `~/.config/freefall` |
| darwin (Remove leftovers of the old Freefall.app) | also quits Freefall.app, deletes `~/Library/Application Support/Freefall`, `~/Library/Logs/Freefall`, `~/Library/Caches/ai.freefall.app`, and runs `defaults delete`, `tccutil reset All`, `security delete-generic-password -s` for `ai.freefall.app` |

`desktop.json` is kept with the owner's settings and `enabled:false` (and no `macPrefsWrittenAt`).

## Quit cleanup

On app quit, `stopDesktopOnQuit` calls `stopAllSync`, which kills every FreeFall process tree
synchronously. Quit always proceeds, even if that fails.

## Support

| OS / arch | modes | notes / refusal |
| --- | --- | --- |
| linux-x64 | dry-run, guide, background, drive | `drive` supervised only, on the SM kernel (`kernelSource: sm`) with pin flag `smSupervisedDrive`; else `drive-unsupported-headless` / `kernel-needs-update` |
| win32-x64 | dry-run, guide, background | `drive` refused (`drive-unsupported-headless`) |
| linux-arm64 | unsupported | `unsupported-linux-arm`: "Desktop control is not available on Linux ARM yet." |
| win32-arm64 | unsupported | `unsupported-windows-arm`: "Desktop control is not available on Windows on ARM." |
| darwin-arm64, macOS 14+ | dry-run, guide, background, drive | needs macOS permissions; `drive` supervised only ([macOS](#macos)) |
| other darwin | unsupported | `mac-intel-unsupported` / `mac-os-too-old` |
| anything else | unsupported | `unsupported-platform`: "This computer's system is not supported by desktop control." |

- In-task risk confirmations: in supervised drive the owner gets an approve/deny dialog (countdown clamped 1-120 s, 60 by default; no answer = deny). Every other mode still **denies** them (no one to ask).
- Linux needs the PipeWire library for screen capture.
- On Wayland, the desktop shows a screen-share prompt for every task.
- Voice: `computer, ...` finals (and unfocused-global-press finals) route to desktop control — see [Voice](#voice); the STT engine is in [code-map.md](code-map.md).

## UI ideas taken from FreeFall for Chat

- A **status label pill** (idle / thinking / acting / waiting).
- A **step list** of what the agent did, one line per step.
- A **confirmation countdown** before a risky action proceeds or is denied.
- A **"what streams to whom" line**: which model sees the screen, local or hosted.
