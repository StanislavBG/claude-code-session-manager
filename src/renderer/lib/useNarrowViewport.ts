import { useEffect, useState } from 'react'

/** Below 1100px the right-hand panel covers the session instead of sitting beside it. */
const NARROW_QUERY = '(max-width: 1099px)'

const query = (): MediaQueryList | null =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : null

/** The check right now, for event handlers. */
export function isNarrowViewport(): boolean {
  return query()?.matches ?? false
}

/** The same check, live. */
export function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(isNarrowViewport)
  useEffect(() => {
    const mql = query()
    if (!mql) return
    const onChange = () => setNarrow(mql.matches)
    onChange()
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }, [])
  return narrow
}
