/**
 * Generic right-hand side panel: tab strip + close button + one scrolling body.
 * Controlled and content-agnostic. Inline column (no portal, no backdrop), so it
 * never takes a z-ladder rung. Below 1100px viewport it fills its container.
 * Wider than that, its left edge drags to resize (width saved in uiChromePrefs)
 * and a caller may let it expand. It styles only itself: hiding the sibling
 * while expanded is the caller's job, and the caller must place it as a direct
 * flex child of the full-width row, because the width cap reads the parent.
 */
import {
  useEffect, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject,
} from 'react'
import {
  RIGHT_PANEL_WIDTH_DEFAULT, RIGHT_PANEL_WIDTH_MAX, RIGHT_PANEL_WIDTH_MIN,
  clampRightPanelWidth, useUiChromePrefs,
} from '../../state/uiChromePrefs'
import { useNarrowViewport } from '../../lib/useNarrowViewport'
import { useSidewaysLine } from '../../lib/useSidewaysLine'

export interface SidePanelTab {
  id: string
  label: string
  /** Shows a close button on the tab; needs `onCloseTab`. */
  closable?: boolean
}

interface Props {
  tabs: SidePanelTab[]
  activeId: string
  onSelect: (id: string) => void
  onClose: () => void
  onCloseTab?: (id: string) => void
  children?: ReactNode
  /** Width used until the saved width is loaded. */
  width?: number
  /** Controlled; never persisted. */
  expanded?: boolean
  /** The Expand/Restore button renders only when this is given. */
  onExpandedChange?: (expanded: boolean) => void
  /** Drop the body's padding and scrolling, for content that owns both. */
  flushBody?: boolean
}

/** Room always left for the panel's sibling. */
const SIBLING_MIN = 360
const KEY_STEP = 16

/** Live clientWidth of the element's parent; 0 while unknown. */
function useParentWidth(ref: RefObject<HTMLElement | null>): number {
  const [parentWidth, setParentWidth] = useState(0)
  useLayoutEffect(() => {
    const parent = ref.current?.parentElement
    if (!parent) return
    const measure = () => setParentWidth(parent.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(parent)
    return () => ro.disconnect()
  }, [ref])
  return parentWidth
}

export function SidePanel({
  tabs, activeId, onSelect, onClose, onCloseTab, children,
  width = RIGHT_PANEL_WIDTH_DEFAULT, expanded = false, onExpandedChange, flushBody = false,
}: Props) {
  const narrow = useNarrowViewport()
  const asideRef = useRef<HTMLElement>(null)
  const parentWidth = useParentWidth(asideRef)
  const tabLineRef = useRef<HTMLDivElement>(null)
  useSidewaysLine(tabLineRef, '[data-active-tab]', JSON.stringify([activeId, tabs.map((t) => t.label)]))
  const hydrated = useUiChromePrefs((s) => s.hydrated)
  const savedWidth = useUiChromePrefs((s) => s.rightPanelWidth)
  const setSavedWidth = useUiChromePrefs((s) => s.setRightPanelWidth)
  useEffect(() => { void useUiChromePrefs.getState().hydrate() }, [])

  // In-progress drag width lives here; only the final value reaches the store.
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const dragRef = useRef<{ startX: number; startW: number; lastW: number } | null>(null)

  const fit = (v: number) => {
    const w = clampRightPanelWidth(v)
    return parentWidth > 0 ? Math.max(RIGHT_PANEL_WIDTH_MIN, Math.min(w, parentWidth - SIBLING_MIN)) : w
  }
  // A resize made before hydration already sits in the store, so it beats the prop.
  const baseWidth = hydrated || savedWidth !== RIGHT_PANEL_WIDTH_DEFAULT ? savedWidth : width
  const shownWidth = fit(dragWidth ?? baseWidth)
  const resizable = !narrow && !expanded

  // The handle can unmount mid-drag (viewport narrows); drop the unfinished drag.
  useEffect(() => {
    if (resizable) return
    dragRef.current = null
    setDragWidth(null)
  }, [resizable])

  const onHandleDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    // Capture keeps the moves coming when the pointer crosses an iframe.
    e.currentTarget.setPointerCapture?.(e.pointerId)
    dragRef.current = { startX: e.clientX, startW: shownWidth, lastW: shownWidth }
  }
  const onHandleMove = (e: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag) return
    drag.lastW = fit(drag.startW + (drag.startX - e.clientX))
    setDragWidth(drag.lastW)
  }
  const onHandleEnd = () => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    setDragWidth(null)
    // A plain click must not overwrite a saved width the parent is capping.
    if (drag.lastW !== drag.startW) setSavedWidth(drag.lastW)
  }
  const onHandleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = fit(shownWidth + (e.key === 'ArrowLeft' ? KEY_STEP : -KEY_STEP))
    if (next !== shownWidth) setSavedWidth(next)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }
  return (
    <aside
      ref={asideRef}
      data-testid="side-panel"
      // Focusable by click only: keys pressed after a click on plain content belong to the panel.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      style={narrow ? { width: '100%' } : expanded ? { flex: '1 1 100%', minWidth: 0 } : { width: `${shownWidth}px` }}
      className="relative flex flex-col h-full min-h-0 shrink-0 border-l border-line bg-hi outline-none"
    >
      {resizable && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
          aria-valuenow={shownWidth}
          aria-valuemin={RIGHT_PANEL_WIDTH_MIN}
          aria-valuemax={RIGHT_PANEL_WIDTH_MAX}
          tabIndex={0}
          title="Drag to resize"
          data-testid="side-panel-resize"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleEnd}
          onPointerCancel={onHandleEnd}
          onKeyDown={onHandleKeyDown}
          className="absolute top-0 left-0 h-full w-1.5 z-10 cursor-col-resize select-none touch-none outline-none hover:bg-accent/40 focus-visible:bg-accent/60 active:bg-accent/60 transition-colors"
        />
      )}
      <div className="flex items-center gap-1 px-2 py-1 border-b border-line">
        <div ref={tabLineRef} role="tablist" className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto no-scrollbar">
          {tabs.map((t) => {
            const on = t.id === activeId
            return (
              <div key={t.id} role="presentation" data-active-tab={on || undefined} className="flex shrink-0 items-center">
                <button
                  type="button"
                  role="tab"
                  aria-selected={on}
                  data-testid={`side-panel-tab-${t.id}`}
                  onClick={() => onSelect(t.id)}
                  title={t.label}
                  // Capped so the active tab and its close button fit the narrowest panel.
                  className={`max-w-[160px] truncate px-2.5 py-1 rounded-md text-[12.5px] leading-[18px] font-medium ${
                    on ? 'bg-fg text-bg' : 'text-fg-dim hover:text-fg'
                  }`}
                >
                  {t.label}
                </button>
                {t.closable && onCloseTab && (
                  <button
                    type="button"
                    aria-label={`Close ${t.label}`}
                    data-testid={`side-panel-tab-close-${t.id}`}
                    onClick={() => onCloseTab(t.id)}
                    className="px-1.5 py-1 rounded-md text-[13px] leading-[18px] text-fg-dim hover:text-fg"
                  >
                    ×
                  </button>
                )}
              </div>
            )
          })}
        </div>
        {onExpandedChange && !narrow && (
          <button
            type="button"
            aria-label={expanded ? 'Restore panel' : 'Expand panel'}
            data-testid="side-panel-expand"
            onClick={() => onExpandedChange(!expanded)}
            className="px-2 py-1 rounded-md text-[12.5px] leading-[18px] text-fg-dim hover:text-fg"
          >
            {expanded ? 'Restore' : 'Expand'}
          </button>
        )}
        <button
          type="button"
          aria-label="Close panel"
          data-testid="side-panel-close"
          onClick={onClose}
          className="px-2 py-1 rounded-md text-[14px] leading-[18px] text-fg-dim hover:text-fg"
        >
          ×
        </button>
      </div>
      <div data-testid="side-panel-body" className={`flex-1 min-h-0 ${flushBody ? 'overflow-hidden' : 'overflow-y-auto p-5'}`}>
        {children}
      </div>
    </aside>
  )
}
