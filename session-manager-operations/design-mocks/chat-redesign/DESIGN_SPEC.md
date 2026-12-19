# Chat redesign — "Calm by default. Detail when you ask."

Source: `~/Downloads/Session Manager · Chat redesign.html` (Claude Design export, 11 boards, 2026-12-18),
unpacked into this folder. Epic `new-chat-panels-inspect-in-great-depth-each-enha-ca3f381b`.

- `renders/NN-*.png` — the reference render of each board (real Chromium, board size). Validators compare
  screenshots against these.
- `source/NN.template.html` — each board's markup (fonts stripped). `source/01-interactive.template.html`
  holds the interactive prototype **and its logic class** (the `renderVals()` block at the bottom) — the
  authoritative behaviour spec for levels, folds, menus, approvals and the side panel.
- `assets/` — the sample proof video, its poster and the user screenshot used by the boards.

| Board | Render | What it specifies |
| --- | --- | --- |
| Overview · calm by default | `00-overview.png` | the three visibility tiers, the shared parts, the Detail menu |
| Interactive chat | `01-interactive.png` | full behaviour: levels, folds, ⋯ menu, approval card, side panel |
| Scenario 1 · Working turn | `02-working-turn.png` | Waiting session, update strips around a turn, tools line |
| Scenario 2 · Needs you | `03-needs-you.png` | the decision card (primary / Retry / More / Details) |
| Scenario 3 · Plan digest | `04-plan-digest.png` | outcome list rows inside a reply (item · state · PRD) |
| Scenario 4 · Run in progress | `05-run-in-progress.png` | live step row with timer + Stop, queued message, Queue composer |
| Scenario 5 · Done and shipped | `06-done-shipped.png` | result card, proof video card, folded follow-ups, Mark completed |
| Summary / Brief / Detail / Raw | `07`–`10` | the same session at each level |

## The rule of the design

A new user sees **Claude's words, anything that needs them, and what came out of the work**. Everything
else folds into one quiet line that opens on click. **The detail level only decides which folds start
open** — it never removes information, and **Raw is everything Claude produced, unedited**; every quieter
level is a summary or a fold of that same record.

| Tier | Contents | Shown at |
| --- | --- | --- |
| 1 Always shown | Claude's words · the Needs-you card · pictures/recordings/documents Claude made · status in one word | every level (Summary condenses words into one card) |
| 2 One click away | which tools ran and each call · scheduler/validator updates · the exact call behind an approval · Copy / Show raw / Restore under ⋯ | folded at Summary/Brief/Standard, open at Detail |
| 3 Starts open at Detail and Raw | tool output · Claude's thinking · prompts the scheduler sent Claude · Raw: every line | Detail (thinking, tool table) and Raw (outputs, full log) |

One loud thing per screen: the Needs-you card. Colour means something — clay = you, green = done — and is
never decoration.

## Common components (the whole kit — 14 parts, nothing else)

Every board is built from these. A part used once in the mock is folded into a sibling as a variant, not
given its own component.

| # | Part | Variants / states | Seen on |
| --- | --- | --- | --- |
| C1 | **StatusPill** | needs (clay fill) · working (sand) · waiting (outline) · done (green tint) · problem (clay tint) | header of every board, 00 legend |
| C2 | **SessionHeader** | pill + meta line (`Kind · state · N turns`) · serif title · right slot (Activity, one primary action e.g. *Mark completed*, DetailMenu) · text tabs Discussion / PRDs / Runs / Changes | all |
| C3 | **DetailMenu** | 5 radio items with one-line hints, `✓` on current, footer "Remembered per project · keys 1–5" | 00, 01 |
| C4 | **FoldLine** — the one quiet line | `updates` variant: dot + **N updates** + latest summary + chevron, opens to a timeline (time · dot · text) · `tools` variant: ▸ **Used N tools** · names, opens to ToolTable · `followups` variant: ▸ N follow-ups closed | 02–06, 08, 09 |
| C5 | **ToolTable** | rows name · mono arg · result; output sub-row at Raw (and per-row open) | 09, 01 |
| C6 | **UserBubble** | sender label (You / other project name e.g. *Self*) · optional attachment thumbnail above · Brief truncates to one line | 01–05, 08, 09 |
| C7 | **ClaudeTurn** | avatar + name + time (or `● working · 3m`) · body slot (markdown) · trailing FoldLine(tools) + ⋯ MessageMenu; thinking quote at Detail; Brief = one-sentence summary | all |
| C8 | **MessageMenu (⋯)** | Copy · Show raw (jumps the dial to Raw) · Restore files to before this reply → inline notice with Undo | 01 |
| C9 | **NeedsYouCard** | the one loud card: clay border, `● Needs you · <kind>` · serif headline · plain sentence · actions row (primary · secondary · More ▾ · ▸ Details / ▸ Show exact call) · optional "Always allow in this project" · after a choice collapses to a **Notice** row with Undo | 01, 03 |
| C10 | **LiveStep** | dot + label + mono command + elapsed timer + Stop | 05 |
| C11 | **Composer** | input + attach (+) + Send; while working becomes **Queue** with hint line "Queued messages are read when this step ends · Send now instead"; queued message shows as a dashed card (Send now · Edit) above it | all, 05 |
| C12 | **ArtifactCard** | `result` (icon tile, title, sub, Open — CI run) · `media` (video/image with caption + Open in panel) · `doc` (doc glyph, title, "Document · N lines", Open) · `outcomes` list (row text · state · PRD) | 01, 04, 06 |
| C13 | **SessionSummaryCard** | Summary level only: meta (`Session summary · N turns · 35m`) · serif headline · paragraph · artifact chips · footer: "Nothing needs you right now." + *Read the conversation*, or "One approval is waiting" + jump | 07, 01 |
| C14 | **SidePanel** | 560 px right panel, tab strip of open items (Recording · Screenshot · PRD nnnn · Activity) + close; bodies: video with chapter jumps · image Fit/Actual size · document · Activity (every step of the turn, pick one to see its output) | 01 |

Raw level (`10-level-raw.png`) is not a new part: it is one **RawLog** rendering mode of the feed —
time column (hh:mm:ss) · glyph column (`!` problem, `›` human, `∴` thinking, `●` tool, `•` Claude text,
`✓` check passed, `◦` scheduler event) · text · output block. Everything from the transcript, nothing elided.

## Level semantics (from the prototype logic)

| Level | key | Feed |
| --- | --- | --- |
| Summary | 1 | C13 only + `Used N tools · across N turns` |
| Brief | 2 | update FoldLines closed · user bubbles one line · each Claude reply as its one-to-two-sentence summary · tools FoldLine closed |
| Standard (default) | 3 | Claude's words in full · every fold closed |
| Detail | 4 | thinking shown · update + tools folds start open (ToolTable without outputs) |
| Raw | 5 | RawLog: every transcript line incl. tool outputs, thinking, scheduler prompts, in order |

Needs-you cards, questions and errors stay visible at every level (the existing
`ALWAYS_VISIBLE_ROLES` invariant).

## Mapping onto the code (2026-12-18)

Kit folder: **`src/renderer/components/chat/`** (new) holds C1, C3–C13 + RawLog; **`components/ui/SidePanel.tsx`**
(new, generic) is C14's frame. The Epic Discussion (`components/epics/EpicDetail.tsx` +
`components/ChatTranscriptTurn.tsx`) is the first consumer; any later chat surface composes the same kit.

| Part | Reworks (no parallel copy survives) |
| --- | --- |
| C1 StatusPill | `EpicStatusChip` tones in the header + `ChatStatusPill` above the composer (removed; status lives in the header) |
| C2 SessionHeader | EpicDetail header: agent/runtime, branch, context tokens, worktree chips move into the Activity panel's "About this session" block |
| C3 DetailMenu | `VerbosityDial` segmented control; keys 1–5 = Summary…Raw (was loudest-first); remembered per project |
| C4/C5 FoldLine + ToolTable | `CollapsibleToolStrip`/`ToolUseTraceStrip` (tools) and loose `ResponseEvent` cards (updates) |
| C6/C7 bubbles | `Turn` user/assistant branches restyled; Brief text = the reply's existing Haiku exchange summary (`window.api.exchanges.list` → `summary`), lead sentence fallback |
| C8 MessageMenu | `TurnRawFooter` (Copy / Show raw) |
| C9 NeedsYouCard | `QuestionCard` shell + MCP consent notices (the PTY consent terminal sits behind "Details") |
| C10 LiveStep | `turn-working-row` in the live turn |
| C11 Composer | `EpicComposer` (Queue label + hint while working) + `EpicQueuePanel` items as dashed queued cards |
| C12 ArtifactCard | `FileCallout` for image / video / markdown files; media load via `smfileUrl()` (`state/editor.ts`) |
| C13 SessionSummaryCard | the Summary level (was clamping only) — built from existing exchange summaries, no new model call |
| C14 SidePanel | new; tabs = opened media/doc items + Activity |
| RawLog | the Raw level: every `chat.turns` entry in order, nothing filtered, full line via `transcripts.readRef` |

## Deliberate deviations

- Colours/fonts use the app's Almanac tokens (`accent` clay, `sage` green, `bg`/`elev`/`line`, Newsreader serif,
  Geist sans, IBM Plex Mono), not the mock's literal hexes / Inter / Source Serif. Dark mode follows the tokens.
- No "Restore files to before this reply" (needs a new git-rewind capability; this Epic is UI only).
- No Allow/Deny/"Always allow" buttons for tool approvals: Claude Code's consent runs in its own terminal, shown
  inside the NeedsYouCard's Details fold. No "Send now"/"Edit" on queued messages (no such runner capability).
- `proposed` Epics keep `EpicApprovalBar`; "Needs you" stays reserved for an open question (AGENTS.md law).
- The phone PWA (`web/remote-app`) keeps its own compact chat; the browser build of the renderer
  (`src/renderer/web`) inherits this kit automatically.
- The header keeps the Chat/Terminal toggle and App preview in its right slot (law: Chat and Terminal are two
  views of one Epic session). Added after validation round 1, 2026-12-18.
- The header right slot also keeps `Activity` (opens the side panel's Activity tab) and `Mark completed` (the
  Epic lifecycle action); neither has another home. Added after validation round 4, 2026-12-18.
- Raw shows assistant text verbatim, markdown marks included (Raw = everything from Claude, unedited); render 10's
  plain sentences are the mock's simplification.
- At wide windows the feed keeps a centred ~760px reading column while the header spans the pane; long lines
  hurt reading more than the misalignment costs.
- A summary headline longer than two lines is clamped, full text in its tooltip; the reply itself is one click away.
- The composer's Send/Queue button stays pale while the box is empty (disabled), dark once there is something to
  send; the mock shows it always dark. A pale disabled button tells the user nothing will be sent.
- The composer keeps its mic (voice input, Moonshine) and paperclip (attach) buttons instead of the mock's single
  `+`; both are existing features with no other entry point in the chat.
