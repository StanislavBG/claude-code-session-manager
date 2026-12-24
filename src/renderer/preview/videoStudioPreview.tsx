// Dev-only browser harness for the Project Home Video Studio: mounts the real VideosPane (and so the
// studio) against a fixture `window.api`. Served by the Vite dev server only (not a build input).
// Driven by scripts/video-studio-shots.mjs. Query: ?review=none|waiting|approved|building|failed
import ReactDOM from 'react-dom/client'
import { VideosPane } from '../components/tabs/projecthome/projectpages/VideosPane'
import type { ProjectVideoEntry } from '../lib/projectPages/useProjectPagesOutput'
import type { Macro, MacroJobStatus, VideoReview, VoiceLibraryEntry } from '../../preload/api'
import '../styles.css'

const CWD = '/home/dev/Projects/session-manager'
const q = new URLSearchParams(location.search)
const reviewMode = q.get('review') ?? 'waiting'
const NOW = Date.now()
const iso = (agoMin: number) => new Date(NOW - agoMin * 60_000).toISOString()

const SCRIPT = {
  contract: 'video-script/v1',
  claims: [
    { id: 'c1', text: 'Session Manager runs Claude Code sessions side by side, one tab per project.', source: 'README.md', ref: '## What it is' },
    { id: 'c2', text: 'The scheduler runs queued PRDs as headless jobs while you work.', source: 'session-manager-operations/scheduler/README.md', ref: 'Overview' },
    { id: 'c3', text: 'Every job runs in its own git worktree, so your checkout stays clean.', source: 'AGENTS.md', ref: 'Domain model' },
    { id: 'c4', text: 'Install is one line: npx claude-code-session-manager.', source: 'README.md', ref: '## Install' },
  ],
  lines: [
    { id: 'l1', text: 'Ten Claude sessions. One window.', claimId: 'c1', keystone: 'Hook', seconds: 2.4 },
    { id: 'l2', text: 'Juggling terminals for every project gets old fast — you lose track of what is running where.', claimId: null, keystone: 'Problem', seconds: 6.4 },
    { id: 'l3', text: 'Session Manager gives each project its own tab, with every session one click away.', claimId: 'c1', keystone: 'Reveal', seconds: 5.6 },
    { id: 'l4', text: 'Queue the work and the scheduler runs it in the background while you keep going.', claimId: 'c2', keystone: 'Scheduler', seconds: 5.6 },
    { id: 'l5', text: 'Each job gets its own worktree, so nothing touches your checkout.', claimId: 'c3', keystone: 'Scheduler', seconds: 4.4 },
    { id: 'l6', text: 'Try it now: npx claude-code-session-manager.', claimId: 'c4', keystone: 'Close', seconds: 3.2 },
  ],
}

const svg = (bg: string, fg: string, text: string, font = 'Georgia') =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${bg}"/><text x="320" y="190" font-family="${font}" font-size="40" text-anchor="middle" fill="${fg}">${text}</text></svg>`,
  )}`

/** A tall contact sheet like the builder's: a 3-column grid of labelled frames. */
const contactSheet = () => {
  const frames = Array.from({ length: 15 }, (_, i) => {
    const x = 30 + (i % 3) * 950
    const y = 30 + Math.floor(i / 3) * 564
    return `<rect x="${x}" y="${y}" width="920" height="534" fill="${i % 2 ? '#fbf6ec' : '#1c1612'}"/><text x="${x + 460}" y="${y + 285}" font-family="Georgia" font-size="56" text-anchor="middle" fill="${i % 2 ? '#1c1612' : '#fbf6ec'}">Frame ${i + 1}</text>`
  }).join('')
  return `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="2880" height="2850"><rect width="2880" height="2850" fill="#d9cfbd"/>${frames}</svg>`)}`
}

function entry(id: string, title: string, style: string, kind: 'project-demo' | 'tiktok' | 'feature', lengthS: number, ago: number): ProjectVideoEntry {
  return {
    id,
    path: `${CWD}/session-manager-operations/project-pages/videos/${id}/index.html`,
    mtimeMs: NOW - ago * 60_000,
    error: null,
    exports: { mp4: null, poster: null },
    meta: {
      id, title, kind, style, lengthS, createdAt: iso(ago), character: null, aspect: '16:9',
      sources: [{ claim: SCRIPT.claims[0].text, source: 'README.md', ref: '## What it is' }],
      report: { lufs: -16, truePeakDb: -1.2, speechS: lengthS - 3, readingGrade: 6.1, checks: [{ id: 'claims', ok: true, detail: 'Every line traces to a claim' }], bytes: 120000 },
      macroVersion: 3, seedVersion: 2, model: 'claude-opus-5-5', effort: 'medium',
    },
  } as ProjectVideoEntry
}

const ENTRIES: ProjectVideoEntry[] = [
  entry('product-tour', 'Product tour', 'Professional', 'project-demo', 60, 60 * 26),
  entry('scheduler-spotlight', 'Scheduler spotlight', 'Kinetic typography', 'feature', 30, 60 * 50),
  entry('worktrees-explained', 'Worktrees, explained', 'Animated whiteboard', 'project-demo', 60, 60 * 90),
  entry('ten-sessions', 'Ten sessions, one window', 'Fun', 'tiktok', 30, 60 * 120),
]

const ENTRY_ID = 'one-window-demo'
function review(): VideoReview[] {
  if (reviewMode === 'none') return []
  const dispatch = {
    entryId: ENTRY_ID, macroId: 'builtin-demo-video', epicId: 'epic-123', slug: 'demo-video-1',
    stage: reviewMode === 'waiting' ? 'review' : 'final', inputValues: {}, extraInstructions: 'Video kind: Project demo', dispatchedAt: iso(12),
  }
  const material = {
    entryId: ENTRY_ID,
    text: JSON.stringify(SCRIPT),
    images: [
      { name: 'contact-sheet.png', path: contactSheet() },
      { name: 'image-1.png', path: svg('#1c1612', '#fbf6ec', 'Ten sessions.') },
      { name: 'image-2.png', path: svg('#fbf6ec', '#1c1612', 'One window.') },
    ],
    savedAt: iso(8),
  }
  const approved = { entryId: ENTRY_ID, decision: 'approve' as const, at: '2026-12-10 18:42 PST', decidedAt: iso(4) }
  const job =
    reviewMode === 'building'
      ? { slug: 'demo-video-2', state: 'running' as const, status: 'running', reason: null }
      : reviewMode === 'failed'
        ? { slug: 'demo-video-2', state: 'failed' as const, status: 'failed', reason: 'Voice timing: line 2 needs a 1.4× speed-up (max 1.2×). Trim it or raise the length.' }
        : null
  return [
    {
      entryId: ENTRY_ID,
      dispatch,
      status: reviewMode === 'waiting' ? 'waiting' : reviewMode === 'approved' ? 'approved' : 'building',
      material,
      decision: reviewMode === 'waiting' ? null : approved,
      job,
      canRetry: reviewMode === 'failed',
    } as VideoReview,
  ]
}

const VOICES: VoiceLibraryEntry[] = [
  { id: 'af_heart', label: 'Heart', engine: 'kokoro', scope: 'builtin', approved: true, pinOk: true },
  { id: 'am_michael', label: 'Michael', engine: 'kokoro', scope: 'builtin', approved: true, pinOk: true },
  { id: 'bilko-narrator', label: 'Bilko narrator', engine: 'kokoro', scope: 'project', approved: false, pinOk: false },
].map((v) => ({ voice: {}, sampleText: 'Hello there.', licence: 'Apache-2.0', heavy: false, lastPreview: null, inLane: null, ...v })) as VoiceLibraryEntry[]

const projectPages = {
  reviewList: async () => review(),
  reviewDecide: async () => ({ ok: false, error: 'preview: decisions are not wired' }),
  reviewRetry: async () => ({ ok: false, error: 'preview' }),
  scriptSwitchGet: async () => ({ enabled: false, changedAt: null, by: null }),
}
const voices = { list: async () => ({ voices: VOICES, errors: [], lane: {} }), preview: async () => ({ ok: false, error: 'preview' }) }

const noop = (prop: string) => (prop.startsWith('on') ? () => () => undefined : async () => undefined)
const overrides: Record<string, Record<string, unknown>> = { projectPages, voices }
const ns = (name: string) => new Proxy(overrides[name] ?? {}, { get: (t, p: string) => (p in t ? t[p] : noop(p)) })
;(window as unknown as { api: unknown }).api = new Proxy({}, { get: (_t, p: string) => ns(p) })

const MACRO = { id: 'builtin-demo-video', label: 'Demo Video', agentName: 'demo-video-builder' } as Macro
const job: MacroJobStatus | undefined =
  reviewMode === 'building'
    ? { macroId: MACRO.id, epicId: 'epic-123', slug: 'demo-video-2', state: 'running', status: 'running', startedAt: iso(2), finishedAt: null }
    : undefined

// The studio loads pictures through smfile://, which only Electron serves; unwrap the fixture's data: URLs.
const SMFILE_DATA = 'smfile://local/data'
const setAttribute = Element.prototype.setAttribute
Element.prototype.setAttribute = function (name: string, value: string) {
  const wrapped = name === 'src' && String(value).startsWith(SMFILE_DATA)
  setAttribute.call(this, name, wrapped ? decodeURIComponent(value.slice('smfile://local/'.length)) : value)
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <div style={{ width: 1320, height: 860, display: 'flex', flexDirection: 'column', gap: 12, padding: 16, boxSizing: 'border-box' }}>
    <VideosPane
      cwd={CWD}
      entries={ENTRIES}
      macro={MACRO}
      launching={null}
      onLaunch={() => undefined}
      jobStatus={job}
      personaName="Bilko"
    />
  </div>,
)
