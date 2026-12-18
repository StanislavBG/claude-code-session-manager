import { describe, it, expect } from 'vitest'
import { attachToolResult, TOOL_RESULT_PREVIEW_MAX, type ToolUseTrace } from '../chat'

const ref = { filePath: '/tmp/x.jsonl', byteOffset: 10, byteLength: 5 }
const resultLine = (id: string | null, content: string) => ({
  message: { content: [{ type: 'tool_result', ...(id ? { tool_use_id: id } : {}), content }] },
})
const traces = (): ToolUseTrace[] => [
  { id: 'a', kind: 'tool', label: 'Read', startedAt: 1 },
  { id: 'b', kind: 'tool', label: 'Bash', startedAt: 2 },
]

describe('attachToolResult', () => {
  it('matches by tool_use id', () => {
    const next = attachToolResult(traces(), resultLine('b', 'ok\nmore'), ref)
    expect(next[0].result).toBeUndefined()
    expect(next[1]).toMatchObject({ result: 'ok\nmore', ref, startedAt: 2 })
  })
  it('falls back to the oldest trace without a result when no id', () => {
    const once = attachToolResult(traces(), resultLine(null, 'first'), ref)
    expect(once[0].result).toBe('first')
    const twice = attachToolResult(once, resultLine(null, 'second'), ref)
    expect(twice[1].result).toBe('second')
  })
  it('truncates the preview', () => {
    const next = attachToolResult(traces(), resultLine('a', 'x'.repeat(5000)), ref)
    expect(next[0].result).toHaveLength(TOOL_RESULT_PREVIEW_MAX)
  })
  it('ignores a result with no matching trace', () => {
    const t = traces()
    expect(() => attachToolResult(t, resultLine('zzz', 'r'), ref)).not.toThrow()
    expect(attachToolResult(t, resultLine('zzz', 'r'), ref)).toBe(t)
    expect(attachToolResult([], resultLine(null, 'r'), ref)).toEqual([])
    expect(() => attachToolResult(t, {}, null)).not.toThrow()
  })
})

// ─── PRD 5895: traces from replayed tool_use lines ─────────────────────────
import { vi, beforeEach } from 'vitest'
import type { TranscriptEvent } from '../../../preload/api'

let off = 1000
const useLine = (id: string, timestamp?: string): TranscriptEvent => ({
  kind: 'tool_use',
  data: null,
  raw: {
    ...(timestamp ? { timestamp } : {}),
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls -la' } }] },
  },
  previewText: 'Bash',
  ref: { filePath: '/tmp/r.jsonl', byteOffset: off++, byteLength: 5 },
})
const resLine = (id: string, body: string): TranscriptEvent => ({
  kind: 'tool_result',
  data: null,
  raw: { timestamp: '2026-12-18T10:00:05.000Z', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: body }] } },
  previewText: body,
  ref: { filePath: '/tmp/r.jsonl', byteOffset: off++, byteLength: 5 },
})
const assistantLine = (text: string): TranscriptEvent => ({
  kind: 'assistant',
  data: text,
  raw: { timestamp: '2026-12-18T09:59:00.000Z' },
  previewText: text,
  ref: { filePath: '/tmp/r.jsonl', byteOffset: off++, byteLength: 5 },
})

function installApi() {
  const h: Record<string, (e: never) => void> = {}
  const on = (k: string) => vi.fn((fn: (e: never) => void) => { h[k] = fn; return () => {} })
  vi.stubGlobal('window', {
    api: {
      chat: {
        run: vi.fn().mockResolvedValue(undefined), cancel: vi.fn(),
        onQueued: on('queued'), onRunStarted: on('started'), onOutput: on('output'), onToolUse: on('tool'),
        onComplete: on('complete'), onNeedsInput: on('needs'), onError: on('error'), onNotice: on('notice'),
        onExternalSend: on('ext'), classifyTicket: vi.fn(), createPrd: vi.fn(),
      },
      transcripts: { pathFor: vi.fn(), exists: vi.fn().mockResolvedValue(false), subscribe: vi.fn(), buffer: vi.fn(), unsubscribe: vi.fn(), onEvent: vi.fn() },
      config: { exists: vi.fn().mockResolvedValue(true), readJson: vi.fn().mockResolvedValue({ exists: false, data: null }) },
      logs: { write: vi.fn() },
      promptSessionTranscript: { append: vi.fn().mockResolvedValue({ ok: true }), read: vi.fn().mockResolvedValue({ turns: [] }) },
    },
  })
  return h as Record<string, (e: unknown) => void>
}

describe('replayed tool_use lines create traces (PRD 5895)', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
  })

  it('replay-only: trace created on the owner turn with startedAt from the line, result attached', async () => {
    installApi()
    const { useChat, ingestTranscriptEvents } = await import('../chat')
    ingestTranscriptEvents('t1', [assistantLine('Let me look.'), useLine('tu1', '2026-12-18T10:00:00.000Z'), resLine('tu1', 'file-a\nfile-b')])
    const owner = useChat.getState().get('t1').turns.find((t) => t.role === 'assistant')!
    expect(owner.toolUses).toHaveLength(1)
    expect(owner.toolUses![0]).toMatchObject({
      id: 'tu1', kind: 'tool', label: 'Bash', detail: 'ls -la',
      startedAt: Date.parse('2026-12-18T10:00:00.000Z'), result: 'file-a\nfile-b',
    })
  })

  it('no owner and not running: skipped', async () => {
    installApi()
    const { useChat, ingestTranscriptEvents } = await import('../chat')
    ingestTranscriptEvents('t0', [useLine('tu0', '2026-12-18T10:00:00.000Z')])
    const c = useChat.getState().get('t0')
    expect(c.liveToolUses).toHaveLength(0)
    expect(c.turns.every((t) => !t.toolUses?.length)).toBe(true)
  })

  it('broadcast first, then line: one trace kept after landing', async () => {
    const h = installApi()
    const { useChat, ingestTranscriptEvents } = await import('../chat')
    h.started({ tabId: 't2' })
    h.tool({ tabId: 't2', id: 'tu2', kind: 'tool', label: 'Bash', detail: 'ls -la' })
    ingestTranscriptEvents('t2', [useLine('tu2', '2026-12-18T10:00:00.000Z'), resLine('tu2', 'done')])
    expect(useChat.getState().get('t2').liveToolUses).toHaveLength(1)
    expect(useChat.getState().get('t2').liveToolUses[0].result).toBe('done')
    h.complete({ tabId: 't2', sessionId: 's', finalMessage: 'All done.' })
    const landed = useChat.getState().get('t2').turns.filter((t) => t.role === 'assistant')
    expect(landed).toHaveLength(1)
    expect(landed[0].toolUses).toHaveLength(1)
    expect(landed[0].toolUses![0]).toMatchObject({ id: 'tu2', result: 'done' })
  })

  it('no timestamp: startedAt stays undefined; replaying the same line twice gives one trace', async () => {
    const h = installApi()
    const { useChat, ingestTranscriptEvents } = await import('../chat')
    h.started({ tabId: 't3' })
    const line = useLine('tu3')
    ingestTranscriptEvents('t3', [line])
    ingestTranscriptEvents('t3', [{ ...line, ref: { ...line.ref!, byteOffset: off++ } }])
    const live = useChat.getState().get('t3').liveToolUses
    expect(live).toHaveLength(1)
    expect(live[0].startedAt).toBeUndefined()
  })
})
