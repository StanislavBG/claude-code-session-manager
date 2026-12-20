import { useEffect, useState } from 'react'
import { readUiSettingsPrefs } from '../lib/uiSettingsPrefs'

export type AmbientTheme = 'light' | 'dark'

/** Terminal theme → ambient theme. Light and Paper → light, Dark → dark. The app
 *  chrome has no theme switch of its own, so the terminal setting is the source. */
export function themeFromTerminal(t: unknown): AmbientTheme | null {
  if (t === 'light' || t === 'paper') return 'light'
  if (t === 'dark') return 'dark'
  return null
}

function systemTheme(): AmbientTheme {
  try {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch { return 'light' }
}

async function readTheme(): Promise<AmbientTheme> {
  try {
    const prefs = await readUiSettingsPrefs()
    return themeFromTerminal(prefs.terminal?.theme) ?? systemTheme()
  } catch { return systemTheme() }
}

/** Follows Session Manager's light/dark setting live. Re-reads on the
 *  cross-window `storage` event and the in-window `sm:terminal:settings` event. */
export function useAmbientTheme(): AmbientTheme {
  const [theme, setTheme] = useState<AmbientTheme>(systemTheme)
  useEffect(() => {
    let alive = true
    const refresh = () => { void readTheme().then((t) => { if (alive) setTheme(t) }) }
    const onLocal = (e: Event) => {
      const t = themeFromTerminal((e as CustomEvent<{ theme?: unknown }>).detail?.theme)
      if (t) setTheme(t); else refresh()
    }
    refresh()
    window.addEventListener('storage', refresh)
    window.addEventListener('sm:terminal:settings', onLocal)
    return () => {
      alive = false
      window.removeEventListener('storage', refresh)
      window.removeEventListener('sm:terminal:settings', onLocal)
    }
  }, [])
  return theme
}
