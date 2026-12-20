// The Discussion feed column inside EpicDetail's scroller. `grid-cols-[minmax(0,1fr)]` is load-bearing:
// without it the single implicit track is `auto`, and one long nowrap chip (queue-operation, tool label)
// widens the track — and every sibling — past the pane (feedback fb_mxr85eyp). No max-w cap: the
// wrapper in EpicDetail (max-w-[1200px]) sizes the column. Literal string: Tailwind JIT scans .ts.
export const EPIC_FEED_COLUMN_CLASS = 'grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5'
