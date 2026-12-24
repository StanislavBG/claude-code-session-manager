import { useState } from 'react'
import { STUDIO_LABEL, STUDIO_SECONDARY } from './StudioShell'

export interface StoryboardImage {
  name: string
  src: string
}

/** Large, readable view of a draft's storyboard pictures. Presentational. */
export function StoryboardViewer({ images }: { images: StoryboardImage[] }) {
  const [selectedSrc, setSelectedSrc] = useState<string | null>(null)
  const [zoomSrc, setZoomSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())

  const visible = images.filter((im) => !failed.has(im.src))
  if (visible.length === 0) {
    return (
      <div data-testid="storyboard-empty" className="p-4 text-[12px] text-fg-dim">
        No storyboard pictures in this draft.
      </div>
    )
  }

  const found = visible.findIndex((im) => im.src === selectedSrc)
  const index = found >= 0 ? found : 0
  const current = visible[index]
  const zoomed = zoomSrc === current.src
  const many = visible.length > 1

  const select = (i: number) => {
    const next = visible[Math.max(0, Math.min(visible.length - 1, i))]
    setSelectedSrc(next.src)
    setZoomSrc(null)
  }
  const toggleZoom = () => setZoomSrc(zoomed ? null : current.src)
  const markFailed = (src: string) => setFailed((prev) => new Set(prev).add(src))

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex flex-none items-center gap-2">
        <span className={STUDIO_LABEL}>STORYBOARD</span>
        <span className="text-[12px] text-fg-dim">
          {index + 1} of {visible.length}
        </span>
        <div className="flex-1" />
        {many && (
          <>
            <button type="button" className={STUDIO_SECONDARY} disabled={index === 0} onClick={() => select(index - 1)}>
              Previous
            </button>
            <button
              type="button"
              className={STUDIO_SECONDARY}
              disabled={index === visible.length - 1}
              onClick={() => select(index + 1)}
            >
              Next
            </button>
          </>
        )}
        <button type="button" data-testid="storyboard-zoom" className={STUDIO_SECONDARY} onClick={toggleZoom}>
          {zoomed ? 'Fit' : 'Actual size'}
        </button>
      </div>
      <div data-testid="storyboard-area" className="min-h-0 flex-1 overflow-auto rounded-lg border border-rule-structural bg-bg-elev">
        <img
          data-testid="storyboard-main"
          key={current.src}
          src={current.src}
          alt={current.name}
          onClick={toggleZoom}
          onError={() => markFailed(current.src)}
          className={zoomed ? 'max-w-none cursor-zoom-out' : 'h-auto w-full cursor-zoom-in'}
        />
      </div>
      {many && (
        <div className="flex flex-none gap-2 overflow-x-auto pb-1">
          {visible.map((im, i) => (
            <button
              key={im.src}
              type="button"
              data-testid="storyboard-thumb"
              aria-label={`Picture ${i + 1} of ${visible.length}`}
              aria-pressed={i === index}
              onClick={() => select(i)}
              className={
                i === index
                  ? 'flex-none rounded border-2 border-accent'
                  : 'flex-none rounded border-2 border-transparent opacity-70 hover:opacity-100'
              }
            >
              <img src={im.src} alt="" onError={() => markFailed(im.src)} className="h-14 w-auto rounded" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
