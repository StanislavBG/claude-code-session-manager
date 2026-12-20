// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { NewEpicCard } from '../NewEpicCard'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessions } from '../../../state/sessions'
import { useConfig } from '../../../state/config'
import type { AgentPersona } from '../../../../preload/api'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

vi.mock('../../../lib/useLocalModels', () => ({
  useLocalModels: () => ({
    result: {
      reachable: true, version: '0.5.0', baseUrl: 'http://127.0.0.1:11434', contextHint: null,
      models: [{ tag: 'gpt-oss:20b' }, { tag: 'gemma3:4b' }],
    },
    refresh: async () => {},
  }),
}))

vi.mock('../../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({
    projects: [{ cwd: '/home/bilko/Projects/alpha', name: 'alpha', encoded: '-a', encodedIds: ['-a'], sessionCount: 0, sizeBytes: 0, lastSession: 0, details: {} }],
    rows: [], enriched: {}, loading: false, resolving: false,
  }),
}))

const DOCS = 'https://opencode.ai/docs/providers/'
const architect: AgentPersona = { name: 'architect', description: 'plans', tools: [], model: null, effort: null, color: null, tags: ['feature'], projects: [], action: null, actionLabel: null, path: '/a.md', body: '', shadowedIn: [] }
const row = (id: string) => ({ id, label: id, installed: true, path: `/usr/bin/${id}`, version: '1', install: null, docs: 'https://x', login: null })
const shellOpen = vi.fn(async () => {})

let container: HTMLDivElement | null = null
let root: Root | null = null
const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const click = (n: Element) => act(() => { n.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
function setNativeValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  shellOpen.mockClear()
  usePromptSessions.setState({ sessions: {}, events: {} })
  useSessions.setState({ tabs: [], activeTabId: null })
  useConfig.setState({ files: {}, watchRefs: {} })
  ;(window as unknown as { api: unknown }).api = {
    agents: {
      listPersonas: vi.fn().mockResolvedValue([architect]),
      getPersonaBody: vi.fn().mockResolvedValue(null),
      resolveModelInfo: vi.fn().mockResolvedValue({ agentType: 'architect', modelAlias: null, modelSource: 'fallback', resolvedModelId: null, resolvedFrom: null, effortEnvReachable: false, personaEffort: null, personaEffortSource: null }),
    },
    app: {
      homeDir: vi.fn().mockResolvedValue('/home/bilko'),
      gitBranch: vi.fn().mockResolvedValue('main'),
      delegationReadiness: vi.fn().mockResolvedValue({ ok: true, checks: [] }),
    },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: false, text: '', mtimeMs: 0, error: null }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true }),
      watch: vi.fn(), unwatch: vi.fn(),
      listDir: vi.fn().mockResolvedValue({ ok: true, entries: [], error: null }),
      exists: vi.fn().mockResolvedValue(false),
    },
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn(), listRestorable: vi.fn().mockResolvedValue({ sessions: [], hiddenClaimed: 0, scanned: 0, truncated: false }) },
    agentCli: { detect: vi.fn(async () => [row('codex'), row('opencode'), row('gemini')]) },
    shell: { open: shellOpen },
  }
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

async function mountWithCli(cli: string) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />))
  await act(async () => {})
  click(q('new-epic-flip-to-grounding')!)
  await act(async () => {})
  click(q(`new-epic-agent-cli-option-${cli}`)!)
  await act(async () => {})
}
const options = () => Array.from(container!.querySelectorAll('[data-testid="new-epic-agent-cli-local-models"] option')).map((o) => (o as HTMLOptionElement).value)

describe('NewEpicCard agent-CLI local model suggestions', () => {
  it('opencode suggests ollama/<tag>', async () => {
    await mountWithCli('opencode')
    expect(options()).toEqual(['ollama/gpt-oss:20b', 'ollama/gemma3:4b'])
    expect(q('new-epic-agent-cli-model')!.getAttribute('list')).toBe('new-epic-agent-cli-local-models')
  })

  it('codex suggests ollama:<tag>', async () => {
    await mountWithCli('codex')
    expect(options()).toEqual(['ollama:gpt-oss:20b', 'ollama:gemma3:4b'])
  })

  it('gemini gets no suggestions', async () => {
    await mountWithCli('gemini')
    expect(q('new-epic-agent-cli-model')).not.toBeNull()
    expect(q('new-epic-agent-cli-local-models')).toBeNull()
  })

  it('an OpenCode ollama/ model shows the provider hint whose link opens the docs', async () => {
    await mountWithCli('opencode')
    expect(q('new-epic-agent-cli-ollama-hint')).toBeNull()
    act(() => setNativeValue(q('new-epic-agent-cli-model') as HTMLInputElement, 'ollama/x:1'))
    expect(q('new-epic-agent-cli-ollama-hint')!.textContent).toContain('OpenCode needs an Ollama provider in ~/.config/opencode/opencode.json')
    expect((q('new-epic-agent-cli-model') as HTMLInputElement).value).toBe('ollama/x:1')
    click(q('new-epic-agent-cli-ollama-docs')!)
    expect(shellOpen).toHaveBeenCalledWith({ as: 'external', url: DOCS })
  })
})
