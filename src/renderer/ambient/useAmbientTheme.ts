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

/** Follows Session Manager's light/dark setting live. The main window writes the
 *  terminal theme to disk prefs only (no storage event reaches this window), so it
 *  re-reads the prefs file fresh on every ambient state push, window focus and
 *  visibilitychange, plus the `storage` / in-window `sm:terminal:settings` events. */
export function useAmbientTheme(): AmbientTheme {
  const [theme, setTheme] = useState<AmbientTheme>(systemTheme)
  useEffect(() => {
    let alive = true
    const refresh = () => { void readTheme().then((t) => { if (alive) setTheme(t) }) }
    const onLocal = (e: Event) => {
      const t = themeFromTerminal((e as CustomEvent<{ theme?: unknown }>).detail?.theme)
      if (t) setTheme(t); else refresh()
    }
    const onVisible = () => { if (document.visibilityState !== 'hidden') refresh() }
    refresh()
    let off: (() => void) | null = null
    try {
      const sub = window.api?.ambient?.onState
      if (typeof sub === 'function') {
        const r = sub(() => refresh())
        off = typeof r === 'function' ? r : null
      }
    } catch { /* no bridge — focus/visibility still re-read */ }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('storage', refresh)
    window.addEventListener('sm:terminal:settings', onLocal)
    return () => {
      alive = false
      try { off?.() } catch { /* ignore */ }
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('storage', refresh)
      window.removeEventListener('sm:terminal:settings', onLocal)
    }
  }, [])
  return theme
}
