/**
 * ProjectHome — the hosted Project Home document for the active project
 * (NavKey `project-home`): the Pages / Videos / Tools key buttons over
 * `ProjectPagesSection`, driven by every `surface: 'project-home'` Macro
 * (Project Home + Demo Video, plus any custom ones) pressed through the same
 * `useMacroLaunch` authority the Sessions HOT KEYS strip uses. Owns the active
 * key tab and the key buttons' numbers. Don't reintroduce a second hosted
 * iframe or hand-written blocks here.
 *
 * The whole macro library also goes down as `library`: the Videos tab lists this project's
 * `project-video` tools from it, pressed through the same `launch`.
 *
 * Also owns this window's last Pages / Videos launch per project and macro
 * (`BuildLaunch`: title, sent lines, entry replaced) — component state only, so
 * an app reload forgets it and the panes fall back to the macro label — and the
 * `“<title>” is ready` toast when one of a macro's runs goes from queued / running to
 * done (Project Home v2 DESIGN_SPEC §4) — or `<title>: waiting for your OK in Project Home ▸ Video`
 * when a review-stage run ends `awaiting_review`.
 *
 * The Tools key button's findings count is the last link-map scan the Tools
 * pane reported for this cwd (`onFindingsCount`) — unknown, so hidden, until
 * Tools first opens for the project; ProjectHome never scans on its own.
 *
 * The Feedback tab renders `ProjectFeedback` (Website widget + Inbox) for the tab's cwd in
 * place of `ProjectPagesSection`; its key badge counts the open items in the `siteFeedback`
 * store — 0, so hidden, until the Feedback tab first loads them for the project.
 */

import { memo, useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useSessions } from '../../../state/sessions'
import { toast } from '../../../state/toast'
import { useCustomerFeedback } from '../../../state/customerFeedback'
import { useProjectPagesOutput } from '../../../lib/projectPages/useProjectPagesOutput'
import { useMacroJobStatus } from '../../../lib/projectPages/useMacroJobStatus'
import { useMacros, macrosForProject } from '../../../lib/useMacros'
import { useAgentPersonas } from '../../../lib/useAgentPersonas'
import { useMacroLaunch } from '../../../lib/useMacroLaunch'
import { setPendingPromptSessionId } from '../../../lib/promptSessionDeepLink'
import { EmptyState } from '../../ui/EmptyState'
import { ProjectPagesSection } from './projectpages/ProjectPagesSection'
import { ProjectFeedback } from './ProjectFeedback'
import { selectSiteFeedback, useSiteFeedback } from '../../../state/siteFeedback'
import { ProjectHomeKeyButtons, libraryKeyStats, type ProjectHomeTab } from './projectpages/ProjectHomeKeyButtons'
import { keepLaunch, launchFor, settledToast, useJobSettled, type BuildLaunch } from './projectpages/BuildingPanel'
import type { MacroJobStatus } from '../../../../preload/api'

function navigateToEpic(id: string): void {
  setPendingPromptSessionId(id)
  window.dispatchEvent(new CustomEvent('sm:navigate', { detail: 'terminal' }))
}

function ProjectHomeComponent() {
  const tabs = useSessions((s) => s.tabs)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activeTab = tabs.find((t) => t.id === activeTabId)

  const cwd = activeTab?.cwd ?? null

  // One fetch of session-manager-operations/project-pages/home.html (+ demo video).
  const { knowledge, videos, personaName, outcomes, loaded, error, reload } = useProjectPagesOutput(cwd)
  const jobStatus = useMacroJobStatus(cwd)
  const { macros: library } = useMacros()
  const macros = useMemo(() => macrosForProject(library, cwd, 'project-home'), [library, cwd])
  const personas = useAgentPersonas()
  const { launch, launching } = useMacroLaunch(navigateToEpic, personas)
  const [tab, setTab] = useState<ProjectHomeTab>('pages')
  // CustomerFeedbackPanel's "Open Project Home > Feedback" link: a one-shot intent for ONE cwd,
  // consumed only by this project's Project Home (mounted now or later).
  const feedbackIntentCwd = useCustomerFeedback((s) => s.feedbackTabIntent?.cwd ?? null)
  const consumeFeedbackTabIntent = useCustomerFeedback((s) => s.consumeFeedbackTabIntent)
  useLayoutEffect(() => {
    if (cwd && feedbackIntentCwd && consumeFeedbackTabIntent(cwd)) setTab('feedback')
  }, [cwd, feedbackIntentCwd, consumeFeedbackTabIntent])
  // cwd → macro id → this window's last launch: the building row's title and BuildingPanel's sent lines.
  const [launches, setLaunches] = useState<Record<string, Record<string, BuildLaunch>>>({})
  const cwdLaunches = cwd ? launches[cwd] : undefined
  const recordLaunch = useCallback(
    (macroId: string, launched: BuildLaunch) => {
      if (!cwd) return
      setLaunches((all) => ({ ...all, [cwd]: { ...all[cwd], [macroId]: launched } }))
    },
    [cwd],
  )
  // Each finished build toasts once, under its own name (`settledToast`). The macro's launch is dropped
  // with its last build, so a later job this window did not start never shows its title or lines.
  const onJobSettled = useCallback(
    (status: MacroJobStatus) => {
      const { macroId, entryId } = status
      const launched = launchFor(status, cwdLaunches?.[macroId])
      const message = settledToast({
        status,
        runs: jobStatus[macroId]?.runs,
        launch: launched,
        label: library.find((m) => m.id === macroId)?.label ?? macroId,
        savedTitle: entryId ? videos.find((v) => v.id === entryId)?.meta?.title : undefined,
      })
      if (message) toast.success(message)
      if (!cwd || !launched || keepLaunch(jobStatus[macroId])) return
      setLaunches((all) => {
        const kept = { ...all[cwd] }
        delete kept[macroId]
        return { ...all, [cwd]: kept }
      })
    },
    [cwd, cwdLaunches, jobStatus, library, videos],
  )
  useJobSettled(cwd, jobStatus, onJobSettled)
  // cwd → the Tools pane's last link-map findings count (null = that scan failed).
  const [findingsByCwd, setFindingsByCwd] = useState<Record<string, number | null>>({})
  const recordFindings = useCallback((scannedCwd: string, count: number | null) => {
    setFindingsByCwd((all) => (all[scannedCwd] === count ? all : { ...all, [scannedCwd]: count }))
  }, [])
  const findingsCount = cwd ? (findingsByCwd[cwd] ?? null) : null
  // Each entry a library's generate macro is building counts once; project Video tool runs are not counted.
  const pageStats = useMemo(() => libraryKeyStats(knowledge, jobStatus['builtin-project-home']), [knowledge, jobStatus])
  const videoStats = useMemo(() => libraryKeyStats(videos, jobStatus['builtin-demo-video']), [videos, jobStatus])
  const feedbackItems = useSiteFeedback(selectSiteFeedback(cwd ?? '')).items
  const feedbackOpenCount = useMemo(() => feedbackItems.filter((it) => it.status === 'open').length, [feedbackItems])

  if (!activeTab) {
    return <EmptyState title="Open a project to see its brief" />
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-[18px] overflow-hidden px-[28px] pt-[22px] pb-[20px] text-fg">
      <ProjectHomeKeyButtons
        tab={tab}
        onTabChange={setTab}
        pages={pageStats}
        videos={videoStats}
        findingsCount={findingsCount}
        feedbackOpenCount={feedbackOpenCount}
      />
      {tab === 'feedback' && cwd ? (
        <ProjectFeedback cwd={cwd} />
      ) : (
        <ProjectPagesSection
          tab={tab}
          cwd={cwd}
          knowledge={knowledge}
          videos={videos}
          personaName={personaName}
          outcomes={outcomes}
          loaded={loaded}
          error={error}
          onRetry={reload}
          macros={macros}
          launching={launching}
          onLaunch={launch}
          jobStatus={jobStatus}
          onOpenSession={navigateToEpic}
          launches={cwdLaunches}
          onLaunched={recordLaunch}
          onGoTools={() => setTab('tools')}
          onFindingsCount={recordFindings}
          library={library}
        />
      )}
    </div>
  )
}

// Memoized: no props; own data comes from store/IPC hooks inside the component.
export const ProjectHome = memo(ProjectHomeComponent)
