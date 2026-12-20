import { shellQuote, modelFlag, effortFlag } from './presets'
import { parseLocalModel, LOCAL_AUTH_PLACEHOLDER } from './localModel'

// Re-exported so the Epic launch surface has one home for its flag helpers
// (the implementations stay in presets.ts, shared with the tab launchers).
export { shellQuote, modelFlag, effortFlag }

/** Plugin key of the dev plugin in `enabledPlugins`. MUST equal ENABLED_KEY in
 *  src/main/seedDevPlugin.cjs (the renderer cannot import main). */
export const DEV_PLUGIN_ENABLED_KEY = 'session-manager-dev@session-manager'

export interface EpicClaudeCommandInput {
  sessionId: string
  resume: boolean
  model?: string
  effort?: string | null
  /** false = Epic started with the develop loop off; absent/true = on. */
  developLoop?: boolean
  /** Context-pack CLI args from main's packs:terminal-args (`--plugin-dir`, `--append-system-prompt`);
   *  each element is shell-quoted and appended last. Absent/empty = no packs. */
  packArgs?: readonly string[]
  /** Host platform (`process.platform` shape). 'win32' refuses local models (no POSIX env prefix). */
  platform?: string
}

/** Env prefix for a local model. Accepted divergence from Chat: the Terminal expands the user's
 *  own SM_OLLAMA_BASE_URL shell variable without main's loopback check (main ignores a
 *  non-loopback override; the Terminal is the user's own shell, so it trusts it). */
export const LOCAL_MODEL_ENV_PREFIX =
  `ANTHROPIC_BASE_URL="\${SM_OLLAMA_BASE_URL:-http://127.0.0.1:11434}" ANTHROPIC_AUTH_TOKEN=${LOCAL_AUTH_PLACEHOLDER} ANTHROPIC_API_KEY= `

export const LOCAL_MODEL_WIN32_REFUSAL = 'Local models in the Terminal need a POSIX shell — use Chat'

/** The line typed into an Epic Terminal pane's shell (trailing CR included), or null when the
 *  launch is refused (local model on win32 — caller shows LOCAL_MODEL_WIN32_REFUSAL). */
export function buildEpicClaudeCommand({ sessionId, resume, model, effort, developLoop, packArgs, platform }: EpicClaudeCommandInput): string | null {
  const local = parseLocalModel(model)
  if (local && platform === 'win32') return null
  const flag = resume ? `--resume ${shellQuote(sessionId)}` : `--session-id ${shellQuote(sessionId)}`
  const settings =
    developLoop === false
      ? ` --settings ${shellQuote(JSON.stringify({ enabledPlugins: { [DEV_PLUGIN_ENABLED_KEY]: false } }))}`
      : ''
  const packs = (packArgs ?? []).map((a) => ` ${shellQuote(a)}`).join('')
  if (local) {
    return `${LOCAL_MODEL_ENV_PREFIX}claude --dangerously-skip-permissions ${flag}${modelFlag(local.tag)}${settings}${packs}\r`
  }
  return `claude --dangerously-skip-permissions ${flag}${modelFlag(model)}${effortFlag(effort)}${settings}${packs}\r`
}
