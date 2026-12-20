import { toast } from '../state/toast'
import { log } from './logger'
import { refusalText } from './desktopRefusals'

export const DESKTOP_OFF_MESSAGE = 'Desktop control is off. Turn it on in Settings to use "computer, ...".'

export interface RouteDesktopOpts {
  /** 'fallthrough' (voice): desktop off / API missing → 'pass' so the caller
   *  delivers normally. 'refuse' (typed composer): those cases toast and
   *  return 'handled' — the text never reaches the agent. */
  onDisabled: 'fallthrough' | 'refuse'
  /** Called once runTask resolved ok (refuse mode callers clear their draft). */
  onRan?: () => void
  /** Log tag of the caller: 'voice' for the voice route, 'desktop' for typed composer tasks. */
  tag: 'voice' | 'desktop'
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Hand a 'computer, …' task to desktop control. One getSettings call; enabled
 * → runTask with result toasts. Returns 'pass' only when the caller should
 * deliver the text the normal way.
 */
export async function routeDesktopTask(task: string, opts: RouteDesktopOpts): Promise<'handled' | 'pass'> {
  const refuse = opts.onDisabled === 'refuse'
  const desktop = window.api?.desktop
  if (!desktop) {
    if (!refuse) return 'pass'
    toast.error('Desktop control is unavailable in this build')
    return 'handled'
  }
  let r: Awaited<ReturnType<typeof desktop.getSettings>>
  try {
    r = await desktop.getSettings()
  } catch (e) {
    toast.error(`Desktop control unavailable: ${errMsg(e)}`)
    return 'handled'
  }
  if (!r.ok || !r.settings.enabled) {
    if (!refuse) return 'pass'
    toast.error(DESKTOP_OFF_MESSAGE)
    return 'handled'
  }
  log.info(opts.tag, 'desktop-task', { task })
  try {
    const res = await desktop.runTask({ text: task, mode: r.settings.defaultMode })
    if (res.ok) {
      toast.info(res.outcome ? String(res.outcome) : 'Desktop task done')
      opts.onRan?.()
    } else if (refuse) {
      const msg = typeof res.message === 'string' && res.message ? res.message : refusalText(res.reason)
      toast.error(msg)
    } else if (res.reason === 'busy') toast.error('A desktop task is already running')
    else toast.error(`Desktop task failed: ${res.reason ?? 'unknown'}`)
  } catch (e) {
    toast.error(`Desktop task failed: ${errMsg(e)}`)
  }
  return 'handled'
}
