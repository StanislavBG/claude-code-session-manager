# Playbook: Real content kind

Read this when the `Video kind:` line is Real content. The video is a recording of the live public
site at the `Video target:` URL, narrated from what is on screen. No drawn screens.

## Persona rules this playbook overrides

- Scene order and the title card: the order follows the recorded pages; no title card.
- The drawn-scene fallback: none. A page that cannot be captured is skipped, never drawn.
- Character and persona look: no character on screen, no persona look. The persona's voice still
  applies.
- dynamic_elements: camera moves and caption motion only.
- Style affects captions only; Animated whiteboard counts as Auto.
- Repository grounding: `meta.sources` spans are visible page text, and each `ref` is the page URL.

checks.cjs still applies: banned words are omitted from narration even when visible on the page,
and speech covers at least 40% of D.

## Recording rules

- Record only public pages: the `Video target:` URL and the pages or flows named in the focus text.
- Use capture.cjs only (`max` up to 24; clips up to 12 s using its `scroll` and its `click`
  selector). Never script your own browser.
- Click only navigation or reveal controls (menus, tabs, accordions, "show more"). Never submit,
  buy, delete or sign out.
- Every item carries `finalUrl` and `passwordField`. A page whose `finalUrl` leaves the target
  origin, or that shows `passwordField: true`, is skipped and listed in the report.

## Page discovery

- With empty focus, or fewer than 3 pages named, pick more public pages from same-origin links on
  the target page until there are at least 3.
- A single-page site: 3 distinct sections of that page are the minimum (use `scroll` or
  `selector`). State this in the report.

## Running capture

- Call capture once per page, each with its own `outDir`.
- At most 6 shots per foreground call and 24 in total.
- A later page that fails to load is skipped and listed in the report.
- A clip in `dropped` falls back to image shots of the same page, with camera moves.
- All embedded media stays under the 2 MB per started 30 s cap.

## Content

- Every scene is a capture. Drawn elements appear only as captions, arrows or highlights over a
  capture.
- Narration uses only text and numbers visible in the captures. Nothing invented, nothing from
  the repository.
- Length follows D (30 s to 5 min). No MP4 export.
- The report lists every recorded page URL and the line `0 drawn scenes, speech present`.

## Save nothing

Save nothing when any of these holds: the target is unreachable; capture returns `{skipped}`; or
fewer than the minimum pages or sections can be captured. Make no save call, end the run reporting
failure with the reason (not PASS), and never record a season-complete outcome.
