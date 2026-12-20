import { useEffect, useState } from 'react'
import {
  createRecognition,
  VAD_DEFAULT_NEGATIVE,
  VAD_DEFAULT_POSITIVE,
  VAD_DUCKED_NEGATIVE,
  VAD_DUCKED_POSITIVE,
  type RecognitionHandle,
} from '../lib/speechRecognition'
import { onSpeakEnd, onSpeakStart, speak, stopSpeaking } from '../lib/speechSynthesis'
import { cleanTranscript } from '../lib/transcriptSanitize'

/** Finals arriving within this window after TTS ends are treated as echo. */
export const AMBIENT_ECHO_IGNORE_MS = 500
const MAX_RETRIES = 1

/**
 * While `enabled`, the Ambient widget owns the mic: every finished utterance
 * becomes one ambient turn (no auto-send timer, no terminal write), and every
 * `ambient:speak` text is spoken with the VAD ducked so the agent's own voice
 * is not heard back as a turn. Returns the inline error line (or null).
 */
export const LEVEL_SAMPLE_MS = 66

/** RMS of an analyser's time-domain window, scaled into 0..1. */
export function analyserLevel(an: AnalyserNode | null): number {
  if (!an) return 0
  const buf = new Float32Array(an.fftSize || 2048)
  an.getFloatTimeDomainData(buf)
  let sum = 0
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
  const rms = Math.sqrt(sum / (buf.length || 1))
  return Math.max(0, Math.min(1, rms * 4))
}

export interface AmbientVoice { error: string | null; heard: string; level: number; ttsError: string | null }

export const TTS_UNAVAILABLE_MSG = 'No speech voice on this computer — replies are shown as text only.'
const TTS_VOICE_WAIT_MS = 2000

/** Shots mode (scripts/ambient-widget-shots.cjs): a truthy object on window.__AMBIENT_SHOTS__
 *  disables recognition/mic and supplies heard/level (and an optional mic error) directly. */
interface AmbientShots { heard?: unknown; level?: unknown; error?: unknown }
function readShots(): AmbientShots | null {
  const v = (globalThis as { __AMBIENT_SHOTS__?: unknown }).__AMBIENT_SHOTS__
  return v && typeof v === 'object' ? (v as AmbientShots) : null
}

export function useAmbientVoice(enabled: boolean): AmbientVoice {
  const [shots] = useState(readShots)
  const [error, setError] = useState<string | null>(null)
  const [heard, setHeard] = useState('')
  const [level, setLevel] = useState(0)
  const [ttsError, setTtsError] = useState<string | null>(null)

  useEffect(() => {
    if (shots || !enabled) { setTtsError(null); return }
    const synth = (window as { speechSynthesis?: SpeechSynthesis }).speechSynthesis
    if (!synth) { setTtsError(TTS_UNAVAILABLE_MSG); return }
    const hasVoices = () => { try { return synth.getVoices().length > 0 } catch { return false } }
    if (hasVoices()) { setTtsError(null); return }
    let alive = true
    const onVoices = () => {
      if (alive && hasVoices()) { clearTimeout(timer); setTtsError(null) }
    }
    const timer = setTimeout(() => { if (alive && !hasVoices()) setTtsError(TTS_UNAVAILABLE_MSG) }, TTS_VOICE_WAIT_MS)
    synth.addEventListener?.('voiceschanged', onVoices)
    return () => {
      alive = false
      clearTimeout(timer)
      synth.removeEventListener?.('voiceschanged', onVoices)
    }
  }, [enabled, shots])

  useEffect(() => {
    if (shots) return
    if (!enabled) { setError(null); setHeard(''); setLevel(0); return }
    const api = window.api.ambient
    let alive = true
    let handle: RecognitionHandle | null = null
    let retries = 0
    let failed = false
    let speaking = false
    let ignoreUntil = 0
    let restoreTimer: ReturnType<typeof setTimeout> | null = null
    const reportSpeaking = (v: boolean) => {
      try { Promise.resolve(api.speakState({ speaking: v })).catch(() => {}) } catch { /* never throw */ }
    }
    const levelTimer = setInterval(() => {
      if (!alive) return
      let v = 0
      if (!speaking && Date.now() >= ignoreUntil) {
        try { v = analyserLevel(handle ? handle.getAnalyser() : null) } catch { v = 0 }
      }
      setLevel((p) => (p === v ? p : v))
    }, LEVEL_SAMPLE_MS)

    const fail = (msg: string) => {
      if (!alive || failed) return
      failed = true
      setError(`Voice: ${msg}`)
      const h = handle
      handle = null
      h?.destroy()
      if (retries < MAX_RETRIES) {
        retries += 1
        failed = false
        boot()
      }
    }

    const boot = () => {
      const h = createRecognition({
        partialsEnabled: () => true,
        onPartial: (text) => {
          if (!alive || handle !== h || speaking) return
          setHeard(cleanTranscript(text).trim())
        },
        onFinal: (text) => {
          if (!alive || handle !== h) return
          setHeard('')
          if (speaking || Date.now() < ignoreUntil) return
          const t = cleanTranscript(text).trim()
          if (!t) return
          setError(null)
          api.turn({ source: 'voice', text: t }).then(
            (r) => { if (alive && r && r.ok === false) setError(r.reason || 'Ambient turn failed') },
            (err) => { if (alive) setError(err instanceof Error ? err.message : String(err)) },
          )
        },
        onError: (err) => { if (handle === h) fail(err || 'mic error') },
        onModelStatus: (status, message) => {
          if (status === 'error' && handle === h) fail(message || 'model failed to load')
        },
      })
      handle = h
      h.start().then(
        () => {
          if (!alive || handle !== h) { h.destroy(); return }
          if (speaking) h.setVadThresholds(VAD_DUCKED_POSITIVE, VAD_DUCKED_NEGATIVE)
        },
        (err) => {
          if (!alive || handle !== h) { h.destroy(); return }
          fail(err instanceof Error ? err.message : String(err))
        },
      )
    }

    const offStart = onSpeakStart(() => {
      speaking = true
      setHeard(''); setLevel(0)
      reportSpeaking(true)
      if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = null }
      handle?.setVadThresholds(VAD_DUCKED_POSITIVE, VAD_DUCKED_NEGATIVE)
    })
    const offEnd = onSpeakEnd(() => {
      speaking = false
      reportSpeaking(false)
      ignoreUntil = Date.now() + AMBIENT_ECHO_IGNORE_MS
      if (restoreTimer) clearTimeout(restoreTimer)
      restoreTimer = setTimeout(() => {
        restoreTimer = null
        if (!speaking) handle?.setVadThresholds(VAD_DEFAULT_POSITIVE, VAD_DEFAULT_NEGATIVE)
      }, AMBIENT_ECHO_IGNORE_MS)
    })
    const offSpeak = api.onSpeak((e) => {
      const text = e && typeof e.text === 'string' ? e.text : ''
      stopSpeaking()
      if (text) speak(text)
    })
    const offStopSpeaking = api.onStopSpeaking(() => { stopSpeaking() })

    boot()

    return () => {
      alive = false
      clearInterval(levelTimer)
      offStart(); offEnd(); offSpeak(); offStopSpeaking()
      if (restoreTimer) clearTimeout(restoreTimer)
      // An in-flight start() sees handle !== h and destroys on resolve too;
      // destroy() is idempotent so tearing down now is safe.
      const h = handle
      handle = null
      h?.destroy()
    }
  }, [enabled, shots])

  if (shots) {
    const lv = typeof shots.level === 'number' && Number.isFinite(shots.level) ? Math.max(0, Math.min(1, shots.level)) : 0
    const err = typeof shots.error === 'string' && shots.error ? shots.error : null
    return { error: err, heard: typeof shots.heard === 'string' ? shots.heard : '', level: lv, ttsError: null }
  }
  return { error, heard, level, ttsError }
}
