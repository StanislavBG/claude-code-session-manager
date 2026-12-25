import { useEffect, useLayoutEffect, type RefObject } from 'react'

/** Scrolls only `line`, sideways, by the least that shows the picked item whole. */
function revealPicked(line: HTMLElement, picked: string): void {
  const item = line.querySelector<HTMLElement>(picked)
  if (!item) return
  const box = line.getBoundingClientRect()
  const r = item.getBoundingClientRect()
  if (r.left < box.left) line.scrollLeft += Math.floor(r.left - box.left)
  else if (r.right > box.right) line.scrollLeft += Math.ceil(Math.min(r.right - box.right, r.left - box.left))
}

/**
 * For a one-line strip that scrolls sideways with its scrollbar hidden
 * (`overflow-x-auto no-scrollbar`): a vertical wheel moves it, and the item
 * matching the `picked` selector stays in view. `layout` is a string that
 * changes whenever the pick or an item's width may have; `on` turns it all off.
 */
export function useSidewaysLine(ref: RefObject<HTMLElement | null>, picked: string, layout: string, on = true): void {
  useLayoutEffect(() => {
    if (on && ref.current) revealPicked(ref.current, picked)
  }, [ref, picked, layout, on])

  useEffect(() => {
    const line = ref.current
    if (!on || !line) return
    // Not React's onWheel: that listener is passive, so it cannot preventDefault.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
      const before = line.scrollLeft
      line.scrollLeft += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY
      if (line.scrollLeft !== before) e.preventDefault()
    }
    line.addEventListener('wheel', onWheel, { passive: false })
    // A hidden line loses its offset and a narrower one can cut the picked item off.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => revealPicked(line, picked))
    ro?.observe(line)
    return () => { line.removeEventListener('wheel', onWheel); ro?.disconnect() }
  }, [ref, picked, on])
}
