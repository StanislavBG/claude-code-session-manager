// Shared vitest test settings, imported by vitest.config.ts (the default
// `vitest run`) and vitest.kit-browser.config.ts (`npm run test:kit-browser`).
export const SHARED = {
  environment: 'node' as const,
  // Vitest's 5 s default is a transform budget here, not a logic budget: the
  // heavy renderer suites call vi.resetModules() then `await import(...)` a
  // component with a large import graph inside the test body, so the FIRST
  // assertion pays a cold transform of that whole graph. A full run measures
  // 601 files / 5,956 tests, 2:03 wall measured 2026-10-04, so on a loaded
  // machine those files time out non-deterministically (observed:
  // EpicDetail.terminalMode.test.tsx failing on one run and passing on the
  // next with no code change). Raised globally rather than per-file — the
  // shape is common to every resetModules+dynamic-import suite, and a real
  // hang still fails, just 10 s later.
  testTimeout: 15_000,
  globals: true,
  // The pure project still needs the sandbox HOME env (SM_SCHEDULER_HOME etc.)
  // even with isolate: false, since src modules read it at import time.
  globalSetup: ['tests/setup/schedulerSandbox.globalSetup.cjs'],
  setupFiles: ['tests/setup/schedulerSandbox.cjs'],
}
