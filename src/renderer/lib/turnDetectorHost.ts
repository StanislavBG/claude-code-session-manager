import { useVoice } from '../state/voice'

/**
 * Map a turn-detector worker `status` message onto the voice store.
 * 'loading' is an in-flight signal we don't track; 'ready' becomes 'ok';
 * 'load_failed' / 'runtime_error' route as-is with the worker's reason.
 */
export function applyTurnDetectorStatus(msg: unknown): void {
  if (!msg || typeof msg !== 'object') return
  const m = msg as { type?: unknown; status?: unknown; error?: unknown }
  if (m.type !== 'status') return
  const reason = typeof m.error === 'string' && m.error ? m.error : undefined
  const setter = useVoice.getState().setTurnDetectorRuntimeState
  if (m.status === 'ready') setter('ok')
  else if (m.status === 'load_failed' || m.status === 'runtime_error') setter(m.status, reason)
}
