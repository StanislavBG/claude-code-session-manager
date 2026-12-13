// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

/** Archiving passes the view's scope cwd through to schedule:archive-prd. */

vi.mock('../../../../lib/useScheduledPrds', () => ({
  requestScheduledPrds: vi.fn(async (cwd?: string) => [
    { slug: '1-a', title: 'A', cwd: cwd ?? '/x', path: '/x/a.md' },
  ]),
}))

import { SchedulerPrdsView } from '../SchedulerPrdsView'

let container: HTMLDivElement | null = null
let root: Root | null = null
let archivePrds: ReturnType<typeof vi.fn>

beforeEach(() => {
  archivePrds = vi.fn(async () => ({ ok: true, archived: 1, archivedTo: null, results: [{ ok: true, slug: '1-a' }] }))
  ;(globalThis as any).window.api = new Proxy({ schedule: new Proxy({ archivePrds }, {
    get: (t: any, k) => (k in t ? t[k] : vi.fn(async () => ({ ok: true }))),
  }) }, {
    get: (t: any, k) => (k in t ? t[k] : new Proxy({}, { get: () => vi.fn(async () => ({ ok: true })) })),
  })
})
afterEach(() => {
  act(() => root?.unmount())
  container?.remove(); container = null; root = null
})

async function archiveWith(scopeCwd: string | null) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(<SchedulerPrdsView scopeCwd={scopeCwd} />) })
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  const box = container.querySelector<HTMLInputElement>('input[type="checkbox"]:not([aria-label])')
    ?? Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).pop()!
  await act(async () => { box.click() })
  const open = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('Archive…'))!
  await act(async () => { open.click() })
  const confirm = Array.from(document.querySelectorAll('button')).find((b) => /^Archive \d/.test(b.textContent ?? ''))!
  await act(async () => { confirm.click() })
}

describe('SchedulerPrdsView — archive scope cwd', () => {
  it('passes scopeCwd to archivePrds', async () => {
    await archiveWith('/x')
    expect(archivePrds).toHaveBeenCalledWith(['1-a'], '/x')
  })
  it('passes undefined when unscoped', async () => {
    await archiveWith(null)
    expect(archivePrds).toHaveBeenCalledWith(['1-a'], undefined)
  })
})
