import { useRef } from 'react'
import { useSidewaysLine } from '../../lib/useSidewaysLine'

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

export function FilterPills<T extends string>({ options, value, onChange, pillPadding = 'px-3 py-1.5', singleLine = false }: FilterPillsProps<T>) {
  const lineRef = useRef<HTMLDivElement>(null)

  // Any change of pick, labels or counts can move the picked pill.
  const layout = singleLine ? JSON.stringify([value, options.map((o) => [o.label, o.count])]) : ''
  useSidewaysLine(lineRef, '[aria-pressed="true"]', layout, singleLine)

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
