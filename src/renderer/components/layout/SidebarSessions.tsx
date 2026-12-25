/**
 * The project sidebar's Sessions block: + New Session, hot keys and the slim
 * session list. Uses the shared per-project selection, so a click opens the
 * session in the main area from any page.
 */
import { useCallback } from 'react'
import { useEpicListData, useEpicSync } from '../../lib/useEpicList'
import { useSessionSelection } from '../../state/sessionSelection'
import { useChatPanelStore } from '../../state/chatPanel'
import { SessionActionsBar } from '../epics/SessionActionsBar'
import { EpicQueueControls } from '../epics/EpicQueueControls'

export function SidebarSessions({ cwd, active, onOpenSessions }: { cwd: string; active: boolean; onOpenSessions: () => void }) {
  useEpicSync(cwd)
  const { epics, snapshots, events } = useEpicListData(cwd)
  const rawSelected = useSessionSelection((s) => s.selectedByCwd[cwd] ?? null)
  const selectedId = active ? rawSelected : null

  const handleSelect = useCallback(
    (id: string) => {
      useSessionSelection.getState().select(cwd, id)
      useChatPanelStore.getState().stepAside()
      onOpenSessions()
    },
    [cwd, onOpenSessions],
  )
  const handleNew = useCallback(() => {
    useSessionSelection.getState().openNew(cwd)
    useChatPanelStore.getState().stepAside()
    onOpenSessions()
  }, [cwd, onOpenSessions])

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="sidebar-sessions">
      <div className="shrink-0 px-2 py-2">
        <SessionActionsBar onNew={handleNew} onSelect={handleSelect} />
      </div>
      <div className="flex min-h-[160px] flex-1 flex-col" data-testid="tour-sessions">
        <EpicQueueControls
          cwd={cwd}
          epics={epics}
          snapshots={snapshots}
          events={events}
          selectedId={selectedId}
          onSelect={handleSelect}
          onNew={handleNew}
          onOpen={onOpenSessions}
          keyboardActive={active}
        />
      </div>
    </div>
  )
}
