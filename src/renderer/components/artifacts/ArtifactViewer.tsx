/**
 * ArtifactViewer — picks the existing File Explorer pane for a file by
 * extension. No new renderer for any format; read-only.
 */
import { useEffect, useState } from 'react'
import { isMarkdown, isHtml, isImage, isPdf, isTabular, extOf } from '../../state/editor'
import { HtmlPreview } from '../tabs/editor/HtmlPreview'
import { MarkdownPreview } from '../tabs/editor/MarkdownPreview'
import { ImagePane } from '../tabs/editor/ImagePane'
import { MediaPane, mediaKindOf } from '../tabs/editor/MediaPane'
import { PdfPane } from '../tabs/editor/PdfPane'
import { TablePane } from '../tabs/editor/TablePane'
import { BinaryPane } from '../tabs/editor/BinaryPane'
import { copyText } from '../../lib/clipboard'

export const MAX_TEXT_CHARS = 200_000

interface Props { path: string; name: string; size?: number }

type TextState =
  | { path: string; status: 'loading' }
  | { path: string; status: 'ready'; text: string }
  | { path: string; status: 'error'; error: string }
  | { path: string; status: 'binary'; size: number; mime: string; reason: string }

type ExistsState = { path: string; ok: boolean }

const ROOT = 'h-full min-h-0 min-w-0 overflow-hidden'

function ErrorBox({ path, error }: { path: string; error: string }) {
  return (
    <div className={`${ROOT} p-4 flex flex-col gap-2 text-xs`} data-testid="artifact-viewer-error">
      <div className="text-red-400 break-words">{error}</div>
      <button
        type="button"
        className="self-start px-2 py-1 rounded border border-border hover:bg-bg-hover"
        onClick={() => { void copyText(path) }}
      >Copy path</button>
    </div>
  )
}

export function ArtifactViewer({ path, name, size }: Props) {
  const media = mediaKindOf(path)
  const needsExists = isImage(path) || isPdf(path) || isHtml(path) || media !== null
  const needsText = !needsExists
  const [exists, setExists] = useState<ExistsState | null>(null)
  const [tx, setTx] = useState<TextState>({ path, status: 'loading' })

  useEffect(() => {
    if (!needsExists) return
    let cancelled = false
    setExists(null)
    Promise.resolve()
      .then(() => window.api.config.exists(path))
      .then((ok) => { if (!cancelled) setExists({ path, ok: ok === true }) })
      .catch(() => { if (!cancelled) setExists({ path, ok: false }) })
    return () => { cancelled = true }
  }, [path, needsExists])

  useEffect(() => {
    if (!needsText) return
    let cancelled = false
    setTx({ path, status: 'loading' })
    Promise.resolve()
      .then(() => window.api.files.read(path))
      .then((r) => {
        if (cancelled) return
        if (r.binary) setTx({ path, status: 'binary', size: r.size ?? size ?? 0, mime: r.mime ?? 'application/octet-stream', reason: r.error ?? 'Binary file' })
        else if (!r.ok) setTx({ path, status: 'error', error: r.error ?? 'failed to read' })
        else setTx({ path, status: 'ready', text: r.text })
      })
      .catch((e) => { if (!cancelled) setTx({ path, status: 'error', error: String(e?.message ?? e) }) })
    return () => { cancelled = true }
  }, [path, needsText, size])

  if (needsExists) {
    if (!exists || exists.path !== path) return <div className={`${ROOT} p-4 text-xs text-fg-muted`}>Loading…</div>
    if (!exists.ok) return <ErrorBox path={path} error={`File not found: ${name}`} />
    let pane
    if (isHtml(path)) pane = <HtmlPreview path={path} dirty={false} reloadToken={0} />
    else if (isImage(path)) pane = <ImagePane path={path} name={name} />
    else if (isPdf(path)) pane = <PdfPane path={path} />
    else pane = <MediaPane path={path} name={name} size={size} />
    return <div className={ROOT} data-testid="artifact-viewer">{pane}</div>
  }

  if (tx.path !== path || tx.status === 'loading') {
    return <div className={`${ROOT} p-4 text-xs text-fg-muted`}>Loading…</div>
  }
  if (tx.status === 'error') return <ErrorBox path={path} error={tx.error} />
  if (tx.status === 'binary') {
    return (
      <div className={ROOT} data-testid="artifact-viewer">
        <BinaryPane path={path} name={name} size={tx.size} mime={tx.mime} reason={tx.reason} />
      </div>
    )
  }
  const { text } = tx
  if (isMarkdown(path)) {
    return (
      <div className={`${ROOT} overflow-auto`} data-testid="artifact-viewer">
        <MarkdownPreview text={text} flush />
      </div>
    )
  }
  if (isTabular(path)) {
    return (
      <div className={`${ROOT} overflow-auto`} data-testid="artifact-viewer">
        <TablePane path={path} text={text} />
      </div>
    )
  }
  const cut = text.length > MAX_TEXT_CHARS
  return (
    <div className={`${ROOT} flex flex-col`} data-testid="artifact-viewer" data-ext={extOf(path)}>
      <pre className="flex-1 min-h-0 overflow-auto p-3 text-xs font-mono whitespace-pre-wrap break-words" data-testid="artifact-viewer-text">
        {cut ? text.slice(0, MAX_TEXT_CHARS) : text}
      </pre>
      {cut && (
        <div className="shrink-0 px-3 py-1 text-[11px] text-fg-muted border-t border-border" data-testid="artifact-viewer-cap">
          Showing first {MAX_TEXT_CHARS.toLocaleString()} of {text.length.toLocaleString()} characters; {(text.length - MAX_TEXT_CHARS).toLocaleString()} left out.
        </div>
      )}
    </div>
  )
}
