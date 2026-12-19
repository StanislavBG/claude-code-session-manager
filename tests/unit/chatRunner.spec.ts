/**
 * Unit tests for chatRunner.cjs (PRD 470): the silent `/context` probe.
 *
 * `vi.mock('electron', ...)` is set up per the PRD spec even though chatRunner.cjs's
 * top-level `require('electron')` is harmless outside a real Electron process (the
 * `electron` npm package resolves to a path string, so destructuring `ipcMain` off it
 * is simply `undefined` unless `registerChatHandlers()` is actually invoked) — this
 * spec never calls `registerChatHandlers()`, so the mock is defensive, not load-bearing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }))

// Pool size is pinned per-file; individual tests override SM_SESSION_SLOTS.
const ORIGINAL_SLOTS = process.env.SM_SESSION_SLOTS
beforeEach(() => {
  process.env.SM_SESSION_SLOTS = '2'
  // Clear lane + slot-pool state between tests. Several specs drive the REAL
  // executeRun with a fake child that never emits 'exit', so their run stays
  // in flight forever, holding a session slot and a lane seat; without this
  // the pool (3) is exhausted partway through the file and later tests see no
  // spawn at all.
  chatRunner.__resetQueueForTests()
})
afterEach(() => {
  if (ORIGINAL_SLOTS === undefined) delete process.env.SM_SESSION_SLOTS
  else process.env.SM_SESSION_SLOTS = ORIGINAL_SLOTS
})

const require = createRequire(import.meta.url)

// This repo's .cjs main-process specs load their target module via createRequire,
// which bypasses vitest's vi.mock transform pipeline. Patching the shared
// node:child_process / exchanges.cjs exports in place (before chatRunner.cjs's own
// require() destructures them) is the pattern that actually reaches chatRunner.cjs.
const cp = require('node:child_process') as { spawn: (...args: unknown[]) => unknown }
type FakeChild = EventEmitter & { stdin: EventEmitter & { write: (t: string) => boolean; end: (t?: string) => void }; stdinText: string; stdout: EventEmitter; stderr: EventEmitter; pid: number; kill: (sig?: string) => void }
let nextChild: FakeChild | null = null
let lastSpawnArgs: string[] | null = null
// Per-test override of the shared spawn stub (chatRunner.cjs destructured `spawn`
// at require time, so reassigning cp.spawn later would not reach it).
let spawnHook: ((child: FakeChild, args: string[]) => void) | null = null
cp.spawn = (...spawnCallArgs: unknown[]) => {
  const child = new EventEmitter() as FakeChild
  child.stdinText = ''
  const stdin = new EventEmitter() as FakeChild['stdin']
  stdin.write = (t: string) => { child.stdinText += t; return true }
  stdin.end = (t?: string) => { if (t) child.stdinText += t }
  child.stdin = stdin
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = 12345
  child.kill = () => {}
  nextChild = child
  lastSpawnArgs = spawnCallArgs[1] as string[]
  spawnHook?.(child, lastSpawnArgs)
  return child
}

const exchanges = require('../../src/main/exchanges.cjs') as { recordExchange: (...a: unknown[]) => Promise<unknown> }
const recordExchangeCalls: unknown[][] = []
exchanges.recordExchange = (...args: unknown[]) => {
  recordExchangeCalls.push(args)
  return Promise.resolve()
}

// The tool-risk guard settings file is written async to disk before each Claude spawn;
// stub it to null (the production failure path) so spawns stay deterministic here.
const guardSpawnSettings = require('../../src/main/lib/epic/guardSpawnSettings.cjs') as { writeToolRiskGuardSettingsFile: () => Promise<string | null> }
guardSpawnSettings.writeToolRiskGuardSettingsFile = () => Promise.resolve(null)

const agentModelResolve = require('../../src/main/lib/claude/agentModelResolve.cjs') as {
  resolveEpicModel: (opts: { cwd: string; claudeSessionId: string; fallbackModel?: string; deps?: unknown }) => string
}
const originalResolveEpicModel = agentModelResolve.resolveEpicModel

const chatRunner = require('../../src/main/chatRunner.cjs') as {
  run: (opts: Record<string, unknown>) => { accepted: boolean; queued?: boolean; reason?: string }
  attachWindow: (win: unknown) => void
  parseContextUsageMarkdown: (text: string) => {
    usedTokens: number
    totalTokens: number
    usedPct: number
    categories: Array<{ category: string; tokens: number; pct: number }>
  } | null
  __setExecutor: (fn: ((job: Record<string, unknown>) => Promise<void>) | null) => void
  __resetQueueForTests: () => void
  __liveSessionCount: () => number
  cancel: (tabId: string) => Promise<void>
  parseStopSignal: (text: string) => { questions: string[] } | null
  splitStopSignal: (text: string) => { answerBody: string; questions: string[] } | null
  STOP_SENTINEL: string
  CHAT_MODE_TRUTH_INSTRUCTION: string
  KILL_CEILING_MS: number
  KILL_CEILING_MIN: number
  WARN_CEILING_MS: number
  enqueueExternalPrompt: (tabId: string, prompt: string) => void
  settleExternalSend: (r: { requestId: unknown; disposition: string; reason?: string }) => void
  EXTERNAL_SEND_ACK_TIMEOUT_MS: number
  registerAdminRoute: (adminHttp: { registerRoute: (method: string, url: string, handler: (req: unknown, res: unknown) => Promise<void>) => void }) => void
}

function emitResultLine(child: FakeChild, resultText: string) {
  const assistantLine = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: resultText }] } })
  const resultLine = JSON.stringify({ type: 'result', subtype: 'success', result: resultText })
  child.stdout.emit('data', Buffer.from(`${assistantLine}\n${resultLine}\n`))
  // executeRun's settle() runs off 'close' (not 'exit') — see the comment at
  // its listener in chatRunner.cjs. Emitting 'exit' here left activeCount
  // never decremented once manual runs started sharing the FIFO lane's
  // activeCount bookkeeping, silently starving every later real-executeRun
  // test in this file.
  child.emit('close', 0, null)
}

async function flush() {
  await new Promise((r) => setTimeout(r, 20))
}

const CONTEXT_MARKDOWN = `## Context Usage

**Model:** claude-sonnet-5
**Tokens:** 40k / 967k (4%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 9k | 0.9% |
| System tools | 15.1k | 1.6% |
| MCP tools (deferred) | 5.5k | 0.6% |
| System tools (deferred) | 16.3k | 1.7% |
| Custom agents | 207 | 0.0% |
| Memory files | 10.6k | 1.1% |
| Skills | 5.1k | 0.5% |
| Messages | 8 | 0.0% |
| Free space | 894k | 92.5% |
| Autocompact buffer | 33k | 3.4% |

### MCP Tools

- nothing here for this test
`

describe('parseContextUsageMarkdown', () => {
  it('parses the summary line and the category table', () => {
    const result = chatRunner.parseContextUsageMarkdown(CONTEXT_MARKDOWN)
    expect(result).not.toBeNull()
    expect(result!.usedTokens).toBe(40000)
    expect(result!.totalTokens).toBe(967000)
    expect(result!.usedPct).toBe(4)
    expect(result!.categories).toContainEqual({ category: 'System prompt', tokens: 9000, pct: 0.9 })
    expect(result!.categories).toContainEqual({ category: 'Custom agents', tokens: 207, pct: 0 })
    expect(result!.categories).toContainEqual({ category: 'Free space', tokens: 894000, pct: 92.5 })
    expect(result!.categories).toHaveLength(10)
  })

  it('returns null for malformed input', () => {
    expect(chatRunner.parseContextUsageMarkdown('garbage with no sections')).toBeNull()
  })

  it('returns null for empty/non-string input', () => {
    expect(chatRunner.parseContextUsageMarkdown('')).toBeNull()
    expect(chatRunner.parseContextUsageMarkdown(undefined as unknown as string)).toBeNull()
  })
})

describe('silent flag threading (run -> waiting -> executor)', () => {
  let captured: Array<Record<string, unknown>>

  beforeEach(() => {
    captured = []
    chatRunner.__setExecutor((job) => {
      captured.push(job)
      return Promise.resolve()
    })
  })

  it('threads silent:true from run() into the executor unchanged', async () => {
    chatRunner.run({ tabId: 'tab-silent', sessionId: 'sess-1', prompt: '/context', cwd: '/tmp', resume: true, silent: true })
    await new Promise((r) => setTimeout(r, 0))
    expect(captured).toHaveLength(1)
    expect(captured[0].silent).toBe(true)
    expect(captured[0].resume).toBe(true)
  })

  it('leaves silent unset for a normal run() call (regression guard)', async () => {
    chatRunner.run({ tabId: 'tab-normal', sessionId: 'sess-2', prompt: 'hello', cwd: '/tmp', resume: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(captured).toHaveLength(1)
    expect(captured[0].silent).toBeUndefined()
  })

})

describe('concurrency (gated only by sessionSlots)', () => {
  let captured: Array<Record<string, unknown>>
  let resolvers: Array<() => void>

  beforeEach(() => {
    captured = []
    resolvers = []
    chatRunner.__setExecutor((job) => {
      captured.push(job)
      return new Promise<void>((resolve) => { resolvers.push(resolve) })
    })
  })

  // PRD 493: CONCURRENCY_CAP now governs SILENT (automated probe) runs only —
  // these were written under PRD 486 against plain (manual) run() calls, so
  // they're updated to silent:true to keep testing the FIFO lane they target.
  it('runs 2 different silent probes concurrently with slots free', async () => {
    chatRunner.run({ tabId: 'tab-conc-a', sessionId: 'sess-conc-a', prompt: 'a', cwd: '/tmp', resume: true, silent: true })
    chatRunner.run({ tabId: 'tab-conc-b', sessionId: 'sess-conc-b', prompt: 'b', cwd: '/tmp', resume: true, silent: true })
    await new Promise((r) => setTimeout(r, 0))

    // Both invoked the executor before either resolved.
    expect(captured).toHaveLength(2)
    expect(captured.map((j) => j.tabId)).toEqual(['tab-conc-a', 'tab-conc-b'])

    resolvers.forEach((resolve) => resolve())
    await new Promise((r) => setTimeout(r, 0))
  })

  it('queues a 3rd concurrent silent probe behind the 2 already running', async () => {
    chatRunner.run({ tabId: 'tab-conc-x', sessionId: 'sess-conc-x', prompt: 'x', cwd: '/tmp', resume: true, silent: true })
    chatRunner.run({ tabId: 'tab-conc-y', sessionId: 'sess-conc-y', prompt: 'y', cwd: '/tmp', resume: true, silent: true })
    chatRunner.run({ tabId: 'tab-conc-z', sessionId: 'sess-conc-z', prompt: 'z', cwd: '/tmp', resume: true, silent: true })
    await new Promise((r) => setTimeout(r, 0))

    // Only the first 2 lanes are filled; the 3rd tab is still waiting.
    expect(captured).toHaveLength(2)
    expect(captured.map((j) => j.tabId)).toEqual(['tab-conc-x', 'tab-conc-y'])

    // Freeing a lane lets the 3rd tab start.
    resolvers[0]()
    await new Promise((r) => setTimeout(r, 0))
    expect(captured).toHaveLength(3)
    expect(captured[2].tabId).toBe('tab-conc-z')

    resolvers.slice(1).forEach((resolve) => resolve())
    await new Promise((r) => setTimeout(r, 0))
  })

  it('starts 4 queued runs when 10 slots are free', async () => {
    process.env.SM_SESSION_SLOTS = '10'
    for (const n of ['a', 'b', 'c', 'd']) {
      chatRunner.run({ tabId: `tab-ten-${n}`, sessionId: `sess-ten-${n}`, prompt: n, cwd: '/tmp', resume: true, silent: true })
    }
    await new Promise((r) => setTimeout(r, 0))
    expect(captured.map((j) => j.tabId)).toEqual(['tab-ten-a', 'tab-ten-b', 'tab-ten-c', 'tab-ten-d'])

    resolvers.forEach((resolve) => resolve())
    await new Promise((r) => setTimeout(r, 0))
  })

  it('third run waits for a slot when only 2 slots exist', async () => {
    process.env.SM_SESSION_SLOTS = '2'
    for (const n of ['a', 'b', 'c']) {
      chatRunner.run({ tabId: `tab-two-${n}`, sessionId: `sess-two-${n}`, prompt: n, cwd: '/tmp', resume: true })
    }
    await new Promise((r) => setTimeout(r, 0))
    expect(captured.map((j) => j.tabId)).toEqual(['tab-two-a', 'tab-two-b'])

    resolvers[0]()
    await new Promise((r) => setTimeout(r, 0))
    expect(captured.map((j) => j.tabId)).toEqual(['tab-two-a', 'tab-two-b', 'tab-two-c'])

    resolvers.slice(1).forEach((resolve) => resolve())
    await new Promise((r) => setTimeout(r, 0))
  })
})

describe('manual runs share the FIFO lane with silent runs', () => {
  let captured: Array<Record<string, unknown>>
  let resolvers: Array<() => void>

  beforeEach(() => {
    captured = []
    resolvers = []
    chatRunner.__setExecutor((job) => {
      captured.push(job)
      return new Promise<void>((resolve) => { resolvers.push(resolve) })
    })
  })

  it('two manual runs for different tabs both invoke the executor immediately with 2 slots free', async () => {
    chatRunner.run({ tabId: 'tab-manual-a', sessionId: 'sess-manual-a', prompt: 'a', cwd: '/tmp', resume: false })
    chatRunner.run({ tabId: 'tab-manual-b', sessionId: 'sess-manual-b', prompt: 'b', cwd: '/tmp', resume: false })
    await new Promise((r) => setTimeout(r, 0))

    expect(captured).toHaveLength(2)
    expect(captured.map((j) => j.tabId).sort()).toEqual(['tab-manual-a', 'tab-manual-b'])

    resolvers.forEach((resolve) => resolve())
    await new Promise((r) => setTimeout(r, 0))
  })

  it('a manual run queues behind an already-full lane shared with silent probes', async () => {
    // Fill both lanes with silent probes first.
    chatRunner.run({ tabId: 'tab-sil-x', sessionId: 'sess-sil-x', prompt: '/context', cwd: '/tmp', resume: true, silent: true })
    chatRunner.run({ tabId: 'tab-sil-y', sessionId: 'sess-sil-y', prompt: '/context', cwd: '/tmp', resume: true, silent: true })
    await new Promise((r) => setTimeout(r, 0))
    expect(captured).toHaveLength(2)

    // A manual run on a 3rd tab must queue behind the 2 already-active lanes
    // (shared cap), not execute immediately.
    chatRunner.run({ tabId: 'tab-man-1', sessionId: 'sess-man-1', prompt: '1', cwd: '/tmp', resume: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(captured).toHaveLength(2)

    // Freeing a lane lets the queued manual run start.
    resolvers[0]()
    await new Promise((r) => setTimeout(r, 0))
    expect(captured).toHaveLength(3)
    expect(captured[2].tabId).toBe('tab-man-1')

    resolvers.slice(1).forEach((resolve) => resolve())
    await new Promise((r) => setTimeout(r, 0))
  })
})

describe('per-tab exclusivity across manual + silent tracks (PRD 493)', () => {
  // Uses the REAL executeRun (via the faked spawn/child from the top of this
  // file), because inFlight bookkeeping — which the per-tab guard reads — is
  // only populated by the real executeRun, not the __setExecutor stub.
  beforeEach(() => {
    chatRunner.__setExecutor(null)
    recordExchangeCalls.length = 0
    nextChild = null
  })

  it('a silent probe for a tab already running a manual run is dropped (per-tab guard holds)', async () => {
    const sent: Array<{ channel: string; payload: unknown }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
    })

    chatRunner.run({ tabId: 'tab-excl', sessionId: 'sess-excl', prompt: 'hello', cwd: '/tmp', resume: false })
    await flush()
    const manualChild = nextChild
    expect(manualChild).not.toBeNull()

    // While the manual run is still active (child hasn't exited), a silent
    // probe for the SAME tab must be dropped, not queued or executed —
    // no new child is spawned.
    nextChild = null
    chatRunner.run({ tabId: 'tab-excl', sessionId: 'sess-excl', prompt: '/context', cwd: '/tmp', resume: true, silent: true })
    await flush()
    expect(nextChild).toBeNull()

    emitResultLine(manualChild!, 'manual result')
    await flush()
    expect(sent.some((e) => e.channel === 'chat:run:complete')).toBe(true)
  })

  it('a manual run for a tab already running a silent probe is dropped (per-tab guard holds)', async () => {
    chatRunner.run({ tabId: 'tab-excl-2', sessionId: 'sess-excl-2', prompt: '/context', cwd: '/tmp', resume: true, silent: true })
    await flush()
    const silentChild = nextChild
    expect(silentChild).not.toBeNull()

    // While the silent probe is still active, a manual run for the SAME tab
    // must be dropped — no new child is spawned.
    nextChild = null
    chatRunner.run({ tabId: 'tab-excl-2', sessionId: 'sess-excl-2', prompt: 'hello', cwd: '/tmp', resume: false })
    await flush()
    expect(nextChild).toBeNull()

    emitResultLine(silentChild!, 'silent result')
    await flush()
  })
})

describe('recordExchange gating (real executeRun path via a faked child process)', () => {
  beforeEach(() => {
    chatRunner.__setExecutor(null) // restore the real executeRun (earlier tests stub it)
    recordExchangeCalls.length = 0
    nextChild = null
  })

  it('skips recordExchange and turn-affecting broadcasts when silent: true', async () => {
    const sent: Array<{ channel: string; payload: unknown }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
    })

    chatRunner.run({ tabId: 'tab-silent-exec', sessionId: 'sess-silent-exec', prompt: '/context', cwd: '/tmp', resume: true, silent: true })
    await flush()
    expect(nextChild).not.toBeNull()
    emitResultLine(nextChild!, 'silent probe output')
    await flush()

    expect(recordExchangeCalls).toHaveLength(0)
    expect(sent.some((e) => e.channel === 'chat:run:output')).toBe(false)
    expect(sent.some((e) => e.channel === 'chat:run:complete')).toBe(false)
  })

  it('still calls recordExchange and emits turn broadcasts when silent is unset (regression guard)', async () => {
    const sent: Array<{ channel: string; payload: unknown }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
    })

    chatRunner.run({ tabId: 'tab-visible-exec', sessionId: 'sess-visible-exec', prompt: 'hello', cwd: '/tmp', resume: false })
    await flush()
    expect(nextChild).not.toBeNull()
    emitResultLine(nextChild!, 'visible turn output')
    await flush()

    expect(recordExchangeCalls).toHaveLength(1)
    expect(sent.some((e) => e.channel === 'chat:run:output')).toBe(true)
    expect(sent.some((e) => e.channel === 'chat:run:complete')).toBe(true)
  })
})

describe('prompt-prepended instructions (real executeRun path via a faked child process)', () => {
  beforeEach(() => {
    chatRunner.__setExecutor(null) // restore the real executeRun (earlier tests stub it)
    nextChild = null
    lastSpawnArgs = null
  })

  it('prepends both STOP_SIGNAL_INSTRUCTION and CHAT_MODE_TRUTH_INSTRUCTION to the -p argv value', async () => {
    chatRunner.run({ tabId: 'tab-truth', sessionId: 'sess-truth', prompt: 'hello', cwd: '/tmp', resume: false })
    await flush()
    expect(nextChild).not.toBeNull()
    expect(lastSpawnArgs).not.toBeNull()

    const pIndex = lastSpawnArgs!.indexOf('-p')
    expect(pIndex).toBeGreaterThanOrEqual(0)
    expect(lastSpawnArgs![pIndex + 1]).toBe('--model')
    const fullPrompt = nextChild!.stdinText

    expect(fullPrompt).toContain(chatRunner.STOP_SENTINEL)
    expect(fullPrompt).toContain(chatRunner.CHAT_MODE_TRUTH_INSTRUCTION)
    expect(fullPrompt.indexOf(chatRunner.CHAT_MODE_TRUTH_INSTRUCTION)).toBeLessThan(fullPrompt.indexOf('hello'))
    expect(fullPrompt).toMatch(/one-shot|no process (survives|resumes)/i)
    expect(fullPrompt.endsWith('hello')).toBe(true)
  })

  it('delivers a 300 KB prompt in full on stdin, with no oversized argv element', async () => {
    const big = 'x'.repeat(300 * 1024)
    chatRunner.run({ tabId: 'tab-big', sessionId: 'sess-big', prompt: big, cwd: '/tmp', resume: false })
    await flush()
    expect(nextChild).not.toBeNull()
    expect(nextChild!.stdinText.endsWith(big)).toBe(true)
    for (const a of lastSpawnArgs!) expect(Buffer.byteLength(a)).toBeLessThan(131072)
  })
})

describe('per-Epic model resolution (real executeRun path via a faked child process)', () => {
  beforeEach(() => {
    chatRunner.__setExecutor(null) // restore the real executeRun
    nextChild = null
    lastSpawnArgs = null
  })

  afterEach(() => {
    agentModelResolve.resolveEpicModel = originalResolveEpicModel
  })

  it("uses the Epic's persona-derived model (e.g. opus) instead of the hardcoded 'sonnet'", async () => {
    agentModelResolve.resolveEpicModel = (opts) => (opts.claudeSessionId === 'sess-opus-persona' ? 'opus' : 'sonnet')

    chatRunner.run({ tabId: 'tab-opus-persona', sessionId: 'sess-opus-persona', prompt: 'hello', cwd: '/tmp', resume: false })
    await flush()

    expect(lastSpawnArgs).not.toBeNull()
    const mIndex = lastSpawnArgs!.indexOf('--model')
    expect(mIndex).toBeGreaterThanOrEqual(0)
    expect(lastSpawnArgs![mIndex + 1]).toBe('opus')
  })

  it("passes the resolver's fallback value straight through to --model (resolver's own no-agentType/'inherit' fallback logic is unit-tested in agentModelResolve.test.cjs)", async () => {
    agentModelResolve.resolveEpicModel = () => 'sonnet' // resolver's own fallback behavior

    chatRunner.run({ tabId: 'tab-no-agent-type', sessionId: 'sess-no-agent-type', prompt: 'hello', cwd: '/tmp', resume: false })
    await flush()

    expect(lastSpawnArgs).not.toBeNull()
    const mIndex = lastSpawnArgs!.indexOf('--model')
    expect(mIndex).toBeGreaterThanOrEqual(0)
    expect(lastSpawnArgs![mIndex + 1]).toBe('sonnet')
  })
})

describe('splitStopSignal', () => {
  const SENTINEL = chatRunner.STOP_SENTINEL

  it('splits body and questions when the sentinel is present', () => {
    const text = `Here are the five steps:\n1. one\n2. two\n\n${SENTINEL}\n{"questions":["Which env?"]}`
    const result = chatRunner.splitStopSignal(text)
    expect(result).toEqual({ answerBody: 'Here are the five steps:\n1. one\n2. two', questions: ['Which env?'] })
  })

  it('returns an empty answerBody when the sentinel is the entire reply', () => {
    const text = `${SENTINEL}\n{"questions":["What next?"]}`
    const result = chatRunner.splitStopSignal(text)
    expect(result).toEqual({ answerBody: '', questions: ['What next?'] })
  })

  it('uses the LAST sentinel occurrence when an earlier literal sentinel string appears in the body', () => {
    const text = `The sentinel is literally ${SENTINEL} in my explanation.\n\n${SENTINEL}\n{"questions":["Continue?"]}`
    const result = chatRunner.splitStopSignal(text)
    expect(result?.answerBody).toBe(`The sentinel is literally ${SENTINEL} in my explanation.`)
    expect(result?.questions).toEqual(['Continue?'])
  })

  it('supports multiple questions', () => {
    const text = `Findings here.\n\n${SENTINEL}\n{"questions":["Q1?","Q2?","Q3?"]}`
    const result = chatRunner.splitStopSignal(text)
    expect(result?.questions).toEqual(['Q1?', 'Q2?', 'Q3?'])
  })

  it('returns null (treated as complete) when the JSON after the sentinel is malformed', () => {
    const text = `Some output.\n\n${SENTINEL}\nnot json at all`
    expect(chatRunner.splitStopSignal(text)).toBeNull()
  })

  it('returns null when the sentinel is absent', () => {
    expect(chatRunner.splitStopSignal('just a normal completed reply')).toBeNull()
  })

  it('parseStopSignal stays a thin wrapper returning only questions', () => {
    const text = `Body text.\n\n${SENTINEL}\n{"questions":["Q?"]}`
    expect(chatRunner.parseStopSignal(text)).toEqual({ questions: ['Q?'] })
  })
})

describe('needs-input payload (real executeRun path via a faked child process)', () => {
  beforeEach(() => {
    chatRunner.__setExecutor(null)
    recordExchangeCalls.length = 0
    nextChild = null
  })

  it('emits answerBody on chat:run:needs-input and records it durably', async () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })

    chatRunner.run({ tabId: 'tab-needs-input', sessionId: 'sess-needs-input', prompt: 'describe the five steps', cwd: '/tmp', resume: false })
    await flush()
    expect(nextChild).not.toBeNull()

    const finalText = `1. one\n2. two\n3. three\n4. four\n5. five\n\n${chatRunner.STOP_SENTINEL}\n{"questions":["Proceed with step 6?"]}`
    emitResultLine(nextChild!, finalText)
    await flush()

    const needsInput = sent.find((e) => e.channel === 'chat:run:needs-input')
    expect(needsInput).toBeTruthy()
    expect(needsInput?.payload.answerBody).toBe('1. one\n2. two\n3. three\n4. four\n5. five')
    expect(needsInput?.payload.questions).toEqual(['Proceed with step 6?'])
    expect(needsInput?.payload.raw).toBe(finalText)

    expect(recordExchangeCalls).toHaveLength(1)
    const [call] = recordExchangeCalls
    const opts = call[0] as { result: string }
    expect(opts.result).toContain('1. one\n2. two\n3. three\n4. four\n5. five')
    expect(opts.result).toContain('[asked: Proceed with step 6?]')
  })
})

describe('kill-ceiling budget instruction (Ask 1)', () => {
  it('CHAT_MODE_TRUTH_INSTRUCTION states the same minute value as KILL_CEILING_MS / 60_000', () => {
    const expectedMinutes = String(chatRunner.KILL_CEILING_MS / 60_000)
    expect(chatRunner.CHAT_MODE_TRUTH_INSTRUCTION).toContain(`${expectedMinutes} minutes of wall-clock`)
  })
})

describe('80% warning + kill-message enrichment (Asks 2 & 3, real executeRun via fake timers)', () => {
  beforeEach(() => {
    chatRunner.__setExecutor(null) // restore the real executeRun
    nextChild = null
    lastSpawnArgs = null
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('warns at 80% but never reaches doKill when the run settles before the ceiling', async () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })

    chatRunner.run({ tabId: 'tab-warn-settle', sessionId: 'sess-warn-settle', prompt: 'do a long poll', cwd: '/tmp', resume: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(nextChild).not.toBeNull()
    const killSpy = vi.fn()
    nextChild!.kill = killSpy

    // Advance to the 80% warning point.
    await vi.advanceTimersByTimeAsync(chatRunner.WARN_CEILING_MS)
    const notice = sent.find((e) => e.channel === 'chat:run:notice')
    expect(notice).toBeTruthy()
    expect(notice?.payload.message).toMatch(/wrap up/i)

    // The run settles (child exits normally) before the ceiling fires.
    emitResultLine(nextChild!, 'done before the ceiling')
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.some((e) => e.channel === 'chat:run:complete')).toBe(true)

    // Advancing past the (now-cleared) kill ceiling must not trigger a kill.
    await vi.advanceTimersByTimeAsync(chatRunner.KILL_CEILING_MS)
    expect(killSpy).not.toHaveBeenCalled()
    expect(sent.some((e) => e.channel === 'chat:run:error')).toBe(false)
  })

  it('still kills at the unchanged ceiling when the run ignores the 80% warning, and the error payload is actionable', async () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })

    chatRunner.run({ tabId: 'tab-warn-ignore', sessionId: 'sess-warn-ignore', prompt: 'do a long poll', cwd: '/tmp', resume: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(nextChild).not.toBeNull()
    const killSpy = vi.fn()
    nextChild!.kill = killSpy

    // Emit a recent tool_use so the kill message has something concrete to cite.
    const toolUseLine = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'eas submit --platform ios' } }] },
    })
    nextChild!.stdout.emit('data', Buffer.from(`${toolUseLine}\n`))

    await vi.advanceTimersByTimeAsync(chatRunner.WARN_CEILING_MS)
    expect(sent.some((e) => e.channel === 'chat:run:notice')).toBe(true)

    // Ignore the warning; advance to the hard ceiling.
    await vi.advanceTimersByTimeAsync(chatRunner.KILL_CEILING_MS - chatRunner.WARN_CEILING_MS)
    expect(killSpy).toHaveBeenCalled()

    const killError = sent.find((e) => e.channel === 'chat:run:error')
    expect(killError).toBeTruthy()
    expect(killError?.payload.elapsedMs).toBeGreaterThanOrEqual(chatRunner.KILL_CEILING_MS)
    expect(killError?.payload.ceilingMs).toBe(chatRunner.KILL_CEILING_MS)
    expect(Array.isArray(killError?.payload.lastToolUses)).toBe(true)
    expect((killError?.payload.lastToolUses as unknown[]).length).toBeGreaterThan(0)
    expect(killError?.payload.message).toContain('Bash')
    expect(killError?.payload.message).toMatch(/verify before retrying/i)

    // Flush the resulting close event so the test doesn't leave a dangling handle.
    nextChild!.emit('close', null, 'SIGTERM')
    await vi.advanceTimersByTimeAsync(0)
  })
})

describe('enqueueExternalPrompt (PRD 753)', () => {
  it('broadcasts chat:external-send with the given tabId + prompt to the attached window', () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })

    chatRunner.enqueueExternalPrompt('tab-external', 'hello from outside')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toEqual({
      channel: 'chat:external-send',
      payload: { tabId: 'tab-external', prompt: 'hello from outside', requestId: expect.any(String) },
    })
    expect(sent[0].payload.requestId).not.toBe('')
  })

  it('is a no-op when no window is attached', () => {
    chatRunner.attachWindow(null)
    expect(() => chatRunner.enqueueExternalPrompt('tab-x', 'hi')).not.toThrow()
  })
})

describe('registerAdminRoute (PRD 753)', () => {
  function fakeReqRes(body: string) {
    const { EventEmitter: EE } = require('node:events')
    const req = new EE()
    setTimeout(() => {
      req.emit('data', Buffer.from(body))
      req.emit('end')
    }, 0)
    const res: { statusCode: number | null; body: string | null; writeHead: (s: number) => void; end: (b?: string) => void } = {
      statusCode: null,
      body: null,
      writeHead(status: number) { res.statusCode = status },
      end(b?: string) { res.body = b ?? null },
    }
    return { req, res }
  }

  it('registers POST /admin/chat/send-prompt and calls enqueueExternalPrompt on a valid body', async () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })

    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    chatRunner.registerAdminRoute({
      registerRoute: (method, url, handler) => routes.set(`${method} ${url}`, handler),
    })

    const handler = routes.get('POST /admin/chat/send-prompt')
    expect(handler).toBeTruthy()

    vi.useFakeTimers()
    const { req, res } = fakeReqRes(JSON.stringify({ tabId: 'tab-admin', prompt: 'hi from admin route' }))
    const pending = handler!(req, res)
    await vi.advanceTimersByTimeAsync(chatRunner.EXTERNAL_SEND_ACK_TIMEOUT_MS)
    await pending
    vi.useRealTimers()

    expect(sent).toEqual([
      {
        channel: 'chat:external-send',
        payload: { tabId: 'tab-admin', prompt: 'hi from admin route', requestId: expect.any(String) },
      },
    ])
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body!)).toEqual({ ok: true, disposition: 'unconfirmed', reason: 'timeout' })
  })

  function setup(sent: Array<{ channel: string; payload: Record<string, unknown> }>) {
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    chatRunner.registerAdminRoute({
      registerRoute: (method, url, handler) => routes.set(`${method} ${url}`, handler),
    })
    return routes.get('POST /admin/chat/send-prompt')!
  }

  it('answers ok:false with disposition and reason when the renderer refuses', async () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    const handler = setup(sent)
    const { req, res } = fakeReqRes(JSON.stringify({ tabId: 'sess-id', prompt: 'x' }))
    const p = handler(req, res)
    await new Promise((r) => setTimeout(r, 20))
    chatRunner.settleExternalSend({ requestId: sent[0].payload.requestId, disposition: 'refused', reason: 'unknown-tab' })
    await p
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body!)).toEqual({ ok: false, disposition: 'refused', reason: 'unknown-tab' })
  })

  it('answers ok:true with the unconfirmed disposition on an ack timeout', async () => {
    vi.useFakeTimers()
    try {
      const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
      const handler = setup(sent)
      const { req, res } = fakeReqRes(JSON.stringify({ tabId: 'tab-x', prompt: 'x' }))
      const p = handler(req, res)
      await vi.advanceTimersByTimeAsync(chatRunner.EXTERNAL_SEND_ACK_TIMEOUT_MS)
      await p
      expect(JSON.parse(res.body!)).toEqual({ ok: true, disposition: 'unconfirmed', reason: 'timeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('responds 400 on an invalid body and does not enqueue anything', async () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
    chatRunner.attachWindow({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    })

    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
    chatRunner.registerAdminRoute({
      registerRoute: (method, url, handler) => routes.set(`${method} ${url}`, handler),
    })
    const handler = routes.get('POST /admin/chat/send-prompt')!

    const { req, res } = fakeReqRes(JSON.stringify({ tabId: '' }))
    await handler(req, res)

    expect(sent).toHaveLength(0)
    expect(res.statusCode).toBe(400)
  })
})

// A colliding submission used to be discarded outright while `chat:run` still
// resolved { ok: true } — the renderer stayed at running:true forever with no
// toast and no terminal event, so a user's message could vanish because a
// background /context probe happened to hold the tab.
describe('per-tab collision handling', () => {
  let captured: Array<Record<string, unknown>>
  let release: Array<() => void>
  const tick = () => new Promise((r) => setTimeout(r, 0))

  beforeEach(() => {
    captured = []
    release = []
    chatRunner.__setExecutor((job) => {
      captured.push(job)
      return new Promise<void>((resolve) => release.push(resolve))
    })
  })

  afterEach(() => {
    release.forEach((r) => r())
    chatRunner.__setExecutor(null)
  })

  it('queues a user send behind the tab\'s in-flight run and dispatches it on settle', async () => {
    chatRunner.run({ tabId: 'tab-collide', sessionId: 'sess-c', prompt: 'first', cwd: '/tmp', resume: false })
    await tick()
    expect(captured).toHaveLength(1)

    const outcome = chatRunner.run({ tabId: 'tab-collide', sessionId: 'sess-c', prompt: 'second', cwd: '/tmp', resume: false })
    expect(outcome.accepted).toBe(true)
    expect(outcome.queued).toBe(true)

    // Still exactly one running: per-tab exclusivity holds, so the second is
    // waiting rather than racing a second --resume on the same sessionId.
    await tick()
    expect(captured).toHaveLength(1)

    release[0]()
    await tick()
    await tick()
    expect(captured).toHaveLength(2)
    expect(captured[1].prompt).toBe('second')
  })

  it('still drops a colliding silent probe rather than delaying real work', async () => {
    chatRunner.run({ tabId: 'tab-probe-collide', sessionId: 'sess-p', prompt: 'real work', cwd: '/tmp', resume: false })
    await tick()
    expect(captured).toHaveLength(1)

    const outcome = chatRunner.run({
      tabId: 'tab-probe-collide', sessionId: 'sess-p', prompt: '/context', cwd: '/tmp', resume: true, silent: true,
    })
    expect(outcome).toEqual({ accepted: false, reason: 'tab-busy-silent' })

    release[0]()
    await tick()
    await tick()
    expect(captured).toHaveLength(1)
  })
})

describe('bounded stream buffers (real executeRun path via a faked child process)', () => {
  const os = require('node:os') as typeof import('node:os')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const opsErrorLog = require('../../src/main/lib/telemetry/opsErrorLog.cjs') as { appendError: (row: Record<string, unknown>) => unknown }
  const { createHeadTailBuffer } = require('../../src/main/lib/util/headTailBuffer.cjs') as {
    createHeadTailBuffer: (max: number) => { append: (s: string) => void; matchText: () => string; preview: () => string; size: number }
  }
  const realAppendError = opsErrorLog.appendError
  const errorRows: Array<Record<string, unknown>> = []
  let scratch = ''

  beforeEach(() => {
    chatRunner.__setExecutor(null)
    nextChild = null
    lastSpawnArgs = null
    errorRows.length = 0
    opsErrorLog.appendError = (row) => { errorRows.push(row); return undefined }
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chatrunner-bounded-'))
  })
  afterEach(() => {
    opsErrorLog.appendError = realAppendError
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  it('10 MB of stderr noise then "already in use" still triggers the one-shot flag swap', async () => {
    chatRunner.run({ tabId: 'tab-stderr-cap', sessionId: 'sess-stderr-cap', prompt: 'hi', cwd: scratch, resume: false })
    await flush()
    const first = nextChild!
    expect(first).not.toBeNull()
    const noise = Buffer.alloc(1024 * 1024, 'x')
    for (let i = 0; i < 10; i++) first.stderr.emit('data', noise)
    first.stderr.emit('data', Buffer.from('\nError: Session ID x is already in use.\n'))
    first.emit('close', 1, null)
    expect(nextChild).not.toBe(first)
    expect(lastSpawnArgs).toContain('--resume')
  })

  it('head+tail buffer keeps preview exact and retained size within cap + 300', () => {
    const buf = createHeadTailBuffer(64 * 1024)
    const full = '  \n' + 'a'.repeat(50)
    buf.append(full)
    expect(buf.preview()).toBe(full.trim().slice(0, 300))
    const big = createHeadTailBuffer(64 * 1024)
    const noise = 'y'.repeat(1024 * 1024)
    big.append('boom: first line\n')
    for (let i = 0; i < 10; i++) big.append(noise)
    big.append('Error: Session ID x is already in use.')
    expect(big.size).toBeLessThanOrEqual(64 * 1024 + 301)
    expect(big.matchText()).toMatch(/Session ID .* is already in use/i)
    expect(big.preview()).toBe(('boom: first line\n' + noise).trim().slice(0, 300))
  })

  it('an 8 MB+ stdout line with no newline is dropped with exactly one ops error row', async () => {
    chatRunner.run({ tabId: 'tab-line-cap', sessionId: 'sess-line-cap', prompt: 'hi', cwd: scratch, resume: false })
    await flush()
    const child = nextChild!
    const chunk = Buffer.alloc(3 * 1024 * 1024, 'z')
    for (let i = 0; i < 6; i++) child.stdout.emit('data', chunk)
    const overflowRows = errorRows.filter((r) => String(r.message).includes('without a newline'))
    expect(overflowRows).toHaveLength(1)
    expect(overflowRows[0].scope).toBe('chatRunner')
    emitResultLine(child, 'ok')
    await flush()
  })
})

describe('per-sessionId in-flight latch (real executeRun path via a faked child process)', () => {
  const os = require('node:os') as typeof import('node:os')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const opsErrorLog = require('../../src/main/lib/telemetry/opsErrorLog.cjs') as { appendError: (row: Record<string, unknown>) => unknown }
  const realAppendError = opsErrorLog.appendError
  let scratch = ''
  let spawned: FakeChild[] = []
  let spawnArgv: string[][] = []

  beforeEach(() => {
    chatRunner.__setExecutor(null)
    opsErrorLog.appendError = () => undefined
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chatrunner-latch-'))
    spawned = []
    spawnArgv = []
  })
  afterEach(() => {
    opsErrorLog.appendError = realAppendError
    spawnHook = null
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  it('is empty after success, failure, cancel and spawn ENOENT', async () => {
    chatRunner.run({ tabId: 'l1', sessionId: 'sess-l1', prompt: 'a', cwd: scratch, resume: false })
    await flush()
    expect(chatRunner.__liveSessionCount()).toBe(1)
    emitResultLine(nextChild!, 'ok')
    await flush()
    expect(chatRunner.__liveSessionCount()).toBe(0)

    chatRunner.run({ tabId: 'l2', sessionId: 'sess-l2', prompt: 'a', cwd: scratch, resume: false })
    await flush()
    nextChild!.emit('close', 1, null)
    await flush()
    expect(chatRunner.__liveSessionCount()).toBe(0)

    chatRunner.run({ tabId: 'l3', sessionId: 'sess-l3', prompt: 'a', cwd: scratch, resume: false })
    await flush()
    const c3 = nextChild!
    const cancelled = chatRunner.cancel('l3')
    c3.emit('close', null, 'SIGTERM')
    await cancelled
    await flush() // pump()'s .finally() (which drops the latch) runs a microtask after settle
    expect(chatRunner.__liveSessionCount()).toBe(0)

    chatRunner.run({ tabId: 'l4', sessionId: 'sess-l4', prompt: 'a', cwd: scratch, resume: false })
    await flush()
    nextChild!.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }))
    await flush()
    expect(chatRunner.__liveSessionCount()).toBe(0)
  })

  it('cancel then immediate re-run of the same sessionId waits for the slow exit, then starts with --resume', async () => {
    let live = 0
    let maxLive = 0
    spawnHook = (child, args) => {
      live += 1
      maxLive = Math.max(maxLive, live)
      // Exits 500 ms after being killed, like a CLI flushing its transcript.
      child.kill = () => { setTimeout(() => { live -= 1; child.emit('close', null, 'SIGTERM') }, 500) }
      spawned.push(child)
      spawnArgv.push(args)
    }
    // process.kill(-pid) on the fake pid must not hit a real group.
    const realKill = process.kill
    process.kill = (() => { throw new Error('ESRCH') }) as typeof process.kill
    // The CLI writes <HOME>/.claude/projects/<encoded cwd>/<sid>.jsonl on first spawn; main
    // (epicSpawnPlan) then picks --resume off that transcript. Scratch HOME keeps it off the real one.
    const realHome = process.env.HOME
    process.env.HOME = scratch
    const { encodeCwd } = require('../../src/main/lib/util/encodeCwd.cjs') as { encodeCwd: (d: string) => string }
    const projDir = path.join(scratch, '.claude', 'projects', encodeCwd(scratch))
    fs.mkdirSync(projDir, { recursive: true })
    fs.writeFileSync(path.join(projDir, 'sess-l5.jsonl'), '{}\n')
    try {
      chatRunner.run({ tabId: 'l5', sessionId: 'sess-l5', prompt: 'first', cwd: scratch, resume: false })
      await flush()
      expect(spawned).toHaveLength(1)
      const cancelled = chatRunner.cancel('l5')
      chatRunner.run({ tabId: 'l5', sessionId: 'sess-l5', prompt: 'second', cwd: scratch, resume: true })
      await flush()
      expect(spawned).toHaveLength(1)
      await cancelled
      await flush()
      expect(spawned).toHaveLength(2)
      expect(maxLive).toBe(1)
      expect(spawnArgv[1]).toContain('--resume')
      spawned[1].emit('close', 0, null)
      await flush()
      expect(chatRunner.__liveSessionCount()).toBe(0)
    } finally {
      process.kill = realKill
      if (realHome === undefined) delete process.env.HOME
      else process.env.HOME = realHome
    }
  })

  it('serializes two different tabs that share one sessionId', async () => {
    chatRunner.run({ tabId: 'l6a', sessionId: 'sess-l6', prompt: 'a', cwd: scratch, resume: false })
    await flush()
    const first = nextChild!
    const outcome = chatRunner.run({ tabId: 'l6b', sessionId: 'sess-l6', prompt: 'b', cwd: scratch, resume: true })
    expect(outcome.queued).toBe(true)
    await flush()
    expect(nextChild).toBe(first)
    emitResultLine(first, 'done')
    await flush()
    expect(nextChild).not.toBe(first)
  })
})
