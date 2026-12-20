// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicRuntimeOverride } from '../EpicRuntimeOverride'
import type { LocalModelsResult } from '../../../../preload/api'

vi.mock('../../../lib/useModelCatalog', () => ({ useModelCatalog: () => ({ catalog: null }) }))

const model = (tag: string, tools: boolean | null) => ({ tag, id: `ollama:${tag}`, sizeBytes: null, tools, contextLength: null, loadedContext: null })
const ok = (over: Partial<LocalModelsResult> = {}): LocalModelsResult => ({
  reachable: true, version: '0.9', baseUrl: 'http://127.0.0.1:11434', models: [model('gemma3:12b', true), model('tiny', false)], contextHint: null, ...over,
})

let root: Root | null = null
let host: HTMLDivElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null; delete (window as any).api })

async function mount(value: string, list: unknown, onModel = vi.fn()) {
  ;(window as any).api = list === undefined ? {} : { localModels: { list } }
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  await act(async () => {
    root!.render(<EpicRuntimeOverride cwd={null} personaModel={null} personaEffort={null} model={value} effort="" onModel={onModel} onEffort={() => {}} />)
  })
  await act(async () => { await Promise.resolve() })
  return onModel
}
const buttons = () => Array.from(host!.querySelectorAll('[data-testid="new-epic-model-override"] button')).map((b) => b.textContent)
const warning = () => host!.querySelector('[data-testid="new-epic-local-model-warning"]')?.textContent ?? null

describe('EpicRuntimeOverride local models', () => {
  it('lists installed models after the aliases and selects one', async () => {
    const onModel = await mount('', vi.fn().mockResolvedValue(ok()))
    const b = buttons()
    expect(b.indexOf('ollama:gemma3:12b')).toBeGreaterThan(b.indexOf('sonnet'))
    const btn = Array.from(host!.querySelectorAll('button')).find((x) => x.textContent === 'ollama:gemma3:12b')!
    act(() => btn.click())
    expect(onModel).toHaveBeenCalledWith('ollama:gemma3:12b')
    expect(warning()).toBeNull()
  })
  it('keeps a selected but missing model listed, with a pull hint', async () => {
    await mount('ollama:qwen3', vi.fn().mockResolvedValue(ok()))
    expect(buttons()).toContain('ollama:qwen3')
    expect(warning()).toBe('Run: ollama pull qwen3')
  })
  it('warns Start Ollama when unreachable or absent api, no throw on rejection', async () => {
    await mount('ollama:gemma3:12b', vi.fn().mockRejectedValue(new Error('x')))
    expect(warning()).toBe('Start Ollama')
    act(() => root?.unmount()); host?.remove()
    await mount('ollama:gemma3:12b', undefined)
    expect(warning()).toBe('Start Ollama')
  })
  it('warns on no tools, then context hint', async () => {
    await mount('ollama:tiny', vi.fn().mockResolvedValue(ok()))
    expect(warning()).toBe('This model cannot call tools; Claude Code needs tool calling')
    act(() => root?.unmount()); host?.remove()
    await mount('ollama:gemma3:12b', vi.fn().mockResolvedValue(ok({ contextHint: 'Raise OLLAMA_CONTEXT_LENGTH' })))
    expect(warning()).toBe('Raise OLLAMA_CONTEXT_LENGTH')
  })
  it('no warning for a Claude alias', async () => {
    await mount('sonnet', vi.fn().mockResolvedValue(ok({ reachable: false, models: [] })))
    expect(warning()).toBeNull()
  })
})
