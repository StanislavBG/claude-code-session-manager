import { describe, it, expect, vi } from 'vitest'
import type { TranscriptEvent } from '../../../preload/api'

describe('chat.ts replay — turns keep the transcript line timestamp', () => {
  it('a replayed user and assistant turn carry raw.timestamp, not load time', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T12:00:00Z'))
    try {
      const { useChat, ingestTranscriptEvents } = await import('../chat')
      const ev = (kind: string, data: string, ts: string, off: number): TranscriptEvent => ({
        kind, data, raw: { timestamp: ts }, previewText: data,
        ref: { filePath: '/tmp/r.jsonl', byteOffset: off, byteLength: 10 },
      } as TranscriptEvent)
      ingestTranscriptEvents('tab-replay', [
        ev('user', 'old ask', '2026-12-01T08:00:00.000Z', 1),
        ev('assistant', 'old reply', '2026-12-01T08:00:05.000Z', 2),
      ])
      const turns = useChat.getState().get('tab-replay').turns.filter((t) => t.role === 'user' || t.role === 'assistant')
      expect(turns.map((t) => t.at)).toEqual([Date.parse('2026-12-01T08:00:00.000Z'), Date.parse('2026-12-01T08:00:05.000Z')])
    } finally {
      vi.useRealTimers()
    }
  })
})
