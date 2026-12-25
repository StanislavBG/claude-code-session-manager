# src/ — scoped context

Part of the **DESKTOP HARNESS** partition, except `main/projectPages.cjs`
(**WEB PRESENCE**) — see
[`project-partition.md`](../session-manager-operations/architecture/project-partition.md).

## What's here

- `main/` — Electron main process. Entry modules (`index.cjs`, `scheduler.cjs`, …), `lib/`
  (shared helpers, schemas, guard shims — scoped [`main/lib/AGENTS.md`](main/lib/AGENTS.md): subfolders + reuse table), `scheduler/` (extracted pure scheduler modules — scoped [`main/scheduler/AGENTS.md`](main/scheduler/AGENTS.md): "changing X → edit Y" map), `templates/`, `__tests__/`.
- `preload/` — `api.d.ts` is the hand-maintained IPC contract. `main/lib/persona-macro/agentPersonaSchema.cjs`,
  `main/lib/scheduler/scheduleJobSchema.cjs` and `main/ipcSchemas.cjs` (zod) mirror it by interface
  NAME (`ScheduleJob`, `AgentPersonaSaveInput`, …) — cite names, never line numbers.
- `renderer/` — React app; has its own [`AGENTS.md`](renderer/AGENTS.md).
- `seed/agents/` — only `sm`, which `main/seedAgentPersonas.cjs` copies to `~/.claude/agents`.
- `seed/missions/` — the shipped missions (instructions, tools, servers; no model or effort), loaded by `missionLibrary.cjs`; see [Personas](../session-manager-operations/architecture/managed-agents-alignment.md#personas).
- `seed/craft/` — the shipped craft notes (know-how for one kind of work), loaded by `missionCraft.cjs` for a mission loop brief or a mission's `craft:` line.
- `../bin/cli.cjs` — the npx launcher.

Per-file rationale:
[`code-map.md`](../session-manager-operations/architecture/code-map.md).

## Who consumes this

The Electron app (main + preload + renderer) and the npm tarball. `seed/agents` reaches user
machines on first boot; `templates/PRD_AUTHORING.md` is seeded into consuming projects.

## What must NOT be assumed

- **`main/templates/` provenance.** `PRD_AUTHORING.md` is hand-edited and version-seeded by its
  line-1 stamp (`<!-- PRD_AUTHORING.md vN -->`) — bump it when content changes, or seeded copies
  never refresh.
- **CommonJS only** in `main/` and `preload/` (`.cjs`); no ES modules there.
- **`src/main` never requires from `scripts/`** — tooling depends on the app, not the reverse.
- **Tests in `main/**/__tests__/*.test.cjs` are picked up by glob** in `vitest.config.ts`
  — keep new tests under an `__tests__/` dir or they never run. See [`tests/README.md`](../tests/README.md).
- Changing `api.d.ts` means updating the mirroring zod schema by hand; nothing generates it.
- **Main typecheck ratchet**: `tsconfig.main.json` type-checks only its explicit `include` allowlist (files also start with `// @ts-check`, enforced by npm run lint:main-ts-check; `checkJs` is off so transitive requires are not dragged in) — to add a file, list it in `include`, add `// @ts-check`, get `npm run typecheck` green with JSDoc types (no `any`/`@ts-ignore`).
