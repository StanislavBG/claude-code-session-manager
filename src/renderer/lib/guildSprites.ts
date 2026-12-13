/** Hooded pixel character for Guild Hall agent tiles (mock: design-mocks/guild-hall-modern). */

export interface HoodedPalette {
  cloak: string
  shade: string
  trim: string
}

/** 12 wide × 14 tall. '.' = transparent. */
export const HOODED_GRID: readonly string[] = [
  '....HHHH....',
  '...HHHHHH...',
  '..HHHHHHHH..',
  '..HSFFFFSH..',
  '..HFEFFEFH..',
  '..HSFFFFSH..',
  '.HHHSSSSHHH.',
  '.HHHHHHHHHH.',
  '.SHHTTTTHHS.',
  '.SHHHHHHHHS.',
  '..SHHHHHHS..',
  '...LL..LL...',
  '...LL..LL...',
  '..BBB..BBB..',
]

export const HOODED_LEGEND = {
  '.': 'transparent',
  H: 'cloak',
  S: 'shade',
  T: 'trim',
  F: 'face',
  E: 'eye',
  L: 'leg',
  B: 'boot',
} as const

const FIXED = { face: '#F2D3B1', eye: '#2A2420', leg: '#3B3631', boot: '#231F1C' }

export function drawHoodedCharacter(
  ctx: Pick<CanvasRenderingContext2D, 'fillRect' | 'fillStyle'>,
  x: number,
  y: number,
  scale: number,
  palette: HoodedPalette,
): void {
  const colours: Record<string, string> = {
    H: palette.cloak,
    S: palette.shade,
    T: palette.trim,
    F: FIXED.face,
    E: FIXED.eye,
    L: FIXED.leg,
    B: FIXED.boot,
  }
  HOODED_GRID.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) {
      const col = colours[row[c]]
      if (!col) continue
      ctx.fillStyle = col
      ctx.fillRect(x + c * scale, y + r * scale, scale, scale)
    }
  })
}

const P = (cloak: string, shade: string, trim: string): HoodedPalette => ({ cloak, shade, trim })

export const AGENT_PALETTES: Readonly<Record<string, HoodedPalette>> = {
  'bilko-outreach': P('#C2457A', '#8E2E58', '#F3C64B'),
  validator: P('#C99A2E', '#8F6A17', '#4A7BC0'),
  architect: P('#3F8F4A', '#28652F', '#E7D9A8'),
  'plan-reviewer': P('#D07A2A', '#9A5518', '#3B3631'),
  'dev-lead': P('#2F8C86', '#1E625E', '#F0E3C0'),
  unknown: P('#8A847A', '#5E5950', '#BDB6AA'),
}

const PICKS = Object.values(AGENT_PALETTES)

export function paletteForAgentType(agentType: unknown): HoodedPalette {
  if (typeof agentType !== 'string' || agentType.trim() === '') return AGENT_PALETTES.unknown
  const key = agentType.trim().toLowerCase()
  const known = AGENT_PALETTES[key]
  if (known) return known
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return PICKS[h % PICKS.length]
}
