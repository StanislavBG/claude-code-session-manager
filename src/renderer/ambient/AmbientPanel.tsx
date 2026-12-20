import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { scrollWithin } from '../lib/scrollWithin'
import { derivePhase, type AmbientUiPhase, type PhaseStatus } from './phase'

/** One conversation line. `source: 'typed'` marks a you-entry that came from the keyboard. */
export type AmbientPanelEntry = {
  kind: 'you' | 'agent' | 'error' | 'system'
  text: string
  source?: 'voice' | 'typed'
  /** Error code; 'mic-error' renders board 23's Microphone-is-blocked card. */
  code?: string
  at?: number
}
export interface AmbientPanelPending { summary: string; step?: string; secondsLeft: number }
export interface AmbientPanelNeeds { title: string; question: string; epicId?: string }

export interface AmbientPanelProps {
  status: PhaseStatus | null
  entries: readonly AmbientPanelEntry[]
  now: number
  activity?: string
  driver?: string
  /** Mic error (voice.error): header must never claim the mic is on (board 23). */
  micBlocked?: boolean
  /** Numeric progress for the acting bar (board 05); no bar without steps. */
  stepNum?: number
  steps?: number
  /** Live voice partial; shown as the interim you bubble while listening (board 03). */
  heard?: string
  pending?: AmbientPanelPending | null
  needs?: AmbientPanelNeeds | null
  onSend: (text: string) => void
  onStop: () => void
  onConfirm?: () => void
  onDeny?: () => void
  onCollapse?: () => void
  onMenu?: () => void
  /** Open session failed (ok:false or rejection); the widget turns it into an error entry. */
  onError?: (message: string) => void
}

/** Countdown length the confirm bar/ring is measured against (proto.dc.js `s.secs / 30`). */
export const CONFIRM_TOTAL_S = 30

const DRAG = { WebkitAppRegion: 'drag' } as CSSProperties
const NO_DRAG = { WebkitAppRegion: 'no-drag' } as CSSProperties

/** Mirrors boards/proto.dc.js renderVals (panLabel / panSub). */
export function panelText(p: AmbientUiPhase, o: { activity?: string; driver?: string; needsTitle?: string }): { label: string; sub: string } {
  // Board 20: a needing session never takes over the header — it stays 'Listening'.
  // Board 05: acting reads 'Acting' over the activity summary.
  const label: Record<AmbientUiPhase, string> = {
    off: 'Off', listening: 'Listening', thinking: 'Thinking', acting: 'Acting', speaking: 'Speaking',
    error: 'Listening', needs: 'Listening', confirm: 'Waiting for you',
  }
  const sub: Record<AmbientUiPhase, string> = {
    off: '', listening: 'Say “stop” any time', thinking: 'Working out what you asked', acting: o.activity || '', speaking: 'while I talk',
    error: 'Say “stop” any time', needs: 'Say “stop” any time', confirm: 'Confirm or deny',
  }
  return { label: label[p], sub: sub[p] }
}

function clampFrac(secondsLeft: number): number {
  return Math.max(0, Math.min(1, secondsLeft / CONFIRM_TOTAL_S))
}

function StateMark({ phase, frac, secs, markAttr }: { phase: AmbientUiPhase; frac: number; secs: number; markAttr?: AmbientUiPhase }) {
  const base: CSSProperties = { width: 36, height: 36, borderRadius: '50%', flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }
  if (phase === 'confirm') {
    const c = 2 * Math.PI * 16.5
    return (
      <span data-testid="ambient-panel-mark" data-mark="countdown" style={{ ...base, background: 'var(--surf)' }}>
        <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true" style={{ position: 'absolute', inset: 0, transform: 'rotate(-90deg)' }}>
          <circle cx="18" cy="18" r="16.5" fill="none" stroke="var(--clayTint)" strokeWidth="3" />
          <circle data-testid="ambient-panel-ring" cx="18" cy="18" r="16.5" fill="none" stroke="var(--clay)" strokeWidth="3" strokeLinecap="round"
            strokeDasharray={`${(c * frac).toFixed(1)} ${c.toFixed(1)}`} />
        </svg>
        <span data-testid="ambient-panel-ring-secs" style={{ position: 'relative', font: '600 13px Inter,sans-serif', color: 'var(--clayT)', fontVariantNumeric: 'tabular-nums' }}>{secs}</span>
      </span>
    )
  }
  if (phase === 'thinking') {
    return <span data-testid="ambient-panel-mark" data-mark="thinking" style={{ ...base, background: 'var(--surf2)' }}><span className="dots" aria-hidden="true" style={{ display: 'inline-flex', gap: 4 }}><i /><i style={{ animationDelay: '.2s' }} /><i style={{ animationDelay: '.4s' }} /></span></span>
  }
  if (phase === 'acting') {
    return <span data-testid="ambient-panel-mark" data-mark="acting" style={{ ...base, background: 'var(--surf2)' }}><svg className="spin" width="28" height="28" viewBox="0 0 32 32" aria-hidden="true" style={{ position: 'absolute' }}><circle cx="16" cy="16" r="13" fill="none" stroke="var(--line)" strokeWidth="3" /><path d="M16 3a13 13 0 0113 13" fill="none" stroke="var(--ink)" strokeWidth="3" strokeLinecap="round" /></svg><svg data-testid="ambient-panel-mark-acting-arrow" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} fill="none" stroke="var(--ink)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 2.5l9 4.25-4 1.25-1.25 4z" /></svg></span>
  }
  if (phase === 'speaking') {
    return <span data-testid="ambient-panel-mark" data-mark="speaking" style={{ ...base, background: 'var(--surf2)' }}><svg data-testid="ambient-panel-mark-speaking-glyph" width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} fill="none" stroke="var(--ink)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6h2.5l3.25-2.75v9.5L5 10H2.5z" /><path d="M10.75 5.75a3.25 3.25 0 010 4.5M12.75 3.75a6 6 0 010 8.5" /></svg></span>
  }
  return (
    <span data-testid="ambient-panel-mark" data-mark={markAttr ?? phase} style={{ ...base, background: phase === 'off' ? 'var(--surf2)' : 'var(--clay)' }}>
      <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke={phase === 'off' ? 'var(--ink3)' : '#fff'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25" /><path d="M3.25 7.5a4.75 4.75 0 009.5 0M8 12.25v2" /></svg>
    </span>
  )
}

export function AmbientPanel(props: AmbientPanelProps) {
  const { status, entries, now, pending, needs, onSend, onStop } = props
  const phase = derivePhase(status ? { ...status, needs: status.needs ?? !!needs } : status, entries, now)
  const blockedHeader = !!props.micBlocked && (phase === 'listening' || phase === 'error' || phase === 'needs')
  const base = panelText(phase, { activity: props.activity, driver: props.driver, needsTitle: needs?.title })
  const label = blockedHeader ? 'Can’t hear you' : base.label
  const sub = blockedHeader ? 'Mic off · typing still works' : base.sub
  const micSlash = (size: number) => <svg data-testid="ambient-panel-mic-slash" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} fill="none" stroke="var(--ink3)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25" /><path d="M3.25 7.5a4.75 4.75 0 009.5 0M8 12.25v2M2.5 2.5l11 11" /></svg>
  const frac = pending ? clampFrac(pending.secondsLeft) : 0
  const secs = pending ? Math.max(0, pending.secondsLeft) : 0
  const { onError } = props
  const heardText = phase === 'listening' ? (props.heard ?? '').trim() : ''
  const barPct = props.steps && props.steps > 0 && props.stepNum != null
    ? Math.max(0, Math.min(100, Math.round((props.stepNum / props.steps) * 100))) : null
  const openSession = () => {
    const epicId = needs?.epicId
    if (!epicId) { onError?.('Could not open the session: no session id'); return }
    const fail = (why?: string) => onError?.(`Could not open ${needs?.title ?? 'the session'}${why ? `: ${why}` : ''}`)
    Promise.resolve()
      .then(() => window.api.ambient.openSession({ epicId }))
      .then((r) => { if (!r || !r.ok) fail(r?.reason) }, (e: unknown) => fail(e instanceof Error ? e.message : String(e)))
  }
  const [draft, setDraft] = useState('')
  const scrollerRef = useRef<HTMLDivElement>(null)
  const lastRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const c = scrollerRef.current, t = lastRef.current
    if (c && t) scrollWithin(c, t, { block: 'nearest' })
  }, [entries.length, phase])

  const send = (): void => {
    const t = draft.trim()
    if (!t) return
    setDraft('')
    onSend(t)
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
  }
  const lastAgent = (() => { for (let i = entries.length - 1; i >= 0; i--) if (entries[i].kind === 'agent') return i; return -1 })()
  const iconBtn: CSSProperties = { ...NO_DRAG, width: 30, height: 30, borderRadius: '50%', border: 'none', background: 'transparent', color: 'var(--ink2)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, cursor: 'pointer' }

  return (
    <div data-testid="ambient-panel" data-phase={phase} style={{ width: 360, height: 500, boxSizing: 'border-box', borderRadius: 20, background: 'var(--surf)', border: '1px solid var(--line)', boxShadow: '0 14px 40px var(--shadow)', display: 'flex', flexDirection: 'column', overflow: 'hidden', font: '400 14px Inter,sans-serif', color: 'var(--ink)' }}>
      <div data-testid="ambient-panel-header" data-drag="drag" style={{ ...DRAG, padding: '12px 10px 12px 12px', display: 'flex', alignItems: 'center', gap: 10, borderBottom: '1px solid var(--line)' }}>
        {blockedHeader
          ? <span data-testid="ambient-panel-mark" data-mark="blocked" style={{ width: 36, height: 36, borderRadius: '50%', flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'var(--surf2)' }}>{micSlash(18)}</span>
          : <StateMark phase={phase === 'needs' || phase === 'error' ? 'listening' : phase} markAttr={phase === 'needs' ? 'listening' : phase} frac={frac} secs={secs} />}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span data-testid="ambient-panel-label" style={{ font: '600 15px Inter,sans-serif', color: 'var(--ink)' }}>{label}</span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--ink3)', whiteSpace: 'nowrap', overflow: 'hidden' }}>
            {blockedHeader ? null : props.micBlocked
              ? <span data-testid="ambient-panel-mic" data-mic="off" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, font: '500 12px Inter,sans-serif', color: 'var(--ink3)' }}>{micSlash(13)}Mic off</span>
              : phase !== 'speaking'
              ? <span data-testid="ambient-panel-mic" data-mic="on" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, font: '500 12px Inter,sans-serif', color: 'var(--clayT)' }}><span data-testid="ambient-panel-mic-dot" aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--clay)' }} />Mic on</span>
              : <span data-testid="ambient-panel-mic" data-mic="paused" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, font: '500 12px Inter,sans-serif', color: 'var(--ink3)' }}>{micSlash(13)}Mic paused</span>}
            <span data-testid="ambient-panel-sub" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{sub}</span>
          </span>
        </div>
        <button type="button" data-drag="no-drag" data-testid="ambient-panel-collapse" aria-label="Collapse to mini" style={iconBtn} onClick={props.onCollapse}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6l4 4 4-4" /></svg>
        </button>
        <button type="button" data-drag="no-drag" data-testid="ambient-panel-menu" aria-label="More: settings, switch off" style={iconBtn} onClick={props.onMenu}>
          <svg data-testid="ambient-panel-menu-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="3.5" cy="8" r=".9" /><circle cx="8" cy="8" r=".9" /><circle cx="12.5" cy="8" r=".9" /></svg>
        </button>
      </div>

      <div ref={scrollerRef} data-testid="ambient-panel-scroller" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        <div style={{ minHeight: '100%', boxSizing: 'border-box', padding: 14, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: 10 }}>
          {entries.length === 0 && !pending && !needs && (
            <div data-testid="ambient-panel-empty" style={{ alignSelf: 'center', fontSize: 12.5, color: 'var(--ink3)' }}>Say “stop” any time</div>
          )}
          {entries.map((e, i) => {
            if (e.kind === 'you') {
              return (
                <div key={i} data-testid="ambient-entry" data-kind="you" style={{ alignSelf: 'flex-end', maxWidth: '82%', display: 'flex', alignItems: 'flex-end', gap: 6 }}>
                  {e.source === 'typed' && <svg data-testid="ambient-entry-typed" width="13" height="13" viewBox="0 0 16 16" aria-label="typed" fill="none" stroke="var(--ink3)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="1.75" y="4" width="12.5" height="8" rx="1.5" /><path d="M4.5 6.75h.01M7 6.75h.01M9.5 6.75h.01M12 6.75h.01M5 9.5h6" /></svg>}
                  <div style={{ background: 'var(--you)', color: 'var(--ink)', borderRadius: '12px 12px 4px 12px', padding: '7px 11px', fontSize: 14, lineHeight: 1.45 }}>{e.text}</div>
                </div>
              )
            }
            if (e.kind === 'agent') {
              const isNow = phase === 'speaking' && i === lastAgent && i === entries.length - 1
              return (
                <div key={i} data-testid="ambient-entry" data-kind="agent" data-now={isNow ? 'true' : undefined} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', maxWidth: '92%' }}>
                  {isNow && <span style={{ paddingTop: 3 }}><svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="var(--ink)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6h2.5l3.25-2.75v9.5L5 10H2.5z" /><path d="M10.75 5.75a3.25 3.25 0 010 4.5M12.75 3.75a6 6 0 010 8.5" /></svg></span>}
                  <div style={{ fontSize: 14, lineHeight: 1.5, color: 'var(--ink)', fontWeight: isNow ? 500 : undefined }}>{e.text}</div>
                </div>
              )
            }
            if (e.kind === 'error' && e.code === 'mic-error') {
              return (
                <div key={i} data-testid="ambient-panel-mic-blocked" data-kind="error" style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start', padding: '8px 6px' }}>
                  <span style={{ width: 44, height: 44, borderRadius: '50%', background: 'var(--clayTint)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><svg width="20" height="20" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} fill="none" stroke="var(--clayT)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25" /><path d="M3.25 7.5a4.75 4.75 0 009.5 0M8 12.25v2M2.5 2.5l11 11" /></svg></span>
                  <div style={{ font: '600 18px/1.3 Inter,sans-serif', fontWeight: 600, color: 'var(--ink)' }}>Microphone is blocked</div>
                  <div style={{ fontSize: 14, lineHeight: 1.55, color: 'var(--ink2)' }}>Ambient can’t hear you until Session Manager is allowed to use the microphone in your system settings. You can still type below.</div>
                  {e.text && <div data-testid="ambient-panel-mic-blocked-detail" style={{ fontSize: 12, color: 'var(--ink3)' }}>{e.text}</div>}
                </div>
              )
            }
            if (e.kind === 'error') {
              return (
                <div key={i} data-testid="ambient-entry" data-kind="error" style={{ maxWidth: '85%', background: 'var(--clayTint)', borderRadius: 12, padding: '10px 12px', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <span style={{ paddingTop: 2 }}><svg data-testid="ambient-entry-error-glyph" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} fill="none" stroke="var(--clayT)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2.25l6 10.5H2z" /><path d="M8 6.5v3M8 11.25h.01" /></svg></span>
                  <span style={{ fontSize: 14, lineHeight: 1.45, color: 'var(--ink)' }}>{e.text}</span>
                </div>
              )
            }
            return <div key={i} data-testid="ambient-entry" data-kind="system" style={{ alignSelf: 'center', fontSize: 12, color: 'var(--ink3)' }}>{e.text}</div>
          })}

          {heardText && (
            <div data-testid="ambient-entry-interim" data-kind="you" style={{ alignSelf: 'flex-end', maxWidth: '82%', display: 'flex', alignItems: 'flex-end', gap: 6 }}>
              <div style={{ background: 'var(--surf)', border: '1px dashed var(--line)', color: 'var(--ink2)', borderRadius: '12px 12px 4px 12px', padding: '7px 11px', fontSize: 14, lineHeight: 1.45, fontStyle: 'italic' }}>{heardText}<span style={{ color: 'var(--clay)', fontStyle: 'normal' }}>▍</span></div>
            </div>
          )}

          {phase === 'thinking' && (
            <div data-testid="ambient-panel-thinking-row" style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--ink3)', fontSize: 13 }}>
              <span className="dots" aria-hidden="true" style={{ display: 'inline-flex', gap: 4 }}><i /><i style={{ animationDelay: '.2s' }} /><i style={{ animationDelay: '.4s' }} /></span>Thinking…
            </div>
          )}

          {phase === 'acting' && (
            <div data-testid="ambient-panel-activity" style={{ background: 'var(--surf2)', borderRadius: 12, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span data-testid="ambient-panel-activity-summary" style={{ font: '600 14px Inter,sans-serif', fontWeight: 600, color: 'var(--ink)' }}>{props.activity || 'Working'}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span data-testid="ambient-panel-activity-driver" style={{ fontSize: 12, color: 'var(--ink3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{props.driver || 'Session Manager'}</span>
                {barPct != null && (
                  <div aria-hidden="true" style={{ flex: 1, height: 3, borderRadius: 2, background: 'var(--line)', overflow: 'hidden' }}>
                    <div data-testid="ambient-panel-activity-bar" style={{ width: `${barPct}%`, height: 3, background: 'var(--ink)' }} />
                  </div>
                )}
              </div>
            </div>
          )}

          {pending && (
            <div data-testid="ambient-panel-confirm" style={{ border: '1.5px solid var(--clay)', borderRadius: 14, background: 'var(--surf)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ font: '600 12.5px Inter,sans-serif', color: 'var(--clayT)' }}>Confirm?</span>
                {pending.step && <span data-testid="ambient-panel-confirm-step" style={{ fontSize: 12.5, color: 'var(--ink3)' }}>{pending.step}</span>}
                <span data-testid="ambient-panel-confirm-secs" style={{ marginLeft: 'auto', font: '600 12.5px Inter,sans-serif', color: 'var(--clayT)', fontVariantNumeric: 'tabular-nums' }}>{Math.max(0, pending.secondsLeft)} s</span>
              </div>
              <div data-testid="ambient-panel-confirm-summary" style={{ font: '500 16px/1.35 Inter,sans-serif', fontWeight: 500, color: 'var(--ink)' }}>{pending.summary}</div>
              <div aria-hidden="true" style={{ height: 3, borderRadius: 2, background: 'var(--clayTint)' }}>
                <div data-testid="ambient-panel-confirm-bar" style={{ height: 3, borderRadius: 2, background: 'var(--clay)', width: `${Math.round(frac * 100)}%` }} />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" data-drag="no-drag" data-testid="ambient-panel-confirm-yes" onClick={props.onConfirm} style={{ ...NO_DRAG, flex: 1, height: 36, borderRadius: 9, border: 'none', background: 'var(--clay)', color: '#fff', font: '500 14px Inter,sans-serif', fontWeight: 500, cursor: 'pointer' }}>Confirm</button>
                <button type="button" data-drag="no-drag" data-testid="ambient-panel-confirm-no" onClick={props.onDeny} style={{ ...NO_DRAG, flex: 1, height: 36, borderRadius: 9, border: '1px solid var(--line)', background: 'var(--surf)', color: 'var(--ink)', font: '500 14px Inter,sans-serif', cursor: 'pointer' }}>Deny</button>
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink3)' }}>Or say “confirm” or “deny”.</div>
            </div>
          )}

          {needs && (
            <div data-testid="ambient-panel-needs" style={{ border: '1.5px solid var(--clay)', borderRadius: 14, background: 'var(--surf)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <svg data-testid="ambient-panel-needs-bell" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }} fill="none" stroke="var(--clayT)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 11V7.25a4 4 0 018 0V11l1.25 1.25H2.75zM6.5 13.75h3" /></svg>
                <span data-testid="ambient-panel-needs-title" style={{ font: '600 12.5px Inter,sans-serif', color: 'var(--clayT)' }}>{needs.title} needs you</span>
              </div>
              <div data-testid="ambient-panel-needs-question" style={{ fontSize: 14, lineHeight: 1.5, color: 'var(--ink)' }}>“{needs.question}”</div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button type="button" data-drag="no-drag" data-testid="ambient-panel-needs-open" onClick={openSession} style={{ ...NO_DRAG, height: 32, padding: '0 12px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--surf)', color: 'var(--ink)', font: '500 13px Inter,sans-serif', whiteSpace: 'nowrap', flexShrink: 0, cursor: 'pointer' }}>Open session</button>
                <span data-testid="ambient-panel-needs-hint" style={{ fontSize: 12, color: 'var(--ink3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>or say “prompt to {needs.title}: …”</span>
              </div>
            </div>
          )}
          <div ref={lastRef} aria-hidden="true" style={{ height: 0 }} />
        </div>
      </div>

      <div style={{ padding: '10px 12px 12px', borderTop: '1px solid var(--line)', display: 'flex', gap: 8, alignItems: 'center' }}>
        <label style={{ ...NO_DRAG, flex: 1, minWidth: 0, height: 40, boxSizing: 'border-box', borderRadius: 10, background: 'var(--surf2)', border: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 6, padding: '0 6px 0 12px' }}>
          <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden' }}>Type a request</span>
          <input data-testid="ambient-panel-input" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} placeholder="Type instead…"
            style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', font: '400 14px Inter,sans-serif', color: 'var(--ink)' }} />
        </label>
        <button type="button" data-drag="no-drag" data-testid="ambient-panel-stop" onClick={onStop} style={{ ...NO_DRAG, height: 40, padding: '0 14px', borderRadius: 10, border: 'none', background: 'var(--stopBg)', color: 'var(--stopInk)', font: '600 14px Inter,sans-serif', display: 'inline-flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" rx="2" fill="var(--stopInk)" /></svg>Stop
        </button>
      </div>
    </div>
  )
}
