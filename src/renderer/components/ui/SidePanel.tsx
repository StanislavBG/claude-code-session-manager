/**
 * Generic right-hand side panel: tab strip + close button + one scrolling body.
 * Controlled and content-agnostic. Inline column (no portal, no backdrop), so it
 * never takes a z-ladder rung. Below 1100px viewport it fills its container.
 */
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'

export interface SidePanelTab {
  id: string
  label: string
}

interface Props {
  tabs: SidePanelTab[]
  activeId: string
  onSelect: (id: string) => void
  onClose: () => void
  children?: ReactNode
  width?: number
}

const NARROW_QUERY = '(max-width: 1099px)'

function useNarrow(): boolean {
  const mql = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(NARROW_QUERY)
    : null
  const [narrow, setNarrow] = useState(() => mql?.matches ?? false)
  useEffect(() => {
    if (!mql) return
    const onChange = () => setNarrow(mql.matches)
    onChange()
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return narrow
}

export function SidePanel({ tabs, activeId, onSelect, onClose, children, width = 560 }: Props) {
  const narrow = useNarrow()
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }
  return (
    <aside
      data-testid="side-panel"
      onKeyDown={onKeyDown}
      style={{ width: narrow ? '100%' : `${width}px` }}
      className="flex flex-col h-full min-h-0 shrink-0 border-l border-line bg-hi"
    >
      <div className="flex items-center gap-1 px-3 py-2.5 border-b border-line">
        <div role="tablist" className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto">
          {tabs.map((t) => {
            const on = t.id === activeId
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={on}
                data-testid={`side-panel-tab-${t.id}`}
                onClick={() => onSelect(t.id)}
                className={`px-3 py-1 rounded-lg text-[13px] font-medium whitespace-nowrap ${
                  on ? 'bg-fg text-bg' : 'text-fg-dim hover:text-fg'
                }`}
              >
                {t.label}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          aria-label="Close panel"
          data-testid="side-panel-close"
          onClick={onClose}
          className="px-2 py-1 rounded-lg text-fg-dim hover:text-fg"
        >
          ×
        </button>
      </div>
      <div data-testid="side-panel-body" className="flex-1 min-h-0 overflow-y-auto p-5">
        {children}
      </div>
    </aside>
  )
}
