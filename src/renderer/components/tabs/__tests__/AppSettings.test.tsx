// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

const { stub } = vi.hoisted(() => ({
  stub: (id: string) => () => ({ type: 'div', props: { 'data-testid': `stub-${id}` }, key: null, ref: null, $$typeof: Symbol.for('react.element') }),
}))
vi.mock('../../layout/VoiceModal', () => ({ VoiceModal: stub('voice') }))
vi.mock('../home/TerminalAppearanceCard', () => ({ TerminalAppearanceCard: stub('terminal') }))
vi.mock('../SettingsTelemetry', () => ({ SettingsTelemetry: stub('telemetry') }))
vi.mock('../SettingsRemote', () => ({ SettingsRemote: stub('remote') }))
vi.mock('../SettingsUpdates', () => ({ SettingsUpdates: stub('updates') }))
vi.mock('../SettingsOpsRetention', () => ({ SettingsOpsRetention: stub('retention') }))
vi.mock('../DataModel', () => ({ DataModel: stub('datamodel') }))
vi.mock('../../../lib/useDensity', () => ({ useDensity: () => ({ density: 'roomy', setDensity: vi.fn() }) }))

import { AppSettings } from '../AppSettings'

const HOME = '/home/bilko'
let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  ;(window as unknown as { api: unknown }).api = {
    app: { homeDir: vi.fn().mockResolvedValue(HOME) },
    loginItem: {
      status: vi.fn().mockResolvedValue({ supported: true, enabled: false, mechanism: 'xdg-autostart', starts: 'npx', entryPath: null, reason: null }),
      setEnabled: vi.fn(),
    },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: true, mtimeMs: 0 }),
      onChanged: vi.fn(() => () => {}),
      readJson: vi.fn().mockResolvedValue({ raw: '{}', data: {}, exists: true, mtimeMs: 0, parseError: null, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true, mtimeMs: 0 }),
    },
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root.render(createElement(AppSettings)); await Promise.resolve() })
})
afterEach(() => { act(() => root.unmount()); container.remove() })

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)
const select = async (key: string) => {
  const b = q(`config-rail-tab-${key}`) as HTMLButtonElement
  await act(async () => { b.click(); await Promise.resolve(); await Promise.resolve() })
}
const chips = () => Array.from(container.querySelectorAll('[data-testid="source-chip-path"]')).map((c) => c.textContent ?? '')
const type = async (value: string) => {
  const input = container.querySelector('input[type="search"]') as HTMLInputElement
  await act(async () => { input.focus(); input.dispatchEvent(new FocusEvent('focus')); await Promise.resolve(); await Promise.resolve() })
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); await Promise.resolve() })
}

describe('AppSettings', () => {
  it('renders the rail with seven pages in order', () => {
    expect(q('app-settings')).not.toBeNull()
    const rows = Array.from(container.querySelectorAll('button[data-testid^="config-rail-tab-"]'))
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(
      ['voice', 'appearance', 'telemetry', 'remote', 'updates', 'startup', 'storage'].map((k) => `config-rail-tab-${k}`),
    )
    expect(rows.map((r) => r.querySelector('[data-testid="config-rail-tab-label"]')?.textContent)).toEqual(
      ['Voice', 'Appearance', 'Telemetry', 'Web remote', 'Updates & retention', 'Startup', 'Storage map'],
    )
  })

  const cases: Array<[string, string[], string[]]> = [
    ['voice', ['stub-voice'], ['voice.json', 'desktop.json']],
    ['appearance', ['stub-terminal'], ['ui-settings-prefs.json', 'ui-chrome-prefs.json']],
    ['telemetry', ['stub-telemetry'], ['telemetry.json', 'otel.json']],
    ['remote', ['stub-remote'], ['web-remote.json']],
    ['updates', ['stub-updates', 'stub-retention'], ['updater.json', 'ops-retention.json']],
    ['storage', ['stub-datamodel'], []],
  ]
  it.each(cases)('%s mounts its view and names its files', async (key, ids, files) => {
    await select(key)
    expect(q(`app-settings-${key}`)).not.toBeNull()
    for (const id of ids) expect(q(id)).not.toBeNull()
    const got = chips()
    expect(got).toHaveLength(files.length)
    files.forEach((fname, i) => expect(got[i]).toContain(fname))
  })

  it('Startup shows the open-to-Home toggle and app-prefs.json', async () => {
    await select('startup')
    expect(chips()[0]).toContain('app-prefs.json')
    expect(q('settings-start-at-login')).not.toBeNull()
  })

  it('search finds a section and opens its page', async () => {
    await select('telemetry')
    await type('microphone')
    const row = container.querySelector('[data-testid="config-search-panel"] [role="option"]') as HTMLButtonElement
    expect(row).not.toBeNull()
    await act(async () => { row.click(); await Promise.resolve() })
    expect(q('config-rail-tab-voice')?.getAttribute('aria-selected')).toBe('true')
    expect(q('stub-voice')).not.toBeNull()
  })

  it('search shows No matches for an unknown query', async () => {
    await type('zzqqxx')
    expect(q('config-search-empty')).not.toBeNull()
  })
})
