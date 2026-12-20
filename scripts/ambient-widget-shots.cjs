#!/usr/bin/env node
'use strict'
// Dev-only: screenshot the built Ambient widget (dist/ambient.html) in headless Chromium for every
// designed state (Off excluded) × light/dark × mini/panel, with a mocked window.api.ambient.
// Compare the PNGs with session-manager-operations/design-mocks/ambient-agent/renders/.
// Serves dist/ from a loopback http server (Chromium blocks Vite's crossorigin module scripts over
// file://) and sets window.__AMBIENT_SHOTS__ per fixture so the voice hook never touches the mic.
// Usage: node scripts/ambient-widget-shots.cjs --out <dir> [--dist <path to dist>] [--strict]
// Run with --strict in the shots-render job gate; otherwise run by hand (architect at PLAN SETTLED,
// validator). --strict exits 1 on a missing PNG, a root data-phase != expectedPhase, or a
// mic-blocked page without 'Can\u2019t hear you'.
// Exit 1: missing dist/ambient.html, invalid fixture, or strict failure. Exit 2: chromium unavailable.

const fs = require('node:fs')
const os = require('node:os')
const http = require('node:http')
const path = require('node:path')

const SERVICE_STATES = ['off', 'listening', 'thinking', 'acting', 'speaking']
const STATES = ['listening', 'thinking', 'acting', 'speaking', 'confirm', 'needs', 'error']
const THEMES = ['light', 'dark']
const MODES = ['mini', 'panel']
const WAIT_MS = 15_000
const T0 = 1_766_000_000_000

// Real ids from src/main/lib/ambient/builtinDrivers.cjs; activity.driver is the display label.
const DRIVERS = [{ id: 'sm', ready: true }, { id: 'session', ready: true }, { id: 'desktop', ready: false, reason: 'Desktop control is off.' }]

function baseStatus(state, lastTurns = []) {
  return { enabled: true, state, drivers: DRIVERS, lastTurns, needs: [] }
}

// Board copy (session-manager-operations/design-mocks/ambient-agent/boards/) so shots compare
// like-for-like with renders/*.png. Each value cites the board it is copied from.
const BOARD_COPY = {
  listening: { heard: 'open the bur', lastAgent: 'Ambient is on.' }, // 03-Listening-light
  thinking: { you: 'open the burrow session' }, // 10-Thinking-dark
  acting: { summary: 'Opening burrow', agent: 'Ambient is on.', you: 'open the burrow session', step: 2, steps: 3 }, // 05-Acting-light
  confirm: { summary: 'Set theme to dark', you: 'turn dark mode on', countdownS: 24 }, // 07-Waiting-for-confirm-light
  speaking: { you: 'what\u2019s running in burrow?', say: 'Two sessions are running in burrow. One of them needs you.' }, // 06-Speaking
  needs: { title: 'burrow', question: 'Should the parser tests cover the legacy format too?', agent: 'burrow needs you.' }, // 20-Flow-7-A-session-needs-you
  micBlocked: { error: 'Voice: mic denied', label: 'Can\u2019t hear you' }, // 23-Errors-and-edge-cases (mic blocked)
  error: { you: 'open the burow sesion', error: 'I didn\u2019t catch that.' }, // 23-Errors-and-edge-cases
}

const youEntry = (text) => ({ at: T0, who: 'you', text, kind: 'you', source: 'voice' })

/** Status per designed state (mode/theme applied per fixture). */
const STATE_STATUS = {
  listening: { ...baseStatus('listening'), entry: { at: T0, who: 'agent', text: BOARD_COPY.listening.lastAgent, kind: 'agent' } },
  thinking: { ...baseStatus('thinking'), entry: youEntry(BOARD_COPY.thinking.you) },
  // Board 05 order: agent 'Ambient is on.' then the you line; no status.entry.
  acting: { ...baseStatus('acting', [{ at: T0 - 2000, source: 'agent', text: BOARD_COPY.acting.agent, say: '' }, { at: T0 - 1000, source: 'voice', text: BOARD_COPY.acting.you, say: '' }]), activity: { summary: BOARD_COPY.acting.summary, driver: 'Session Manager', step: BOARD_COPY.acting.step, steps: BOARD_COPY.acting.steps } },
  speaking: { ...baseStatus('speaking', [{ at: T0 - 1000, source: 'voice', text: BOARD_COPY.speaking.you, say: BOARD_COPY.speaking.say }]), speaking: { text: BOARD_COPY.speaking.say } },
  confirm: { ...baseStatus('acting'), entry: youEntry(BOARD_COPY.confirm.you), pending: { confirmId: 'c-1', summary: BOARD_COPY.confirm.summary, countdownS: BOARD_COPY.confirm.countdownS } },
  needs: { ...baseStatus('listening'), entry: { at: T0, who: 'agent', kind: 'agent', text: BOARD_COPY.needs.agent }, needs: [{ epicId: 'e-1', title: BOARD_COPY.needs.title, question: BOARD_COPY.needs.question }] },
  error: { ...baseStatus('listening', [{ at: T0 - 1000, source: 'voice', text: BOARD_COPY.error.you, say: '' }]), entry: { at: T0, who: 'agent', text: BOARD_COPY.error.error, kind: 'error', code: 'not-understood' } },
  // No status.entry: the main service never emits mic-error; the error comes only from voice.error.
  'mic-blocked': { ...baseStatus('listening') },
}

/** Voice values fed through window.__AMBIENT_SHOTS__ per state. */
const STATE_VOICE = {
  listening: { heard: BOARD_COPY.listening.heard, level: 0.45 },
  // Shots-mode mic error: the widget treats the mic as blocked (board 23).
  'mic-blocked': { heard: '', level: 0, error: BOARD_COPY.micBlocked.error },
}

/** Page colour behind the transparent widget: boards/proto.tokens.css --desk. */
const DESK = { light: '#E3DDD3', dark: '#141210' }
const deskCss = (theme) => `html,body{background:${DESK[theme]} !important}`

/** Extra fixtures beyond the 7 phase states; mic-blocked renders the error phase. */
const EXTRA_STATES = { 'mic-blocked': 'error' }

const STATE_FIXTURES = []
for (const state of [...STATES, ...Object.keys(EXTRA_STATES)]) {
  for (const theme of THEMES) {
    for (const mode of MODES) {
      STATE_FIXTURES.push({
        name: `${state}-${theme}-${mode}`, state, theme, mode, expectedPhase: EXTRA_STATES[state] || state,
        voice: STATE_VOICE[state] || { heard: '', level: 0 },
        status: { ...STATE_STATUS[state], widget: { corner: 'bottom-right', offsetX: 24, offsetY: 24, mode } },
        // A mic error opens the panel by itself (board 23); mini shots collapse it first.
        ...(state === 'mic-blocked' && mode === 'mini' ? { collapseAfterError: true } : {}),
      })
    }
  }
}

/** 40-char title: the mini capsule shows the two-line wrap and the 28-char cut. */
const LONG_NEEDS_TITLE = 'parser-legacy-format-migration-followups'
STATE_FIXTURES.push({
  name: 'needs-long-title-light-mini', state: 'needs', theme: 'light', mode: 'mini', expectedPhase: 'needs',
  voice: { heard: '', level: 0 },
  status: {
    ...STATE_STATUS.needs,
    entry: { at: T0, who: 'agent', kind: 'agent', text: `${LONG_NEEDS_TITLE} needs you.` },
    needs: [{ epicId: 'e-2', title: LONG_NEEDS_TITLE, question: BOARD_COPY.needs.question }],
    widget: { corner: 'bottom-right', offsetX: 24, offsetY: 24, mode: 'mini' },
  },
})

/** Pure strict page check. Returns a list of mismatch messages (empty = pass). */
function strictPageCheck({ fixture, panelMicBlocked, panelPresent }) {
  const out = []
  if (fixture.state !== 'mic-blocked') return out
  if (fixture.mode === 'panel' && panelMicBlocked !== 1) out.push(`${fixture.name}: expected exactly 1 ambient-panel-mic-blocked, got ${panelMicBlocked}`)
  if (fixture.mode === 'mini' && panelPresent) out.push(`${fixture.name}: mini mic-blocked page still shows the panel`)
  return out
}

/** Pure two-line check for the needs mini label: height must be at most 2 × line-height. Returns mismatch messages. */
function needsLabelLinesCheck({ name, height, lineHeight }) {
  if (!(lineHeight > 0) || !(height >= 0)) return [`${name}: needs label line-height unmeasurable (height ${height}, line-height ${lineHeight})`]
  return height <= 2 * lineHeight + 0.5 ? [] : [`${name}: needs label is ${height}px tall, over 2 lines of ${lineHeight}px`]
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = (v) => typeof v === 'string'
const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

/** Hand-written AmbientStatus check (src/preload/api.d.ts). Returns { ok, errors }. */
function validateStatus(s) {
  const errors = []
  if (!isObj(s)) return { ok: false, errors: ['status is not an object'] }
  if (typeof s.enabled !== 'boolean') errors.push('enabled must be boolean')
  if (!SERVICE_STATES.includes(s.state)) errors.push(`state must be one of ${SERVICE_STATES.join('|')}`)
  if (!Array.isArray(s.drivers)) errors.push('drivers must be an array')
  else s.drivers.forEach((d, i) => { if (!isObj(d) || !isStr(d.id) || typeof d.ready !== 'boolean') errors.push(`drivers[${i}] invalid`) })
  if (!Array.isArray(s.lastTurns)) errors.push('lastTurns must be an array')
  else s.lastTurns.forEach((t, i) => { if (!isObj(t) || !isNum(t.at) || !isStr(t.source) || !isStr(t.text) || !isStr(t.say)) errors.push(`lastTurns[${i}] invalid`) })
  if (!Array.isArray(s.needs)) errors.push('needs must be an array')
  else s.needs.forEach((n, i) => { if (!isObj(n) || !isStr(n.epicId) || !isStr(n.title) || !isStr(n.question)) errors.push(`needs[${i}] invalid`) })
  if (s.activity !== undefined) {
    const a = s.activity
    if (!isObj(a) || !isStr(a.summary) || !isStr(a.driver) || (a.step !== undefined && !isNum(a.step)) || (a.steps !== undefined && !isNum(a.steps))) errors.push('activity invalid')
  }
  if (s.speaking !== undefined && (!isObj(s.speaking) || !isStr(s.speaking.text))) errors.push('speaking invalid')
  if (s.pending !== undefined) {
    const p = s.pending
    if (!isObj(p) || !isStr(p.confirmId) || !isStr(p.summary) || !isNum(p.countdownS)) errors.push('pending invalid')
  }
  if (s.entry !== undefined) {
    const e = s.entry
    if (!isObj(e) || !isNum(e.at) || !['you', 'agent'].includes(e.who) || !isStr(e.text) || !['you', 'agent', 'system', 'error'].includes(e.kind)) errors.push('entry invalid')
  }
  if (s.widget !== undefined) {
    const w = s.widget
    if (!isObj(w) || !['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(w.corner) || !isNum(w.offsetX) || !isNum(w.offsetY) || !['mini', 'panel'].includes(w.mode)) errors.push('widget invalid')
  }
  return { ok: errors.length === 0, errors }
}

/** Init script run before page scripts: window.api.ambient mock + voice stubs. */
function initScript(status, voice = { heard: '', level: 0 }) {
  return `(() => {
  const status = ${JSON.stringify(status)};
  window.__AMBIENT_SHOTS__ = ${JSON.stringify(voice)};
  const ok = (v) => Promise.resolve(v);
  const noop = () => () => {};
  const ambient = {
    setEnabled: () => ok({ ok: true, status }),
    turn: () => ok({ ok: true, turnId: 't-1' }),
    stop: () => ok({ ok: true }),
    answer: () => ok({ ok: true }),
    status: () => ok({ ok: true, status }),
    reportFocus: () => ok({ ok: true }),
    fit: (p) => ok({ ok: true, bounds: { x: 0, y: 0, width: p.width, height: p.height } }),
    setMode: (p) => ok({ ok: true, mode: p.mode }),
    speakState: () => ok({ ok: true }),
    onState: noop, onSpeak: noop, onStopSpeaking: noop, onFocusEpic: noop,
  };
  window.api = Object.assign(window.api || {}, { ambient });
  // Voice stubs: no mic, no audio graph, so no voice error line in the shots.
  const fakeTrack = { stop() {}, kind: 'audio', enabled: true };
  const fakeStream = { getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] };
  try {
    if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: {}, configurable: true });
    navigator.mediaDevices.getUserMedia = () => Promise.resolve(fakeStream);
  } catch (e) {}
  const node = () => ({ connect() {}, disconnect() {}, port: { postMessage() {}, onmessage: null }, gain: { value: 1 } });
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: () => Promise.resolve() }; }
    createMediaStreamSource() { return node(); }
    createGain() { return node(); }
    createAnalyser() { return Object.assign(node(), { getFloatTimeDomainData() {}, getByteFrequencyData() {} }); }
    createScriptProcessor() { return node(); }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }
  window.AudioContext = FakeAudioContext;
  window.webkitAudioContext = FakeAudioContext;
  window.AudioWorkletNode = function () { return node(); };
})();`
}

function parseArgs(argv) {
  const out = { out: path.join(os.tmpdir(), 'ambient-shots-gate'), dist: path.resolve(__dirname, '..', 'dist'), strict: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--dist') out.dist = path.resolve(argv[++i])
    else if (argv[i] === '--strict') out.strict = true
  }
  return out
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms))])

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream', '.ico': 'image/x-icon' }

/** Static loopback server over `root`; resolves { server, origin }. */
function serveDir(root) {
  const base = path.resolve(root)
  const server = http.createServer((req, res) => {
    let rel
    try { rel = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname) } catch { res.writeHead(400); res.end(); return }
    const file = path.resolve(base, '.' + rel)
    if (file !== base && !file.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' })
      res.end(buf)
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }))
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const html = path.join(args.dist, 'ambient.html')
  if (!fs.existsSync(html)) {
    console.error(`ambient-widget-shots: ${html} missing — run npm run build first`)
    return 1
  }
  for (const f of STATE_FIXTURES) {
    const v = validateStatus(f.status)
    if (!v.ok) { console.error(`ambient-widget-shots: fixture ${f.name} invalid: ${v.errors.join('; ')}`); return 1 }
  }
  fs.mkdirSync(args.out, { recursive: true })
  const { server, origin } = await serveDir(args.dist)
  const failures = []
  const mismatches = []
  try {
    const { chromium } = require('@playwright/test')
    let browser
    try { browser = await withTimeout(chromium.launch(), WAIT_MS, 'chromium.launch') } catch (e) {
      console.error(`ambient-widget-shots: chromium unavailable: ${String(e && e.message).split('\n')[0]}`)
      return 2
    }
    try {
      for (const f of STATE_FIXTURES) {
        const context = await browser.newContext({ viewport: { width: 520, height: 720 }, colorScheme: f.theme })
        const page = await context.newPage()
        page.setDefaultTimeout(WAIT_MS)
        try {
          await page.addInitScript({ content: initScript(f.status, f.voice) })
          await page.goto(`${origin}/ambient.html`, { waitUntil: 'load', timeout: WAIT_MS })
          await page.addStyleTag({ content: deskCss(f.theme) })
          if (f.collapseAfterError) {
            // A mic error opens the panel by itself (board 23); collapse it to reach mini.
            await page.locator('[data-testid="ambient-panel"]').first().waitFor({ state: 'visible', timeout: WAIT_MS })
            await page.locator('[data-testid="ambient-panel-collapse"]').first().click({ timeout: WAIT_MS })
          }
          const root = page.locator(`[data-testid="ambient-widget-root"][data-mode="${f.mode}"]`).first()
          await root.waitFor({ state: 'visible', timeout: WAIT_MS })
          await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]))
          await page.waitForTimeout(300)
          const phase = await root.getAttribute('data-phase')
          if (phase !== f.expectedPhase) {
            const msg = `${f.name}: data-phase ${phase} != expected ${f.expectedPhase}`
            mismatches.push(msg)
            console.warn(`warning: ${msg}`)
          }
          if (f.state === 'mic-blocked') {
            const text = await page.evaluate(() => document.body.innerText || '')
            if (!text.includes(BOARD_COPY.micBlocked.label)) {
              const msg = `${f.name}: page text lacks '${BOARD_COPY.micBlocked.label}'`
              mismatches.push(msg)
              console.warn(`warning: ${msg}`)
            }
            const panelMicBlocked = await page.locator('[data-testid="ambient-panel-mic-blocked"]').count()
            const panelPresent = (await page.locator('[data-testid="ambient-panel"]').count()) > 0
            for (const msg of strictPageCheck({ fixture: f, panelMicBlocked, panelPresent })) {
              mismatches.push(msg)
              console.warn(`warning: ${msg}`)
            }
          }
          if (f.state === 'needs' && f.mode === 'mini') {
            const m = await page.locator('[data-testid="ambient-capsule-label"]').first().evaluate((el) => {
              const cs = getComputedStyle(el)
              let lh = parseFloat(cs.lineHeight)
              if (!Number.isFinite(lh)) lh = parseFloat(cs.fontSize) * 1.2
              return { height: el.getBoundingClientRect().height, lineHeight: lh }
            })
            for (const msg of needsLabelLinesCheck({ name: f.name, ...m })) {
              mismatches.push(msg)
              console.warn(`warning: ${msg}`)
            }
          }
          const png = path.join(args.out, `${f.name}.png`)
          await root.screenshot({ path: png, timeout: WAIT_MS })
          if (!fs.existsSync(png)) throw new Error('png not written')
          console.log(`wrote ${f.name}.png`)
        } catch (e) {
          failures.push(`${f.name}: ${String(e && e.message).split('\n')[0]}`)
        } finally {
          await context.close().catch(() => {})
        }
      }
    } finally {
      await browser.close().catch(() => {})
    }
  } finally {
    await new Promise((r) => server.close(() => r()))
  }
  console.log(`out dir: ${args.out}`)
  if (failures.length) console.error(failures.join('\n'))
  if (args.strict && (failures.length || mismatches.length)) return 1
  return failures.length ? 1 : 0
}

module.exports = { STATE_FIXTURES, BOARD_COPY, DESK, deskCss, STATES, THEMES, MODES, validateStatus, initScript, parseArgs, serveDir, strictPageCheck, needsLabelLinesCheck, LONG_NEEDS_TITLE }

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error(`ambient-widget-shots: ${String(e && e.message).split('\n')[0]}`); process.exit(1) })
}
