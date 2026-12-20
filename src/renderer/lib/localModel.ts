/**
 * Renderer twin of src/main/lib/claude/localModel.cjs's id parser (`ollama:<tag>`).
 * Same grammar; no base-URL logic (the renderer has no env). Parity with the main
 * module is asserted in __tests__/localModel.test.ts — change both together.
 */

export const LOCAL_AUTH_PLACEHOLDER = 'sm-local-model'

const LOCAL_PROVIDERS = new Set(['ollama'])
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/
const MAX_TAG = 128

export function parseLocalModel(model: unknown): { provider: string; tag: string } | null {
  if (typeof model !== 'string') return null
  const i = model.indexOf(':')
  if (i <= 0) return null
  const provider = model.slice(0, i)
  const tag = model.slice(i + 1)
  if (!LOCAL_PROVIDERS.has(provider)) return null
  if (!tag || tag.length > MAX_TAG || !TAG_RE.test(tag)) return null
  return { provider, tag }
}
