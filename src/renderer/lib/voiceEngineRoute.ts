/**
 * Engine routing for finished speech segments (and early runs): Parakeet in the
 * main process when selected + installed, else the Moonshine worker. Moonshine
 * always keeps live partials. Text from either engine passes finalizeTranscript.
 */
import { finalizeTranscript } from './transcriptSanitize'
import type { VoiceEngineStatus, VoiceTranscribeResult } from '../../preload/api'

export type EngineRoute = 'parakeet' | 'moonshine'

/** Pure routing decision. */
export function pickEngineRoute(status: VoiceEngineStatus | null): EngineRoute {
  return status && status.engine === 'parakeet' && status.installed ? 'parakeet' : 'moonshine'
}

export interface RouteDeps {
  status: VoiceEngineStatus | null
  /** Main-process Parakeet call (window.api.voice.transcribe). */
  parakeet: (samples: Float32Array) => Promise<VoiceTranscribeResult>
  /** Moonshine worker path; resolves with raw text. */
  moonshine: (samples: Float32Array) => Promise<string>
  /** Called on a Parakeet failure (before falling back). */
  onFallback?: (reason: string) => void
}

/**
 * Transcribe `samples` on the routed engine. Parakeet gets a copy
 * (samples.slice()) so a fallback still has intact samples for Moonshine.
 */
export async function routeTranscribe(samples: Float32Array, deps: RouteDeps): Promise<string> {
  if (pickEngineRoute(deps.status) === 'parakeet') {
    let reason: string
    try {
      const r = await deps.parakeet(samples.slice())
      if (r.ok) return finalizeTranscript(r.text ?? '')
      reason = r.detail ? `${r.reason}: ${r.detail}` : r.reason
    } catch (e: unknown) {
      reason = e instanceof Error ? e.message : String(e)
    }
    deps.onFallback?.(reason)
  }
  return finalizeTranscript(await deps.moonshine(samples))
}

/** Warn once per handle; later calls return false (caller only logs). */
export function createOnceFlag(): () => boolean {
  let fired = false
  return () => {
    if (fired) return false
    fired = true
    return true
  }
}
