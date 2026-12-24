// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act } from 'react-dom/test-utils'

const { stub } = vi.hoisted(() => ({
  stub: (n: string) => (p: Record<string, unknown>) => createElement('div', { 'data-testid': n, 'data-path': p.path as string }),
}))
vi.mock('../../tabs/editor/HtmlPreview', () => ({ HtmlPreview: stub('html') }))
vi.mock('../../tabs/editor/MarkdownPreview', () => ({ MarkdownPreview: (p: { text: string }) => createElement('div', { 'data-testid': 'md' }, p.text) }))
vi.mock('../../tabs/editor/ImagePane', () => ({ ImagePane: stub('image') }))
vi.mock('../../tabs/editor/MediaPane', async (orig) => ({ ...(await orig<object>()), MediaPane: stub('media') }))
vi.mock('../../tabs/editor/PdfPane', () => ({ PdfPane: stub('pdf') }))
vi.mock('../../tabs/editor/TablePane', () => ({ TablePane: stub('table') }))
vi.mock('../../tabs/editor/BinaryPane', () => ({ BinaryPane: stub('binary') }))

import { ArtifactViewer, MAX_TEXT_CHARS } from '../ArtifactViewer'

const api = {
  files: { read: vi.fn() },
  config: { exists: vi.fn() },
  clipboard: { writeText: vi.fn(async () => ({ ok: true })) },
}
;(globalThis as unknown as { window: { api: unknown } }).window.api = api

let host: HTMLDivElement
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
async function mount(path: string) {
  host = document.createElement('div'); document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(ArtifactViewer, { path, name: path.split('/').pop()! })) })
  await flush()
  return root
}
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`)

beforeEach(() => {
  document.body.innerHTML = ''
  api.files.read.mockReset(); api.config.exists.mockReset().mockResolvedValue(true)
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

describe('ArtifactViewer', () => {
  it.each([
    ['/a/x.html', 'html'], ['/a/x.png', 'image'], ['/a/x.mp4', 'media'],
    ['/a/x.mp3', 'media'], ['/a/x.pdf', 'pdf'],
  ])('%s -> %s without reading text', async (p, id) => {
    await mount(p)
    expect(q(id)).toBeTruthy()
    expect(api.files.read).not.toHaveBeenCalled()
    expect(api.config.exists).toHaveBeenCalledWith(p)
  })

  it('text kinds', async () => {
    api.files.read.mockResolvedValue({ ok: true, text: 'hello' })
    await mount('/a/x.md'); expect(q('md')?.textContent).toBe('hello')
    await mount('/a/x.csv'); expect(q('table')).toBeTruthy()
    await mount('/a/x.json'); expect(q('artifact-viewer-text')?.textContent).toBe('hello')
  })

  it('binary', async () => {
    api.files.read.mockResolvedValue({ ok: false, binary: true, size: 3, mime: 'x/y' })
    await mount('/a/x.bin'); expect(q('binary')).toBeTruthy()
  })

  it('caps text and says so', async () => {
    api.files.read.mockResolvedValue({ ok: true, text: 'a'.repeat(MAX_TEXT_CHARS + 5) })
    await mount('/a/x.log')
    expect(q('artifact-viewer-text')?.textContent?.length).toBe(MAX_TEXT_CHARS)
    expect(q('artifact-viewer-cap')?.textContent).toContain('5 left out')
  })

  it('error shows Copy path; missing media too', async () => {
    api.files.read.mockResolvedValue({ ok: false, error: 'boom' })
    await mount('/a/x.txt')
    expect(q('artifact-viewer-error')?.textContent).toContain('boom')
    host.querySelector('button')!.click()
    expect(api.clipboard.writeText).toHaveBeenCalledWith('/a/x.txt')
    api.config.exists.mockResolvedValue(false)
    await mount('/a/x.mp4')
    expect(q('media')).toBeNull()
    expect(q('artifact-viewer-error')).toBeTruthy()
  })

  it('fast path switch never shows previous content', async () => {
    let resolveA: (v: unknown) => void = () => {}
    api.files.read.mockImplementation((p: string) =>
      p === '/a/a.txt' ? new Promise((r) => { resolveA = r }) : Promise.resolve({ ok: true, text: 'B' }))
    host = document.createElement('div'); document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(ArtifactViewer, { path: '/a/a.txt', name: 'a' })) })
    await act(async () => { root.render(createElement(ArtifactViewer, { path: '/a/b.txt', name: 'b' })) })
    await flush()
    await act(async () => { resolveA({ ok: true, text: 'A' }); await Promise.resolve() })
    expect(q('artifact-viewer-text')?.textContent).toBe('B')
  })

  it('root classes', async () => {
    api.files.read.mockResolvedValue({ ok: true, text: 'x' })
    await mount('/a/x.txt')
    expect(q('artifact-viewer')?.className).toContain('h-full min-h-0 min-w-0 overflow-hidden')
  })
})
