// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installSmfileUnwrap, unwrapSmfile } from '../unwrapSmfile'

const DATA = 'data:image/svg+xml;utf8,%3Csvg%20width%3D%221%22%2F%3E'
const WRAPPED = `smfile://local/${encodeURIComponent(DATA)}`
const OTHERS = ['smfile://local/home/dev/a%20b.png', 'https://example.com/a%20b.png', DATA]

const originalSetAttribute = Element.prototype.setAttribute
const originalSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!

const restore = () => {
  Element.prototype.setAttribute = originalSetAttribute
  Object.defineProperty(HTMLImageElement.prototype, 'src', originalSrc)
}

describe('unwrapSmfile', () => {
  beforeEach(() => installSmfileUnwrap())
  afterEach(() => {
    restore()
    expect(Element.prototype.setAttribute).toBe(originalSetAttribute)
    expect(Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')).toEqual(originalSrc)
  })

  it('unwraps only smfile data URLs', () => {
    expect(unwrapSmfile(WRAPPED)).toBe(DATA)
    for (const v of OTHERS) expect(unwrapSmfile(v)).toBe(v)
  })

  it('unwraps through setAttribute', () => {
    const img = document.createElement('img')
    img.setAttribute('src', WRAPPED)
    expect(img.getAttribute('src')).toBe(DATA)
  })

  it('unwraps through the src property, and the getter returns the set value', () => {
    const img = document.createElement('img')
    img.src = WRAPPED
    expect(img.getAttribute('src')).toBe(DATA)
    expect(img.src).toBe(DATA)
  })

  it('keeps the picture when both routes run, as React does on mount', () => {
    const img = document.createElement('img')
    img.setAttribute('src', WRAPPED)
    img.src = WRAPPED
    expect(img.src).toBe(DATA)
  })

  it('passes other values and other attributes through unchanged', () => {
    for (const v of OTHERS) {
      const img = document.createElement('img')
      img.setAttribute('src', v)
      expect(img.getAttribute('src')).toBe(v)
      img.src = v
      expect(img.getAttribute('src')).toBe(v)
      expect(img.src).toBe(v)
    }
    const img = document.createElement('img')
    img.setAttribute('alt', WRAPPED)
    expect(img.getAttribute('alt')).toBe(WRAPPED)
  })
})
