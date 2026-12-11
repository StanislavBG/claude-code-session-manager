# Video Studio — design brief

Requirements for Claude Design: turn Project Home ▸ Videos' one-modal **Generate video** composer into a
full-page, stage-by-stage studio. This brief names the flows, inputs, states and contracts; layout,
visual language and interaction detail are the Designer's call.

## Scope (decided 2026-12-10)

- **What it is:** a studio for *this project's* videos, shipped with Session Manager as part of the
  Project Home suite. It helps make project-specific videos precise; it is **not** a general video editor.
- **No video without a script.** Every video runs in two passes: draft script → human approves → build.
- **The human may edit the script directly**; the approved text is exactly what gets built.
- **Saved styles, minimal:** "save this video's look as a style" adds a pickable style next to the 5 built-ins.
- **Project Video tools stay outside the studio** (their own buttons on the Videos tab).
- **Video only for now** (one tool at a time). The Pages composer shares the component today; its likely
  future shape is in [Pages](#pages-later-not-in-this-design) as context only — do not design it yet.

## Today: what each control really does

The composer only writes prompt lines for the `demo-video-builder` agent
(`composerTemplates.ts` `videoPromptLines`; mirrored for scripted presses by `videoPressLines.cjs`).

| Control | Sent as | Effect on the builder | Issue |
| --- | --- | --- | --- |
| Start from (8 templates) | nothing; pre-fills the rest | — | 6 = the 6 Kinds; *Whiteboard explainer* = demo + whiteboard style; *Custom* = the defaults |
| Kind | `Video kind:` | picks the playbook (`kind-tiktok/marketing/real-content.md` override style, character, length, aspect) | duplicates Start from |
| Target | `Video target:` | scopes the script (post, feature, URL, series brief) | meaning differs per kind |
| Scenes chips | **nothing** | builder uses its own order: title → problem → reveal → 2-3 moments → payoff → close | display-only fiction |
| Style (5) | `Video style:` | one of 4 visual languages; Auto = builder picks by audience | Real content: captions only; Fun overlaps Character; swatches aren't real output |
| Voice | `Voice: <id>` or none | Default = persona voice, else kit default | lives on a separate Voices tab |
| Length | `Video length:` | word budget (~2.5 words/s), max keystones = floor(D/5) | allowed values vary by kind |
| Character | `Character: on/off` | persona hosts; its personality shapes the script; its sounds/beds are used | Real content forces off but keeps the voice |
| Review first | `reviewStage` (no line) | builder writes script + storyboard + contact sheet, stops | already the script stage, hidden as a toggle; approve or note only |
| Focus + chips | free text | extra direction | chips are canned Focus text |

## The builder's real pipeline (the studio's stages follow it)

1. Bounded read of the project → claims list (each claim has a source).
2. **Script** (word count from length; hook 0-4 s; close per call-to-action; every line traces to a claim).
3. **Storyboard** (keystones ≥ 5 s each, timings sum to D; style + character applied).
4. **Voice timing** (synthesize each line, size scenes to speech; ≤ 1.2× speed-up).
5. **Build** (one HTML document; TikTok/Marketing also MP4 + poster), kit self-checks, save.

Today's review stage stops after step 3 and saves `review/material.json` (text + ≤ 6 images).

## Stages (screens)

### 1. Brief
- **User:** picks a Kind as large cards (one control — replaces Start from + Kind tabs), fills the
  kind's target (URL / feature / post / series brief; required or optional per kind, validation as
  today), Length (kind-limited), Focus. Character on/off. Starting from an existing video
  (Regenerate) pre-fills everything.
- **Agent needs:** `Video kind`, `Video target`, `Video length`, `Character`, Focus.
- **Primary action:** "Draft script" → queues the **script pass**.

### 2. Script (new centre of the studio)
- **Agent writes (pass 1):** the claims list with sources, the narration as ordered lines, each line's
  scene/keystone and estimated seconds, total word count vs the length budget, for TikTok the post caption.
  Needs a structured shape (not one text blob) so the human can edit per line.
- **User:** reads and edits lines directly (add, delete, reorder, rewrite); sees per line the claim it
  traces to and a live words-vs-budget meter (over budget = warning, not a block); can hear a line in
  the chosen voice; can ask the agent for a redraft with a note (today's "Ask for changes").
- **States:** drafting (job running) · ready to edit · edited (unsaved / saved) · redraft requested ·
  approved · stale (brief changed after the draft).
- **Primary action:** "Approve script" → locks it; the build pass builds exactly this text.
- **Rule to surface:** an edited line with no claim behind it is allowed but flagged (the builder's
  claims rule otherwise drops it).

### 3. Look
- **User:** picks a style from a gallery of **real thumbnails** — this project's past videos grouped by
  their recorded `meta.style`, plus kit samples for styles never used — not colour chips. Saved
  styles appear in the same gallery. Character look (persona drawing + palette) shown read-only here;
  per kind, show what the playbook overrides (e.g. Real content: style affects captions only).
- **Save as style (minimal):** from any finished video: name it; it records base style + palette +
  the reference video. The builder receives the base style plus the saved style's notes/palette.
- **Agent needs:** `Video style:` (+ saved style reference when one is picked).

### 4. Voice & sound
- **User:** picks a voice (the voice library moves in from the Voices tab: preview, approved badge);
  plays any approved script line in that voice; sees the persona's sound beds/effects.
- **Agent needs:** `Voice:` (Default = persona voice, then kit default — show which one Default resolves to).

### 5. Storyboard → Build
- **Agent writes:** storyboard keystones with timings + contact sheet (from the approved script);
  then the build.
- **User:** watches progress (queued / building / checks / saved / failed with reason); open the session.
- Storyboard is shown, not a separate approval gate (one human gate = the script).

### 6. Library
- Today's list + player + sources + quality report; Regenerate opens the studio at Brief, pre-filled;
  "Edit script & rebuild" opens at Script with the video's last approved script.

## Navigation and state rules for the Designer
- Stages are a stepper you can move back through; changing Brief after a draft marks the script stale
  (redraft or keep).
- Look and Voice can be set before or after the script; both are build-pass inputs only.
- One video in progress per studio view; the library shows other videos' building/waiting badges.
- Waiting-for-your-OK scripts are the studio's "needs you" state (today's VideoReviewPanel cards).

## Scripted / automated presses
`POST /admin/project-home/videos/run` (gated by "Scripts may run Demo Video") must keep working with
no human. Decided 2026-12-10: a scripted press runs both passes and records the script as auto-approved by
the script, visible in the Script stage afterwards. The Scripts switch stays a collapsed disclosure.

## New capabilities (beyond today's code)
| Need | Today | New |
| --- | --- | --- |
| Script always first | optional `reviewStage` | default two-pass for every Demo Video press |
| Structured script | `material.json` text blob | per-line script (line, claim, keystone, seconds) |
| Human script edit | approve / note only | human-written script record that the build uses verbatim |
| Line preview in voice | whole-voice preview | preview arbitrary script line |
| Style gallery | 5 colour swatches | thumbnails from library entries by `meta.style` |
| Saved style | — | style record (name, base, palette, reference video) + builder input |

Laws that constrain the build (not the design): a press is one session mint; review records have one
writer (`videoReview.cjs`, owner `project-home`); `decision.json` is written only by the human IPC.

## Pages: later, not in this design
The Pages composer has the same duplication (Start from ≈ Page kind). Its agent pipeline is
read → outline → write, so its stages are: **Brief** (page kind as cards, topic, audience, length,
read-from sources) → **Outline** (agent drafts headings + what each covers + sources; user edits,
approves) → **Write** (build) → **Library**. Keep the studio shell reusable so Pages can adopt it later,
with Outline as Pages' counterpart of Script. Not designed or built in this round.
