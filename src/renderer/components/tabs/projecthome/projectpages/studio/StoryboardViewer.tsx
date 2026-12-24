import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { STUDIO_LABEL, STUDIO_SECONDARY } from './StudioShell'

export interface StoryboardImage {
  name: string
  src: string
}

/** Where `at` falls along the picture, 0-1. 0 while the picture has no size. */
function fraction(at: number, start: number, size: number): number {
  return size > 0 ? Math.max(0, Math.min(1, (at - start) / size)) : 0
}

/** Large, readable view of a draft's storyboard pictures. Presentational. */
export function StoryboardViewer({ images }: { images: StoryboardImage[] }) {
  const [selectedSrc, setSelectedSrc] = useState<string | null>(null)
  const [zoomSrc, setZoomSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())

  const areaRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  /** The point to centre at actual size, as fractions of the picture. */
  const zoomPoint = useRef({ x: 0, y: 0 })

  const visible = images.filter((im) => !failed.has(im.src))
  const found = visible.findIndex((im) => im.src === selectedSrc)
  const index = found >= 0 ? found : 0
  const current: StoryboardImage | undefined = visible[index]
  const zoomed = current !== undefined && zoomSrc === current.src

  useLayoutEffect(() => {
    const area = areaRef.current
    const img = imgRef.current
    if (!area || !img) return
    const { x, y } = zoomPoint.current
    area.scrollLeft = zoomed ? Math.max(0, x * img.naturalWidth - area.clientWidth / 2) : 0
    area.scrollTop = zoomed ? Math.max(0, y * img.naturalHeight - area.clientHeight / 2) : 0
  }, [current?.src, zoomed])

  if (!current) {
    return (
      <div data-testid="storyboard-empty" className="text-[12px] text-fg-dim">
        No storyboard pictures in this draft.
      </div>
    )
  }

  const many = visible.length > 1

  const select = (i: number) => {
    const next = visible[Math.max(0, Math.min(visible.length - 1, i))]
    setSelectedSrc(next.src)
    setZoomSrc(null)
  }
  const zoomTo = (clientX: number, clientY: number) => {
    const rect = imgRef.current?.getBoundingClientRect()
    if (!rect) return
    zoomPoint.current = {
      x: fraction(clientX, rect.left, rect.width),
      y: fraction(clientY, rect.top, rect.height),
    }
    setZoomSrc(current.src)
  }
  const onPictureClick = (e: MouseEvent) => {
    if (zoomed) setZoomSrc(null)
    else zoomTo(e.clientX, e.clientY)
  }
  const onZoomButton = () => {
    if (zoomed) return setZoomSrc(null)
    const img = imgRef.current?.getBoundingClientRect()
    const area = areaRef.current?.getBoundingClientRect()
    if (!img || !area) return
    // The middle of the part of the picture the person can see.
    zoomTo(
      (Math.max(img.left, area.left) + Math.min(img.right, area.right)) / 2,
      (Math.max(img.top, area.top) + Math.min(img.bottom, area.bottom)) / 2,
    )
  }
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
        <button type="button" data-testid="storyboard-zoom" className={STUDIO_SECONDARY} onClick={onZoomButton}>
          {zoomed ? 'Fit' : 'Actual size'}
        </button>
      </div>
      <div
        ref={areaRef}
        data-testid="storyboard-area"
        className="min-h-0 flex-1 overflow-auto rounded-lg border border-rule-structural bg-bg-elev"
      >
        <img
          ref={imgRef}
          data-testid="storyboard-main"
          key={current.src}
          src={current.src}
          alt={current.name}
          onClick={onPictureClick}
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
