import { isStopUtterance } from './transcriptSanitize'

export interface VoiceCommand {
  match: RegExp
  data: string
  label: string
}

export const VOICE_COMMANDS: VoiceCommand[] = [
  { match: /^(send|submit|enter)\.?$/i, data: '\r', label: 'send' },
  { match: /^(cancel|escape)\.?$/i, data: '\x1b', label: 'cancel' },
  { match: /^clear( line)?\.?$/i, data: '\x15', label: 'clear' },
]

export function matchVoiceCommand(text: string): VoiceCommand | null {
  const t = text.trim()
  if (isStopUtterance(t)) return VOICE_COMMANDS.find((c) => c.label === 'cancel') ?? null
  return VOICE_COMMANDS.find((c) => c.match.test(t)) ?? null
}

/**
 * Desktop wake word: 'computer' (any case, optional comma) followed by a task.
 * Returns the task text, or null when the wake word is absent or alone.
 */
export function matchDesktopCommand(text: string): { task: string } | null {
  const m = /^computer\b[,:]?\s+(.+)$/is.exec(text.trim())
  if (!m) return null
  const task = m[1].trim()
  return task ? { task } : null
}
