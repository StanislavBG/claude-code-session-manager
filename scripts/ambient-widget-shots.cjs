#!/usr/bin/env node
'use strict'
// Dev-only: screenshot the built Ambient widget (dist/ambient.html) in headless Chromium for every
// designed state (Off excluded) × light/dark × mini/panel, with a mocked window.api.ambient.
// Compare the PNGs with session-manager-operations/design-mocks/ambient-agent/renders/.
// Usage: node scripts/ambient-widget-shots.cjs --out <dir> [--dist <path to dist>]
// Never run from a job gate — it launches Chromium.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SERVICE_STATES = ['off', 'listening', 'thinking', 'acting', 'speaking']
const STATES = ['listening', 'thinking', 'acting', 'speaking', 'confirm', 'needs', 'error']
const THEMES = ['light', 'dark']
const MODES = ['mini', 'panel']
const WAIT_MS = 15_000
const T0 = 1_766_000_000_000

const DRIVERS = [{ id: 'session-manager', ready: true }, { id: 'desktop', ready: false, reason: 'not paired' }]
const TURNS = [{ at: T0 - 60_000, source: 'voice', text: 'What is running?', say: 'Two sessions are running.' }]

function baseStatus(state) {
  return { enabled: true, state, drivers: DRIVERS, lastTurns: TURNS, needs: [] }
}

/** Status per designed state (mode/theme applied per fixture). */
const STATE_STATUS = {
  listening: { ...baseStatus('listening'), entry: { at: T0, who: 'you', text: 'Open the ambient Epic', kind: 'you', source: 'voice' } },
  thinking: baseStatus('thinking'),
  acting: { ...baseStatus('acting'), activity: { summary: 'Opening the Ambient Agent session', driver: 'session-manager', step: 2, steps: 3 } },
  speaking: { ...baseStatus('speaking'), speaking: { text: 'Two sessions are running and one needs you.' } },
  confirm: { ...baseStatus('acting'), pending: { confirmId: 'c-1', summary: 'Cancel the running PRD 6162?', countdownS: 24 } },
  needs: { ...baseStatus('listening'), needs: [{ epicId: 'e-1', title: 'Ambient Agent', question: 'Ship the widget now or after review?' }] },
  error: { ...baseStatus('listening'), entry: { at: T0, who: 'agent', text: 'The session-manager driver did not answer.', kind: 'error', code: 'driver-timeout' } },
}

const STATE_FIXTURES = []
for (const state of STATES) {
  for (const theme of THEMES) {
    for (const mode of MODES) {
      STATE_FIXTURES.push({
        name: `${state}-${theme}-${mode}`, state, theme, mode,
        status: { ...STATE_STATUS[state], widget: { corner: 'bottom-right', offsetX: 24, offsetY: 24, mode } },
      })
    }
  }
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
function initScript(status) {
  return `(() => {
  const status = ${JSON.stringify(status)};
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
  const out = { out: path.join(os.tmpdir(), 'ambient-widget-shots'), dist: path.resolve(__dirname, '..', 'dist') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--dist') out.dist = path.resolve(argv[++i])
  }
  return out
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms))])

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const html = path.join(args.dist, 'ambient.html')
  if (!fs.existsSync(html)) {
    console.error(`ambient-widget-shots: ${html} missing — run npm run build first`)
    process.exit(1)
  }
  for (const f of STATE_FIXTURES) {
    const v = validateStatus(f.status)
    if (!v.ok) { console.error(`ambient-widget-shots: fixture ${f.name} invalid: ${v.errors.join('; ')}`); process.exit(1) }
  }
  const { chromium } = require('@playwright/test')
  fs.mkdirSync(args.out, { recursive: true })
  const url = require('node:url').pathToFileURL(html).href
  const browser = await withTimeout(chromium.launch(), WAIT_MS, 'chromium.launch')
  const failures = []
  try {
    for (const f of STATE_FIXTURES) {
      const context = await browser.newContext({ viewport: { width: 520, height: 720 }, colorScheme: f.theme })
      const page = await context.newPage()
      page.setDefaultTimeout(WAIT_MS)
      try {
        await page.addInitScript({ content: initScript(f.status) })
        await page.goto(url, { waitUntil: 'load', timeout: WAIT_MS })
        const root = page.locator(`[data-testid="ambient-widget-root"][data-mode="${f.mode}"]`).first()
        await root.waitFor({ state: 'visible', timeout: WAIT_MS })
        await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]))
        await page.waitForTimeout(300)
        await root.screenshot({ path: path.join(args.out, `${f.name}.png`), timeout: WAIT_MS })
        console.log(`wrote ${f.name}.png`)
      } catch (e) {
        failures.push(`${f.name}: ${e.message.split('\n')[0]}`)
      } finally {
        await context.close().catch(() => {})
      }
    }
  } finally {
    await browser.close().catch(() => {})
  }
  console.log(`out dir: ${args.out}`)
  if (failures.length) { console.error(failures.join('\n')); process.exit(1) }
}

module.exports = { STATE_FIXTURES, STATES, THEMES, MODES, validateStatus, initScript, parseArgs }

if (require.main === module) {
  main().catch((e) => { console.error(`ambient-widget-shots: ${e.message.split('\n')[0]}`); process.exit(1) })
}
