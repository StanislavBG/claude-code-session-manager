import { useEffect, useRef, useState } from 'react'
import { Z } from '../../lib/zLayers'

/**
 * MessageMenu — the ⋯ button beside a reply's tools line, holding Copy and
 * Show raw. Presentational: callers wire onCopy to lib/clipboard's copyText.
 */
export function MessageMenu({ onCopy, onShowRaw }: { onCopy: () => void; onShowRaw?: () => void }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open])

  const pick = (fn: () => void) => () => {
    fn()
    setOpen(false)
  }
  const itemCls = 'flex w-full items-center rounded-lg px-3 py-2 text-left text-sm text-fg hover:bg-bg-elev'

  return (
    <div ref={rootRef} className="relative inline-block">
      <button
        type="button"
        data-testid="chat-message-menu"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center rounded-md px-1.5 py-0.5 text-xs text-fg-dim hover:bg-bg-elev"
      >
        ⋯
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Message actions"
          className={`absolute right-0 top-full ${Z.dialog} mt-1 w-[240px] rounded-xl border border-line bg-bg p-1.5 shadow-lg`}
        >
          <button type="button" role="menuitem" data-testid="chat-message-menu-copy" onClick={pick(onCopy)} className={itemCls}>
            Copy
          </button>
          {onShowRaw && (
            <button type="button" role="menuitem" data-testid="chat-message-menu-raw" onClick={pick(onShowRaw)} className={itemCls}>
              Show raw
            </button>
          )}
        </div>
      )}
    </div>
  )
}
