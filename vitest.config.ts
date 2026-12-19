import { createRequire } from 'node:module'
import { defineConfig } from 'vitest/config'
import { SHARED } from './tests/setup/vitestShared'

// Loaded via createRequire (not a static import) so Vite's config bundler
// leaves this .cjs file alone instead of re-bundling its `require('node:fs')`
// calls into a dynamic import, which built-in modules reject.
const { listPureTests, listRealBrowserTests } = createRequire(import.meta.url)('./scripts/list-pure-tests.cjs')

// Decision rule (PRD perf-vitest-projects-isolation-split): measured 2026-10-04,
// warm-cache runs of this project's own 64-file pure subset averaged ~2.8s real
// / ~2.1s vitest "Duration" with `--isolate` forced on, vs ~1.6s real / ~1.0s
// Duration under `--project pure` (isolate: false) — a ~40% wall-time saving on
// that subset, well over the 10% keep-it threshold, so the split is kept.
const PURE_TESTS = listPureTests()

// fb_mwfvgolj: test files that call havePlaywright() launch real Chromium and
// assert on screencast frame timing. Run in parallel with ~1,470 other files,
// Chromium's screencast stalled for 120 ms+ (3 identical frames; measured on
// d2c10bde3: captureClipLength "stall at frame 59", standalone "currentTime did
// not advance"). Trimming cannot restore frames that were never recorded, so
// they are excluded here and run only via `npm run test:kit-browser`
// (vitest.kit-browser.config.ts), one file at a time. Derived by content scan in
// scripts/list-pure-tests.cjs, so a new such file needs no registration.
const REAL_BROWSER_TESTS: string[] = listRealBrowserTests()

const ALL_INCLUDE = [
  'tests/unit/**/*.spec.ts',
  'tests/*.test.ts',
  'src/renderer/**/*.test.ts',
  'src/renderer/**/*.test.tsx',
  'src/renderer/**/*.spec.ts',
  'src/**/__tests__/**/*.test.cjs',
  'src/**/__tests__/**/*.spec.cjs',
  'scripts/**/__tests__/**/*.test.cjs',
  'web/**/__tests__/**/*.test.cjs',
]

export default defineConfig({
  test: {
    // Persists transformed modules under node_modules/.experimental-vitest-cache
    // between runs instead of re-transforming all 601 files every time (Vitest
    // 4.1.6 `experimental.fsModuleCache`). CI restores that directory via
    // actions/cache (see .github/workflows/ci.yml) so each shard starts warm.
    experimental: {
      fsModuleCache: true,
    },
    projects: [
      {
        test: {
          ...SHARED,
          name: 'isolated',
          include: ALL_INCLUDE,
          exclude: [...PURE_TESTS, ...REAL_BROWSER_TESTS],
        },
      },
      {
        test: {
          ...SHARED,
          name: 'pure',
          isolate: false,
          include: PURE_TESTS.filter((f: string) => !REAL_BROWSER_TESTS.includes(f)),
        },
      },
    ],
  },
})
