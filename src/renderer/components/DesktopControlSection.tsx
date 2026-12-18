import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Toggle } from './ui/Toggle'
import { Choice } from './ui/Choice'
import { useToast } from '../state/toast'
import type { DesktopMode, DesktopSettings, DesktopStatusResult } from '../../preload/api'

type Status = Extract<DesktopStatusResult, { ok: true }>

const REASON_TEXT: Record<string, string> = {
  'not-installed': 'Desktop control is not installed yet.',
  'unsupported-platform': 'This computer\'s system is not supported.',
  'macos-use-freefall-app': 'On macOS, use the Freefall app to run desktop control.',
  'port-in-use': 'Another program is using the port desktop control needs.',
  'brain-not-ready': 'Desktop control is still starting. Try again in a moment.',
  'hosted-provider-needs-consent': 'Allow a hosted provider to receive screen images first.',
  'desktop-control-off': 'Desktop control is turned off.',
}

/** True for providers that keep screen images on this computer. */
export function isLocalProvider(provider: string): boolean {
  return provider.startsWith('ollama:') || provider.startsWith('lmstudio:')
}

/** Plain sentence for a desktop reason code; never returns the raw code. */
export function reasonText(code: string): string {
  return REASON_TEXT[code] ?? 'Desktop control could not finish that. Try again.'
}

/**
 * Desktop control (FreeFall) — a collapsed section at the bottom of the Voice page.
 * Reads window.api.desktop only once expanded; every { ok:false } goes to the toast channel.
 */
export function DesktopControlSection() {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<Status | null>(null)
  const [settings, setSettings] = useState<DesktopSettings | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const toasted = useRef(false)

  const toastError = (msg: string) => useToast.getState().show('error', msg)
  const toastReason = (code: string) => toastError(reasonText(code))

  const load = useCallback(async () => {
    const api = window.api?.desktop
    try {
      if (!api) throw new Error('missing')
      const [st, se] = await Promise.all([api.status(), api.getSettings()])
      if (!st.ok) toastReason(st.reason)
      else setStatus(st)
      if (!se.ok) toastReason(se.reason)
      else setSettings(se.settings)
      setUnavailable(false)
    } catch {
      setUnavailable(true)
      if (!toasted.current) {
        toasted.current = true
        toastError('Desktop control unavailable')
      }
    }
  }, [])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const patch = async (p: Partial<DesktopSettings>) => {
    try {
      const r = await window.api?.desktop?.setSettings(p)
      if (!r) throw new Error('Desktop control unavailable')
      if (!r.ok) toastReason(r.reason)
      else setSettings(r.settings)
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e))
    }
  }

  const call = async (fn: 'install' | 'stopTask') => {
    setBusy(true)
    try {
      const r = await window.api?.desktop?.[fn]()
      if (!r) throw new Error('Desktop control unavailable')
      if (!r.ok) toastReason(String(r.reason ?? ''))
      await load()
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const darwin = status?.platform === 'darwin'
  const modes: DesktopMode[] = status?.modes ?? []

  return (
    <section data-testid="desktop-control-section" className="border border-line rounded-xl bg-bg-hi">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-start gap-3 px-5 py-4 text-left hover:bg-bg rounded-xl"
        data-testid="desktop-control-toggle"
      >
        <span aria-hidden className="text-fg-dim mt-1">{open ? '▾' : '▸'}</span>
        <span className="min-w-0">
          <span className="block font-serif text-[18px] font-medium text-fg">Desktop control (FreeFall)</span>
          <span className="block text-[11px] text-fg-dim">Let agents drive apps on this computer by voice or chat.</span>
        </span>
      </button>
      {open && (
        <div className="px-5 pb-4 text-xs divide-y divide-line" data-testid="desktop-control-body">
          {unavailable ? (
            <div className="flex items-center justify-between gap-4 py-2.5" data-testid="desktop-control-unavailable">
              <span className="text-fg">Desktop control unavailable</span>
              <button type="button" onClick={() => void load()} className={BTN} data-testid="desktop-control-retry">Retry</button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 py-2.5">
                <span data-testid="desktop-control-status" className="text-fg-dim">
                  {!status ? 'Loading…' : !status.installed ? 'Not installed' : status.taskRunning ? 'Running a task' : 'Installed · Idle'}
                  {status?.reason ? ` — ${reasonText(status.reason)}` : ''}
                </span>
                {status?.installed && status.tag && <span className={PILL} data-testid="desktop-control-installed">Installed {status.tag}</span>}
                {status?.pinnedTag && <span className={PILL} data-testid="desktop-control-tag">Pinned release {status.pinnedTag}</span>}
              </div>
              <Row label="Install" hint="Download the pinned release, or stop the task that is running.">
                <button type="button" disabled={busy} onClick={() => void call('install')} data-testid="desktop-control-install" className={BTN}>Install</button>
                <button type="button" disabled={busy} onClick={() => void call('stopTask')} data-testid="desktop-control-stop" className={BTN}>Stop</button>
              </Row>
              <Row label="Enable desktop control" hint="Off by default. Runs on this computer only; agents in scheduled jobs can never use it.">
                <Toggle checked={settings?.enabled ?? false} onChange={(v) => void patch({ enabled: v })} testId="desktop-control-enable" />
              </Row>
              <Row
                label="Model"
                hint={<>Local models (ollama:, lmstudio:) keep screen images on this computer; any other provider receives them. Default: ollama:qwen3-vl:4b-instruct — run <code>ollama pull qwen3-vl:4b-instruct</code> first (needs a recent Ollama). For higher accuracy use qwen3-vl:8b-instruct. Avoid the thinking variant (plain qwen3-vl): far slower without a GPU.</>}
              >
                <input
                  type="text"
                  aria-label="Provider (model)"
                  disabled={darwin}
                  defaultValue={settings?.provider ?? ''}
                  key={settings?.provider ?? ''}
                  onBlur={(e) => { if (e.target.value !== (settings?.provider ?? '')) void patch({ provider: e.target.value }) }}
                  data-testid="desktop-control-provider"
                  placeholder="ollama:qwen3-vl:4b-instruct"
                  className="w-56 bg-bg border border-line rounded px-2 py-1 font-mono text-fg disabled:opacity-40"
                />
              </Row>
              {!isLocalProvider(settings?.provider ?? '') && (
                <Row label="Hosted provider" hint="Allow a hosted provider to receive screen images">
                  <Toggle disabled={darwin} checked={settings?.hostedConsent ?? false} onChange={(v) => void patch({ hostedConsent: v })} testId="desktop-control-consent" />
                </Row>
              )}
              {darwin && <p className="py-2.5 text-fg-dim" data-testid="desktop-control-darwin">Set in the Freefall app</p>}
              <Row label="Default mode" hint="How a new desktop task starts.">
                {modes.length === 0 ? (
                  <button type="button" disabled aria-disabled="true" data-testid="desktop-control-mode" className="px-2.5 py-1 rounded text-xs border bg-bg-hi text-fg-dim border-line opacity-40 cursor-not-allowed">
                    Not available on this computer
                  </button>
                ) : (
                  <Choice testId="desktop-control-mode" options={modes} value={settings?.defaultMode ?? ''} onChange={(v) => void patch({ defaultMode: v as DesktopMode })} />
                )}
              </Row>
            </>
          )}
        </div>
      )}
    </section>
  )
}

const BTN = 'px-2.5 py-1 rounded border border-line bg-bg text-xs text-fg-dim hover:text-fg hover:border-fg-faint disabled:opacity-40 disabled:cursor-not-allowed'
const PILL = 'px-2 py-0.5 rounded-full border border-line bg-bg text-[11px] text-fg-dim'

function Row({ label, hint, children }: { label: string; hint: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="min-w-0">
        <div className="text-[13px] text-fg">{label}</div>
        <div className="text-[11px] text-fg-dim">{hint}</div>
      </div>
      <div className="shrink-0 flex items-center gap-2">{children}</div>
    </div>
  )
}
