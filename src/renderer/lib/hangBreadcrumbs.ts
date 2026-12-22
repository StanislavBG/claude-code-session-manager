// Boot-time hang breadcrumbs: stage name + JS heap MB + numeric counts, written to the
// main log via window.api.logs.write. Contract (shared with main's crash report):
// scope 'renderer-breadcrumb', level 'debug', message = stage, meta = { heapMb?, ...counts }.
// Only sanitized stage names and finite numbers ever leave the renderer.

interface PerformanceWithMemory {
  memory?: { usedJSHeapSize?: number }
}

const STAGE_RE = /^[a-z0-9.:-]+$/
// Main's noteBreadcrumb (crashTelemetry.cjs) keeps 6 meta keys total: heapMb + 5 counts.
const MAX_COUNTS = 5
const COUNT_KEY_RE = /^[a-zA-Z][a-zA-Z0-9]{0,23}$/
const SAMPLE_MS = 5000
const SAMPLE_WINDOW_MS = 120000

function heapMb(): number | undefined {
  try {
    const used = (performance as unknown as PerformanceWithMemory).memory?.usedJSHeapSize
    return typeof used === 'number' && Number.isFinite(used) ? Math.round(used / 1048576) : undefined
  } catch {
    return undefined
  }
}

export function breadcrumb(stage: string, counts?: Record<string, number>): void {
  try {
    const cut = String(stage).slice(0, 40)
    const safeStage = STAGE_RE.test(cut) ? cut : 'invalid'
    const meta: Record<string, number> = {}
    const mb = heapMb()
    if (mb !== undefined) meta.heapMb = mb
    if (counts) {
      let n = 0
      for (const [k, v] of Object.entries(counts)) {
        if (n >= MAX_COUNTS) break
        if (k === 'heapMb' || !COUNT_KEY_RE.test(k)) continue
        if (typeof v !== 'number' || !Number.isFinite(v)) continue
        meta[k] = v
        n++
      }
    }
    window.api.logs.write('renderer-breadcrumb', 'debug', safeStage, meta)
  } catch {
    // never throw from a diagnostic
  }
}

let timer: ReturnType<typeof setInterval> | null = null
let deadline: ReturnType<typeof setTimeout> | null = null

function stopSampler(): void {
  if (timer) clearInterval(timer)
  if (deadline) clearTimeout(deadline)
  timer = null
  deadline = null
}

export function startBootHeapSampler(): () => void {
  if (timer) return stopSampler
  timer = setInterval(() => breadcrumb('heap'), SAMPLE_MS)
  deadline = setTimeout(stopSampler, SAMPLE_WINDOW_MS + 1)
  return stopSampler
}
