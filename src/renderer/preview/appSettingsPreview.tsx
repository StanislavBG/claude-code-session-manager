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
    getDevicePref: ok({ selectedDeviceId: 'mic-usb', selectedLabel: 'USB Microphone', schemaVersion: 1 }),
  },
  otel: {
    getConfig: ok({ enabled: false, endpoint: 'http://localhost:4318', headers: '', serviceName: 'claude-code', includeContent: false, schemaVersion: 1 }),
    status: ok({ enabled: false, initialized: false, error: null, includeContent: false }),
    configPath: ok(`${HOME}/.config/session-manager/otel.json`),
  },
  telemetry: {
    getConfig: ok({
      enabled: true, installId: '3f2a9c1e-0b7d-4e55-9a10-6c2d8e4f7b21', endpoint: 'https://bilko.run/api/telemetry',
      noticeAckedAt: '2026-12-01T17:00:00.000Z', lastMachineReportAt: '2026-12-16T17:00:00.000Z',
      lastMachineReportVersion: '0.148.0', lastDailyFlushAt: '2026-12-17T08:00:00.000Z', schemaVersion: 1,
    }),
    status: ok({
      pendingCount: 3, sentCount: 412, dedupedAppends: 7, evictedCount: 0, disabledForProcess: false,
      consecutiveFailures: 0, backoffUntil: 0, profileBuildCount: 2, lastError: null,
      lastFlushAt: Date.parse('2026-12-17T08:00:00.000Z'), lastFlushReason: 'daily',
    }),
    recentRecords: ok([]),
  },
  updater: {
    status: ok({ state: 'idle', current: '0.148.0', latest: '0.148.0', progress: null, error: null, busyReason: null, lastCheckedAt: Date.parse('2026-12-17T08:00:00.000Z'), enabled: true }),
    onStatus: unsub,
  },
  opsRetention: {
    get: ok({ runLogs: { maxAgeDays: 30, keepPerSlug: 20 }, runsArchiveDays: 90, auditLogMonths: 12, reservedMarkersKeep: 5000 }),
    set: ok({ runLogs: { maxAgeDays: 30, keepPerSlug: 20 }, runsArchiveDays: 90, auditLogMonths: 12, reservedMarkersKeep: 5000 }),
    preview: ok({ runLogs: { files: 214, bytes: 48_234_496 }, runsArchive: { entries: 37, bytes: 12_582_912 }, tmp: { files: 9, bytes: 1_048_576 } }),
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
Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
  enumerateDevices: async () => [
    { deviceId: 'default', groupId: 'g0', kind: 'audioinput', label: 'Default', toJSON: () => ({}) },
    { deviceId: 'mic-usb', groupId: 'g1', kind: 'audioinput', label: 'USB Microphone', toJSON: () => ({}) },
    { deviceId: 'mic-built-in', groupId: 'g2', kind: 'audioinput', label: 'Built-in Audio Analog Stereo', toJSON: () => ({}) },
  ],
  addEventListener: () => {},
  removeEventListener: () => {},
} })
;(window as unknown as { api: unknown }).api = new Proxy({}, { get: (_t, p: string) => ns(p) })

const tab = new URLSearchParams(location.search).get('tab') ?? 'voice'
useLayout.getState().openPanel('app-settings', tab)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <div style={{ width: '100vw', height: '100vh' }}>
    <AppSettings />
  </div>,
)
