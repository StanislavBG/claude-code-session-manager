import { describe, expect, it } from 'vitest'
import { buildCommands } from '../../src/renderer/components/CommandPalette'
import { NAV_TAB_COMMANDS } from '../e2e/_helpers/launchApp'

const commands = buildCommands()
const byId = new Map(commands.map((c) => [c.id, c]))

describe('navigateToTab map', () => {
  for (const [key, entry] of Object.entries(NAV_TAB_COMMANDS)) {
    it(`${key} -> ${entry!.cmd} is a real CommandPalette command`, () => {
      const cmd = byId.get(entry!.cmd)
      expect(cmd, `${key} -> ${entry!.cmd}`).toBeDefined()
      expect(cmd!.label.startsWith('Go to '), `${entry!.cmd} label "${cmd!.label}"`).toBe(true)
    })
  }
  it('claude-config rides nav:system-prompt', () => {
    expect(NAV_TAB_COMMANDS['claude-config']?.cmd).toBe('nav:system-prompt')
  })
})
