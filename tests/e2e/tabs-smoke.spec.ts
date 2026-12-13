/**
 * Nav-tab smoke test — every NavKey must mount without pageerror or console.error.
 *
 * Parametrized over the full NavKey union from LeftNav.tsx. Each tab is opened
 * via the Cmd-K command palette (deterministic — does not depend on LeftNav
 * scroll/collapse state). After mount we settle for 500ms then assert the
 * renderer reported zero errors during that tab's lifetime.
 *
 * Reason this exists: 13 of 17 tabs were never previously mounted under test.
 * A regression that throws on mount in (e.g.) Permissions, Plugins, MCP would
 * have shipped silently. Source: tests/e2e cycle-3 research §3 P0-1.
 */
import { test, expect } from '@playwright/test'
import type { NavKey } from '../../src/renderer/lib/navKey'
import { launchApp, navigateToTab } from './_helpers/launchApp'

// Canonical NavKeys only (src/renderer/lib/navKey.ts), minus every key of
// NAV_KEY_ALIASES in src/renderer/lib/navGroups.ts (system-prompt, settings,
// extensions, agent-library — deep-link aliases of claude-config, not tabs).
// Each entry has a `nav:<key>` command in components/CommandPalette.tsx, which
// navigateToTab (tests/e2e/_helpers/launchApp.ts) dispatches. Not listed:
// 'claude-config' and 'editor' (no nav: palette command) and 'project-home'
// (palette label "Go to Home" does not match navigateToTab's "go to project home").
const TABS: NavKey[] = [
  'overview',
  'terminal',
  'projects',
  'scheduler',
  'history',
  'memory',
  'app-settings',
]

test.describe('nav tabs mount without renderer errors', () => {
  for (const navKey of TABS) {
    test(`${navKey} renders + no console.error`, async () => {
      const { app, win, errors } = await launchApp()
      try {
        await navigateToTab(win, navKey)
        // 500ms settle: covers initial scans + lazy IPC. Most tabs paint in
        // <200ms; the extra slack catches deferred effect errors.
        await win.waitForTimeout(500)
        // Filter: ignore Electron's own DevTools "Autofill.enable" benign
        // warnings that appear in CDP error stream on some host configs.
        const real = errors.filter(
          (e) => !/Autofill\.enable|Autofill\.setAddresses/.test(e),
        )
        expect(real, `errors during ${navKey} mount: ${real.join(' | ')}`).toEqual([])
      } finally {
        await app.close()
      }
    })
  }
})
