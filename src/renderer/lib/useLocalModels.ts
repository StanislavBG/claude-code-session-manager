import { useCallback, useEffect, useState } from 'react'
import { handleIpcSkew } from './ipcSkew'
import type { LocalModelsResult } from '../../preload/api'

const EMPTY: LocalModelsResult = { reachable: false, version: null, baseUrl: '', models: [], contextHint: null }

async function probe(refresh: boolean): Promise<LocalModelsResult> {
  try {
    const list = typeof window !== 'undefined' ? window.api?.localModels?.list : undefined
    if (!list) return EMPTY
    const r = await list(refresh ? { refresh: true } : undefined)
    return r && Array.isArray(r.models) ? r : EMPTY
  } catch (e) {
    handleIpcSkew(e)
    return EMPTY
  }
}

/** Installed Ollama models, probed once on mount. An absent Ollama is a normal state (reachable:false), never an error. */
export function useLocalModels(): { result: LocalModelsResult; refresh: () => Promise<void> } {
  const [result, setResult] = useState<LocalModelsResult>(EMPTY)
  useEffect(() => {
    let alive = true
    void probe(false).then((r) => { if (alive) setResult(r) })
    return () => { alive = false }
  }, [])
  const refresh = useCallback(async () => { setResult(await probe(true)) }, [])
  return { result, refresh }
}

/** The one warning line for a selected local model, or null when it is ready (or not local). */
export function localModelWarning(result: LocalModelsResult, tag: string): string | null {
  if (!result.reachable) return 'Start Ollama'
  const m = result.models.find((x) => x.tag === tag)
  if (!m) return `Run: ollama pull ${tag}`
  if (m.tools === false) return 'This model cannot call tools; Claude Code needs tool calling'
  return result.contextHint
}
