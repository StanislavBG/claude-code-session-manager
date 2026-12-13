import { describe, expect, it } from 'vitest'
import { buildCommands } from '../../src/renderer/components/CommandPalette'
import { fuzzyScore } from '../../src/renderer/lib/commandMatch'
import { NAV_TAB_COMMANDS } from '../e2e/_helpers/launchApp'

const commands = buildCommands()
const byId = new Map(commands.map((c) => [c.id, c]))

describe('navigateToTab map', () => {
  for (const [key, entry] of Object.entries(NAV_TAB_COMMANDS)) {
    it(`${key} -> ${entry!.cmd} is a real nav command its query matches`, () => {
      const cmd = byId.get(entry!.cmd)
      expect(cmd, `${key} -> ${entry!.cmd}`).toBeDefined()
      expect(cmd!.section, `${entry!.cmd} section`).toBe('nav')
      const typed = `go to ${entry!.query}`
      expect(fuzzyScore(cmd!.label, typed) !== null, `"${typed}" vs label "${cmd!.label}"`).toBe(true)
    })
  }
  it('claude-config rides nav:system-prompt', () => {
    expect(NAV_TAB_COMMANDS['claude-config']?.cmd).toBe('nav:system-prompt')
  })
})
