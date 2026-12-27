// @vitest-environment node
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'

const root = path.resolve(__dirname, '../../../..')

function ruleBody(css: string, selector: string): string {
  const i = css.indexOf(`${selector} {`)
  if (i < 0) return ''
  return css.slice(i, css.indexOf('}', i))
}

describe('tailwind elev/hi colour aliases', () => {
  it('generates bg-elev, bg-hi, bg-bg-elev and hover:bg-elev with real fills', async () => {
    const result = await postcss([
      tailwindcss({
        config: path.resolve(root, 'tailwind.config.js'),
        content: [{ raw: 'bg-elev bg-hi bg-bg-elev hover:bg-elev border-elev', extension: 'html' }],
      } as never),
    ]).process('@tailwind utilities;', { from: undefined })
    const css = result.css
    const elev = 'rgb(239 230 211'
    const hi = 'rgb(251 246 236'
    expect(ruleBody(css, '.bg-elev')).toContain(elev)
    expect(ruleBody(css, '.bg-hi')).toContain(hi)
    expect(ruleBody(css, '.bg-bg-elev')).toContain(elev)
    expect(ruleBody(css, '.hover\\:bg-elev:hover')).toContain(elev)
    expect(ruleBody(css, '.border-elev')).toContain(elev)
    // One Tailwind build takes 4-5 s, right at the 5 s default, so a busy machine timed it out.
  }, 30_000)
})
