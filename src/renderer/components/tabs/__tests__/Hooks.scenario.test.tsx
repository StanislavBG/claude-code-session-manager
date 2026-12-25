// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act } from 'react-dom/test-utils'
import { Hooks } from '../Hooks'
import { useConfig, type FileState } from '../../../state/config'
import { useToast } from '../../../state/toast'
import { HOME, useNavfaceHarness, clickViewTab } from './_navfaceHarness'

const USER_PATH = `${HOME}/.claude/settings.json`

function installWindowApiMock() {
  const api = {
    claudeConfig: { patch: vi.fn().mockResolvedValue({ ok: true, path: '', data: {} }) },
    app: { homeDir: vi.fn().mockResolvedValue(HOME) },
    config: {
      readJson: vi.fn().mockImplementation(() => new Promise(() => {})),
      readText: vi.fn().mockImplementation(() => new Promise(() => {})),
      writeJson: vi.fn().mockResolvedValue({ ok: true, mtimeMs: 0 }),
      writeText: vi.fn().mockResolvedValue({ ok: true, mtimeMs: 0 }),
      listDir: vi.fn().mockResolvedValue({ ok: true, error: null, entries: [] }),
      exists: vi.fn().mockResolvedValue(true),
      watch: vi.fn(),
      unwatch: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return api
}

function fileState(path: string, raw: string): FileState {
  return {
    path,
    diskRaw: raw,
    draftRaw: raw,
    diskData: null,
    exists: true,
    parseError: null,
    loadError: null,
    mtimeMs: 0,
    dirty: false,
    busy: false,
    lastSavedAt: null,
  }
}

function seedDrafts(drafts: Record<string, string>) {
  const setDraft = vi.fn()
  const saveJson = vi.fn().mockResolvedValue({ ok: true })
  useConfig.setState({
    files: Object.fromEntries(Object.entries(drafts).map(([p, raw]) => [p, fileState(p, raw)])),
    watchRefs: {},
    setDraft,
    saveJson,
    loadJson: vi.fn().mockResolvedValue(undefined),
    watchFile: vi.fn(),
    unwatchFile: vi.fn(),
  })
  const patch = (window as unknown as { api: { claudeConfig: { patch: ReturnType<typeof vi.fn> } } }).api.claudeConfig.patch
  return { setDraft: patch, saveJson }
}

const click = (el: Element | undefined | null) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })

const buttonByText = (el: HTMLElement, text: string) =>
  Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.trim() === text)

const errorToasts = () => useToast.getState().toasts.filter((t) => t.kind === 'error')

describe('Hooks no-clobber on bad draft', () => {
  const { mount } = useNavfaceHarness(Hooks, installWindowApiMock)

  beforeEach(() => {
    useToast.setState({ toasts: [] })
  })

  async function openEvents(drafts: Record<string, string>) {
    const mocks = seedDrafts(drafts)
    const el = await mount()
    await act(async () => {
      clickViewTab(el, 'Events')
      await Promise.resolve()
    })
    return { el, ...mocks }
  }

  it.each([
    ['unparseable JSON', '{ "model": "opus", "hooks": { '],
    ['array', '[1, 2]'],
  ])('%s draft: controls disabled, error shown, no setDraft', async (_n, raw) => {
    const { el, setDraft, saveJson } = await openEvents({ [USER_PATH]: raw })
    expect(el.textContent).toMatch(/invalid JSON/i)
    expect(buttonByText(el, '+ add group')?.disabled).toBe(true)
    await click(buttonByText(el, '+ add group'))
    expect(setDraft).not.toHaveBeenCalled()
    expect(saveJson).not.toHaveBeenCalled()
  })

  it('valid draft patches only hooks.<event> when adding a group', async () => {
    const original = {
      permissions: { allow: ['Read(*)'] },
      env: { FOO: 'bar' },
      model: 'opus',
    }
    const { el, setDraft } = await openEvents({ [USER_PATH]: JSON.stringify(original, null, 2) })
    const add = buttonByText(el, '+ add group')
    expect(add?.disabled).toBe(false)
    await click(add)
    expect(setDraft).toHaveBeenCalledTimes(1)
    expect(setDraft).toHaveBeenCalledWith({
      fileId: 'settings',
      scope: 'user',
      cwd: null,
      keyPath: ['hooks', 'PreToolUse'],
      value: [{ matcher: '', hooks: [{ type: 'command', command: '' }] }],
    })
    expect(errorToasts()).toHaveLength(0)
  })
})

describe('Hooks timeout field (seconds)', () => {
  const { mount } = useNavfaceHarness(Hooks, installWindowApiMock)

  async function openRule() {
    const raw = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'echo hi' }] }] } })
    const mocks = seedDrafts({ [USER_PATH]: raw })
    const el = await mount()
    await act(async () => {
      clickViewTab(el, 'Events')
      await Promise.resolve()
    })
    const input = el.querySelector('input[aria-label="timeout (seconds)"]') as HTMLInputElement
    return { el, input, ...mocks }
  }

  const type = (input: HTMLInputElement, v: string) =>
    act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      set.call(input, v)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })

  it('labels seconds, shows the schema default, and writes a valid value', async () => {
    const { el, input, setDraft } = await openRule()
    expect(input).toBeTruthy()
    expect(input.placeholder).toBe('600 (seconds)')
    expect(el.textContent).not.toMatch(/timeout ms/i)
    await type(input, '45')
    expect(setDraft).not.toHaveBeenCalled()
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await Promise.resolve()
    })
    const last = setDraft.mock.calls.at(-1)![0] as { keyPath: string[]; value: Array<{ hooks: Array<{ timeout: number }> }> }
    expect(last.keyPath).toEqual(['hooks', 'PreToolUse'])
    expect(last.value[0].hooks[0].timeout).toBe(45)
  })

  it.each(['0', '-5', '1.5'])('rejects %s with an inline error and no write', async (v) => {
    const { el, input, setDraft } = await openRule()
    await type(input, v)
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await Promise.resolve()
    })
    expect(setDraft).not.toHaveBeenCalled()
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/positive whole number/i)
  })
})

describe('Hooks counts', () => {
  const { mount } = useNavfaceHarness(Hooks, installWindowApiMock)

  async function openEvents(hooks: Record<string, unknown>) {
    seedDrafts({ [USER_PATH]: JSON.stringify({ hooks }) })
    const el = await mount()
    await act(async () => {
      clickViewTab(el, 'Events')
      await Promise.resolve()
    })
    return el
  }

  const eventCount = (el: HTMLElement, ev: string) => {
    const name = Array.from(el.querySelectorAll('button span')).find((s) => s.textContent === ev)
    expect(name).toBeTruthy()
    return name!.nextElementSibling?.textContent ?? null
  }

  const rules = (n: number) => ({ matcher: '', hooks: Array.from({ length: n }, () => ({ type: 'command', command: 'echo hi' })) })

  it('an event whose value is not a list shows an error and cannot be edited', async () => {
    const el = await openEvents({ PreToolUse: { matcher: 'Bash' } })
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/PreToolUse is not a list/)
    expect(buttonByText(el, '+ add group')?.disabled).toBe(true)
  })

  it('counts the hooks of each event and of all unknown events', async () => {
    const el = await openEvents({
      PreToolUse: [rules(2), rules(1)],
      Stop: [rules(1)],
      PreBash: [rules(1), rules(1)],
      hooks: [rules(3)],
    })
    expect(eventCount(el, 'PreToolUse')).toBe('3')
    expect(eventCount(el, 'Stop')).toBe('1')
    expect(eventCount(el, 'SessionEnd')).toBeNull()
    expect(el.textContent).toContain('5 hook(s) configured under unknown event names: PreBash, hooks')
  })

  it('counts 0 for an event whose value is not a list, even an unknown event named hooks', async () => {
    const el = await openEvents({
      Stop: 'not a list',
      SessionEnd: { a: [rules(1)] },
      PreBash: [rules(1)],
      OldEvent: 7,
      hooks: { a: [rules(4)] },
    })
    expect(eventCount(el, 'Stop')).toBeNull()
    expect(eventCount(el, 'SessionEnd')).toBeNull()
    expect(el.textContent).toContain('1 hook(s) configured under unknown event names: PreBash, OldEvent, hooks')
  })
})
