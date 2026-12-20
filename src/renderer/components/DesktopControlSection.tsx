import { useCallback, useEffect, useRef, useState } from 'react'
import { VoiceRow as Row, VOICE_BTN as BTN } from './layout/VoiceModal'
import { Toggle } from './ui/Toggle'
import { Choice } from './ui/Choice'
import { useToast } from '../state/toast'
import { refusalText } from '../lib/desktopRefusals'
import { routeDesktopTask } from '../lib/desktopRoute'
import type { DesktopMode, DesktopSettings, DesktopStatusResult } from '../../preload/api'

type Status = Extract<DesktopStatusResult, { ok: true }>


/** Mirrors main's LOCAL_PROVIDER_RE (src/main/lib/desktop/freefallRuntime.cjs). */
const LOCAL_PROVIDER_RE = /^(ollama|lmstudio|vllm):/

/** True for providers that keep screen images on this computer. */
export function isLocalProvider(provider: string): boolean {
  return LOCAL_PROVIDER_RE.test(provider)
}

/** Plain sentence for a desktop reason code; never returns the raw code. */
export function reasonText(code: string): string {
  return refusalText(code)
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
  const [restartNeeded, setRestartNeeded] = useState(false)
  const [runText, setRunText] = useState('')
  const [running, setRunning] = useState(false)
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
      else { setSettings(r.settings); setRestartNeeded(r.restartNeeded === true) }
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

  const remove = async () => {
    if (!window.confirm('Remove desktop control? This stops FreeFall and deletes every file, setting and permission it left on this computer.')) return
    setBusy(true)
    try {
      const r = await window.api?.desktop?.remove()
      if (!r) throw new Error('Desktop control unavailable')
      if ('removed' in r && Array.isArray(r.removed)) {
        const list = r.removed.length ? `Removed: ${r.removed.join(', ')}` : 'Nothing to remove'
        if (r.failed.length) toastError(`${list}. Could not remove: ${r.failed.map((f) => f.path).join(', ')}`)
        else useToast.getState().show('info', list)
      } else if (!r.ok) toastReason(String(r.reason ?? ''))
      await load()
    } catch (e) {
      toastError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const darwin = status?.platform === 'darwin'
  const modes: DesktopMode[] = status?.modes ?? []
  const runDisabled = !runText.trim() || running || !status || !settings?.enabled || !status.installed || darwin
  const runReason = !status || darwin ? null : !settings?.enabled ? 'Turn on desktop control first' : !status.installed ? 'Install first' : null

  const runTask = async () => {
    if (runDisabled) return
    setRunning(true)
    try {
      await routeDesktopTask(runText.trim(), { onDisabled: 'refuse', tag: 'desktop', onRan: () => setRunText('') })
    } finally {
      setRunning(false)
    }
    await load()
  }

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
                  {darwin ? reasonText('mac-embedded-kernel-pending') : !status ? 'Loading…' : !status.installed ? 'Not installed' : status.taskRunning ? 'Running a task' : 'Installed · Idle'}
                  {!darwin && status?.reason ? ` — ${reasonText(status.reason)}` : ''}
                </span>
                {status?.installed && status.tag && <span className={PILL} data-testid="desktop-control-installed">Installed {status.tag}</span>}
                {status?.pinnedTag && <span className={PILL} data-testid="desktop-control-tag">Pinned release {status.pinnedTag}</span>}
              </div>
              {!darwin && status && status.ready === false && (status.readiness?.problems?.length ?? 0) > 0 && (
                <ul className="pb-2.5 list-disc pl-5 text-fg-dim" data-testid="desktop-control-problems">
                  {status.readiness!.problems.map((p) => <li key={p.code} data-testid={`desktop-control-problem-${p.code}`}>{refusalText(p.code)}</li>)}
                </ul>
              )}
              <Row label="Install" hint="Download the pinned release, or stop the task that is running.">
                {!darwin && <button type="button" disabled={busy} onClick={() => void call('install')} data-testid="desktop-control-install" className={BTN}>Install</button>}
                <button type="button" disabled={busy} onClick={() => void call('stopTask')} data-testid="desktop-control-stop" className={BTN}>Stop</button>
              </Row>
              <Row label="Enable desktop control" hint="Off by default. Runs on this computer only; agents in scheduled jobs can never use it.">
                <Toggle checked={settings?.enabled ?? false} onChange={(v) => void patch({ enabled: v })} testId="desktop-control-enable" ariaLabel="Enable desktop control" />
              </Row>
              <div data-testid="desktop-control-run-row">
              <Row label="Run a task" hint={<>Runs in the Default mode. You can also type &quot;computer, …&quot; in any session chat, or say it by voice.</>}>
                <input
                  type="text"
                  aria-label="Desktop task"
                  value={runText}
                  onChange={(e) => setRunText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void runTask() } }}
                  data-testid="desktop-control-run-text"
                  placeholder="open the calculator"
                  className="w-56 bg-bg border border-line rounded px-2 py-1 font-mono text-fg disabled:opacity-40"
                />
                <button type="button" disabled={runDisabled} onClick={() => void runTask()} data-testid="desktop-control-run" className={BTN}>Run</button>
              </Row>
              </div>
              {runReason && <div className="text-[11px] text-fg-dim" data-testid="desktop-control-run-disabled">{runReason}</div>}
              <Row
                label="Model"
                hint={<>Local models (ollama:, lmstudio:, vllm:) keep screen images on this computer; any other provider receives them. Run <code>ollama pull qwen3-vl:4b-instruct</code> first; qwen3-vl:8b-instruct is more accurate; plain qwen3-vl is far slower without a GPU.</>}
              >
                <input
                  type="text"
                  aria-label="Provider (model)"
                  defaultValue={settings?.provider ?? ''}
                  key={settings?.provider ?? ''}
                  onBlur={(e) => { if (e.target.value !== (settings?.provider ?? '')) void patch({ provider: e.target.value }) }}
                  data-testid="desktop-control-provider"
                  placeholder="ollama:qwen3-vl:4b-instruct"
                  className="w-56 bg-bg border border-line rounded px-2 py-1 font-mono text-fg disabled:opacity-40"
                />
                {!darwin && restartNeeded && <span className="ml-2 text-fg-dim" data-testid="desktop-control-restart-needed">{refusalText('restart-needed')}</span>}
              </Row>
              {settings && !isLocalProvider(settings.provider ?? '') && (
                <Row label="Hosted provider" hint="Allow a hosted provider to receive screen images">
                  <Toggle checked={settings?.hostedConsent ?? false} onChange={(v) => void patch({ hostedConsent: v })} testId="desktop-control-consent" ariaLabel="Allow hosted provider" />
                </Row>
              )}
              <Row label="Remove" hint="Stop desktop control and delete everything FreeFall left on this computer.">
                <button type="button" disabled={busy} onClick={() => void remove()} data-testid="desktop-control-remove" className={BTN}>Remove desktop control</button>
              </Row>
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

const PILL = 'px-2 py-0.5 rounded-full border border-line bg-bg text-[11px] text-fg-dim'
