import { describe, expect, it } from 'vitest'
import { buildCommands } from '../../src/renderer/components/CommandPalette'
import { NAV_TAB_COMMANDS } from '../e2e/_helpers/launchApp'

const commands = buildCommands()
const byId = new Map(commands.map((c) => [c.id, c]))

// Fallback matcher: CommandPalette's fuzzyScore is private (not exported), so
// this mirrors its rule — every character of the query appears, in order, in
// the lowercased label (a subsequence match).
function isSubsequence(label: string, query: string): boolean {
  const hay = label.toLowerCase()
  const q = query.toLowerCase()
  let qi = 0
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] === q[qi]) qi++
  }
  return qi === q.length
}

describe('navigateToTab map', () => {
  for (const [key, entry] of Object.entries(NAV_TAB_COMMANDS)) {
    it(`${key} -> ${entry!.cmd} is a real nav command its query matches`, () => {
      const cmd = byId.get(entry!.cmd)
      expect(cmd, `${key} -> ${entry!.cmd}`).toBeDefined()
      expect(cmd!.section, `${entry!.cmd} section`).toBe('nav')
      const typed = `go to ${entry!.query}`
      expect(isSubsequence(cmd!.label, typed), `"${typed}" vs label "${cmd!.label}"`).toBe(true)
    })
  }
  it('claude-config rides nav:system-prompt', () => {
    expect(NAV_TAB_COMMANDS['claude-config']?.cmd).toBe('nav:system-prompt')
  })
})
