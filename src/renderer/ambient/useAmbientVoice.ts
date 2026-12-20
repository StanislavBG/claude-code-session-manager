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
export function useAmbientVoice(enabled: boolean): { error: string | null } {
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) { setError(null); return }
    const api = window.api.ambient
    let alive = true
    let handle: RecognitionHandle | null = null
    let retries = 0
    let failed = false
    let speaking = false
    let ignoreUntil = 0
    let restoreTimer: ReturnType<typeof setTimeout> | null = null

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
        onFinal: (text) => {
          if (!alive || handle !== h) return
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
      if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = null }
      handle?.setVadThresholds(VAD_DUCKED_POSITIVE, VAD_DUCKED_NEGATIVE)
    })
    const offEnd = onSpeakEnd(() => {
      speaking = false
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
      offStart(); offEnd(); offSpeak(); offStopSpeaking()
      if (restoreTimer) clearTimeout(restoreTimer)
      // An in-flight start() sees handle !== h and destroys on resolve too;
      // destroy() is idempotent so tearing down now is safe.
      const h = handle
      handle = null
      h?.destroy()
    }
  }, [enabled])

  return { error }
}
