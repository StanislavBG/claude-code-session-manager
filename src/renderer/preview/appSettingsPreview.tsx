// Dev-only browser harness for App Settings: mounts the real AppSettings against a fixture
// `window.api`. Served by the Vite dev server only (not a build input).
// Driven by scripts/app-settings-shots.mjs. Query: ?tab=voice|appearance|telemetry|remote|updates|startup|storage
import ReactDOM from 'react-dom/client'
import { AppSettings } from '../components/tabs/AppSettings'
import { useLayout } from '../state/layout'
import '../styles.css'

const HOME = '/home/dev'
const ok = <T,>(v: T) => async () => v
const unsub = () => () => {}

const overrides: Record<string, Record<string, unknown>> = {
  voice: {
    getEngineStatus: ok({ engine: 'moonshine', installed: false, downloading: false }),
    getHotkeyConfig: ok({ accelerator: 'CommandOrControl+Shift+Space', mode: 'hold' }),
    onHotkeyConfigChanged: unsub,
    onEngineProgress: unsub,
  },
  app: { homeDir: ok(HOME) },
  loginItem: { status: ok({ openAtLogin: false, supported: true }) },
  config: { readJson: ok(null), readText: ok(''), onChanged: unsub },
  desktop: {
    status: ok({ ok: true, installed: true, tag: 'v0.3.0', modes: ['dry-run', 'guide', 'background'] }),
    getSettings: ok({ ok: true, settings: { enabled: true, provider: 'ollama:qwen3-vl:4b-instruct', defaultMode: 'guide' } }),
  },
}

// Fallback only: promise-style calls resolve undefined, on* calls return a no-op unsubscribe.
const noop = (prop: string) => (prop.startsWith('on') ? unsub : async () => undefined)
const ns = (name: string) => new Proxy(overrides[name] ?? {}, { get: (t, p: string) => (p in t ? t[p] : noop(p)) })
;(window as unknown as { api: unknown }).api = new Proxy({}, { get: (_t, p: string) => ns(p) })

const tab = new URLSearchParams(location.search).get('tab') ?? 'voice'
useLayout.getState().openPanel('app-settings', tab)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <div style={{ width: '100vw', height: '100vh' }}>
    <AppSettings />
  </div>,
)
