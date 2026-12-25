import { describe, it, expect, vi, beforeEach } from 'vitest'
import { saveTextAttachment } from '../textAttachment'

const saveBinary = vi.fn()
const decode = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))

beforeEach(() => {
  saveBinary.mockReset()
  ;(globalThis as any).window = { api: { files: { saveBinary } } }
})

describe('saveTextAttachment', () => {
  it('writes to the attachments folder with the epics writer and returns the path', async () => {
    saveBinary.mockResolvedValue({ ok: true })
    const p = await saveTextAttachment('hello', 'a.txt', '/proj')
    expect(p).toMatch(/^\/proj\/session-manager-operations\/prompt-sessions\/attachments\/.+-a\.txt$/)
    expect(saveBinary).toHaveBeenCalledWith(p, btoa('hello'), 'epics')
  })

  it('uses a new id per call', async () => {
    saveBinary.mockResolvedValue({ ok: true })
    expect(await saveTextAttachment('x', 'a.txt', '/p')).not.toBe(await saveTextAttachment('x', 'a.txt', '/p'))
  })

  it('round-trips non-ASCII text', async () => {
    saveBinary.mockResolvedValue({ ok: true })
    const text = 'héllo — 日本語 🎉'
    await saveTextAttachment(text, 'a.txt', '/p')
    expect(decode(saveBinary.mock.calls[0][1])).toBe(text)
  })

  it('handles 262,144 characters', async () => {
    saveBinary.mockResolvedValue({ ok: true })
    const text = 'a'.repeat(262144)
    await saveTextAttachment(text, 'big.txt', '/p')
    expect(decode(saveBinary.mock.calls[0][1])).toHaveLength(262144)
  })

  it('throws on ok:false', async () => {
    saveBinary.mockResolvedValue({ ok: false, error: 'disk full' })
    await expect(saveTextAttachment('x', 'a.txt', '/p')).rejects.toThrow('Could not save "a.txt": disk full')
  })

  it('throws when saveBinary throws', async () => {
    saveBinary.mockRejectedValue(new Error('boom'))
    await expect(saveTextAttachment('x', 'a.txt', '/p')).rejects.toThrow('Could not save "a.txt": boom')
  })
})
