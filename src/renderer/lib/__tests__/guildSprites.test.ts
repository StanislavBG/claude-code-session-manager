import { describe, expect, it, vi } from 'vitest'
import { AGENT_PALETTES, FIXED, HOODED_GRID, HOODED_LEGEND, drawHoodedCharacter, paletteForAgentType } from '../guildSprites'

describe('guildSprites', () => {
  it('grid is 12×14 with equal rows', () => {
    expect(HOODED_GRID).toHaveLength(14)
    for (const r of HOODED_GRID) expect(r.length).toBe(12)
  })
  it('every grid char is a legend key', () => {
    for (const r of HOODED_GRID) for (const ch of r) expect(Object.keys(HOODED_LEGEND)).toContain(ch)
  })
  it('known palettes', () => {
    expect(paletteForAgentType('bilko-outreach')).toEqual({ cloak: '#C2457A', shade: '#8E2E58', trim: '#F3C64B' })
    expect(paletteForAgentType('validator')).toEqual({ cloak: '#C99A2E', shade: '#8F6A17', trim: '#4A7BC0' })
    expect(paletteForAgentType('architect')).toEqual({ cloak: '#3F8F4A', shade: '#28652F', trim: '#E7D9A8' })
    expect(paletteForAgentType('sm')).toEqual({ cloak: '#3F8F4A', shade: '#28652F', trim: '#E7D9A8' })
    expect(paletteForAgentType('plan-reviewer')).toEqual({ cloak: '#D07A2A', shade: '#9A5518', trim: '#3B3631' })
    expect(paletteForAgentType('dev-lead')).toEqual({ cloak: '#2F8C86', shade: '#1E625E', trim: '#F0E3C0' })
  })
  it('case-insensitive', () => {
    expect(paletteForAgentType('Dev-Lead')).toEqual(paletteForAgentType('dev-lead'))
  })
  it("'' and non-string -> unknown", () => {
    const u = { cloak: '#8A847A', shade: '#5E5950', trim: '#BDB6AA' }
    expect(paletteForAgentType('')).toEqual(u)
    expect(paletteForAgentType(42)).toEqual(u)
    expect(paletteForAgentType(undefined)).toEqual(u)
  })
  it('stable fallback', () => {
    const a = paletteForAgentType('some-other-agent')
    expect(paletteForAgentType('some-other-agent')).toEqual(a)
    expect(a.cloak).toMatch(/^#/)
  })
  it('draw fills with palette colours', () => {
    const fills: string[] = []
    const ctx = { fillStyle: '' as unknown, fillRect: vi.fn(function (this: { fillStyle: string }) { fills.push(ctx.fillStyle as string) }) }
    const pal = { cloak: '#111111', shade: '#222222', trim: '#333333' }
    drawHoodedCharacter(ctx as never, 0, 0, 4, pal)
    expect(ctx.fillRect).toHaveBeenCalled()
    expect(fills).toContain('#111111')
    expect(fills).toContain('#222222')
    expect(fills).toContain('#333333')
    expect(ctx.fillRect).toHaveBeenCalledWith(4 * 4, 0, 4, 4)
  })
  it.each(['constructor', '__proto__', 'toString'])('prototype key %s -> known palette', (k) => {
    const p = paletteForAgentType(k)
    expect(Object.values(AGENT_PALETTES)).toContainEqual(p)
    expect(typeof p.cloak).toBe('string')
    expect(typeof p.shade).toBe('string')
    expect(typeof p.trim).toBe('string')
  })
  it('trim is one contiguous stripe at cols 5-6, rows 6..10 (mock)', () => {
    const rows = HOODED_GRID.map((r, i) => (r.includes('T') ? i : -1)).filter((i) => i >= 0)
    expect(rows).toEqual([6, 7, 8, 9, 10])
    for (let r = 6; r <= 10; r++) {
      expect(HOODED_GRID[r][5]).toBe('T')
      expect(HOODED_GRID[r][6]).toBe('T')
    }
    HOODED_GRID.forEach((row) => {
      for (let c = 0; c < row.length; c++) if (c !== 5 && c !== 6) expect(row[c]).not.toBe('T')
    })
  })
  it('fixed colours match the mock fills', () => {
    expect(FIXED).toEqual({ face: '#F2C9A0', eye: '#1F1D1A', leg: '#4F4A42', boot: '#2B2824' })
  })
})
