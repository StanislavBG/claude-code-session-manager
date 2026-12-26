import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  CHAT_VERBOSITY_DEFAULT,
  CHAT_VERBOSITY_DISPLAY_ORDER,
  CHAT_VERBOSITY_META,
  type ChatVerbosity,
} from '../../lib/chatVerbosity'
import { Z } from '../../lib/zLayers'
import { CHEVRON_OPEN } from './FoldLine'

/** Space kept under the open menu, and the least height it shrinks to; past that it scrolls. */
const MENU_GAP = 8
const MENU_MIN_H = 160

/**
 * DetailMenu — the chat's single detail control: the current level and ⌄ (FoldLine's thin open chevron, text-fg-faint). Replaces the
 * 5-button verbosity strip. Keys 1–5 (useDetailLevelKeys) pick the same levels.
 */
export function DetailMenu({ value, onChange }: { value: ChatVerbosity; onChange: (level: ChatVerbosity) => void }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  // A tall approval bar can leave the session pane shorter than the menu: cap the menu at the pane's
  // bottom edge. Measured, because the header above the menu wraps to a varying height.
  useLayoutEffect(() => {
    if (!open) return
    const fit = () => {
      const menu = menuRef.current
      const pane = menu?.closest('section')
      if (!menu || !pane) return
      const room = pane.getBoundingClientRect().bottom - menu.getBoundingClientRect().top - MENU_GAP
      menu.style.maxHeight = `${Math.max(MENU_MIN_H, room)}px`
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [open])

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

  return (
    <div ref={rootRef} className="relative inline-block">
      <button
        type="button"
        data-testid="chat-detail-menu"
        aria-label={`Detail: ${CHAT_VERBOSITY_META[value].label}`}
        title="Chat detail level"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        // Fixed min width: the level label's width must not reflow the header row.
        className="inline-flex min-w-[88px] items-center justify-start gap-1.5 whitespace-nowrap rounded-full border border-line bg-bg-hi px-2 py-1 text-xs text-fg hover:bg-bg-elev"
      >
        <span className="font-semibold text-fg">{CHAT_VERBOSITY_META[value].label}</span>{' '}<span data-testid="chat-detail-menu-chevron" className="text-fg-faint">{CHEVRON_OPEN}</span>
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Chat detail level"
          className={`absolute right-0 top-full ${Z.dialog} mt-1 w-[min(340px,calc(100cqw-3rem))] overflow-y-auto rounded-xl border border-line bg-bg p-1.5 shadow-lg`}
        >
          {CHAT_VERBOSITY_DISPLAY_ORDER.map((level) => {
            const checked = level === value
            return (
              <button
                key={level}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`chat-detail-${level}`}
                onClick={() => {
                  onChange(level)
                  setOpen(false)
                }}
                className={`flex w-full items-start gap-2 rounded-lg px-3 py-[9px] text-left hover:bg-bg-elev ${checked ? 'bg-bg-elev' : ''}`}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-sm font-semibold text-fg">
                    {CHAT_VERBOSITY_META[level].label}
                    {level === CHAT_VERBOSITY_DEFAULT && (
                      <span className="text-[11px] font-normal text-fg-dim">default</span>
                    )}
                  </span>
                  <span className="block text-[13px] text-fg-dim">{CHAT_VERBOSITY_META[level].hint}</span>
                </span>
                <span aria-hidden="true" className="w-4 text-sm">{checked ? '✓' : ''}</span>
              </button>
            )
          })}
          <div className="mt-1 border-t border-line px-3 pb-1 pt-2 text-xs text-fg-dim">
            Remembered per project · keys 1–5
          </div>
        </div>
      )}
    </div>
  )
}

const KEY_LEVELS: Record<string, ChatVerbosity> = {
  '1': 'summary',
  '2': 'brief',
  '3': 'standard',
  '4': 'detail',
  '5': 'raw',
}

function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable || !!el.closest('[contenteditable="true"]')
}

/** Keys 1–5 pick Summary … Raw; ignored while typing or with a modifier held. */
export function useDetailLevelKeys(onChange: (level: ChatVerbosity) => void): void {
  const ref = useRef(onChange)
  ref.current = onChange
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      const level = KEY_LEVELS[e.key]
      if (!level) return
      if (isTypingTarget(e.target) || isTypingTarget(document.activeElement)) return
      ref.current(level)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
