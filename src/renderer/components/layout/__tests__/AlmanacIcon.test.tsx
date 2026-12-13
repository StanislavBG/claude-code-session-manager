// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { AlmanacIcon } from '../AlmanacIcon'

describe('AlmanacIcon pause', () => {
  it('renders a solid two-bar pause', () => {
    const div = document.createElement('div')
    div.innerHTML = renderToStaticMarkup(createElement(AlmanacIcon, { name: 'pause' }))
    const rects = Array.from(div.querySelectorAll('rect'))
    expect(rects).toHaveLength(2)
    for (const r of rects) expect(r.getAttribute('fill')).toBe('currentColor')
  })
})
