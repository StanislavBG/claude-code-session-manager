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

## Process model

`freefallRuntime.cjs` is the single owner of FreeFall processes in the main process.

- Linux and Windows: it starts the FreeFall **brain** on loopback (`ws://127.0.0.1:8765/v1/session`)
  with a fresh owner token, then runs **one headless task** through the per-OS client
  (`client --brain … --mode … --text … --seconds … --yes`). One task at a time (`busy` otherwise).
  No spawn uses `shell: true`.
- macOS: no spawn. It talks to the running Freefall.app over its control socket
  (`~/.freefall/control-8765.sock`, `freefallControlSocket.cjs`, one newline-JSON request per
  call). The darwin bridge reuses an app that is already running, opens Freefall.app at most once
  per run if the socket is absent, and sends only `text` and `mode` — the app owns everything else.

### Mac differences

- A task is **started, not awaited**: `desktop_run_task` returns once the app accepts it; read
  completion from `desktop_status`.
- In-task risk confirmations are answered **in the app by the owner**, not denied.
- SM's provider and `hostedConsent` settings do not apply — the app owns provider and consent.
- With the app closed, or no app session, run-task answers `macos-use-freefall-app`.
- The same runtime backs renderer IPC (`desktopIpc.cjs`), the admin routes
  (`desktopAdminRoutes.cjs`, `/admin/desktop/*`) and the MCP tools.

## MCP tools and refusals

| tool | does |
| --- | --- |
| `desktop_status` | enabled flag, install and process state; never downloads |
| `desktop_run_task` | one task: `text`, `mode` (`dry-run`/`guide`/`background`/`drive`), optional `app`, `seconds` 5-300 |
| `desktop_stop` | stops the running task |

Refusals come back as `{ok:false, reason}`, never a throw: `desktop-control-off`, `invalid-input`
(and `invalid-text`/`invalid-mode`/`invalid-app`/`invalid-seconds`/`app-required` — `background`
needs an `app`), `busy`, `drive-unsupported-headless`, `hosted-provider-needs-consent`,
`not-installed`, `checksum-mismatch`, `port-in-use`, `spawn-failed`, `brain-not-ready`,
`macos-use-freefall-app`, `freefall-refused`.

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

## hostedConsent

The client is passed `--yes` only when the provider is local (`ollama:`, `lmstudio:`, `vllm:`) or
`hostedConsent` is `true`. Otherwise the run is refused with `hosted-provider-needs-consent`. Why:
`--yes` skips FreeFall's own prompt, and a hosted model receives screenshots of this screen. That
must be an explicit choice, never a default.

## Audit file

Every run, done or refused, appends one JSON line through `appendDesktopAudit` to
`~/.claude/session-manager/desktop-audit.jsonl`. At 1 MB it rolls to `desktop-audit.1.jsonl`. It
never throws.

## Quit cleanup

On app quit, `stopDesktopOnQuit` calls `stopAllSync`, which kills every FreeFall process tree
synchronously. Quit always proceeds, even if that fails.

## macOS trust

The macOS app is verified by **SHA-256 against the pin**, not by Apple notarization. The hash proves
the file is the one we pinned; it says nothing Apple has checked.

## Support

| OS / arch | modes | notes |
| --- | --- | --- |
| linux-x64 | dry-run, guide, background | headless client; `drive` refused |
| win32-x64 | dry-run, guide, background | same as Linux |
| darwin-arm64 | all four (dry-run, guide, background, drive) | through Freefall.app, which must be running and granted Screen Recording, Accessibility and Microphone, with drive consent given in the app. With the app closed, run-task answers `macos-use-freefall-app` |
| anything else | unsupported | |

- In-task risk confirmations are **denied** by the headless Linux/Windows client (no one to ask).
- Linux needs the PipeWire library for screen capture.
- On Wayland, the desktop shows a screen-share prompt for every task.
- Voice: see the voice docs in [code-map.md](code-map.md); desktop control adds no voice path of its own.

## UI ideas taken from FreeFall for Chat

- A **status label pill** (idle / thinking / acting / waiting).
- A **step list** of what the agent did, one line per step.
- A **confirmation countdown** before a risky action proceeds or is denied.
- A **"what streams to whom" line**: which model sees the screen, local or hosted.
