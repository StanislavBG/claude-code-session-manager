/** Bytes → base64 (chunk-free loop; btoa only ever sees Latin-1 bytes). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/**
 * Saves `text` (UTF-8) into the project's prompt-sessions/attachments dir via
 * files.saveBinary (declared writer 'epics') and returns the path.
 * Throws `Could not save "<name>": <reason>` on failure; shows no toast.
 */
export async function saveTextAttachment(text: string, name: string, cwd: string): Promise<string> {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const path = `${cwd}/session-manager-operations/prompt-sessions/attachments/${id}-${name}`
  let reason: string | null = null
  try {
    const res = await window.api.files.saveBinary(path, bytesToBase64(new TextEncoder().encode(text)), 'epics')
    if (!res.ok) reason = res.error ?? 'unknown error'
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err)
  }
  if (reason !== null) throw new Error(`Could not save "${name}": ${reason}`)
  return path
}
