import { useEffect, useLayoutEffect, useRef } from 'react'

interface FilterPillOption<T extends string> {
  value: T
  label: string
  /** Optional live count appended after the label, e.g. "Open 12". */
  count?: number
}

interface FilterPillsProps<T extends string> {
  options: readonly FilterPillOption<T>[]
  value: T
  onChange: (v: T) => void
  /** Override the padding/sizing classes on each pill. Defaults to `px-3 py-1.5`. */
  pillPadding?: string
  /** One line that scrolls sideways (drag, wheel, keyboard) instead of wrapping; the picked pill stays in view. */
  singleLine?: boolean
}

/** Scrolls only `line`, sideways, by the least that shows the picked pill whole. */
function revealPicked(line: HTMLElement): void {
  const pill = line.querySelector<HTMLElement>('[aria-pressed="true"]')
  if (!pill) return
  const box = line.getBoundingClientRect()
  const r = pill.getBoundingClientRect()
  if (r.left < box.left) line.scrollLeft += Math.floor(r.left - box.left)
  else if (r.right > box.right) line.scrollLeft += Math.ceil(Math.min(r.right - box.right, r.left - box.left))
}

export function FilterPills<T extends string>({ options, value, onChange, pillPadding = 'px-3 py-1.5', singleLine = false }: FilterPillsProps<T>) {
  const lineRef = useRef<HTMLDivElement>(null)

  // Any change of pick, labels or counts can move the picked pill.
  const layout = singleLine ? JSON.stringify([value, options.map((o) => [o.label, o.count])]) : ''
  useLayoutEffect(() => {
    if (singleLine && lineRef.current) revealPicked(lineRef.current)
  }, [singleLine, layout])

  useEffect(() => {
    const line = lineRef.current
    if (!singleLine || !line) return
    // Not React's onWheel: that listener is passive, so it cannot preventDefault.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
      const before = line.scrollLeft
      line.scrollLeft += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY
      if (line.scrollLeft !== before) e.preventDefault()
    }
    line.addEventListener('wheel', onWheel, { passive: false })
    // A hidden line loses its offset and a narrower one can cut the picked pill off.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => revealPicked(line))
    ro?.observe(line)
    return () => { line.removeEventListener('wheel', onWheel); ro?.disconnect() }
  }, [singleLine])

  return (
    <div ref={lineRef} className={singleLine ? 'flex gap-1.5 p-0.5 overflow-x-auto no-scrollbar' : 'flex gap-1.5 flex-wrap'}>
      {options.map((opt) => {
        const on = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={singleLine ? on : undefined}
            onClick={() => onChange(opt.value)}
            className={`${singleLine ? 'shrink-0 whitespace-nowrap ' : ''}rounded-full ${pillPadding} text-[12.5px] border transition-colors ${
              on
                ? 'bg-accent text-white border-accent font-semibold'
                : 'bg-bg-hi text-fg-dim border-line hover:border-fg-faint font-medium'
            }`}
          >
            {opt.label}
            {opt.count !== undefined && <span> {opt.count}</span>}
          </button>
        )
      })}
    </div>
  )
}
