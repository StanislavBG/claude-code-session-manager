// Bundle entry for the real-Chromium Project Home screenshot specs. Mounts the real
// key buttons + ProjectPagesSection (the whole Project Home document, laid out as
// ProjectHome lays it out) with a stub window.api. `?tab=tools` opens the Tools tab
// (md-network-shots.spec.ts); the stub mdNetwork scan holds 2 duplicate pairs,
// 1 localOnly broken link and 1 orphan group. `&fixing=1` also seeds one active fix session
// covering the first fix row. Every onLaunch call is recorded on `window.__launches`.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ProjectPagesSection } from '../../src/renderer/components/tabs/projecthome/projectpages/ProjectPagesSection'
import {
  ProjectHomeKeyButtons,
  libraryKeyStats,
  type ProjectHomeTab,
} from '../../src/renderer/components/tabs/projecthome/projectpages/ProjectHomeKeyButtons'
import { buildFixList } from '../../src/renderer/components/tabs/projecthome/projectpages/MdFixList'
import { FIX_MD_NETWORK_MACRO_ID, composeFixRequest } from '../../src/renderer/components/tabs/projecthome/projectpages/mdFixRequest'
import { usePromptSessions } from '../../src/renderer/state/promptSessions'
// @ts-expect-error builtinMacros.cjs is plain CommonJS with no type declarations
import { BUILTIN_MACROS } from '../../src/main/lib/persona-macro/builtinMacros.cjs'

const now = Date.now()
const iso = (agoMin: number) => new Date(now - agoMin * 60_000).toISOString()
const report = { lufs: -16.2, truePeakDb: -1.4, speechS: 24, readingGrade: 6.1, checks: [] }

const knowledge = [
  { id: 'overview', path: '/fx/knowledge/overview/index.html', mtimeMs: now - 5 * 60_000, error: null,
    meta: { id: 'overview', title: 'Project overview', topic: 'Overview', createdAt: iso(5), model: 'sonnet' } },
  { id: 'how-it-works', path: '/fx/knowledge/how-it-works/index.html', mtimeMs: now - 90 * 60_000, error: null,
    meta: { id: 'how-it-works', title: 'How it works', topic: 'How it works', createdAt: iso(90), model: 'sonnet' } },
]
const videos = [
  { id: 'demo-a', path: '/fx/videos/demo-a/index.html', mtimeMs: now - 10 * 60_000, error: null,
    meta: { id: 'demo-a', title: 'Product tour', kind: 'project-demo', style: 'Professional', lengthS: 30, createdAt: iso(10), character: null, sources: [], report } },
  { id: 'demo-b', path: '/fx/videos/demo-b/index.html', mtimeMs: now - 200 * 60_000, error: null,
    meta: { id: 'demo-b', title: 'Release notes', kind: 'blog-post', style: 'Fun', lengthS: 60, createdAt: iso(200), character: null, sources: [], report } },
]
// Review MD network fixture scan (MdNetwork in src/preload/api.d.ts).
const mdDoc = (path: string, role: string, depth: number | null, linkedFrom: number, lines: number) => ({
  path, role, depth, lines, bytes: lines * 60, lastCommitMs: now - 3 * 86_400_000, commits: 4, linkedFrom,
  codeRefs: 0, codeRefFiles: [], deadRefs: [], ambiguousRefs: [], changedSince: [], collection: null,
})
const mdNode = (path: string, depth: number, type: string, linksOut: number, linkedFrom: number) => ({ id: path, path, depth, type, linksOut, linkedFrom })
const mdNetwork = {
  ok: true,
  root: 'CLAUDE.md',
  nodes: [
    mdNode('CLAUDE.md', 0, 'hub', 4, 0),
    mdNode('src/CLAUDE.md', 1, 'owner', 1, 1),
    mdNode('docs/architecture.md', 1, 'doc', 1, 2),
    mdNode('docs/conventions.md', 1, 'doc', 1, 1),
    mdNode('tests/README.md', 1, 'owner', 0, 1),
  ],
  edges: [
    { from: 'CLAUDE.md', to: 'src/CLAUDE.md' },
    { from: 'CLAUDE.md', to: 'docs/architecture.md' },
    { from: 'CLAUDE.md', to: 'docs/conventions.md' },
    { from: 'CLAUDE.md', to: 'tests/README.md' },
    { from: 'src/CLAUDE.md', to: 'docs/architecture.md' },
    { from: 'docs/conventions.md', to: 'docs/local-notes.md', broken: true },
  ],
  findings: [
    { type: 'broken-link', file: 'docs/conventions.md', line: 12, target: 'local-notes.md', to: 'docs/local-notes.md',
      where: 'docs/conventions.md:12 → local-notes.md', detail: 'docs/local-notes.md is not tracked.', localOnly: true },
    { type: 'orphan', where: 'notes/', count: 2, paths: ['notes/old-plan.md', 'notes/ideas.md'],
      detail: '2 docs no link from CLAUDE.md reaches.' },
  ],
  docs: 5,
  links: 6,
  scopes: ['docs/', 'src/', 'tests/'],
  census: {
    docs: [
      mdDoc('CLAUDE.md', 'map', 0, 0, 120),
      mdDoc('src/CLAUDE.md', 'scoped', 1, 1, 40),
      mdDoc('docs/architecture.md', 'doc', 1, 2, 210),
      mdDoc('docs/conventions.md', 'doc', 1, 1, 95),
      mdDoc('tests/README.md', 'doc', 1, 1, 30),
      mdDoc('notes/old-plan.md', 'doc', null, 0, 60),
      mdDoc('notes/ideas.md', 'doc', null, 0, 25),
    ],
    collections: [],
    counts: { tracked: 7, network: 5, records: 0, unlinked: 2, byRole: { map: 1, scoped: 1, agent: 0, record: 0, doc: 5 } },
    gitWindow: { commits: 40, oldestMs: now - 90 * 86_400_000 },
    warnings: [],
  },
  duplicates: [
    { a: 'CLAUDE.md', b: 'docs/conventions.md', sharedRuns: 14, samples: ['Never return a freshly built value from a zustand selector'] },
    { a: 'src/CLAUDE.md', b: 'docs/architecture.md', sharedRuns: 6, samples: ['main and preload are CommonJS only'] },
  ],
}
// Realistic doc body for the explorer's preview: a heading, two short paragraphs, a bullet list
// and a relative link to another doc in the network (resolved from the doc's own folder).
const relLink = (from: string, to: string) => {
  const a = from.split('/').slice(0, -1)
  const b = to.split('/')
  let i = 0
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/')
}
const mdFile = (p: string) => {
  const target = mdNetwork.edges.find((e) => e.from === p && !e.broken)?.to ?? (p === 'docs/architecture.md' ? 'docs/conventions.md' : 'docs/architecture.md')
  const title = (p.split('/').pop() ?? p).replace(/\.md$/, '').replace(/[-_]/g, ' ')
  return [
    `# ${title[0].toUpperCase()}${title.slice(1)}`,
    '',
    'This doc owns one topic for the project. Other docs link here instead of restating it.',
    '',
    'Keep each rule to one line. Put the reasoning behind a rule in the doc it links to.',
    '',
    '- Main and preload stay CommonJS.',
    '- Renderer stores never subscribe to each other.',
    '- Every scheduler job takes a slot first.',
    '',
    `See [${target}](${relLink(p, target)}) for the related detail.`,
    '',
  ].join('\n')
}

const page = (t: string, body: string) =>
  `<!doctype html><html><body style="font-family:sans-serif;padding:32px"><h1>${t}</h1><p>${body}</p><ul><li>Fixture section one</li><li>Fixture section two</li><li>Fixture section three</li></ul></body></html>`

;(window as any).api = {
  config: { readText: async (p: string) => ({ exists: true, text: p.includes('how-it-works') ? page('How it works', 'Stubbed knowledge page two.') : page('Project overview', 'Stubbed knowledge page one.') }) },
  projectPages: {
    rename: async () => ({ ok: true }),
    delete: async () => ({ ok: true }),
    mdNetwork: async () => mdNetwork,
    mdReview: async () => ({ ok: true, record: null, recordPath: null, validation: {} }),
  },
  files: { read: async (p: string) => ({ ok: true, text: mdFile(p.replace(/^\/fx\//, '')) }) },
  schedule: { listPrds: async () => [] },
  shell: { open: async () => ({ ok: true }) },
}

const macro = (id: string, label: string) => ({ id, label, agentName: 'x', tag: 'discussion', prompt: '', projects: ['*'], surface: 'project-home', builtin: true, createdAt: iso(1), updatedAt: iso(1) })
// The shipped macro, never a copy, so its agent, inputs and modes cannot drift.
const reviewMacro = {
  ...BUILTIN_MACROS.find((m: { id: string }) => m.id === 'builtin-review-md-network'),
  builtin: true, createdAt: iso(1), updatedAt: iso(1),
}
const macros = [macro('builtin-project-home', 'Project Home'), macro('builtin-demo-video', 'Demo Video'), reviewMacro, macro(FIX_MD_NETWORK_MACRO_ID, 'Fix MD network')] as any
const params = new URLSearchParams(location.search)
const initialTab: ProjectHomeTab = params.get('tab') === 'tools' ? 'tools' : 'pages'

const launches: { macroId: string; extra?: string }[] = []
;(window as any).__launches = launches

if (params.get('fixing') === '1') {
  const id = 'fix-session'
  usePromptSessions.setState({
    sessions: {
      [id]: {
        id, cwd: '/fx', claudeSessionId: id, status: 'active', createdAt: iso(3), completedAt: null, tag: 'bug',
        goalText: composeFixRequest(buildFixList(mdNetwork as any).slice(0, 1), {}).text,
        source: { producer: 'new-epic-ui', macroId: FIX_MD_NETWORK_MACRO_ID },
      },
    },
  })
}

function Shell() {
  const [tab, setTab] = useState<ProjectHomeTab>(initialTab)
  const [findings, setFindings] = useState<number | null>(null)
  return (
    <div style={{ height: '100vh' }} className="flex min-h-0 flex-col gap-[18px] overflow-hidden px-[28px] pt-[22px] pb-[20px] text-fg">
      <ProjectHomeKeyButtons
        tab={tab}
        onTabChange={setTab}
        pages={libraryKeyStats(knowledge, undefined)}
        videos={libraryKeyStats(videos, undefined)}
        findingsCount={findings}
      />
      <ProjectPagesSection tab={tab} cwd="/fx" knowledge={knowledge as any} videos={videos as any} loaded macros={macros} launching={null} onLaunch={async (m, extra) => { launches.push({ macroId: m.id, extra }); return true }} onOpenSession={() => {}} onFindingsCount={(_cwd, n) => setFindings(n)} />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Shell />)
