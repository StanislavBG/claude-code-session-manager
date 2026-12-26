import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { artifactPath, useArtifacts } from '../../lib/useArtifacts'
import { revealInFileExplorer } from '../../lib/revealInFileExplorer'
import { toast } from '../../state/toast'
import { ArtifactList, artifactKey, visibleArtifacts, type ArtifactScope, type KindPick } from './ArtifactList'
import { AlmanacIcon, type AlmanacIconName } from '../layout/AlmanacIcon'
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

const LINK = 'font-semibold text-accent hover:underline'

/** One icon-only bar button; its label is both the accessible name and the tooltip. */
function BarButton({ testId, label, icon, iconClass, disabled, onClick }: {
  testId: string; label: string; icon: AlmanacIconName; iconClass?: string; disabled?: boolean; onClick: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="shrink-0 w-6 h-6 flex items-center justify-center rounded text-fg-dim hover:text-fg hover:bg-bg-hi disabled:opacity-40 disabled:hover:text-fg-dim disabled:hover:bg-transparent"
    >
      <AlmanacIcon name={icon} size={14} className={iconClass} />
    </button>
  )
}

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
  /** The current missing-file check; an older one that settles late is ignored. */
  const checkSeq = useRef(0)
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

  // Every open starts over, also a second open of the same file. Must stay above the check below.
  useEffect(() => {
    checkSeq.current += 1
    refreshedFor.current = null
    setSettledKey(null)
  }, [cwd, selectedKey])

  const check = useCallback((key: string) => {
    const seq = ++checkSeq.current
    refreshedFor.current = key
    setSettledKey(null)
    refresh(() => { if (checkSeq.current === seq) setSettledKey(key) })
  }, [refresh])

  const missing = !!selectedKey && loaded && !selected
  useEffect(() => {
    if (missing && selectedKey && refreshedFor.current !== selectedKey) check(selectedKey)
  }, [missing, selectedKey, cwd, check])

  const listHidden = !expanded && !!selectedKey
  // A hidden list can lose its scroll offset; put it back when it shows again.
  useLayoutEffect(() => {
    const rows = listWrap.current?.querySelector<HTMLElement>('[data-testid="artifact-rows"]')
    if (!listHidden && rows) rows.scrollTop = savedScroll.current
  }, [listHidden])

  // Another search, chip or scope starts at its first row; mount and Back change none of them.
  const view = JSON.stringify([query, pickedKind, scope])
  const lastView = useRef(view)
  useLayoutEffect(() => {
    if (lastView.current === view) return
    lastView.current = view
    savedScroll.current = 0
    const rows = listWrap.current?.querySelector<HTMLElement>('[data-testid="artifact-rows"]')
    if (rows) rows.scrollTop = 0
  }, [view])

  const go = (delta: number) => {
    const next = order[index + delta]
    if (next) onSelect(artifactKey(next))
  }

  if (!loaded) return <div data-testid="artifact-explorer-loading" className="p-3 text-[12px] text-fg-faint">Loading…</div>
  const noList = !!error && artifacts.length === 0
  if (noList && !selectedKey) {
    return (
      <div data-testid="artifact-explorer-error" className="p-3 text-[12px] text-fg-dim flex flex-col gap-2 items-start">
        <span>{error}</span>
        <button type="button" data-testid="artifact-explorer-retry" onClick={() => refresh()} className={LINK}>Retry</button>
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
      className={listHidden ? 'hidden' : expanded && selectedKey ? 'w-[clamp(240px,30%,420px)] shrink-0 min-h-0 border-r border-line' : 'flex-1 min-w-0 min-h-0'}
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
          <div data-testid="artifact-explorer-bar" className="shrink-0 h-8 flex items-center px-1 border-b border-line">
            <BarButton testId="artifact-explorer-back" label="Back" icon="arrowleft" onClick={() => onSelect(null)} />
            <span data-testid="artifact-explorer-title" title={selected.name} className="flex-1 min-w-0 mx-1 truncate text-[12px] font-semibold text-fg">
              {selected.title || selected.name}
            </span>
            <BarButton testId="artifact-explorer-prev" label="Previous" icon="caret" iconClass="rotate-180" disabled={!nav || index === 0} onClick={() => go(-1)} />
            <BarButton testId="artifact-explorer-next" label="Next" icon="caret" disabled={!nav || index === order.length - 1} onClick={() => go(1)} />
            {nav && <span data-testid="artifact-explorer-position" className="shrink-0 px-1 whitespace-nowrap font-mono text-[10px] text-fg-faint">{index + 1} of {order.length}</span>}
            <BarButton testId="artifact-explorer-reveal" label="Open in File Explorer" icon="quick-open" onClick={() => revealInFileExplorer(path)} />
            <BarButton testId="artifact-explorer-folder" label="Open folder" icon="folder" onClick={() => openFolder(path)} />
          </div>
          <div className="flex-1 min-h-0">
            <ArtifactViewer key={selectedKey} path={path} name={selected.name} size={selected.size} />
          </div>
        </div>
      )
    } else if (settledKey !== selectedKey) {
      detail = <div data-testid="artifact-explorer-loading" className="flex-1 p-3 text-[12px] text-fg-faint">Loading…</div>
    } else if (error) {
      detail = (
        <div data-testid="artifact-explorer-unchecked" className="flex-1 p-3 text-[12px] text-fg-dim flex flex-col gap-2 items-start">
          <span>Couldn’t check for this file: {error}</span>
          <div className="flex gap-3">
            <button type="button" data-testid="artifact-explorer-retry" onClick={() => check(selectedKey)} className={LINK}>Retry</button>
            <button type="button" data-testid="artifact-explorer-back" onClick={() => onSelect(null)} className={LINK}>Back</button>
          </div>
        </div>
      )
    } else {
      detail = (
        <div data-testid="artifact-explorer-gone" className="flex-1 p-3 text-[12px] text-fg-dim flex flex-col gap-2 items-start">
          <span>This file is no longer listed.</span>
          <button type="button" data-testid="artifact-explorer-back" onClick={() => onSelect(null)} className={LINK}>Back</button>
        </div>
      )
    }
  }

  return (
    <div data-testid="artifact-explorer" className="h-full min-h-0 flex flex-col">
      {error && !noList && (
        <div data-testid="artifact-explorer-stale" className="shrink-0 px-3 py-1 text-[11.5px] text-fg-faint border-b border-line">
          Couldn’t refresh: {error}. Showing the last list.
        </div>
      )}
      <div className="flex-1 min-h-0 flex">
        {!noList && list}
        {detail}
      </div>
    </div>
  )
}
