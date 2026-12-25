import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { useChatPanelStore } from '../../state/chatPanel'

/**
 * Wraps panel content that may hold a video or audio player. While not
 * `visible`, every player inside is paused; one that is unmounted (its tab or
 * the panel closed) comes back at the same position, paused. A media element's
 * src is its path (smfileUrl), so positions are kept per scope and path.
 * Key it by scope: `scopeId` must not change while mounted.
 */
export function PanelMedia({ scopeId, visible, className, children }: {
  scopeId: string
  visible: boolean
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const { setMediaTime } = useChatPanelStore.getState()
    // Until its position is restored, a player's own time (0) must not overwrite the kept one.
    const restored = new WeakSet<HTMLMediaElement>()
    const keep = (el: EventTarget | null) => {
      if (el instanceof HTMLMediaElement && restored.has(el)) setMediaTime(scopeId, el.src, el.currentTime)
    }
    const onKeep = (e: Event) => keep(e.target)
    const onMetadata = (e: Event) => {
      const el = e.target
      if (!(el instanceof HTMLMediaElement)) return
      const at = useChatPanelStore.getState().mediaTimes[scopeId]?.[el.src]
      if (at) el.currentTime = at
      restored.add(el)
    }
    // Media events don't bubble, so listen in the capture phase.
    box.addEventListener('loadedmetadata', onMetadata, true)
    box.addEventListener('timeupdate', onKeep, true)
    box.addEventListener('pause', onKeep, true)
    box.addEventListener('seeked', onKeep, true)
    return () => {
      box.removeEventListener('loadedmetadata', onMetadata, true)
      box.removeEventListener('timeupdate', onKeep, true)
      box.removeEventListener('pause', onKeep, true)
      box.removeEventListener('seeked', onKeep, true)
      // timeupdate is up to 250ms old; the players are still here to be read.
      for (const el of box.querySelectorAll<HTMLMediaElement>('video, audio')) {
        if (!el.paused) el.pause()
        keep(el)
      }
    }
  }, [scopeId])

  useLayoutEffect(() => {
    if (visible) return
    for (const el of ref.current?.querySelectorAll<HTMLMediaElement>('video, audio') ?? []) {
      if (!el.paused) el.pause()
    }
  }, [visible])

  return <div ref={ref} className={className}>{children}</div>
}
