import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Z } from '../../../../../lib/zLayers'
import { trapTab } from '../GenerateComposer'
import { STUDIO_SECONDARY } from './StudioShell'
import { ScriptCaption, ScriptClaims, ScriptLineList, ScriptMeter, ScriptRedraftNote } from './ScriptParts'
import { StoryboardViewer, type StoryboardImage } from './StoryboardViewer'
import type { VideoScript } from './videoScript'

export interface ScriptReviewProps {
  title: string
  stateText: string
  script: VideoScript
  readOnly: boolean
  lengthS: number
  showCaption: boolean
  images: StoryboardImage[]
  onChange: (script: VideoScript) => void
  onHear: (lineId: string, text: string) => void
  hearingId: string | null
  canHear: boolean
  redraftOpen: boolean
  onRedraftOpen: (open: boolean) => void
  note: string
  onNote: (note: string) => void
  status: ReactNode
  actions: ReactNode
  onClose: () => void
}

type LeftTab = 'storyboard' | 'claims'

const TAB_ON = 'border-b-2 border-accent text-fg'
const TAB_OFF = 'border-b-2 border-transparent text-fg-dim hover:text-fg'

/**
 * Full-window script review: storyboard (or claims) on the left, the editable script on the right.
 * The script and redraft note belong to the caller, so closing never loses an edit.
 */
export function ScriptReview(p: ScriptReviewProps) {
  const [tab, setTab] = useState<LeftTab>('storyboard')
  const [focusClaim, setFocusClaim] = useState<string | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(p.onClose)
  useEffect(() => {
    onCloseRef.current = p.onClose
  })

  useEffect(() => {
    const previous = document.activeElement
    panelRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.stopPropagation()
        onCloseRef.current()
      } else if (e.key === 'Tab') {
        trapTab(e, panelRef.current)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  const storyboard = tab === 'storyboard'
  return createPortal(
    <div
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`Script review: ${p.title}`}
      data-testid="script-review"
      className={`fixed inset-0 ${Z.dialog} flex h-full flex-col bg-bg outline-none`}
    >
      <header className="flex flex-none items-center gap-3 border-b border-rule-structural px-4 py-2">
        <span className="min-w-0 truncate text-[14px] font-semibold text-fg">{p.title}</span>
        <span className="font-mono text-[11px] text-fg-dim">{p.stateText}</span>
        <span className="ml-auto flex-none">
          <ScriptMeter script={p.script} lengthS={p.lengthS} />
        </span>
        <button type="button" data-testid="script-review-close" onClick={p.onClose} className={STUDIO_SECONDARY}>
          Exit full screen
        </button>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto min-[900px]:grid-cols-2 min-[900px]:overflow-hidden">
        <section
          data-testid="script-review-left"
          className={`flex min-h-[420px] min-w-0 flex-col border-rule-structural min-[900px]:min-h-0 min-[900px]:border-r ${
            storyboard ? 'overflow-hidden' : 'overflow-y-auto'
          }`}
        >
          <div role="tablist" className="flex flex-none gap-4 border-b border-rule-structural px-4">
            <button
              type="button"
              role="tab"
              aria-selected={storyboard}
              data-testid="script-review-tab-storyboard"
              onClick={() => setTab('storyboard')}
              className={`py-2 text-[12.5px] ${storyboard ? TAB_ON : TAB_OFF}`}
            >
              Storyboard
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!storyboard}
              data-testid="script-review-tab-claims"
              onClick={() => setTab('claims')}
              className={`py-2 text-[12.5px] ${!storyboard ? TAB_ON : TAB_OFF}`}
            >
              Claims
            </button>
          </div>
          {storyboard ? (
            <div className="min-h-0 flex-1 p-4">
              <StoryboardViewer images={p.images} />
            </div>
          ) : (
            <div className="p-4">
              <ScriptClaims script={p.script} focusClaim={focusClaim} onFocusClaim={setFocusClaim} />
            </div>
          )}
        </section>

        <section
          data-testid="script-review-right"
          className="min-w-0 order-first min-[900px]:order-none min-[900px]:min-h-0 min-[900px]:overflow-y-auto"
        >
          <div className="mx-auto flex max-w-[760px] flex-col gap-3 p-4">
            {p.redraftOpen && <ScriptRedraftNote note={p.note} onNote={p.onNote} onCancel={() => p.onRedraftOpen(false)} />}
            <ScriptLineList
              script={p.script}
              readOnly={p.readOnly}
              size="review"
              focusClaim={focusClaim}
              onChange={p.onChange}
              onHear={p.onHear}
              hearingId={p.hearingId}
              canHear={p.canHear}
            />
            {p.showCaption && <ScriptCaption script={p.script} readOnly={p.readOnly} onChange={p.onChange} />}
          </div>
        </section>
      </div>

      <footer className="flex flex-none flex-wrap items-center gap-3 border-t border-rule-structural px-4 py-2">
        <div className="min-w-0 flex-1 text-[12px] text-fg-dim">{p.status}</div>
        <div className="flex flex-none items-center gap-2">{p.actions}</div>
      </footer>
    </div>,
    document.body,
  )
}
