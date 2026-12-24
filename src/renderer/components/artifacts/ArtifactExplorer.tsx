import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { artifactPath, useArtifacts } from '../../lib/useArtifacts'
import { revealInFileExplorer } from '../../lib/revealInFileExplorer'
import { toast } from '../../state/toast'
import { ArtifactList, artifactKey, visibleArtifacts, type ArtifactScope, type KindPick } from './ArtifactList'
import { ArtifactViewer } from './ArtifactViewer'

/**
 * The list and the viewer as one explorer: the list alone with no selection;
 * with one, a one-line bar over the viewer. Expanded, both sit side by side.
 * Search, chips and scope live here so Back finds them as they were left.
 */

interface Props {
  cwd: string
  sessionId: string | null
  selectedKey: string | null
  onSelect: (key: string | null) => void
  expanded: boolean
  live?: boolean
}

const BTN = 'shrink-0 px-1.5 h-6 text-[12px] text-fg-dim hover:text-fg disabled:opacity-40 disabled:hover:text-fg-dim'

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function openFolder(path: string): void {
  const fail = (msg: string) => toast.error(`Couldn't open folder: ${msg}`)
  try {
    window.api.shell.open({ as: 'revealPath', path }).then(
      (r) => { if (!r.ok) fail(r.error ?? path) },
      (err: unknown) => fail(errorMessage(err)),
    )
  } catch (err) {
    fail(errorMessage(err))
  }
}

export function ArtifactExplorer({ cwd, sessionId, selectedKey, onSelect, expanded, live = true }: Props) {
  const { artifacts, loaded, error, refresh } = useArtifacts(cwd, { live })
  const [scope, setScope] = useState<ArtifactScope>(sessionId ? 'session' : 'project')
  const [query, setQuery] = useState('')
  const [pickedKind, setPickedKind] = useState<KindPick>('all')
  const [settledKey, setSettledKey] = useState<string | null>(null)
  const refreshedFor = useRef<string | null>(null)
  const listWrap = useRef<HTMLDivElement>(null)
  const savedScroll = useRef(0)

  const selected = useMemo(
    () => (selectedKey ? artifacts.find((a) => artifactKey(a) === selectedKey) ?? null : null),
    [artifacts, selectedKey],
  )
  const order = useMemo(
    () => visibleArtifacts(artifacts, sessionId, scope, pickedKind, query),
    [artifacts, sessionId, scope, pickedKind, query],
  )
  const index = selectedKey ? order.findIndex((a) => artifactKey(a) === selectedKey) : -1

  const missing = !!selectedKey && loaded && !selected
  useEffect(() => {
    if (!missing || !selectedKey || refreshedFor.current === selectedKey) return
    refreshedFor.current = selectedKey
    refresh(() => setSettledKey(selectedKey))
  }, [missing, selectedKey, refresh])
  useEffect(() => { if (!selectedKey) refreshedFor.current = null }, [selectedKey])

  const listHidden = !expanded && !!selectedKey
  // A hidden list can lose its scroll offset; put it back when it shows again.
  useLayoutEffect(() => {
    const rows = listWrap.current?.querySelector<HTMLElement>('[data-testid="artifact-rows"]')
    if (!listHidden && rows) rows.scrollTop = savedScroll.current
  }, [listHidden])

  const go = (delta: number) => {
    const next = order[index + delta]
    if (next) onSelect(artifactKey(next))
  }

  if (!loaded) return <div data-testid="artifact-explorer-loading" className="p-3 text-[12px] text-fg-faint">Loading…</div>
  if (error && artifacts.length === 0) {
    return (
      <div data-testid="artifact-explorer-error" className="p-3 text-[12px] text-fg-dim flex flex-col gap-2 items-start">
        <span>{error}</span>
        <button type="button" data-testid="artifact-explorer-retry" onClick={() => refresh()} className="font-semibold text-accent hover:underline">Retry</button>
      </div>
    )
  }

  const list = (
    <div
      ref={listWrap}
      data-testid="artifact-explorer-list"
      onScrollCapture={(e) => {
        const t = e.target as HTMLElement
        if (t.dataset.testid === 'artifact-rows') savedScroll.current = t.scrollTop
      }}
      className={listHidden ? 'hidden' : expanded && selectedKey ? 'w-[320px] max-w-[320px] shrink-0 min-h-0 border-r border-line' : 'flex-1 min-w-0 min-h-0'}
    >
      <ArtifactList
        artifacts={artifacts}
        sessionId={sessionId}
        scope={scope}
        onScopeChange={setScope}
        selectedKey={selectedKey}
        onOpen={(a) => onSelect(artifactKey(a))}
        query={query}
        onQueryChange={setQuery}
        pickedKind={pickedKind}
        onPickedKindChange={setPickedKind}
      />
    </div>
  )

  let detail = null
  if (selectedKey) {
    if (selected) {
      const path = artifactPath(cwd, selected)
      const nav = index >= 0
      detail = (
        <div data-testid="artifact-explorer-detail" className="flex-1 min-w-0 min-h-0 flex flex-col">
          <div data-testid="artifact-explorer-bar" className="shrink-0 h-8 flex items-center gap-1 px-2 border-b border-line">
            <button type="button" data-testid="artifact-explorer-back" onClick={() => onSelect(null)} className={BTN}>Back</button>
            <span data-testid="artifact-explorer-title" title={selected.name} className="flex-1 min-w-0 truncate text-[12px] font-semibold text-fg">
              {selected.title || selected.name}
            </span>
            <button type="button" data-testid="artifact-explorer-prev" disabled={!nav || index === 0} onClick={() => go(-1)} className={BTN}>Previous</button>
            <button type="button" data-testid="artifact-explorer-next" disabled={!nav || index === order.length - 1} onClick={() => go(1)} className={BTN}>Next</button>
            {nav && <span data-testid="artifact-explorer-position" className="shrink-0 font-mono text-[10px] text-fg-faint">{index + 1} of {order.length}</span>}
            <button type="button" data-testid="artifact-explorer-reveal" onClick={() => revealInFileExplorer(path)} className={BTN}>Open in File Explorer</button>
            <button type="button" data-testid="artifact-explorer-folder" onClick={() => openFolder(path)} className={BTN}>Open folder</button>
          </div>
          <div className="flex-1 min-h-0">
            <ArtifactViewer key={selectedKey} path={path} name={selected.name} size={selected.size} />
          </div>
        </div>
      )
    } else if (settledKey !== selectedKey) {
      detail = <div data-testid="artifact-explorer-loading" className="flex-1 p-3 text-[12px] text-fg-faint">Loading…</div>
    } else {
      detail = (
        <div data-testid="artifact-explorer-gone" className="flex-1 p-3 text-[12px] text-fg-dim flex flex-col gap-2 items-start">
          <span>This file is no longer listed.</span>
          <button type="button" data-testid="artifact-explorer-back" onClick={() => onSelect(null)} className="font-semibold text-accent hover:underline">Back</button>
        </div>
      )
    }
  }

  return (
    <div data-testid="artifact-explorer" className="h-full min-h-0 flex flex-col">
      {error && (
        <div data-testid="artifact-explorer-stale" className="shrink-0 px-3 py-1 text-[11.5px] text-fg-faint border-b border-line">
          Couldn’t refresh: {error}. Showing the last list.
        </div>
      )}
      <div className="flex-1 min-h-0 flex">
        {list}
        {detail}
      </div>
    </div>
  )
}
