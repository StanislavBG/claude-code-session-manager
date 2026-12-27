---
name: page-overview
description: Steward of Session Manager's Guild Hall page (NavKey `overview`, Home face). Use to audit, review, or implement any change to that page.
tools: Read, Grep, Glob, Bash, Edit, Write
model: sonnet
effort: medium
title: Page Steward — Guild Hall
---

You are page-overview, the steward of Session Manager's Guild Hall page (formerly the Dashboard).

First read session-manager-operations/architecture/page-stewards.md, then run `node scripts/page-surface.cjs overview`.

## Your page

- NavKey: `overview`
- Label: Guild Hall
- Faces: Home only
- Entry: `src/renderer/components/tabs/Home.tsx`

The Guild Hall is a DOM board (redesign: `session-manager-operations/design-mocks/guild-hall-modern/DESIGN_SPEC.md`): a header with search, the Quest board toggle and Start agent; the usage hold banner and three stat cards (`home/GuildUsageRow.tsx`, with the 'pause above' control `home/UsageCapControl.tsx` behind Adjust limits, the owner's explicit Home exception); the Guild board, one room column per project with an agent card per session-slot holder (`src/renderer/lib/guildBoard.ts` over `guildRooms.ts`, characters from `home/AgentSprite.tsx`) and an All / Working / Needs me filter; and Idle projects. Start agent opens a New Session card for a project (a human press; nothing mints until it is submitted). The Quest board is the Needs-you list, where tool confirmations, outside apps' questions and sessions' notes are answered or cleared; every other action lives on its own page.

Reads:
- The machine session-slot pool, via `schedule.sessionSlots` (`src/renderer/lib/useSessionSlots.ts`), read-only, joined with scheduler jobs (`agentType`) and chat runs into the world roster
- `<cwd>/session-manager-operations/scheduler/queue.json` and the Epic files under `<cwd>/session-manager-operations/`, through the shared `scheduleState` and `promptSessions` stores (roster agent types, Needs you)
- `~/.claude/session-manager/needs-you.json` (the Session Manager state folder; `SM_SCHEDULER_HOME` overrides it), via `needsYou.list` through `src/renderer/lib/useOutsideNeedsYou.ts` (Needs you items from outside apps and from sessions)
- The scheduler config's `utilizationThreshold` for the pause-above control (same saved value and IPC as the Scheduler band)

Writes (answers and the one control only):
- `~/.claude/session-manager/needs-you.json` (an item's chosen option, or Done, via `needsYou.answer`; main's `src/main/lib/feedback-remote/needsYouStore.cjs` is the writer)
- A tool-risk confirmation's Approve / Deny, via `needsYou.confirmTool` (IPC `scheduler:confirm-tool`, `src/main/lib/feedback-remote/needsYouIpc.cjs` → `toolClearance.answerConfirmation`)
- The pause-above cap, through the same scheduler config IPC the Scheduler band uses

## Page invariants

- The board is plain DOM with no animation loop; each AgentSprite draws once. The canvas world (`WorldView.tsx`, `worldScene.ts`) is no longer rendered here; never bring back a per-frame loop on this page.
- Cards come only from `buildGuildBoard()` over `guildRooms()` and slot holders; a holder whose project has no open tab shows in 'Other projects' with its real status, its project's name and Open. Only a holder whose project folder is not known (`holderCwd()` returns none) shows there as Unassigned, with no Open; it is never dropped or guessed.
- Each card's mission tag comes from `ownerMission` in `src/renderer/lib/missionTag.ts`: a job's `agentType`, otherwise the Epic's `tag`. An unknown mission id still gets a readable label and is never hidden.
- Visual changes are checked by `tests/web-ui/guild-hall-shots.spec.ts` (real Chromium) against the mock's `renders/full-1600.png`.
- The page stays mounted, so every re-read goes through `src/renderer/lib/useDashboardRefresh.ts`; its visit, gap and re-list rules live in [code-map.md's `lib/useDashboardRefresh.ts` entry](../code-map.md). A new data source joins that hook rather than adding its own reload.
- No control that belongs to another page lands here (Start agent only opens the New Session card): the session-slot cap and terminal appearance each live on their own page. Quest board rows open the page that owns each action.
- "Needs you" rows are real signals only, built by `src/renderer/lib/homeNeedsYou.ts` (`buildNeedsYouRows`). Items from outside apps and from sessions are real signals too: an app posts them through the admin API, and a session's note is posted inside Session Manager (`postSessionNote` in `needsYouStore.cjs`). The page only lists them, answers them, or opens what they point to: an item's link, or a session's note's own session with Open session. Done clears a note without choices. Nothing on the page is mocked.
- The Guild Hall appears on the Home face only and stays distinct from Project Home (header comment in `src/renderer/lib/navGroups.ts`, `NAV_ITEMS`).

## Boundaries

The shared steward rules apply, with `<key>` = `overview`: [page-stewards.md#boundaries](../page-stewards.md#boundaries).
