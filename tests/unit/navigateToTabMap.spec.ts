import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { NAV_TAB_COMMANDS } from '../e2e/_helpers/launchApp'

const palette = fs.readFileSync(
  path.resolve(__dirname, '../../src/renderer/components/CommandPalette.tsx'),
  'utf8',
)

describe('navigateToTab map', () => {
  for (const [key, entry] of Object.entries(NAV_TAB_COMMANDS)) {
    it(`${key} -> ${entry!.cmd} exists in CommandPalette`, () => {
      expect(palette).toContain(`id: '${entry!.cmd}'`)
    })
  }
  it('claude-config rides nav:system-prompt', () => {
    expect(NAV_TAB_COMMANDS['claude-config']?.cmd).toBe('nav:system-prompt')
  })
})
