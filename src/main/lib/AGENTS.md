# src/main/lib/ — scoped context

Main-process helpers (`.cjs`). `scripts/lib-layout.json` maps top-level lib modules only; a module in an existing subfolder needs no entry (listing a file in a PRD makes it wait on every PRD listing it).

## What's here

- `agentOps/` — op registry behind `sm_get`/`sm_set`.
- `ambient/` — Ambient Agent: turn parser and ledger, driver registry and built-in drivers, intent judge, service, IPC.
- `agent-cli/` — other agent CLIs: registry, adapters, session store, turn planner, IPC.
- `app-preview/` — Epic dev-server preview processes (spawn, URL detect, stop, orphan sweep).
- `claude/` — claude CLI binary, caps, model/effort resolution.
- `demo-video-kit/` — demo-video build tools (capture, sound, frames, checks).
- `desktop/` — FreeFall: pin, runtime, installer, control socket, admin routes, IPC, settings.
- `voice/` — Parakeet model/runtime fetch, STT engine, engine IPC.
- `epic/` — Epic mint, worktrees, active index, spawn plan/cwd, transcripts.
- `feedback-remote/` — cross-project and customer feedback conduits.
- `git/` — git exec, worktrees, branch sweeps, job worktrees.
- `persona-macro/` — agent persona schema/resolve, macro library, builtin macros.
- `prd/` — PRD parsing helpers, admin routes, dep-slug resolution, plan validation.
- `process/` — child processes, kill tree, env cleaning, pid liveness, instance lock.
- `project-pages/` — Project Home pages library, competitor matrix store/HTML, player bridge.
- `scheduler/` — dispatch loop, session slots, gates, supervisors, queue helpers.
- `tasks/` — Task ledger, switch, runner, admin routes and IPC; store: [`tasks/README.md`](../../../session-manager-operations/tasks/README.md).
- `telemetry/` — audit/ops error logs, crash and OTLP telemetry.
- `util/` — generic pure helpers (atomic fs, kebab, home/cwd encoding, JSON extract, tail).
- top-level files — cross-cutting modules that fit no domain (`opsOwnership`, `activeSessions`, `projectRootResolve`, `cwdClassify`).
- `__tests__/` — tests for top-level modules; subfolders carry their own.

## Where a new module goes

Put it in the subfolder whose domain it serves; pure and domain-free goes in `util/`.
A new top-level `lib/` module needs a stated reason (no domain fits) in its header comment,
and a `scripts/lib-layout.json` entry. Never add a subfolder for one file.

## Reuse before writing

Each of these was found duplicated once. Grep first; extend the canonical one.

| Need | Canonical | Function |
| --- | --- | --- |
| Expose a feature to agents | `agentOps/ops/*.cjs` | `defineOp` |
| Atomic write (tmp+rename) | `util/atomicFs.cjs` | `writeTextAtomic[Sync]`, `writeJsonAtomic[Sync]` |
| JSON read with fallback | `util/atomicFs.cjs` | `readJsonOr`, `readJsonOrSync` |
| PID liveness | `process/pidAlive.cjs` | `pidAlive` |
| Kebab / slug | `util/kebabCase.cjs` | `kebabCase` |
| Project root, read-only/total (never throws) | `activeSessions.cjs` | `projectRootOf` |
| Project root, validated; `opsInternal:'refuse'` for writers | `opsOwnership.cjs` | `resolveProjectRoot` |
| Project root + Epic from session/epic hints | `projectRootResolve.cjs` | `resolveProjectContext` |
| Ops-root path (single-writer law) | `opsOwnership.cjs` | `opsPath` |
| Run git | `git/gitExec.cjs` | `execGit` |
| Spawn `claude -p` (only machine-wide cap) | `scheduler/sessionSlots.cjs` | `acquire`, `release` |

Pin `--model` on every `claude -p` spawn.

## What must NOT be assumed

- No private process caps, no hand-rolled tmp+rename, no new `JSON.parse(readFileSync)` fallbacks.
- Never call `activeSessions.cjs` `allProjectCwds`/`activeProjectCwds` on an IPC, boot or timer hot path: they scan `~/.claude/projects` synchronously (0.3-4 s; 2026-10-25 OOM).
- `ipcSchemas.cjs` `validated()` passes the zod-parsed payload, which strips unknown keys: an IPC key rename the schema misses silently drops the key. Rename keys and schema in one PRD; prefer `.strict()`.
