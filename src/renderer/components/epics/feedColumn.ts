// Layout classes shared by the session page (EpicDetail). Complete literal strings: Tailwind JIT scans .ts,
// so never build one by interpolating a number.

// The one column that Discussion, PRDs and Runs sit in: centred, and sized by the pane rather than per view.
// The percentage resolves against the scroller's content box: the full pane when small, 75rem on medium panes,
// 80% of the pane on very wide ones. Changes (diffs) stays outside it, at full pane width.
// The session header (title, actions, tabs) also keeps the full pane width on purpose: it is the page's toolbar.
export const SESSION_COLUMN_CLASS = 'mx-auto w-full min-w-0 max-w-[max(75rem,80%)]'

// The side gutter shared by the session header and the scroller below it.
export const SESSION_GUTTER_CLASS = 'px-6'

// The Discussion feed's grid inside SESSION_COLUMN_CLASS, which sizes it. `grid-cols-[minmax(0,1fr)]` is
// load-bearing: without it the single implicit track is `auto`, and one long nowrap chip (queue-operation,
// tool label) widens the track — and every sibling — past the pane (feedback fb_mxr85eyp).
export const EPIC_FEED_COLUMN_CLASS = 'grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5'
