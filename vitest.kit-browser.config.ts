import { createRequire } from 'node:module'
import { defineConfig } from 'vitest/config'
import { SHARED } from './tests/setup/vitestShared'

// fb_mwfvgolj: the only runner of the real-Chromium demo-video-kit tests (files
// that call havePlaywright()). They assert on screencast frame timing, which
// stalls under the parallel default suite, so vitest.config.ts excludes them and
// this config runs them one file at a time. passWithNoTests: false makes an
// empty list (scan broke) fail instead of passing silently.
const { listRealBrowserTests } = createRequire(import.meta.url)('./scripts/list-pure-tests.cjs')

export default defineConfig({
  test: {
    ...SHARED,
    name: 'kit-browser',
    include: listRealBrowserTests(),
    fileParallelism: false,
    maxWorkers: 1,
    passWithNoTests: false,
  },
})
