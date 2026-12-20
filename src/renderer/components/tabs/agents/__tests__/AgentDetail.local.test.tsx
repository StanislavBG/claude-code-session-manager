// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ModelSelect } from '../AgentDetail'

vi.mock('../../../../lib/useModelCatalog', () => ({ useModelCatalog: () => ({ catalog: null, loading: false, degraded: false, refresh: async () => {} }) }))

let root: Root | null = null
let host: HTMLDivElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); delete (window as any).api })

describe('persona model field local models', () => {
  it('offers ollama:<tag> and saves it as the model value', async () => {
    ;(window as any).api = { localModels: { list: vi.fn().mockResolvedValue({ reachable: true, version: null, baseUrl: '', contextHint: null, models: [{ tag: 'gemma3', id: 'ollama:gemma3', sizeBytes: null, tools: true, contextLength: null, loadedContext: null }] }) } }
    const onChange = vi.fn()
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
    await act(async () => { root!.render(<ModelSelect value="inherit" onChange={onChange} />) })
    await act(async () => { await Promise.resolve() })
    const sel = host.querySelector('select[data-testid="model-select"]') as HTMLSelectElement
    expect(Array.from(sel.options).map((o) => o.value)).toContain('ollama:gemma3')
    act(() => { sel.value = 'ollama:gemma3'; sel.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(onChange).toHaveBeenCalledWith('ollama:gemma3')
  })
})
