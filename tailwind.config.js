/** @type {import('tailwindcss').Config} */
// Almanac paper-warm palette. Token names match the dark-theme originals so
// the ~3,200 utility-class usages auto-reskin. Mapping (old → new):
//   bg       #0b0d10 → #f6efe1 (paper)
//   bg.elev  #12151a → #efe6d3 (panel)
//   bg.hi    #1a1f27 → #fbf6ec (card)
//   line     #242a33 → #e0d3b8 (edge)
//   fg       #e6e8ec → #2a221a (ink)
//   fg.dim   #8a93a0 → #5b4a36 (inkSoft)
//   fg.faint #545c68 → #8a7a60 (inkMute)
//   accent   #d97757 → #b85c34 (terracotta)
export default {
  content: ['./src/renderer/index.html', './src/renderer/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: {
          DEFAULT: '#f6efe1',
          elev: '#efe6d3',
          hi: '#fbf6ec',
        },
        // Top-level aliases of bg.elev / bg.hi: ~288 renderer uses write
        // `bg-elev` / `bg-hi`, which the nested token alone never generates
        // (it yields `bg-bg-elev`), so those surfaces rendered transparent.
        elev: '#efe6d3',
        hi: '#fbf6ec',
        line: '#e0d3b8',
        // Guild Hall (guild-hall-modern mock): white card surface + warm grey border.
        surface: '#ffffff',
        'line-warm': '#e4ded2',
        'guild-gold': '#C98A1E',
        'guild-track': '#EDE9E1',
        'guild-ink-warm': 'rgb(92,74,42)',
        'guild-strong-warm': 'rgb(110,71,6)',
        'guild-banner-line': 'rgb(240,221,184)',
        'guild-adjust-line': 'rgb(227,201,143)',
        'guild-amber-ink': 'rgb(138,90,11)',
        'guild-green': '#2E7D4F',
        'guild-peach': '#FDF3E3',
        rule: '#d9c9a8',
        // 2A Scheduler bands: structural = band separators + KPI verticals; inner = row separators inside a band.
        'rule-structural': '#d4ccb8',
        'rule-inner': '#e8e0cd',
        fg: {
          DEFAULT: '#2a221a',
          dim: '#5b4a36',
          faint: '#8a7a60',
        },
        accent: {
          DEFAULT: '#b85c34',
          muted: '#e8a988',
        },
        sage: '#6f7d52',
        // sage-dark = readable text shade for `good`-tone badges (paired with
        // sage as the tint/border, mirrors honey/honey-dark below).
        'sage-dark': '#4e5739',
        butter: '#e4b85a',
        // Usage tier tones — caution (≥70%) band. honey = bar/dot color,
        // honey-dark = readable text shade on the card background. Darkened
        // from the original #9a6c12 — that shade only hit ~4.0:1 on this
        // paper theme's card backgrounds, short of WCAG AA (4.5:1) for small
        // text.
        honey: '#d3a23c',
        'honey-dark': '#7b560e',
        // accent-dark = readable text shade for `accent`-tone badges (paired
        // with accent as the tint/border). Kept separate from `accent` (used
        // app-wide for buttons/links/branding) so this fix doesn't ripple
        // into unrelated accent-colored UI.
        'accent-dark': '#814024',
        'hive-teal': '#4f7d72',
        // hive-teal-dark = readable text shade on a hive-teal tint, and a
        // filled tag background for white text (mirrors sage-dark above).
        'hive-teal-dark': '#35574f',
        // History analytics dashboard — single source for delta/band tones so
        // no component hardcodes these hexes (see HistoryDashboard analytics/).
        delta: {
          good: '#566b34',
          bad: '#a3441f',
        },
        muteband: '#ded2bd',
        rhythm: '#cfc0a2',
      },
      fontFamily: {
        // Almanac trio: Geist for UI, Newsreader for editorial serif display
        // type, IBM Plex Mono for code/data. Loaded via Google Fonts in
        // index.html; CSP whitelisted in src/main/index.cjs.
        sans: ['Geist', 'system-ui', 'sans-serif'],
        serif: ['Newsreader', 'Georgia', 'serif'],
        mono: ['IBM Plex Mono', 'JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      borderRadius: {
        card: '14px',
        guild: '12px',
      },
    },
  },
  plugins: [
    // `compact:` variant — applies when <body> has `density-compact`.
    // Toggled via useDensity() in src/renderer/lib/useDensity.ts.
    function ({ addVariant }) {
      addVariant('compact', 'body.density-compact &')
    },
  ],
}
