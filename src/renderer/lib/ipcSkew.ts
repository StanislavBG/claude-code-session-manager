import { toast } from '../state/toast'

/**
 * Electron's ipcRenderer.invoke rejects with this substring when the main
 * process has no `ipcMain.handle` for the channel — the signature of a
 * renderer bundle newer than the main process it's paired with (after an update).
 */
export const NO_HANDLER_RE = /No handler registered/i

export const RESTART_REQUIRED_MESSAGE =
  'This window is running an older Session Manager than the app files on disk — restart Session Manager'

export function isNoHandlerError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : String((e as { message?: unknown })?.message ?? '')
  return NO_HANDLER_RE.test(msg)
}

let notified = false

/** Raise the restart-required toast at most once per window. */
export function notifyRestartRequired(): void {
  if (notified) return
  notified = true
  toast.error(RESTART_REQUIRED_MESSAGE)
}

/** True (and toasts once) when `e` is a no-handler rejection. */
export function handleIpcSkew(e: unknown): boolean {
  if (!isNoHandlerError(e)) return false
  notifyRestartRequired()
  return true
}

/** Test seam. */
export function __resetIpcSkewForTests(): void {
  notified = false
}
