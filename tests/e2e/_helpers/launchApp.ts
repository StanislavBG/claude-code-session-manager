/**
 * Shared electron-launch helper for tests/e2e/*.spec.ts.
 *
 * Mirrors the inline launch pattern used in cycle2-coverage.spec.ts and
 * scheduler-resilience.spec.ts. Centralizing means cycle-3+ specs get the
 * same SM_E2E + SM_SUPERVISOR_DISABLE defaults for free.
 *
 * Existing inline helpers (cycle2-coverage.spec.ts:20, scheduler-resilience
 * .spec.ts:74) are left as-is — refactor lazily.
 */
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { NavKey } from '../../../src/renderer/lib/navKey'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(__dirname, '../../..')

/**
 * One temp sandbox per launch. Specs that seed fixtures BEFORE launch must
 * create it with createSandbox(), write under `sandbox.home` /
 * `sandbox.schedulerHome` / `sandbox.project` — never os.homedir() — and pass
 * it to launchApp({ sandbox }). Dispose with disposeSandbox() in afterAll.
 */
export type E2ESandbox = {
  root: string
  home: string
  schedulerHome: string
  worktrees: string
  /** Non-git project dir (the cwd for `openProject`) outside `home`; holds an empty
   *  `session-manager-operations/` so main registers it as a tab allowed root. */
  project: string
}

export function createSandbox(): E2ESandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-e2e-sandbox-'))
  const s: E2ESandbox = {
    root,
    home: path.join(root, 'home'),
    schedulerHome: path.join(root, 'scheduler-home'),
    worktrees: path.join(root, 'worktrees'),
    project: path.join(root, 'project'),
  }
  for (const d of [s.home, s.schedulerHome, s.worktrees, s.project]) fs.mkdirSync(d, { recursive: true })
  fs.mkdirSync(path.join(s.project, 'session-manager-operations'), { recursive: true })
  writeSandboxClaudeStub(root)
  return s
}

/** Log the claude stub appends one line to per launch. Absent = 0 launches. */
export const CLAUDE_LAUNCH_LOG = 'claude-launches.log'
export const CLAUDE_STUB_LINE_PREFIX = 'stub-launch '

/**
 * Executable stub for SM_CLAUDE_BIN (lib/claude/claudeBin.cjs honors it verbatim).
 * Lives under sandbox.root — never the runner's HOME — so no e2e dispatch can
 * reach a real `claude` (PATH would not do: resolveClaudeBin prefers absolute paths).
 */
function writeSandboxClaudeStub(root: string): string {
  const bin = path.join(root, 'claude-stub')
  const log = path.join(root, CLAUDE_LAUNCH_LOG)
  fs.writeFileSync(bin, `#!/usr/bin/env node
require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(CLAUDE_STUB_LINE_PREFIX)} + JSON.stringify(process.argv.slice(2)) + '\\n')
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'e2e stub', session_id: 'e2e-stub' }) + '\\n')
`, { mode: 0o755 })
  return bin
}

export function disposeSandbox(s: E2ESandbox | undefined): void {
  if (s) fs.rmSync(s.root, { recursive: true, force: true })
}

/** File under sandbox.root that tee.cjs fills with main-process stdout+stderr from process start. */
export const MAIN_STDOUT_LOG = 'main-stdout.log'

/**
 * Boot-output capture from process start (mechanism (a)).
 *
 * Playwright has no early-output hook: electron.launch() resolves only after the
 * app's inspector handshake, and app.process() listeners attached afterwards can
 * miss lines the main process already wrote (e.g. src/main/supervisor.cjs
 * startSupervisor's "[supervisor] started/disabled" line, logged during boot).
 *
 * So launchApp writes tee.cjs under the sandbox and loads it with
 * NODE_OPTIONS=--require=<path>. electron.launch spawns Electron with the `env`
 * we pass (https://playwright.dev/docs/api/class-electron#electron-launch), and
 * Electron's main process honors NODE_OPTIONS, preloading --require modules
 * before the app entry (src/main/index.cjs) runs
 * (https://www.electronjs.org/docs/latest/api/environment-variables#node_options,
 * https://nodejs.org/api/cli.html#-r---require-module). The tee therefore wraps
 * process.stdout/stderr.write before any app code — including startSupervisor —
 * can log. It is a no-op outside Electron's main (browser) process, because
 * NODE_OPTIONS is inherited by child node processes such as the claude stub.
 */
function writeSandboxTee(root: string): { tee: string; log: string } {
  const tee = path.join(root, 'tee.cjs')
  const log = path.join(root, MAIN_STDOUT_LOG)
  fs.writeFileSync(tee, `'use strict'
if (process.versions.electron && process.type === 'browser') {
  const fs = require('fs')
  const LOG = ${JSON.stringify(log)}
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream)
    stream.write = function (chunk, ...rest) {
      try { fs.appendFileSync(LOG, typeof chunk === 'string' ? chunk : Buffer.from(chunk)) } catch {}
      return orig(chunk, ...rest)
    }
  }
}
`)
  // Fresh log per launch (a sandbox may be reused across launches).
  fs.writeFileSync(log, '')
  return { tee, log }
}

export type LaunchOptions = {
  env?: Record<string, string>
  /** Wait for the main shell heading before returning. Default true. */
  waitForReady?: boolean
  /** Reuse a sandbox the spec already seeded; else a fresh one is created. */
  sandbox?: E2ESandbox
  /** Seed tabs.json with one active tab whose cwd is `sandbox.project`. */
  openProject?: boolean
  /** Extra Electron args, inserted before the app path. */
  extraArgs?: string[]
  /**
   * Collects the Electron main process's stdout+stderr, one entry per chunk.
   * Attached after electron.launch() resolves, so EARLY boot lines can be
   * missed — read `<sandbox.root>/main-stdout.log` (MAIN_STDOUT_LOG) for those.
   */
  mainStdout?: string[]
}

export async function launchApp(opts: LaunchOptions = {}): Promise<{
  app: ElectronApplication
  win: Page
  errors: string[]
  sandbox: E2ESandbox
}> {
  const errors: string[] = []
  // Same sandbox contract as the vitest setup (tests/setup/schedulerSandbox.*): a
  // Playwright-launched app never resolves the live scheduler home, job-worktree
  // root, admin token, or HOME. Callers may still override any key via opts.env.
  if (opts.sandbox && !fs.existsSync(opts.sandbox.home)) {
    throw new Error(`launchApp: opts.sandbox.home does not exist: ${opts.sandbox.home} (use createSandbox())`)
  }
  const sandbox = opts.sandbox ?? createSandbox()
  const sandboxEnv: Record<string, string> = {
    SM_SCHEDULER_HOME: sandbox.schedulerHome,
    SM_WORKTREE_ROOT: sandbox.worktrees,
    SM_ADMIN_TOKEN_PATH: path.join(sandbox.schedulerHome, 'admin-api.e2e.json'),
    SM_CLAUDE_VERSION: '0.0.0-e2e',
    // Hermetic dispatch: every claude launch runs the sandbox stub (override via opts.env).
    SM_CLAUDE_BIN: path.join(sandbox.root, 'claude-stub'),
    HOME: sandbox.home,
    // Fresh sandbox HOME = new installId per run = phantom install on bilko.run.
    SM_TELEMETRY: '0',
  }
  const { tee } = writeSandboxTee(sandbox.root)
  const parentNodeOptions = opts.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ''
  sandboxEnv.NODE_OPTIONS = `${parentNodeOptions} --require=${JSON.stringify(tee)}`.trim()
  if (opts.openProject) {
    // Shape read by src/main/sessionsStore.cjs load():
    // { tabs: PersistedTab[], activeTabId, savedAt } (PersistedTab in src/preload/api.d.ts).
    const dir = path.join(sandbox.home, '.claude', 'session-manager')
    fs.mkdirSync(dir, { recursive: true })
    const id = 'e2e-project-tab'
    fs.writeFileSync(path.join(dir, 'tabs.json'), JSON.stringify({
      tabs: [{ id, sessionId: id, cwd: sandbox.project, label: 'project', presetId: null }],
      activeTabId: id,
      savedAt: Date.now(),
    }))
  }
  const app = await electron.launch({
    // Force the X11 ozone backend: under `xvfb-run` DISPLAY points at a virtual
    // X server, but a COSMIC/Wayland login also exports WAYLAND_DISPLAY, which
    // Electron will otherwise probe — creating a live terminal (xterm opens a
    // new surface) then crashes the renderer with "zxdg_exporter_v2 … invalid
    // role". Pinning x11 + clearing WAYLAND_DISPLAY keeps headless runs stable.
    args: ['--ozone-platform=x11', ...(opts.extraArgs ?? []), path.join(ROOT, 'src', 'main', 'index.cjs')],
    cwd: ROOT,
    env: {
      ...process.env,
      WAYLAND_DISPLAY: '',
      ELECTRON_OZONE_PLATFORM_HINT: 'x11',
      NODE_ENV: 'development',
      SM_E2E: '1',
      SM_SUPERVISOR_DISABLE: '1',
      SM_MOCK_BILLING_KIND: 'meter_rate_limited',
      ...sandboxEnv,
      ...(opts.env ?? {}),
    },
  })
  if (opts.mainStdout) {
    const sink = opts.mainStdout
    const proc = app.process()
    proc.stdout?.on('data', (d: Buffer) => sink.push(d.toString()))
    proc.stderr?.on('data', (d: Buffer) => sink.push(d.toString()))
  }
  const win = await app.firstWindow()
  // Capture renderer-side errors so callers can assert clean mounts.
  win.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  win.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`)
  })
  if (opts.waitForReady !== false) {
    await win.waitForSelector('[data-testid="tour-tabbar"]', { timeout: 15_000 })
    await win.waitForTimeout(300)
  }
  return { app, win, errors, sandbox }
}

/**
 * NavKey -> the palette command navigateToTab fires and the query it types
 * ("go to <query>"). Each id/label mirrors src/renderer/components/CommandPalette.tsx:185-196
 * (the `nav:` commands); tests/unit/navigateToTabMap.spec.ts checks every id exists there.
 * Aliases (system-prompt, settings, extensions, agent-library) keep their own command;
 * only canonical `claude-config` has none and rides `nav:system-prompt` ("Go to CLAUDE.md").
 * `editor` is absent: the palette has no `nav:editor`.
 */
export const NAV_TAB_COMMANDS: Readonly<Partial<Record<NavKey, { cmd: string; query: string }>>> = {
  'overview':      { cmd: 'nav:overview',      query: 'overview' },
  'project-home':  { cmd: 'nav:project-home',  query: 'home' },
  'terminal':      { cmd: 'nav:terminal',      query: 'terminal' },
  'settings':      { cmd: 'nav:settings',      query: 'settings' },
  'scheduler':     { cmd: 'nav:scheduler',     query: 'scheduler' },
  'memory':        { cmd: 'nav:memory',        query: 'memory' },
  'projects':      { cmd: 'nav:projects',      query: 'file explorer' },
  'history':       { cmd: 'nav:history',       query: 'history' },
  'system-prompt': { cmd: 'nav:system-prompt', query: 'claude.md' },
  'claude-config': { cmd: 'nav:system-prompt', query: 'claude.md' },
  'agent-library': { cmd: 'nav:agent-library', query: 'agents' },
  'extensions':    { cmd: 'nav:extensions',    query: 'extensions' },
  'app-settings':  { cmd: 'nav:app-settings',  query: 'app settings' },
}

/**
 * Open the command palette and dispatch a `nav:<key>` command. Deterministic
 * across the 17 tabs — does not depend on LeftNav scroll/collapse state.
 */
export async function navigateToTab(win: Page, rawKey: string): Promise<void> {
  const entry = NAV_TAB_COMMANDS[rawKey as NavKey]
  if (!entry) throw new Error(`navigateToTab: unknown key "${rawKey}"`)
  await win.keyboard.press('Control+K')
  const palette = win.locator('[data-testid="command-palette"]')
  await palette.waitFor({ state: 'visible', timeout: 5_000 })
  // Query with the full "go to <label>" text so action commands ("Scheduler —
  // Run now") drop out. Enter, not click: the list re-renders on the scheduler's
  // 2s poller and never passes Playwright's click actionability checks.
  const input = win.locator('[data-testid="command-palette"] input[role="combobox"]')
  await input.fill(`go to ${entry.query}`)
  const target = win.locator(`button[data-cmd-id="${entry.cmd}"]`).first()
  try {
    await target.waitFor({ state: 'visible', timeout: 3_000 })
  } catch {
    throw new Error(`navigateToTab: no "${entry.cmd}" command in the palette for key "${rawKey}"`)
  }
  // Enter fires the top-ranked row; refuse unless that row is our target.
  const firstId = await palette.locator('[data-cmd-id]').first().getAttribute('data-cmd-id')
  const selected = await target.getAttribute('aria-selected')
  if (firstId !== entry.cmd && selected !== 'true') {
    throw new Error(`navigateToTab: "${entry.cmd}" is not the top palette row (top is "${firstId}") for key "${rawKey}"`)
  }
  await win.keyboard.press('Enter')
  await palette.waitFor({ state: 'hidden', timeout: 3_000 })
}
