import { useCallback, useEffect, useState } from 'react'
import { ClaudeConfigShell } from '../claudeConfig/ClaudeConfigShell'
import { useConfigSearch, type ConfigTabSpec } from '../claudeConfig/configShared'
import type { ConfigSearchItem } from '../../lib/configSearch'
import { LEARNING_CONTENT } from '../learningContent'
import { SourceChip } from '../ui/SourceChip'
import { Toggle } from '../ui/Toggle'
import { Choice } from '../ui/Choice'
import { VoiceModal } from '../layout/VoiceModal'
import { TerminalAppearanceCard } from './home/TerminalAppearanceCard'
import { SettingsTelemetry } from './SettingsTelemetry'
import { SettingsRemote } from './SettingsRemote'
import { SettingsUpdates } from './SettingsUpdates'
import { SettingsStartAtLogin } from './SettingsStartAtLogin'
import { SettingsOpsRetention } from './SettingsOpsRetention'
import { DataModel } from './DataModel'
import { useDensity } from '../../lib/useDensity'
import { useHomeDir } from '../../lib/useHomeDir'
import { readAppPrefs, writeAppPrefs, APP_PREFS_FILE } from '../../lib/appPrefs'
import { UI_SETTINGS_PREFS_FILE } from '../../lib/uiSettingsPrefs'
import { usePanelTabHint } from '../../state/layout'
import { toast } from '../../state/toast'

const TAB_KEYS = ['voice', 'appearance', 'telemetry', 'remote', 'updates', 'startup', 'storage'] as const
type TabKey = (typeof TAB_KEYS)[number]

const TABS: ReadonlyArray<ConfigTabSpec<TabKey>> = [
  { key: 'voice', label: 'Voice', icon: 'mic' },
  { key: 'appearance', label: 'Appearance', icon: 'eye' },
  { key: 'telemetry', label: 'Telemetry', icon: 'usage' },
  { key: 'remote', label: 'Web remote', icon: 'wifi' },
  { key: 'updates', label: 'Updates & retention', icon: 'reload' },
  { key: 'startup', label: 'Startup', icon: 'play' },
  { key: 'storage', label: 'Storage map', icon: 'folder' },
]

type Item = ConfigSearchItem<TabKey>
const item = (tab: TabKey, slug: string, title: string, keywords: string[] = []): Item => ({
  tab,
  id: `${tab}:${slug}`,
  title,
  detail: TABS.find((t) => t.key === tab)?.label,
  keywords,
})

/** Static search index: each page plus its main sections. */
const APP_SETTINGS_SEARCH_ITEMS: Item[] = [
  ...TABS.map((t) => item(t.key, 'page', t.label, ['page'])),
  item('voice', 'microphone', 'Microphone', ['mic', 'input device', 'voice']),
  item('voice', 'push-to-talk', 'Push-to-talk', ['hotkey', 'ptt', 'shortcut']),
  item('voice', 'desktop-control', 'Desktop control', ['desktop.json', 'computer']),
  item('voice', 'tts', 'Text-to-speech', ['speak', 'tts']),
  item('appearance', 'terminal', 'Terminal appearance', ['font', 'theme']),
  item('appearance', 'density', 'Density', ['compact', 'roomy', 'spacing']),
  item('telemetry', 'telemetry', 'Telemetry', ['anonymous', 'usage', 'otel']),
  item('remote', 'relay', 'Relay', ['bilko.run', 'phone', 'web remote']),
  item('updates', 'updates', 'Updates', ['version', 'updater']),
  item('updates', 'retention', 'Ops retention', ['retention', 'cleanup', 'prune']),
  item('startup', 'open-home', 'Open to Home on launch', ['launch', 'startup']),
  item('startup', 'login', 'Start at login', ['login', 'autostart', 'boot']),
  item('storage', 'storage', 'Storage map', ['paths', 'data', 'erd']),
]
const loadAppSettingsSearch = async () => APP_SETTINGS_SEARCH_ITEMS

const DENSITY_LABELS = { compact: 'Compact', roomy: 'Roomy' }
const SM_DIR = '.claude/session-manager'

function Chips({ files }: { files: Array<{ path: string; keyPath?: string[] }> }) {
  const home = useHomeDir()
  return (
    <div className="flex flex-wrap gap-2 px-4 pt-3" data-testid="app-settings-chips">
      {files.map((f) => {
        // Chip paths must be absolute for config.readText; expand a leading ~.
        const abs = f.path.startsWith('~/') ? (home ? home + f.path.slice(1) : null) : f.path
        return abs ? <SourceChip key={f.path} path={abs} keyPath={f.keyPath} /> : null
      })}
    </div>
  )
}

function Startup() {
  const [openHome, setOpenHome] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let alive = true
    readAppPrefs().then((p) => { if (alive) setOpenHome(p.openToHomeOnLaunch === true) })
    return () => { alive = false }
  }, [])
  const toggle = async (value: boolean) => {
    setOpenHome(value)
    setSaving(true)
    try {
      await writeAppPrefs({ openToHomeOnLaunch: value })
    } catch {
      setOpenHome(!value)
      toast.error('Failed to save "Open to Home on launch" — try again.')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="p-4 max-w-3xl space-y-3 text-sm">
      <Toggle checked={openHome} onChange={toggle} disabled={saving} label="Open to Home on launch" />
      <SettingsStartAtLogin />
    </div>
  )
}

function Appearance() {
  const { density, setDensity } = useDensity()
  return (
    <div className="p-4 max-w-3xl space-y-5 text-sm">
      <TerminalAppearanceCard />
      <section className="border border-line rounded p-3 space-y-1">
        <span className="text-fg-dim text-xs">Density</span>
        <Choice
          options={['compact', 'roomy']}
          value={density}
          onChange={(v) => setDensity(v as 'compact' | 'roomy')}
          labels={DENSITY_LABELS}
        />
        <span className="text-fg-faint text-[11px]">
          Compact tightens spacing across the app&apos;s chrome; Roomy is the default.
        </span>
      </section>
    </div>
  )
}

const f = (name: string, keyPath?: string[]) => ({ path: `~/${SM_DIR}/${name}`, keyPath })

const CHIPS: Record<TabKey, Array<{ path: string; keyPath?: string[] }>> = {
  voice: [f('voice.json'), f('desktop.json')],
  appearance: [{ path: UI_SETTINGS_PREFS_FILE, keyPath: ['terminal'] }, f('ui-chrome-prefs.json')],
  telemetry: [f('telemetry.json'), f('otel.json')],
  remote: [f('web-remote.json')],
  updates: [f('updater.json'), f('ops-retention.json')],
  startup: [{ path: APP_PREFS_FILE, keyPath: ['openToHomeOnLaunch'] }],
  storage: [],
}

/** Session Manager's own settings — one page, one tab per owning file. */
export function AppSettings() {
  const [tab, setTab] = useState<TabKey>('voice')
  usePanelTabHint('app-settings', (t) => {
    if (TABS.some((x) => x.key === t)) setTab(t as TabKey)
  })
  const choose = useCallback((it: Item) => setTab(it.tab), [])
  const search = useConfigSearch<TabKey>({
    load: loadAppSettingsSearch,
    loadKey: 'app-settings',
    onChoose: choose,
    tabOrder: TAB_KEYS,
  })
  return (
    <ClaudeConfigShell
      testId="app-settings"
      eyebrow="Session Manager"
      title="App Settings"
      scopePath="~/.claude/session-manager"
      tabs={TABS}
      activeKey={tab}
      onSelect={setTab}
      search={search}
      searchLabel="Search settings"
      railLabel="Settings"
      learn={LEARNING_CONTENT['app-settings']}
    >
    <div className="flex flex-col h-full min-h-0">
      <Chips files={CHIPS[tab]} />
      <div className="flex-1 min-h-0 overflow-auto" data-testid={`app-settings-${tab}`}>
        {tab === 'voice' && <VoiceModal open={true} onClose={() => {}} variant="page" />}
        {tab === 'appearance' && <Appearance />}
        {tab === 'telemetry' && <SettingsTelemetry />}
        {tab === 'remote' && <SettingsRemote />}
        {tab === 'updates' && (
          <div className="p-4 max-w-3xl space-y-5">
            <SettingsUpdates />
            <SettingsOpsRetention />
          </div>
        )}
        {tab === 'startup' && <Startup />}
        {tab === 'storage' && <DataModel />}
      </div>
    </div>
    </ClaudeConfigShell>
  )
}
