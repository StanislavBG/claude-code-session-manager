# design-mocks/

Design-source artifacts authored by design/dev skills during interactive sessions —
not app-owned state. **Not an OWNERS namespace**: no code path writes here, no
`assertOpsWrite` guard applies, plain file writes are fine.

**Retention: keep.** Nothing here is deleted on a schedule; each subfolder below is
either a closed historical record or a still-relevant template.

## Subfolders

| Folder | Status |
| --- | --- |
| `epics/` | **CLOSED 2026-07.** Design spec for the Epics surface. Referenced only by archived PRDs — no live code, doc, or skill points at it. Kept as history, not as an active spec. |
| `home/` | **CLOSED 2026-08.** Design spec for the Home/Project-Home surface. Same status as `epics/`: archived-PRD references only. |
| `project-pages-component-library/` | **Frozen port record**, superseded by `web/project-pages/` (a build output, not tracked in git — referenced by path, not linked, so it never resolves in a fresh worktree). Its own README's "Not the shipped architecture" and "needs a superset synthesis step" sections describe a gap that has since been closed by that port — read them as history of the design phase, not as an open TODO. |
| `dom-specs/` | The DOM-spec authoring template (`TEMPLATE.html`). One spec has ever been produced from it (`scheduler-tab.html`, 2026-08-02). Keep — it's a live template for future tab specs, not dead weight, even though only one tab has used it so far. |
| `landing-v2/` | **ACTIVE 2026-09.** Spec and final copy (`copy.json`) for the bilko.run Session Manager landing page (`/products/session-manager`, implemented in the Bilko repo), plus the saved Claude Design sources (`landing-v1.dc.html`, `landing-v2.dc.html`) and a render. `DESIGN_SPEC.md` maps the mock onto Bilko code and records every copy change with evidence. |
| `memory-tab/` | **ACTIVE 2026-10.** `DESIGN_BRIEF.md` — feature inventory, states, data API and constraints for redesigning the Memory tab on Claude Code's native memory. |
| `memory-explorer/` | **ACTIVE 2026-10.** Claude Design prototype (`memory-explorer-prototype.dc.html` + `support.js`), reference `renders/`, and `DESIGN_SPEC.md` mapping it onto the Memory tab code. |
| `ambient-agent/` | **ACTIVE 2026-12.** `DESIGN_BRIEF.md` — flows, states, copy, constraints and data API for designing the Ambient Agent voice widget; companion to [`architecture/ambient-agent.md`](../architecture/ambient-agent.md). Designer export unpacked: `DESIGN_SPEC.md`, `boards/`, `renders/`, `fonts/` (Inter, JetBrains Mono, OFL). |
| `project-home-v2/` | **SHIPPED 2026-11.** Kept as the design record: later changes (the MD network's Graph and List views, no curation tray) are not written back, so the code wins where they differ. Claude Design prototype of Project Home as Pages / Videos / Tools (`project-home-prototype.dc.html` + `support.js`), reference `renders/`, and `DESIGN_SPEC.md` mapping it onto the Project Home code. |
| `extensions-3a/` | **ACTIVE 2026-11.** Claude Design 3a of Home ▸ Extensions (folder tabs, Skills / MCP Servers / Plugins main areas): `extensions-3a-prototype.dc.html` + `support.js`, reference `renders/`, and `DESIGN_SPEC.md` mapping it onto the Extensions code. |
| `claude-config/` | **ACTIVE 2026-11.** Claude Design Final of the merged Claude config page (Home + Project): `.dc.html` sources + `support.js`, `config-data.js`, 18 reference `renders/`, and `DESIGN_SPEC.md` mapping it onto the code. |
| `agent-character-sheet/` | **SHIPPED 2026-11: frames 1a, 1b (with 1c's rail) and 1e-1h are built; 1c and 1d were not built.** Claude Design first pass of the Agents tab as D&D character sheets (roster, sheet workbench 1b, armory drag, MCP powers, first-run, project override): `.dc.html` sources + `support.js`, fonts, 8 reference `renders/`, and `DESIGN_SPEC.md` mapping it onto the Agents tab code. |
| `agents-missions-tools/` | **ACTIVE 2026-12.** Agents page as three views (Agents with a `claude` card, Missions, Tools): `mock.html`, `renders/`, and `DESIGN_SPEC.md`. |
| `video-studio/` | **ACTIVE 2026-12.** `DESIGN_BRIEF.md` — capability map of the Generate video composer and the stage-by-stage flows (Brief, Script, Look, Voice, Build) for a full-page Video Studio, plus the Pages counterpart. |
| `chat-redesign/` | **ACTIVE 2026-12.** Claude Design "Calm by default" chat redesign (11 boards): board `source/` markup incl. the interactive prototype logic, reference `renders/`, sample `assets/`, and `DESIGN_SPEC.md` (14-part kit + mapping onto the Epic Discussion code). |

## Who writes here

Design/dev skills and humans working an Epic, on an ad hoc basis — there is no
recurring producer and no automated regeneration.
