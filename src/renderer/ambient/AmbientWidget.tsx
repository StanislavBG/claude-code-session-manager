import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AmbientEntry, AmbientResult, AmbientStatus, AmbientWidgetMode } from '../../preload/api'
import { stopSpeaking } from '../lib/speechSynthesis'
import { AmbientCapsule } from './AmbientCapsule'
import { AmbientPanel, type AmbientPanelEntry } from './AmbientPanel'
import { derivePhase, ERROR_SHOW_MS, type PhaseEntry } from './phase'
import { useAmbientVoice } from './useAmbientVoice'

const MAX_ENTRIES = 30
/** Local entry: `at` is the local receipt time so the error window runs on this clock. */
type WEntry = AmbientEntry

const swallow = () => {}

function toEntry(raw: AmbientStatus['entry'], at: number): WEntry | null {
  if (!raw || typeof raw.text !== 'string') return null
  const who = raw.who === 'you' || raw.who === 'agent' ? raw.who : 'agent'
  const kind = raw.kind === 'you' || raw.kind === 'agent' || raw.kind === 'system' || raw.kind === 'error' ? raw.kind : who
  return { ...raw, who, kind, at }
}

/** Transparent gutter around the boards so their drop shadows (panel: 0 14px 40px) aren't clipped by the window. */
export const SHADOW_PAD = { top: 28, right: 40, bottom: 56, left: 40 } as const
const PAD_W = SHADOW_PAD.left + SHADOW_PAD.right
const PAD_H = SHADOW_PAD.top + SHADOW_PAD.bottom

/** status.lastTurns → transcript entries, oldest first. A turn with a spoken reply yields both lines. */
export function seedEntries(turns: AmbientStatus['lastTurns'] | undefined): WEntry[] {
  const out: WEntry[] = []
  for (const t of Array.isArray(turns) ? turns : []) {
    if (!t) continue
    const at = Number(t.at) || 0
    const text = typeof t.text === 'string' ? t.text : ''
    const say = typeof t.say === 'string' ? t.say : ''
    if (t.source === 'agent') {
      const line = say || text
      if (line) out.push({ at, who: 'agent', kind: 'agent', text: line })
      continue
    }
    if (text) out.push({ at, who: 'you', kind: 'you', text, ...(t.source === 'voice' || t.source === 'typed' ? { source: t.source } : {}) })
    if (say) out.push({ at, who: 'agent', kind: 'agent', text: say })
  }
  return out.slice(-MAX_ENTRIES)
}

export function AmbientWidget() {
  const [status, setStatus] = useState<AmbientStatus | null>(null)
  const [entries, setEntries] = useState<WEntry[]>([])
  const [mode, setModeState] = useState<AmbientWidgetMode>('mini')
  const [deadline, setDeadline] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const pendingIdRef = useRef<string | null>(null)
  const enabled = !!status?.enabled && status.state !== 'off'
  const voice = useAmbientVoice(enabled)
  // Board 23: while the mic is broken the local mode is ours (auto-open, user collapse); pushes only update the saved mode.
  const voiceErrRef = useRef<string | null>(null)
  voiceErrRef.current = voice.error
  const savedModeRef = useRef<AmbientWidgetMode>('mini')

  const addError = useCallback((text: string, code = 'request-failed') => {
    const at = Date.now()
    setNow(at)
    setEntries((prev) => [...prev, { at, who: 'agent' as const, kind: 'error' as const, code, text }].slice(-MAX_ENTRIES))
  }, [])

  const apply = useCallback((s: AmbientStatus) => {
    const t = Date.now()
    setStatus(s)
    if (s.widget && (s.widget.mode === 'mini' || s.widget.mode === 'panel')) {
      savedModeRef.current = s.widget.mode
      if (!voiceErrRef.current) setModeState(s.widget.mode)
    }
    const e = toEntry(s.entry, t)
    if (e) { setNow(t); setEntries((prev) => [...prev, e].slice(-MAX_ENTRIES)) }
    if (s.pending) {
      if (pendingIdRef.current !== s.pending.confirmId) {
        pendingIdRef.current = s.pending.confirmId
        setDeadline(t + Math.max(0, Number(s.pending.countdownS) || 0) * 1000)
        setNow(t)
      }
    } else pendingIdRef.current = null
  }, [])

  const report = useCallback((r: AmbientResult | undefined) => {
    if (r && r.ok === false) addError(r.reason || 'Ambient Agent request failed')
  }, [addError])
  const reportErr = useCallback((err: unknown) => addError(err instanceof Error ? err.message : String(err)), [addError])

  useEffect(() => {
    const api = window.api.ambient
    let alive = true
    api.status().then((r) => {
      if (!alive) return
      if (!r || r.ok === false) { addError((r && r.reason) || 'Ambient Agent unavailable'); return }
      const seed = seedEntries(r.status?.lastTurns)
      if (seed.length) setEntries((prev) => [...seed, ...prev].slice(-MAX_ENTRIES))
      apply(r.status)
    }, (err) => { if (alive) reportErr(err) })
    const off = api.onState((s) => { if (alive) apply(s) })
    return () => { alive = false; off() }
  }, [apply, addError, reportErr])

  // Voice failure → Error phase, code mic-error.
  useEffect(() => { if (voice.error) addError(voice.error, 'mic-error') }, [voice.error, addError])
  // No Web Speech voice → one tts-unavailable entry per occurrence; never removed when voices appear.
  useEffect(() => { if (voice.ttsError) addError(voice.ttsError, 'tts-unavailable') }, [voice.ttsError, addError])
  // Mic error null → string auto-opens the panel without saving; clearing it restores the saved mode.
  const micBroken = !!voice.error
  const prevBroken = useRef(false)
  useEffect(() => {
    if (micBroken && !prevBroken.current) setModeState('panel')
    else if (!micBroken && prevBroken.current) setModeState(savedModeRef.current)
    prevBroken.current = micBroken
  }, [micBroken])

  // Countdown ticks locally each second.
  const pending = status?.pending ?? null
  useEffect(() => {
    if (!pending) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [pending])

  // Error shrinks back by itself after ERROR_SHOW_MS.
  const last = entries[entries.length - 1]
  const lastErrAt = last && last.kind === 'error' ? last.at : null
  useEffect(() => {
    if (lastErrAt == null) return
    const id = setTimeout(() => setNow(Date.now()), Math.max(0, lastErrAt + ERROR_SHOW_MS - Date.now()))
    return () => clearTimeout(id)
  }, [lastErrAt])

  // Content-sized window.
  const rootRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const lastFit = useRef<{ width: number; height: number } | null>(null)
  useLayoutEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((items) => {
      const r = items[0]?.contentRect ?? el.getBoundingClientRect()
      const width = Math.round(r.width) + PAD_W, height = Math.round(r.height) + PAD_H
      const p = lastFit.current
      if (p && p.width === width && p.height === height) return
      lastFit.current = { width, height }
      try { Promise.resolve(window.api.ambient.fit({ width, height })).catch(swallow) } catch { /* never into render */ }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const needsList = status?.needs ?? []
  const phaseStatus = status ? { enabled: status.enabled, state: status.state, pending: status.pending, needs: needsList.length > 0 } : null
  const derived = derivePhase(phaseStatus, entries as unknown as PhaseEntry[], now)
  // Board 23 'In mini': a broken mic holds the error phase past ERROR_SHOW_MS; busier phases keep precedence.
  const phase = voice.error && (derived === 'listening' || derived === 'error') ? 'error' : derived
  const secondsLeft = pending ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0
  const expired = pending !== null && secondsLeft <= 0

  const setMode = (m: AmbientWidgetMode) => {
    setModeState(m)
    savedModeRef.current = m
    try { Promise.resolve(window.api.ambient.setMode({ mode: m })).catch(swallow) } catch { /* ignore */ }
  }
  const answer = (approved: boolean) => {
    if (!pending || expired) return
    window.api.ambient.answer({ confirmId: pending.confirmId, approved }).then(report, reportErr)
  }
  const send = (t: string) => { window.api.ambient.turn({ source: 'typed', text: t }).then(report, reportErr) }
  const stop = () => { stopSpeaking(); window.api.ambient.stop().then(report, reportErr) }

  const padStyle = { padding: `${SHADOW_PAD.top}px ${SHADOW_PAD.right}px ${SHADOW_PAD.bottom}px ${SHADOW_PAD.left}px` }
  // Same root > content structure in every branch so the observed node survives phase/mode changes.
  if (phase === 'off') {
    return (
      <div ref={rootRef} data-testid="ambient-widget-root" data-mode="off" data-phase={phase} className="inline-block w-fit" style={padStyle}>
        <div ref={contentRef} data-testid="ambient-widget-content" className="w-fit" />
      </div>
    )
  }

  const a = status?.activity
  const need = needsList[0]
  const shownMode = mode
  return (
    <div ref={rootRef} data-testid="ambient-widget-root" data-mode={shownMode} data-phase={phase} className="inline-block w-fit" style={padStyle}>
      <div ref={contentRef} data-testid="ambient-widget-content" className="w-fit">
      {shownMode === 'panel' ? (
          <AmbientPanel
            status={phaseStatus}
            entries={entries as AmbientPanelEntry[]}
            now={now}
            activity={a?.summary}
            driver={a?.driver}
            stepNum={typeof a?.step === 'number' ? a.step : undefined}
            steps={typeof a?.steps === 'number' ? a.steps : undefined}
            heard={voice.heard}
            micBlocked={!!voice.error}
            pending={pending ? { summary: pending.summary, secondsLeft } : null}
            needs={need ? { epicId: need.epicId, title: need.title, question: need.question } : null}
            onError={(msg) => addError(msg, 'open-failed')}
            onSend={send}
            onStop={stop}
            onConfirm={() => answer(true)}
            onDeny={() => answer(false)}
            onCollapse={() => setMode('mini')}
          />
      ) : (
        <AmbientCapsule
          status={status}
          entries={entries}
          phase={phase}
          heard={voice.heard}
          level={voice.level}
          micBlocked={!!voice.error}
          secondsLeft={secondsLeft}
          onStop={stop}
          onExpand={() => setMode('panel')}
          onConfirm={() => answer(true)}
          onDeny={() => answer(false)}
        />
      )}
      </div>
    </div>
  )
}
