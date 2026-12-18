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

- Linux and Windows: it starts the FreeFall **brain** on loopback (`ws://127.0.0.1:<port>/v1/session`)
  with a fresh owner token. The port is 8765, or the first free one in 18765-18800 when 8765 is taken
  (`port-in-use` if none is free). It then runs **one headless task** through the per-OS client
  (`client --brain … --mode … --text … --seconds … --yes`). One task at a time (`busy` otherwise).
  No spawn uses `shell: true`.
- macOS: it talks to Freefall.app over its control socket (`~/.freefall/control-8765.sock`,
  `freefallControlSocket.cjs`, one newline-JSON request per call). The darwin bridge reuses an app
  that is already running; if the socket is absent it opens Freefall.app at most once per run, waits
  up to 15 s for the socket, and only then answers `macos-use-freefall-app`. It sends only `text` and
  `mode` — the app owns everything else.
- `start` and `run-task` **never download**: with nothing installed they answer `not-installed`
  until the owner presses Install (on macOS too — no app opened).
- The same runtime backs renderer IPC (`desktopIpc.cjs`), the admin routes
  (`desktopAdminRoutes.cjs`, `/admin/desktop/*`) the agent ops (`agentOps/ops/desktop.cjs`) and the `desktop_stop` MCP tool.

### Mac differences

- A task is **started, not awaited**: the `desktop.run_task` op returns once the app accepts it; read
  completion from the `desktop.status` op.
- In-task risk confirmations are answered **in the app by the owner**, not denied.
- **SM writes its model choice into Freefall** (`desktopSettings.cjs`): saving settings on darwin runs
  `defaults write` (execFile argv, no shell) for `provider` and `model`. If the app is running the
  reply carries `restartNeeded` and the UI says `restart-needed` ("Quit and reopen Freefall to
  apply."); a failed write is `prefs-write-failed`.
- **Provider guard**: the app's provider is read back; a hosted one is refused with
  `provider-not-local` unless `hostedConsent` is on — the screen never goes to a hosted provider
  without consent. Also `demo-provider`, `provider-unknown`, `provider-unsupported-on-mac`,
  `mode-unavailable-for-provider` (Demo allows only dry-run and guide).
- With the app closed, SM opens it and waits up to 15 s; only if no app session appears does
  run-task answer `macos-use-freefall-app`. Not installed answers `not-installed`.

### macOS readiness

`freefallMacReadiness.cjs` reads Freefall's `~/Library/Application Support/Freefall/readiness.json`
and reports each problem with its fix (sentences in `desktopRefusals.json`, shared with the renderer):

| problem | fix |
| --- | --- |
| `app-not-running` | open Freefall.app from Applications |
| `onboarding-incomplete` | finish Freefall.app's setup steps |
| `control-socket-closed` | quit and reopen Freefall |
| `accessibility-off` | turn Freefall on in Privacy & Security > Accessibility |
| `screen-recording-off` | turn Freefall on in Privacy & Security > Screen Recording |
| `readiness-stale` | open the Freefall window once so it re-checks permissions |
| `readiness-unreadable` | open Freefall.app so it writes its readiness file |
| `demo-provider` | pick a real provider instead of Demo |

Every refusal code maps to one plain sentence in `desktopRefusals.json`. Plan to drop the separate
Freefall.app: [desktop-control-macos.md](desktop-control-macos.md).

## Agent ops, the stop tool, and refusals

| surface | does |
| --- | --- |
| `desktop.status` op (`sm_get`) | enabled flag, install and process state; never downloads |
| `desktop.run_task` op (`sm_set`) | one task: `text`, `mode` (`dry-run`/`guide`/`background`/`drive`), optional `app`, `seconds` 5-300 |
| `desktop_stop` MCP tool | stops the running task |

**Where they run:** `desktop.run_task` is a set op with `humanQuote` on: it needs the caller's
Epic and a quote the human typed in it, so a scheduled job or Task cannot run one — a background
job must never move the owner's mouse. Both ops call the same functions as `/admin/desktop/*`
(`desktopAdminRoutes.cjs` `desktopStatus`, `runDesktopTask`); each run is audited with origin
`op:<claudeSessionId>`. `desktop_stop` stays an MCP tool, allowed everywhere, so any session can
stop a task at once.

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
| darwin-arm64 | all four (dry-run, guide, background, drive) | through Freefall.app, granted Screen Recording, Accessibility and Microphone, with drive consent given in the app. With the app closed SM opens it and waits up to 15 s, then answers `macos-use-freefall-app`; uninstalled answers `not-installed` |
| anything else | unsupported | |

- In-task risk confirmations are **denied** by the headless Linux/Windows client (no one to ask).
- Linux needs the PipeWire library for screen capture.
- On Wayland, the desktop shows a screen-share prompt for every task.
- Voice: `computer, ...` finals (and unfocused-global-press finals) route to desktop control — see [Voice](#voice); the STT engine is in [code-map.md](code-map.md).

## UI ideas taken from FreeFall for Chat

- A **status label pill** (idle / thinking / acting / waiting).
- A **step list** of what the agent did, one line per step.
- A **confirmation countdown** before a risky action proceeds or is denied.
- A **"what streams to whom" line**: which model sees the screen, local or hosted.
