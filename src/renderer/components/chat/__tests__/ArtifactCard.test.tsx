// @vitest-environment jsdom
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { ArtifactCard, mediaTypeForPath } from '../ArtifactCard'

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })
const render = (el: ReactElement) => act(() => root.render(el))
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

describe('mediaTypeForPath', () => {
  it('classifies extensions', () => {
    expect(mediaTypeForPath('/a/b.png')).toBe('image')
    expect(mediaTypeForPath('/a/B.JPEG')).toBe('image')
    expect(mediaTypeForPath('x.svg:12')).toBe('image')
    expect(mediaTypeForPath('x.MOV:3:4')).toBe('video')
    expect(mediaTypeForPath('/v.webm')).toBe('video')
    expect(mediaTypeForPath('/a/b.ts')).toBeNull()
    expect(mediaTypeForPath('/a/noext')).toBeNull()
  })
})

describe('ArtifactCard', () => {
  it('image media uses smfile src + open in panel', () => {
    const open = vi.fn()
    render(createElement(ArtifactCard, { kind: 'media', path: '/tmp/a b.png', mediaType: 'image', caption: 'shot', onOpenInPanel: open }))
    expect(q('chat-artifact-media')).toBeTruthy()
    const img = host.querySelector('img')!
    expect(img.getAttribute('src')).toBe('smfile://local/tmp/a%20b.png')
    expect(host.textContent).toContain('shot')
    act(() => q('chat-artifact-open-in-panel')!.click())
    expect(open).toHaveBeenCalledOnce()
  })

  it('video media has controls + preload=metadata', () => {
    render(createElement(ArtifactCard, { kind: 'media', path: '/v/x.mp4', mediaType: 'video', caption: 'c' }))
    const v = host.querySelector('video')!
    expect(v.hasAttribute('controls')).toBe(true)
    expect(v.getAttribute('preload')).toBe('metadata')
    expect(v.getAttribute('src')).toBe('smfile://local/v/x.mp4')
    expect(q('chat-artifact-open-in-panel')).toBeNull()
  })

  it('relative path renders the failure row with no media element', () => {
    render(createElement(ArtifactCard, { kind: 'media', path: 'out/x.png', mediaType: 'image', caption: 'c' }))
    expect(host.querySelector('img')).toBeNull()
    expect(host.textContent).toContain('Couldn’t load x.png')
  })

  it('onError swaps to the failure row', () => {
    render(createElement(ArtifactCard, { kind: 'media', path: '/a/y.png', mediaType: 'image', caption: 'c' }))
    act(() => { host.querySelector('img')!.dispatchEvent(new Event('error')) })
    expect(host.querySelector('img')).toBeNull()
    expect(host.textContent).toContain('Couldn’t load y.png')
  })

  it('doc card fires onOpen', () => {
    const open = vi.fn()
    render(createElement(ArtifactCard, { kind: 'doc', title: 'Plan', sub: 'plan.md', onOpen: open }))
    expect(q('chat-artifact-doc')!.textContent).toContain('Plan')
    expect(host.textContent).toContain('plan.md')
    act(() => q('chat-artifact-open')!.click())
    expect(open).toHaveBeenCalledOnce()
  })
})
