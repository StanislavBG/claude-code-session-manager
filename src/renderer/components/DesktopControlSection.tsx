import { useCallback, useEffect, useRef, useState } from 'react'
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
    <section data-testid="desktop-control-section" className="border-t border-border pt-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="text-xs font-medium text-fg-dim hover:text-fg"
        data-testid="desktop-control-toggle"
      >
        {open ? '▾' : '▸'} Desktop control (FreeFall)
      </button>
      {open && (
        <div className="mt-2 space-y-2 text-xs" data-testid="desktop-control-body">
          {unavailable ? (
            <div className="flex items-center gap-2" data-testid="desktop-control-unavailable">
              <span>Desktop control unavailable</span>
              <button type="button" onClick={() => void load()} className="underline" data-testid="desktop-control-retry">Retry</button>
            </div>
          ) : (
            <>
              {status?.pinnedTag && <div data-testid="desktop-control-tag">Pinned release {status.pinnedTag}</div>}
              {status?.installed && status.tag && <div data-testid="desktop-control-installed">Installed {status.tag}</div>}
              <div data-testid="desktop-control-status">
                Status: {!status ? 'Loading…' : !status.installed ? 'Not installed' : status.taskRunning ? 'Running a task' : 'Installed'}
                {status?.reason ? ` — ${reasonText(status.reason)}` : ''}
              </div>
              <div className="flex items-center gap-2">
                <button type="button" disabled={busy} onClick={() => void call('install')} data-testid="desktop-control-install" className="underline">Install</button>
                <button type="button" disabled={busy} onClick={() => void call('stopTask')} data-testid="desktop-control-stop" className="underline">Stop</button>
              </div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings?.enabled ?? false}
                  onChange={(e) => void patch({ enabled: e.target.checked })}
                  data-testid="desktop-control-enable"
                />
                Enable desktop control
              </label>
              <p className="text-fg-faint">Off by default. Runs on this computer only; agents in scheduled jobs can never use it.</p>
              <label className="flex flex-col gap-1">
                Provider (model)
                <input
                  type="text"
                  disabled={darwin}
                  defaultValue={settings?.provider ?? ''}
                  key={settings?.provider ?? ''}
                  onBlur={(e) => { if (e.target.value !== (settings?.provider ?? '')) void patch({ provider: e.target.value }) }}
                  data-testid="desktop-control-provider"
                  placeholder="ollama:qwen3-vl:4b-instruct"
                  className="bg-transparent border border-border px-1"
                />
              </label>
              <p className="text-fg-faint">Local models (ollama:, lmstudio:) keep screen images on this computer; any other provider receives them.</p>
              <p className="text-fg-faint">Default: ollama:qwen3-vl:4b-instruct — run <code>ollama pull qwen3-vl:4b-instruct</code> first (needs a recent Ollama). For higher accuracy use qwen3-vl:8b-instruct. Avoid the thinking variant (plain qwen3-vl): far slower without a GPU.</p>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={darwin}
                  checked={settings?.hostedConsent ?? false}
                  onChange={(e) => void patch({ hostedConsent: e.target.checked })}
                  data-testid="desktop-control-consent"
                />
                Allow a hosted provider to receive screen images
              </label>
              {darwin && <p className="text-fg-faint" data-testid="desktop-control-darwin">Set in the Freefall app</p>}
              <label className="flex items-center gap-2">
                Default mode
                <select
                  disabled={modes.length === 0}
                  value={settings?.defaultMode ?? ''}
                  onChange={(e) => void patch({ defaultMode: e.target.value as DesktopMode })}
                  data-testid="desktop-control-mode"
                  className="bg-transparent border border-border"
                >
                  {modes.length === 0 ? (
                    <option value={settings?.defaultMode ?? ''}>Not available on this computer</option>
                  ) : (
                    modes.map((m) => <option key={m} value={m}>{m}</option>)
                  )}
                </select>
              </label>
            </>
          )}
        </div>
      )}
    </section>
  )
}
