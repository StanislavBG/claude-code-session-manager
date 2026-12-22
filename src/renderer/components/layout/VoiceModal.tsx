import { useEffect, useRef, useState, type ReactNode } from 'react'
import { TabModal } from './TabModal'
import { VoiceButton, TTSToggle } from '../VoiceButton'
import { MicDevicePicker } from '../MicDevicePicker'
import { MicLevelMeter } from '../MicLevelMeter'
import { SubmitCountdown } from '../SubmitCountdown'
import { VOICE_COMMANDS } from '../../lib/voiceCommands'
import { useVoice, VOICE_ON_MIC_STOP, SUBMIT_DELAY_MIN_MS, SUBMIT_DELAY_MAX_MS, type VoiceOnMicStop, isAmbientEnabled, setAmbientEnabledLocal } from '../../state/voice'
import { useToast } from '../../state/toast'
import { DesktopControlSection } from '../DesktopControlSection'
import { Choice } from '../ui/Choice'
import { log } from '../../lib/logger'
import { toast } from '../../state/toast'
import { refreshEngineStatus } from '../../lib/speechRecognition'
import type { VoiceHotkeyConfig, VoiceEngine, VoiceEngineStatus } from '../../../preload/api'
import { handleIpcSkew } from '../../lib/ipcSkew'

/**
 * Voice / Microphone modal — replaces the MicrophoneSection that used to
 * live in LeftNav. Same widgets, just hosted in a modal instead of a fixed
 * sidebar section. The HotkeyHint and HotkeyModeToggle were inlined here
 * (they were private helpers in LeftNav.tsx).
 */
export function VoiceModal({ open, onClose, variant = 'overlay' }: { open: boolean; onClose: () => void; variant?: 'overlay' | 'page' }) {
  return (
    <TabModal open={open} onClose={onClose} title="Voice / Microphone" variant={variant}>
      {variant === 'page' ? (
        <div className="p-4 space-y-4" data-testid="voice-page-cards">
          <VoiceCard title="Ambient Agent" testId="voice-card-ambient">
            <VoiceRow label="Turn on" hint="A floating widget that listens and runs Session Manager for you. Say “stop” or press Ctrl+Alt+Esc to stop it.">
              <AmbientToggle />
            </VoiceRow>
          </VoiceCard>
          <VoiceCard title="Microphone" testId="voice-card-microphone">
            <div className="space-y-2 pb-2" data-testid="voice-status-strip">
              <MicActivityPanel />
              <SubmitCountdown />
              <MicLevelMeter />
            </div>
            <VoiceRow label="Record" hint="Start or stop recording by hand.">
              <VoiceButton />
            </VoiceRow>
            <VoiceRow label="Input device" hint="Which microphone the app listens to.">
              <MicDevicePicker />
            </VoiceRow>
            <VoiceRow label="Read replies aloud" hint="Speak the agent's answers back to you.">
              <TTSToggle />
            </VoiceRow>
            <VoiceRow label="Auto-send" hint="Send the dictated text after a pause.">
              <AutoSubmitToggle />
            </VoiceRow>
            <VoiceRow label="Send delay" hint="Seconds of silence before auto-send.">
              <SubmitDelayInput />
            </VoiceRow>
            <VoiceRow label="When the mic stops" hint="Send, keep or cancel the pending text.">
              <OnMicStopSelect />
            </VoiceRow>
            <VoiceCommandHint />
            <VoiceRow label="Mic check" hint="Walk through a short test of your microphone.">
              <MicCheckButton page />
            </VoiceRow>
          </VoiceCard>
          <VoiceCard title="Push-to-talk" testId="voice-card-ptt">
            <VoiceRow label="Hotkey" hint="The key that starts recording from anywhere.">
              <HotkeyHint />
            </VoiceRow>
            <VoiceRow label="Hotkey behavior" hint="Tap once to start and again to stop, or hold while you talk.">
              <HotkeyModeToggle page />
            </VoiceRow>
          </VoiceCard>
          <VoiceCard title="Engine" testId="voice-card-engine">
            <VoiceEngineChoice page />
            <VoiceRow label="Turn detector" hint="How the app decides you finished talking. Off = pause detection only.">
              <TurnDetectorSelect />
            </VoiceRow>
          </VoiceCard>
          <DesktopControlSection />
        </div>
      ) : (
        <div className="p-4 space-y-4" data-testid="voice-overlay-body">
          <MicActivityPanel />
          <SubmitCountdown />
          <div className="flex items-center gap-3 flex-wrap">
            <VoiceButton />
            <MicDevicePicker />
            <TTSToggle />
            <AmbientToggle />
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <AutoSubmitToggle />
            <SubmitDelayInput />
            <OnMicStopSelect />
          </div>
          <VoiceCommandHint />
          <HotkeyHint />
          <div className="flex items-center gap-4 flex-wrap">
            <MicCheckButton />
            <HotkeyModeToggle />
          </div>
          <MicLevelMeter />
          <VoiceEngineChoice />
          <TurnDetectorSelect />
        </div>
      )}
    </TabModal>
  )
}

/** Persist the current submit settings with one field overridden. */
function persistSubmit(patch: Partial<{ autoSubmit: boolean; delayMs: number; onMicStop: VoiceOnMicStop }>) {
  const v = useVoice.getState()
  const state = { autoSubmit: v.autoSubmit, delayMs: v.submitDelayMs, onMicStop: v.onMicStop, ...patch }
  const fn = window.api?.voice?.setSubmit
  if (typeof fn !== 'function') return
  fn(state).catch((e: unknown) => toast.error(`Could not save voice send settings: ${String(e)}`))
}

export function AutoSubmitToggle() {
  const autoSubmit = useVoice((s) => s.autoSubmit)
  return (
    <label className="flex items-center gap-2 text-xs text-fg-dim">
      <input
        type="checkbox"
        data-testid="voice-autosubmit-toggle"
        checked={autoSubmit}
        onChange={(e) => {
          const v = e.target.checked
          useVoice.getState().setAutoSubmit(v)
          persistSubmit({ autoSubmit: v })
        }}
      />
      Auto-send
    </label>
  )
}

export function SubmitDelayInput() {
  const ms = useVoice((s) => s.submitDelayMs)
  // Typed text stays local; clamp + persist only on blur / Enter (fb_mxy0hwtd).
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    setDraft(null)
    const n = Number(draft)
    if (draft.trim() === '' || !Number.isFinite(n)) return
    useVoice.getState().setSubmitDelayMs(n * 1000)
    persistSubmit({ delayMs: useVoice.getState().submitDelayMs })
  }
  // Closing the modal (Escape/unmount) fires no blur: commit a pending valid, changed draft.
  const draftRef = useRef<string | null>(null)
  draftRef.current = draft
  useEffect(() => () => {
    const d = draftRef.current
    if (d === null || d.trim() === '') return
    const n = Number(d)
    if (!Number.isFinite(n)) return
    const before = useVoice.getState().submitDelayMs
    useVoice.getState().setSubmitDelayMs(n * 1000)
    const after = useVoice.getState().submitDelayMs
    if (after !== before) persistSubmit({ delayMs: after })
  }, [])
  return (
    <label className="flex items-center gap-2 text-xs text-fg-dim">
      <input
        type="number"
        data-testid="voice-submit-delay"
        className="w-16 rounded border border-line bg-bg px-1 py-0.5 text-fg"
        min={SUBMIT_DELAY_MIN_MS / 1000}
        max={SUBMIT_DELAY_MAX_MS / 1000}
        step={1}
        value={draft ?? String(ms / 1000)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit() }}
      />
      s
    </label>
  )
}

const ON_MIC_STOP_LABEL: Record<VoiceOnMicStop, string> = { send: 'Send', keep: 'Keep text', cancel: 'Cancel' }

export function OnMicStopSelect() {
  const v = useVoice((s) => s.onMicStop)
  return (
    <select
      data-testid="voice-onmicstop-select"
      aria-label="When the mic stops"
      className="rounded border border-line bg-bg px-1 py-0.5 text-xs text-fg"
      value={v}
      onChange={(e) => {
        const next = e.target.value as VoiceOnMicStop
        useVoice.getState().setOnMicStop(next)
        persistSubmit({ onMicStop: useVoice.getState().onMicStop })
      }}
    >
      {VOICE_ON_MIC_STOP.map((o) => <option key={o} value={o}>{ON_MIC_STOP_LABEL[o]}</option>)}
    </select>
  )
}

export function VoiceCommandHint() {
  const words = VOICE_COMMANDS.map((c) => `“${c.label}”`).join(', ')
  return (
    <p className="text-xs text-fg-faint" data-testid="voice-command-hint">
      Say {words} to control the prompt.
    </p>
  )
}

type TurnDetectorMode = 'off' | 'text' | 'audio'
const TURN_DETECTOR_LABEL: Record<TurnDetectorMode, string> = { off: 'Off', text: 'Text', audio: 'Audio' }

/**
 * Turn-detector mode (voice.json `turnDetector`). The audio model is not
 * implemented yet (the worker is a stub), so its option is disabled.
 */
export function TurnDetectorSelect() {
  const [mode, setMode] = useState<TurnDetectorMode>('off')
  // The worker is spawned once at app mount (App.tsx), so a saved change only
  // takes effect after a restart — say so instead of implying it is live.
  const [changed, setChanged] = useState(false)
  const show = useToast((s) => s.show)
  useEffect(() => {
    let cancelled = false
    void window.api?.voice?.getTurnDetector?.()
      .then((st) => { if (!cancelled && st && typeof st.mode === 'string') setMode(st.mode) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  const onChange = async (next: TurnDetectorMode) => {
    if (next === 'audio' || next === mode) return
    const fn = window.api?.voice?.setTurnDetector
    if (typeof fn !== 'function') { show('error', 'Turn detector is not available here'); return }
    const prev = mode
    setMode(next)
    try {
      const r = await fn({ enabled: next !== 'off', mode: next, schemaVersion: 1 })
      if (r && r.ok === false) { setMode(prev); show('error', 'Turn detector: could not save'); return }
      useVoice.setState({ turnDetectorMode: next })
      setChanged(true)
    } catch (e) {
      setMode(prev)
      if (handleIpcSkew(e)) return
      show('error', `Turn detector: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return (
    <div className="flex items-center gap-2" data-testid="voice-turn-detector">
      <select
        data-testid="voice-turn-detector-select"
        aria-label="Turn detector"
        className="rounded border border-line bg-bg px-1 py-0.5 text-xs text-fg"
        value={mode}
        onChange={(e) => void onChange(e.target.value as TurnDetectorMode)}
      >
        <option value="off">{TURN_DETECTOR_LABEL.off}</option>
        <option value="text">{TURN_DETECTOR_LABEL.text}</option>
        <option value="audio" disabled data-testid="voice-turn-detector-audio-unavailable">Not available yet</option>
      </select>
      {changed && (
        <span data-testid="voice-turn-detector-restart-note" className="text-xs text-fg-dim">
          Applies after restarting Session Manager
        </span>
      )}
    </div>
  )
}

/** Ambient Agent on/off (PRD 6086). Desktop-only: hidden-safe via `?.`. */
export function AmbientToggle() {
  const [enabled, setEnabled] = useState<boolean>(isAmbientEnabled())
  const show = useToast((s) => s.show)
  useEffect(() => {
    const amb = window.api?.ambient
    let cancelled = false
    void amb?.status?.()
      .then((r) => { if (!cancelled && r && r.ok === true) setEnabled(!!r.status.enabled) })
      .catch(() => {})
    const off = amb?.onState?.((s) => setEnabled(!!s?.enabled))
    return () => { cancelled = true; off?.() }
  }, [])
  const onToggle = async () => {
    const next = !enabled
    const fn = window.api?.ambient?.setEnabled
    if (!fn) { show('error', 'Ambient Agent is not available here'); return }
    try {
      const r = await fn(next)
      if (!r || r.ok === false) { show('error', `Ambient Agent: ${(r && r.reason) || 'could not switch'}`); return }
      const now = typeof r.status?.enabled === 'boolean' ? r.status.enabled : next
      setAmbientEnabledLocal(now)
      setEnabled(now)
    } catch (e) {
      if (handleIpcSkew(e)) return
      show('error', `Ambient Agent: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return (
    <label className="flex items-center gap-1 text-[11px] text-fg-dim cursor-pointer select-none">
      <input
        type="checkbox"
        role="switch"
        aria-checked={enabled}
        checked={enabled}
        onChange={() => void onToggle()}
        data-testid="voice-ambient-toggle"
      />
      <span>Ambient Agent</span>
    </label>
  )
}

/** Titled card for the Voice page (same chrome as TerminalAppearanceCard). */
function VoiceCard({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  return (
    <section data-testid={testId} className="border border-line rounded-xl bg-bg-hi px-5 py-4">
      <h2 className="m-0 mb-2 font-serif text-[18px] font-medium text-fg">{title}</h2>
      <div className="divide-y divide-line">{children}</div>
    </section>
  )
}

/** Shared small button class for Voice page rows (also used by DesktopControlSection). */
export const VOICE_BTN = 'px-2.5 py-1 rounded border border-line bg-bg text-xs text-fg-dim hover:text-fg hover:border-fg-faint disabled:opacity-40 disabled:cursor-not-allowed'

/** One setting per row: label + one-line hint on the left, control on the right. */
export function VoiceRow({ label, hint, children }: { label: string; hint: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5" data-testid="voice-row">
      <div className="min-w-0">
        <div className="text-[13px] text-fg">{label}</div>
        <div className="text-[11px] text-fg-dim">{hint}</div>
      </div>
      <div className="shrink-0 flex items-center gap-2">{children}</div>
    </div>
  )
}

function MicCheckButton({ page }: { page?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => useVoice.getState().openWizard()}
      className={page
        ? VOICE_BTN
        : 'text-xs text-fg-faint hover:text-fg-dim underline'}
      data-testid="run-mic-check"
    >
      Run mic check
    </button>
  )
}

function HotkeyHint() {
  const isRecording = useVoice((s) => s.isRecording)
  const [cfg, setCfg] = useState<VoiceHotkeyConfig | null>(null)

  useEffect(() => {
    let cancelled = false
    window.api.voice.getHotkeyConfig()
      .then((c) => { if (!cancelled) setCfg(c) })
      .catch(() => {})
    const off = window.api.voice.onHotkeyConfigChanged((c) => setCfg(c))
    return () => { cancelled = true; off() }
  }, [])

  if (isRecording || !cfg) return null
  const verb = cfg.mode === 'hold' ? 'Hold' : 'Press'
  const label = formatAccelerator(cfg.accelerator)
  return (
    <div className="text-[11px] text-fg-faint">
      <span>{verb} </span>
      <kbd className="px-1 py-0.5 rounded border border-line bg-bg font-mono text-fg-dim">{label}</kbd>
      <span> to record</span>
    </div>
  )
}

function formatAccelerator(accel: string): string {
  const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform)
  return accel
    .replace(/CommandOrControl/g, isMac ? '⌘' : 'Ctrl')
    .replace(/CmdOrCtrl/g, isMac ? '⌘' : 'Ctrl')
    .replace(/Command/g, '⌘')
    .replace(/Control/g, 'Ctrl')
    .replace(/Option/g, isMac ? '⌥' : 'Alt')
    .replace(/Shift/g, isMac ? '⇧' : 'Shift')
}

export function HotkeyModeToggle({ page = false }: { page?: boolean }) {
  const [cfg, setCfg] = useState<VoiceHotkeyConfig | null>(null)

  useEffect(() => {
    let cancelled = false
    window.api.voice.getHotkeyConfig()
      .then((c) => { if (!cancelled) setCfg(c) })
      .catch((e) => log.warn('voice-hotkey', 'getHotkeyConfig (toggle) failed', { error: String(e) }))
    const off = window.api.voice.onHotkeyConfigChanged((c) => { setCfg(c) })
    return () => { cancelled = true; off() }
  }, [])

  if (!cfg) return null

  const onChange = async (mode: 'hold' | 'toggle') => {
    if (cfg.mode === mode) return
    const next: VoiceHotkeyConfig = { ...cfg, mode }
    setCfg(next)
    try {
      await window.api.voice.setHotkeyConfig(next)
    } catch (e: unknown) {
      log.warn('voice-hotkey', 'setHotkeyConfig (toggle) failed', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  if (page) {
    return (
      <Choice
        testId="hotkey-mode-choice"
        ariaLabel="Hotkey behavior"
        options={['hold', 'toggle']}
        labels={{ hold: 'Hold', toggle: 'Toggle' }}
        value={cfg.mode}
        onChange={(v) => void onChange(v as 'hold' | 'toggle')}
      />
    )
  }

  return (
    <div
      className="flex items-center gap-3 text-[11px] text-fg-faint select-none"
      title="Mic hotkey behavior. Tap on/off: press once to start, again to stop. Hold to talk: record only while held (push-to-talk)."
    >
      <label className="flex items-center gap-1 cursor-pointer hover:text-fg-dim">
        <input
          type="radio"
          name="hotkey-mode"
          checked={cfg.mode === 'toggle'}
          onChange={() => onChange('toggle')}
          className="cursor-pointer"
          data-testid="hotkey-mode-toggle"
        />
        <span>Tap on/off</span>
      </label>
      <label className="flex items-center gap-1 cursor-pointer hover:text-fg-dim">
        <input
          type="radio"
          name="hotkey-mode"
          checked={cfg.mode === 'hold'}
          onChange={() => onChange('hold')}
          className="cursor-pointer"
          data-testid="hotkey-mode-hold"
        />
        <span>Hold to talk</span>
      </label>
    </div>
  )
}

function MicActivityPanel() {
  const isRecording = useVoice((s) => s.isRecording)
  const lastTranscript = useVoice((s) => s.lastTranscript)
  const error = useVoice((s) => s.error)
  const modelStatus = useVoice((s) => s.modelStatus)
  const loadingProgress = useVoice((s) => s.loadingProgress)

  if (error) {
    return (
      <div className="text-[11px] text-red-400" title={error}>
        ⚠ {error}
      </div>
    )
  }
  if (!isRecording) {
    if (modelStatus === 'loading') {
      return (
        <div className="text-[11px] text-fg-faint">
          <div className="flex items-center justify-between mb-1">
            <span>Loading speech model</span>
            <span className="font-mono">{loadingProgress}%</span>
          </div>
          <div className="h-1 rounded bg-bg overflow-hidden">
            <div
              className="h-full bg-accent transition-[width] duration-200"
              style={{ width: `${loadingProgress}%` }}
            />
          </div>
        </div>
      )
    }
    return null
  }
  return (
    <div className="flex items-center gap-2 text-[11px] text-fg-dim border border-line rounded px-2 py-1.5">
      <span className="inline-block w-2 h-2 rounded-full bg-red-400 animate-pulse shrink-0" />
      <span className="truncate" title={lastTranscript}>
        {lastTranscript || 'Listening…'}
      </span>
    </div>
  )
}

export function VoiceEngineChoice({ page = false }: { page?: boolean }) {
  const [status, setStatus] = useState<VoiceEngineStatus | null>(null)
  const [installing, setInstalling] = useState(false)
  const [progress, setProgress] = useState<string>('')

  useEffect(() => {
    let cancelled = false
    if (typeof window.api.voice.getEngineStatus !== 'function') return
    window.api.voice.getEngineStatus()
      .then((s) => { if (!cancelled) setStatus(s) })
      .catch((e) => toast.error(`Voice engine status failed: ${e instanceof Error ? e.message : String(e)}`))
    const off = window.api.voice.onEngineProgress((p) => {
      if (p.done) { setProgress(''); return }
      const bytes = typeof p.bytes === 'number' ? p.bytes : 0
      const total = typeof p.total === 'number' ? p.total : 0
      const amount = total > 0
        ? `${Math.round((100 * bytes) / total)}%`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      setProgress(`${p.stage === 'runtime' ? 'Runtime' : 'Model'} ${amount}`)
    })
    return () => { cancelled = true; off() }
  }, [])

  if (!status) return null

  const onSelect = async (engine: VoiceEngine) => {
    if (status.engine === engine) return
    try {
      const r = await window.api.voice.setEngine(engine)
      if (!r.ok) { toast.error('Could not save the voice engine choice.'); return }
      const s = await refreshEngineStatus()
      setStatus(s ?? { ...status, engine: r.engine })
    } catch (e: unknown) {
      toast.error(`Could not save the voice engine choice: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const onInstall = async () => {
    setInstalling(true)
    try {
      const r = await window.api.voice.installEngine()
      if (!r.ok) toast.error(`Accurate engine download failed: ${r.reason}${r.detail ? ` (${r.detail})` : ''}`)
      const s = await refreshEngineStatus()
      if (s) setStatus(s)
    } catch (e: unknown) {
      toast.error(`Accurate engine download failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setInstalling(false)
      setProgress('')
    }
  }

  const busy = installing || status.downloading

  if (page) {
    return (
      <div className="divide-y divide-line" data-testid="voice-engine">
        <VoiceRow
          label="Engine"
          hint="Fast (Moonshine, English, in the app) or Accurate (Parakeet v3, 25 languages, about 886 MB download incl. runtime, runs on this computer)."
        >
          <Choice
            testId="voice-engine-choice"
            ariaLabel="Engine"
            options={['moonshine', 'parakeet']}
            labels={{ moonshine: 'Fast', parakeet: 'Accurate' }}
            value={status.engine}
            onChange={(v) => onSelect(v as VoiceEngine)}
          />
        </VoiceRow>
        <VoiceRow label="Accurate engine" hint="Downloaded once, then runs offline.">
          <span className="text-xs text-fg-dim" data-testid="voice-engine-install-state">
            {status.installed ? 'Installed' : busy ? 'Downloading' : 'Not installed'}
          </span>
          {!status.installed && progress && <span className="font-mono text-xs text-fg-dim" data-testid="voice-engine-progress">{progress}</span>}
          {!status.installed && (
            <button
              type="button"
              onClick={onInstall}
              disabled={busy}
              className={VOICE_BTN}
              data-testid="voice-engine-download"
            >
              {busy ? 'Downloading…' : 'Download'}
            </button>
          )}
        </VoiceRow>
      </div>
    )
  }

  return (
    <div className="space-y-2 text-[11px] text-fg-faint" data-testid="voice-engine" role="radiogroup" aria-label="Engine">
      <div className="text-fg-dim">Engine</div>
      <label className="flex items-center gap-1 cursor-pointer hover:text-fg-dim">
        <input type="radio" name="voice-engine" checked={status.engine === 'moonshine'} onChange={() => onSelect('moonshine')} data-testid="voice-engine-moonshine" />
        <span>Fast (Moonshine, English, in the app)</span>
      </label>
      <label className="flex items-center gap-1 cursor-pointer hover:text-fg-dim">
        <input type="radio" name="voice-engine" checked={status.engine === 'parakeet'} onChange={() => onSelect('parakeet')} data-testid="voice-engine-parakeet" />
        <span>Accurate (Parakeet v3, 25 languages, about 886 MB download incl. runtime, runs on this computer)</span>
      </label>
      {!status.installed && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onInstall}
            disabled={busy}
            className="px-2 py-0.5 rounded border border-line hover:text-fg-dim disabled:opacity-50"
            data-testid="voice-engine-download"
          >
            {busy ? 'Downloading…' : 'Download'}
          </button>
          {progress && <span className="font-mono" data-testid="voice-engine-progress">{progress}</span>}
        </div>
      )}
    </div>
  )
}
