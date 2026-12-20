# architecture/ — index

Deliberately **NOT-owned** OPERATIONS STATE namespace: no `OWNERS` entry in `src/main/lib/opsOwnership.cjs`;
authored by skills and agents with plain file operations. Root `CLAUDE.md` holds the one-line laws; the
rationale lives here.

Classes: **LAW-RATIONALE** (the why behind a root `CLAUDE.md` law) · **REFERENCE** (subsystem detail) · **RUNBOOK**
(procedure to follow). `runtime-read` = the app reads the file live, so moving or renaming it breaks a feature.

| doc | covers (one phrase) | class |
| --- | --- | --- |
| [domain-model.md](domain-model.md) | TAB / EPIC / PRD laws, single-writer, mint authority | LAW-RATIONALE |
| [code-map.md](code-map.md) | load-bearing main + renderer files, data flow | LAW-RATIONALE |
| [conventions.md](conventions.md) | conventions + the incident behind each Avoid entry | LAW-RATIONALE |
| [bilko-run-marketing.md](bilko-run-marketing.md) | product page, Stripe wiring, npm listing | LAW-RATIONALE |
| [build-target.md](build-target.md) | build/publish target semantics | LAW-RATIONALE |
| [ops-maintenance-protocol.md](ops-maintenance-protocol.md) | ops-folder drift sweeps | LAW-RATIONALE |
| [page-stewards/README.md](page-stewards/README.md) | per-page notes for SM's own pages (retired page-* agents) | REFERENCE |
| [project-partition.md](project-partition.md) | the repo's four partitions, path by path | LAW-RATIONALE |
| [host-boundary.md](host-boundary.md) | host-vs-ours boundary and routing rule | LAW-RATIONALE |
| [scheduler-operations.md](scheduler-operations.md) | dispatch, recovery ladder, diagnosis table | LAW-RATIONALE |
| [telemetry.md](telemetry.md) | anonymous telemetry data model and dedup | LAW-RATIONALE |
| [identity-boundary.md](identity-boundary.md) | public-repo persona rule, identity guard, machine setup | LAW-RATIONALE |
| [page-stewards.md](page-stewards.md) | per-page steward subagents and the six page principles | REFERENCE |
| [customer-feedback.md](customer-feedback.md) | Feedback button customer feedback: three stores, bilko.run wire contract, lifecycle | REFERENCE |
| [site-feedback.md](site-feedback.md) | website feedback widget: identity, Envelope v1, Bilko host contract v1, desktop stores, MCP, threat model | REFERENCE |
| [voice-engines.md](voice-engines.md) | Moonshine vs Parakeet, early transcription, silence gate, noise tags, stop words, FreeFall credit | REFERENCE |
| [desktop-control-macos.md](desktop-control-macos.md) | macOS desktop control: TCC, signing, LSUIElement — facts only; recommendation superseded | REFERENCE |
| [desktop-control-embedded.md](desktop-control-embedded.md) | Freefall kernel embedded under SM's name, every OS: build pipeline, renames, delivery, MIT, bump flow | REFERENCE |
| [tool-risk.md](tool-risk.md) | tool risk marks: files, lookup order, refusal text, `riskTools`, why a hook beats native rules | REFERENCE |
| [managed-agents-alignment.md](managed-agents-alignment.md) | Managed Agents laws (local-only): snapshots, capabilities, environments, credentials, event log, legality, confirm, webhooks, outcomes, memory, mitigations, purge | LAW-RATIONALE |
| [model-mitigations.md](model-mitigations.md) | registry of model-behavior workarounds: behavior, model, date, location + needle (lint:docs-checked) | REFERENCE |
| [llm-call-sites.md](llm-call-sites.md) | every `claude` spawn: RULE-17 standing (model, tools, slot, Tasks ledger) + named exceptions | REFERENCE |
| [tasks.md](tasks.md) | Task admin contract for outside callers: routes, errors, statuses, argv, env, fallback | REFERENCE |
| [external-contract.md](external-contract.md) | what outside apps may rely on: discovery, handoff, Epic reads, events, version rule | REFERENCE |
| [mcp-tools.md](mcp-tools.md) | generated MCP tool table (name, group, required args, summary); `npm run readme:build` writes it | REFERENCE |
| [ambient-agent.md](ambient-agent.md) | Ambient Agent API spec: voice widget, turn pipeline, drivers, human-turn ledger, ops, IPC | REFERENCE |
| [desktop-control.md](desktop-control.md) | FreeFall desktop control: pinned artifacts, processes, MCP tools, consent, audit, support table | REFERENCE |
| [application-menu.md](application-menu.md) | Electron application menu structure | REFERENCE |
| [heap-snapshot-diagnostics.md](heap-snapshot-diagnostics.md) | renderer heap-snapshot procedure | RUNBOOK |
| [build-target.json](build-target.json) | **live runtime config** read by `src/main/lib/buildTarget.cjs`, `.claude/agents/builder.md` and the builder plugin skill — never move it | — |

## Generated copy

`project-pages-pipeline.md` (`runtime-read`, served via `src/main/lib/feedback-remote/projectHomeAdminRoutes.cjs`) is copied
byte-for-byte to `src/main/templates/` by the retired web/project-pages/assets.cjs (removed with the Project Home collapse, 00bbdcc6)
and was drift-gated by the retired web/project-pages/publish-gate.cjs (removed in 536d7ed4). Never hand-edit the copy, never
dedupe the pair. (Not yet present in this folder at the time of writing — add its table row when it lands.)

## Rules

1. Dated findings and surveys go to `../reviews/` with the date in the filename.
2. Cite module paths and identifiers, never `file:line` into `src/`.
3. Links are relative to this folder.
