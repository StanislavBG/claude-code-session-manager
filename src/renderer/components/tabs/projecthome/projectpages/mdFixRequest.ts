/**
 * The text a Fix press hands to the fixing session, and the way back: which fix-list rows an
 * open fix session already covers. Each picked row is written with a whole `Finding: <id>` line,
 * which lands in the session's `goalText` (useMacroLaunch's `Additional instructions:`), so
 * `fixingSessions` can read the ids again without storing anything. Pure.
 */
import type { PromptSession } from '../../../../state/promptSessions'
import type { MdFixRow } from './MdFixList'

/** The built-in macro whose presses fix rows of the MD network fix list. */
export const FIX_MD_NETWORK_MACRO_ID = 'builtin-fix-md-network'

const FINDING_PREFIX = 'Finding: '
const MAX_NOTE_CHARS = 500
const MAX_ORPHAN_PATHS = 30

export interface FixRequest {
  text: string
  included: MdFixRow[]
  leftOut: MdFixRow[]
}

/** One line, so a note can never start a `Finding:` line of its own. */
function oneLineNote(note: string | undefined): string {
  return (note ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS).trimEnd()
}

function rowText(row: MdFixRow, note: string | undefined): string {
  const lines = [`${FINDING_PREFIX}${row.id}`, row.detail]
  // A duplicate's detail already names both docs.
  if (row.kind !== 'duplicate') lines.push(row.where)
  const cleanNote = oneLineNote(note)
  if (cleanNote) lines.push(`Owner's note: ${cleanNote}`)
  const paths = row.paths ?? []
  lines.push(...paths.slice(0, MAX_ORPHAN_PATHS).map((p) => `- ${p}`))
  if (paths.length > MAX_ORPHAN_PATHS) lines.push(`and ${paths.length - MAX_ORPHAN_PATHS} more in ${row.where}`)
  return lines.join('\n')
}

/** The intro keeps the first `Finding:` line off the `Additional instructions:` line. */
function requestText(blocks: readonly string[]): string {
  const n = blocks.length
  return [`Fix ${n === 1 ? 'this 1 finding' : `these ${n} findings`} from the MD network fix list:`, ...blocks].join('\n\n')
}

/**
 * The request for `rows`, in order, whole rows only, up to `maxChars` (goalText is capped at
 * 20000 in main's ipcSchemas and the macro prompt takes part of that). It stops at the first row
 * that does not fit; the first row is always in, even alone over the cap. `notes` is keyed by row id.
 */
export function composeFixRequest(
  rows: readonly MdFixRow[],
  notes: Readonly<Record<string, string | undefined>>,
  maxChars = 18000,
): FixRequest {
  if (rows.length === 0) return { text: '', included: [], leftOut: [] }
  const blocks = [rowText(rows[0], notes[rows[0].id])]
  let text = requestText(blocks)
  for (const row of rows.slice(1)) {
    blocks.push(rowText(row, notes[row.id]))
    const next = requestText(blocks)
    if (next.length > maxChars) {
      blocks.pop()
      break
    }
    text = next
  }
  return { text, included: rows.slice(0, blocks.length), leftOut: rows.slice(blocks.length) }
}

/** Finding id → the open (active or proposed) fix session of this project covering it; the newest wins. */
export function fixingSessions(
  sessions: Record<string, PromptSession>,
  cwd: string | null | undefined,
): Map<string, string> {
  const newest = new Map<string, PromptSession>()
  if (!cwd) return new Map()
  for (const s of Object.values(sessions)) {
    if (s.cwd !== cwd || s.source?.macroId !== FIX_MD_NETWORK_MACRO_ID) continue
    if (s.status !== 'active' && s.status !== 'proposed') continue
    for (const line of s.goalText.split(/\r?\n/)) {
      if (!line.startsWith(FINDING_PREFIX)) continue
      const id = line.slice(FINDING_PREFIX.length)
      const held = newest.get(id)
      if (!held || s.createdAt > held.createdAt) newest.set(id, s)
    }
  }
  return new Map([...newest].map(([id, s]) => [id, s.id]))
}
