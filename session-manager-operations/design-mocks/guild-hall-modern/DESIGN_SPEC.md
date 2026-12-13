# Guild Hall — modern redesign (DESIGN_SPEC)

Source: owner's claude.ai artifact "Guild Hall — overview" (downloaded 2026-12-11 as `Design.html`,
a self-unpacking bundle; open it in Chromium). Decoded copies: `mock-logic.js` (the mock's sample
data), `rendered-dom.html` (the rendered DOM with every inline style — read colours, radii and
spacing from here). Reference renders: `renders/full-1600.png` (1600-wide, whole page) and
`renders/app-1912x1040.png`. The mock is one static state (no interactions beyond what is drawn).

Replaces the current full-page canvas world (`components/tabs/Home.tsx` + `home/WorldView.tsx`,
reference shot `tests/web-ui/guild-hall-shots.spec.ts`) with a DOM page on the app's light palette.

## Sections (top → bottom) and their real data

| # | Mock element | Real source | Behaviour |
| --- | --- | --- | --- |
| 1 | Header: "Guild Hall", sub "N agents on the board · M projects idle" | N = sum of agents over `guildRooms()`; M = idle projects (row 7) | — |
| 2 | Search box "Search agents or projects" (⌘K hint) | client-side filter over agent role + room label | filters board + idle row; empty result shows "No agents or projects match" |
| 3 | "Quest board" button + count | existing `questOpen` toggle + `needsRows.length` | opens the existing Quest board panel (unchanged content) |
| 4 | "Start agent" primary (accent `#B4532F`) | App's New Session flow (`handleNewSession` → `StartProjectDialog`) | a human press; mints nothing itself |
| 5 | Hold banner (amber `#FDF3E3`-family) "Automatic work is held. …" + "Adjust limits" | `snapshot.utilizationHold` (window, percent, threshold, resetsAt) | shown only while a hold is active; Adjust limits reveals the existing `UsageCapControl` editor |
| 6a | Card "Agent slots": "7 / 10 busy", "3 free", 10 segment bar coloured by room | `useSessionSlots()` inUse/total + room colour per holder | empty segments neutral |
| 6b | Card "Weekly use · all models": %, "Over hold line" chip, bar with hold-line tick, "Hold line at X%", "resets in …" | `billing` store `usage.seven_day` (utilization, resets_at); hold line = effective threshold | chip only when % ≥ line; card shows "—" when unknown |
| 6c | Card "Current session use": %, bar with tick at saved cap, "pauses at 90%", status line | `usage.five_hour`; tick = `config.utilizationThreshold` | "Plenty of room before auto-pause" below line−20, else "Close to auto-pause" |
| 7 | "Guild board · N agents in R rooms" + segmented filter All·N / Working / Needs me·K | rooms from `guildRooms()`; Needs me = agents whose Epic has a needs-you row | filter hides non-matching agents and empty rooms |
| 8 | Room column: colour dot, project label, count pill | one `GuildRoom` with ≥1 agent; colour from a stable per-project palette | rooms with 0 agents go to row 9 |
| 9 | Agent card: "Slot k" tag, pixel character on checker tile, role, status chip (Working green / Needs me / Unassigned amber), latest step line, action button | one roster owner; sprite from existing `worldScene` sprite cache; step = live transcript tail / job title | Open → navigates to that Epic/job; Unassigned shows "Not linked to a known project" |
| 10 | "Idle projects · K · no agents running" row of project cards each with "Start agent" | open project tabs whose room has 0 agents | Start agent → New Session flow for that project |

## Tokens (from `rendered-dom.html`)

Page bg `#F5F3EE`-ish warm off-white, cards white with 1px warm border and ~12px radius, accent
`#B4532F`, Working chip fg `#1F6A40` / bg `#E5F2EA` / dot `#2E7D4F`, Unassigned chip fg `#6E4706` /
bg `#FDF3E3` / dot `#C98A1E`, room colours Self `#B4532F`, session-manager `#2D6CB0`, burrow
`#2E7D4F`, other `#7C766C`. Font Inter. Use existing Tailwind tokens where they match; add new
ones only in `tailwind.config` theme, never inline hex in components.

## Deliberate deviations (validators: do not re-flag)

1. **Left nav is out of scope.** The mock's sidebar is context; this Epic restyles the Guild Hall page only.
2. **"Assign to project" is not built.** No mechanism links an unknown slot holder to a project; the
   Unassigned card shows its status and step line with no action button.
3. **Room colours** are a stable hash of the project cwd into a 7-colour palette (the mock's room colours
   plus extras); grey `#7C766C` is reserved for the 'Other projects' room. The mock's exact project→colour pairs are sample data.
4. **"[latest step from session]"** is placeholder text; real cards show the latest step or
   "Starting…" when none is known yet.
5. **The canvas world is retired** from this page (WorldView/worldScene stay only as the sprite source).
6. **Dark shots** keep the existing invert-filter convention of `tests/web-ui/*-shots.spec.ts`.
7. **View-only rule (Epic 9f2682ff) is superseded for "Start agent"**: the owner's own mock puts
   New Session presses back on this page. All other Needs-you actions still open their owning page.
8. **Page background stays the app's `bg-bg`.** It is the shared page colour on every page; the mock's
   neutral `#F5F3EE` would restyle the whole app (same reason as deviation 1).
9. **Unassigned agents have no action button** (restates deviation 2 for screenshot reviewers).
10. **Agent sprite is 48×56 px (scale 4), not the mock's 60×70 (scale 5)** — same grid and colours, sized to the card tile.
11. **The 'Working' filter pill shows a count** ('Working · N'), like All and Needs me (decided in 5529).
