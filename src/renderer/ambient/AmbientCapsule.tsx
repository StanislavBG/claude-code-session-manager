import type { CSSProperties, ReactNode } from 'react'
import type { AmbientStatus } from '../../preload/api'
import type { AmbientUiPhase } from './phase'

/** One widget transcript line (the widget keeps the last <= 30 pushed entries). */
export interface CapsuleEntry { who?: string; kind?: string; text?: string; code?: string }

export interface AmbientCapsuleProps {
  status: AmbientStatus | null
  entries: readonly CapsuleEntry[]
  /** From derivePhase (./phase). */
  phase: AmbientUiPhase
  /** Live partial transcript while listening. */
  heard?: string
  /** Mic level 0..1. */
  level?: number
  /** Confirm countdown seconds left (of 30). */
  secondsLeft?: number
  onStop: () => void
  onExpand: () => void
  onConfirm: () => void
  onDeny: () => void
  /** Mic error (voice.error): the mini error title/sub stay on board 23's mic copy even if a newer error arrives. */
  micBlocked?: boolean
}

type AppRegionStyle = CSSProperties & { WebkitAppRegion?: 'drag' | 'no-drag' }
const DRAG: AppRegionStyle = { WebkitAppRegion: 'drag' }
const NO_DRAG: AppRegionStyle = { WebkitAppRegion: 'no-drag' }

export const RING_R = 18.5
export const RING_C = 2 * Math.PI * RING_R
/** dash40 from boards/proto.dc.js renderVals. */
export function ringDash(secondsLeft: number): string {
  const f = Math.max(0, Math.min(30, secondsLeft)) / 30
  return (RING_C * f).toFixed(1) + ' ' + RING_C.toFixed(1)
}

const BAR_BASE = [8, 14, 18, 11, 15]
/** Bars rest at the board-03 heights at level 0 and grow up to 1.5× at level 1. */
export function barHeight(base: number, level: number): number {
  return Math.round(base * (1 + 0.5 * Math.max(0, Math.min(1, level))))
}
/** Root font: the bundled Inter @font-face (ambient.css); mono text uses MONO. */
export const FONT = "Inter, sans-serif"
export const MONO = "'JetBrains Mono', ui-monospace, monospace"
export const THINKING_FALLBACK = 'Working out what you asked'
const BAR_DELAY = ['0.00s', '0.13s', '0.26s', '0.39s', '0.52s']

function lastText(entries: readonly CapsuleEntry[], test: (e: CapsuleEntry) => boolean): string {
  for (let i = entries.length - 1; i >= 0; i--) if (test(entries[i]) && entries[i].text) return String(entries[i].text)
  return ''
}

const mark: CSSProperties = { width: 40, height: 40, borderRadius: '50%', flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }
const icon = { fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' } as const

function Ring({ secs }: { secs: number }) {
  return (
    <span data-testid="ambient-capsule-ring" style={{ position: 'relative', width: 40, height: 40, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
      <svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true" style={{ position: 'absolute', inset: 0, transform: 'rotate(-90deg)' }}>
        <circle cx="20.0" cy="20.0" r="18.5" fill="none" stroke="var(--clayTint)" strokeWidth="3" />
        <circle data-testid="ambient-capsule-ring-arc" cx="20.0" cy="20.0" r="18.5" fill="none" stroke="var(--clay)" strokeWidth="3" strokeLinecap="round" strokeDasharray={ringDash(secs)} />
      </svg>
      <span style={{ position: 'relative', font: '600 13px Inter,sans-serif', color: 'var(--clayT)', fontVariantNumeric: 'tabular-nums' }}>{secs}</span>
    </span>
  )
}

function StopButton({ onStop }: { onStop: () => void }) {
  return (
    <button type="button" data-testid="ambient-capsule-stop" onClick={onStop} aria-label="Stop" data-app-region="no-drag" style={{ ...NO_DRAG, width: 34, height: 34, borderRadius: '50%', border: 'none', background: 'var(--stopBg)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, padding: 0, cursor: 'pointer' }}>
      <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true" style={{ flexShrink: 0 }}><rect x="1.5" y="1.5" width="9" height="9" rx="2" fill="var(--stopInk)" /></svg>
    </button>
  )
}

function Mark({ phase }: { phase: AmbientUiPhase }): ReactNode {
  switch (phase) {
    case 'listening':
      return <span data-testid="ambient-capsule-mark-listening" style={{ ...mark, background: 'var(--clay)', color: '#fff' }}><svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} {...icon} stroke="#fff" strokeWidth="1.8"><rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25" /><path d="M3.25 7.5a4.75 4.75 0 009.5 0M8 12.25v2" /></svg></span>
    case 'thinking':
      return <span data-testid="ambient-capsule-mark-thinking" style={{ ...mark, background: 'var(--surf2)' }}><span className="dots" aria-hidden="true" style={{ display: 'inline-flex', gap: 4 }}><i /><i style={{ animationDelay: '.2s' }} /><i style={{ animationDelay: '.4s' }} /></span></span>
    case 'acting':
      return <span data-testid="ambient-capsule-mark-acting" style={{ ...mark, background: 'var(--surf2)', position: 'relative' }}><svg className="spin" width="32" height="32" viewBox="0 0 32 32" aria-hidden="true" style={{ position: 'absolute' }}><circle cx="16" cy="16" r="13" fill="none" stroke="var(--line)" strokeWidth="3" /><path d="M16 3a13 13 0 0113 13" fill="none" stroke="var(--ink)" strokeWidth="3" strokeLinecap="round" /></svg><svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} {...icon} stroke="var(--ink)" strokeWidth="1.6"><path d="M3.5 2.5l9 4.25-4 1.25-1.25 4z" /></svg></span>
    case 'speaking':
      return <span data-testid="ambient-capsule-mark-speaking" style={{ ...mark, background: 'var(--surf2)', color: 'var(--ink)' }}><svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} {...icon} stroke="var(--ink)" strokeWidth="1.6"><path d="M2.5 6h2.5l3.25-2.75v9.5L5 10H2.5z" /><path d="M10.75 5.75a3.25 3.25 0 010 4.5M12.75 3.75a6 6 0 010 8.5" /></svg></span>
    case 'needs':
      return <span data-testid="ambient-capsule-mark-needs" style={{ ...mark, background: 'var(--clayTint)' }}><svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} {...icon} stroke="var(--clayT)" strokeWidth="1.6"><path d="M4 11V7.25a4 4 0 018 0V11l1.25 1.25H2.75zM6.5 13.75h3" /></svg></span>
    case 'error':
      return <span data-testid="ambient-capsule-mark-error" style={{ ...mark, background: 'var(--clayTint)' }}><svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} {...icon} stroke="var(--clayT)" strokeWidth="1.6"><path d="M8 2.25l6 10.5H2z" /><path d="M8 6.5v3M8 11.25h.01" /></svg></span>
    default:
      return null
  }
}

/** Board 23 'In mini' title for an error entry's code. intent-failed covers both an unparsed reply and an unreachable model, so it maps by text. */
export function errorTitle(e: CapsuleEntry | undefined): string {
  switch (e?.code) {
    case 'not-understood': return 'Didn’t catch that'
    case 'no-slot': return 'Busy'
    case 'mic-error': return 'Can’t hear you'
    case 'intent-failed': return String(e.text ?? '').replace(/'/g, '’') === 'I didn’t catch that.' ? 'Didn’t catch that' : 'Couldn’t reach the model'
    default: return 'Didn’t work'
  }
}

function lastError(entries: readonly CapsuleEntry[]): CapsuleEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].kind === 'error') return entries[i]
  return undefined
}

export const NEEDS_SUFFIX = ' needs you'
/** Board 20: the needs label wraps to at most two lines, so the title is cut in JS and ' needs you' stays visible. */
export const NEEDS_TITLE_MAX = 16
export function cutNeedsTitle(t: string): string { return t.length > NEEDS_TITLE_MAX ? t.slice(0, NEEDS_TITLE_MAX) + '…' : t }

/** Label + sub-line per phase, as boards/proto.dc.js renderVals computes capLabel/capSub. */
export function capsuleText(phase: AmbientUiPhase, status: AmbientStatus | null, entries: readonly CapsuleEntry[], heard: string, micBlocked = false): { label: string; sub: string } {
  const isAgent = (e: CapsuleEntry) => e.who === 'agent' && e.kind !== 'error'
  switch (phase) {
    case 'listening':
      return { label: 'Listening', sub: heard ? '“' + heard + '…”' : (lastText(entries, isAgent) || 'Say “stop” any time') }
    case 'thinking': {
      const you = lastText(entries, (e) => e.who === 'you')
      return { label: 'Thinking', sub: you ? '“' + you + '”' : THINKING_FALLBACK }
    }
    case 'acting': {
      const a = status?.activity
      const driver = a?.driver ?? ''
      // Board 05: step progress lives only in the panel's bar.
      return { label: a?.summary ?? '', sub: driver ? driver + ' · Stop cancels' : 'Stop cancels' }
    }
    case 'speaking':
      return { label: 'Speaking', sub: status?.speaking?.text || lastText(entries, isAgent) }
    case 'error': {
      if (micBlocked) return { label: errorTitle({ code: 'mic-error' }), sub: 'Microphone is blocked' }
      const e = lastError(entries)
      return { label: errorTitle(e), sub: e?.code === 'mic-error' ? 'Microphone is blocked' : String(e?.text ?? '') }
    }
    case 'needs': {
      const n = status?.needs?.[0]
      return { label: cutNeedsTitle(n?.title ?? '') + NEEDS_SUFFIX, sub: n?.question ?? '' }
    }
    default:
      return { label: '', sub: '' }
  }
}

export function AmbientCapsule({ status, entries, phase, heard = '', level = 0, secondsLeft = 30, onStop, onExpand, onConfirm, onDeny, micBlocked = false }: AmbientCapsuleProps) {
  if (phase === 'off') return null

  if (phase === 'confirm') {
    const p = status?.pending
    return (
      <div data-testid="ambient-capsule" data-phase="confirm" data-app-region="drag" style={{ ...DRAG, fontFamily: FONT, width: 340, boxSizing: 'border-box', borderRadius: 22, background: 'var(--surf)', border: '1.5px solid var(--clay)', boxShadow: '0 10px 30px var(--shadow)', display: 'flex', flexDirection: 'column', gap: 12, padding: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Ring secs={secondsLeft} />
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
            <span data-testid="ambient-capsule-summary" style={{ font: '600 14.5px/1.35 Inter,sans-serif', color: 'var(--ink)' }}>{p?.summary ?? ''}</span>
          </div>
          <StopButton onStop={onStop} />
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" data-testid="ambient-capsule-confirm" onClick={onConfirm} data-app-region="no-drag" style={{ ...NO_DRAG, flex: 1, height: 38, borderRadius: 10, border: 'none', background: 'var(--clay)', color: '#fff', font: '600 14px Inter,sans-serif', cursor: 'pointer' }}>Confirm</button>
          <button type="button" data-testid="ambient-capsule-deny" onClick={onDeny} data-app-region="no-drag" style={{ ...NO_DRAG, flex: 1, height: 38, borderRadius: 10, border: '1px solid var(--line)', background: 'var(--surf)', color: 'var(--ink)', font: '500 14px Inter,sans-serif', cursor: 'pointer' }}>Deny</button>
        </div>
        <div data-testid="ambient-capsule-hint" style={{ fontSize: 12, color: 'var(--ink3)', textAlign: 'center' }}>or say “confirm” or “deny” · silence cancels in {secondsLeft} s</div>
      </div>
    )
  }

  const { label, sub } = capsuleText(phase, status, entries, heard, micBlocked)
  const lv = Math.max(0, Math.min(1, level))
  return (
    <div data-testid="ambient-capsule" data-phase={phase} data-app-region="drag" style={{ ...DRAG, fontFamily: FONT, width: 340, minHeight: 60, boxSizing: 'border-box', borderRadius: 30, background: 'var(--surf)', border: phase === 'needs' ? '1.5px solid var(--clay)' : '1px solid var(--line)', boxShadow: '0 10px 30px var(--shadow)', display: 'flex', alignItems: 'center', gap: 10, padding: '0 8px 0 10px' }}>
      <Mark phase={phase} />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <span data-testid="ambient-capsule-label" style={{ font: '600 14px Inter,sans-serif', color: 'var(--ink)', ...(phase === 'needs' ? { whiteSpace: 'normal', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' } : { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }) }}>{label}</span>
        <span data-testid="ambient-capsule-sub" style={{ fontSize: 12.5, color: 'var(--ink3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{sub}</span>
      </div>
      {phase === 'listening' && (
        <span data-testid="ambient-capsule-bars" className="bars" aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, height: 28 }}>
          {BAR_BASE.map((h, i) => <i key={i} style={{ height: barHeight(h, lv), animationDelay: BAR_DELAY[i] }} />)}
        </span>
      )}
      {phase === 'needs' && (
        <button type="button" data-testid="ambient-capsule-open" onClick={onExpand} data-app-region="no-drag" style={{ ...NO_DRAG, height: 30, padding: '0 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--surf)', color: 'var(--ink)', font: '500 12.5px Inter,sans-serif', cursor: 'pointer' }}>Open</button>
      )}
      <StopButton onStop={onStop} />
      <button type="button" data-testid="ambient-capsule-expand" onClick={onExpand} aria-label="Expand" data-app-region="no-drag" style={{ ...NO_DRAG, width: 28, height: 28, borderRadius: '50%', border: 'none', background: 'transparent', color: 'var(--ink2)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, cursor: 'pointer' }}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} {...icon} stroke="currentColor" strokeWidth="1.6"><path d="M4 10l4-4 4 4" /></svg>
      </button>
    </div>
  )
}
