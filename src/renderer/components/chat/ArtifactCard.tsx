import { useState } from 'react'
import { smfileUrl } from '../../state/editor'

/** One card family for "what came out of the work": media (image/video from disk) or a document row. */
export type ArtifactCardProps =
  | {
      kind: 'media'
      path: string
      mediaType: 'image' | 'video'
      caption: string
      onOpenInPanel?: () => void
    }
  | { kind: 'doc'; title: string; sub: string; onOpen: () => void }

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'])
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov'])

/** Media type from a path's extension; a trailing `:line` / `:line:col` suffix is ignored. */
export function mediaTypeForPath(path: string): 'image' | 'video' | null {
  const clean = path.replace(/(:\d+){1,2}$/, '')
  const base = clean.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot < 0) return null
  const ext = base.slice(dot + 1).toLowerCase()
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  return null
}

const basename = (p: string) => p.split(/[\\/]/).pop() || p
const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)

const shell = 'rounded-lg border border-border bg-surface overflow-hidden text-sm'
const btn = 'px-2 py-0.5 rounded border border-border text-xs hover:bg-surface-2'

function MediaCard({ path, mediaType, caption, onOpenInPanel }: Extract<ArtifactCardProps, { kind: 'media' }>) {
  const [failed, setFailed] = useState(false)
  const broken = failed || !isAbsolute(path)
  return (
    <div data-testid="chat-artifact-media" className={shell}>
      {broken ? (
        <div data-testid="chat-artifact-load-failed" className="px-3 py-2 text-muted">
          Couldn’t load {basename(path)}
        </div>
      ) : mediaType === 'image' ? (
        <img src={smfileUrl(path)} alt={caption} className="block max-w-full" onError={() => setFailed(true)} />
      ) : (
        <video src={smfileUrl(path)} controls preload="metadata" className="block max-w-full" onError={() => setFailed(true)} />
      )}
      <div className="flex items-center gap-2 px-3 py-1.5">
        <span className="flex-1 truncate text-muted">{caption}</span>
        {onOpenInPanel && (
          <button type="button" data-testid="chat-artifact-open-in-panel" className={btn} onClick={onOpenInPanel}>
            Open in panel
          </button>
        )}
      </div>
    </div>
  )
}

export function ArtifactCard(props: ArtifactCardProps) {
  if (props.kind === 'media') return <MediaCard {...props} />
  return (
    <div data-testid="chat-artifact-doc" className={`${shell} flex items-center gap-3 px-3 py-2`}>
      <span aria-hidden className="text-lg">📄</span>
      <div className="flex-1 min-w-0">
        <div className="truncate font-medium">{props.title}</div>
        <div className="truncate text-xs text-muted">{props.sub}</div>
      </div>
      <button type="button" data-testid="chat-artifact-open" className={btn} onClick={props.onOpen}>
        Open
      </button>
    </div>
  )
}
