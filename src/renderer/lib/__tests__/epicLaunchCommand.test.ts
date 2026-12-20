import { describe, expect, it } from 'vitest'
import { buildEpicClaudeCommand, DEV_PLUGIN_ENABLED_KEY } from '../epicLaunchCommand'

describe('buildEpicClaudeCommand', () => {
  it('loop-on resume is byte-identical to the legacy command', () => {
    const base = { sessionId: 'abc', resume: true, model: 'sonnet', effort: 'high' }
    const legacy = "claude --dangerously-skip-permissions --resume 'abc' --model 'sonnet' --effort 'high'\r"
    expect(buildEpicClaudeCommand(base)).toBe(legacy)
    expect(buildEpicClaudeCommand({ ...base, developLoop: true })).toBe(legacy)
  })

  it('loop-on fresh launch is byte-identical to the legacy command', () => {
    expect(buildEpicClaudeCommand({ sessionId: 'abc', resume: false, model: 'sonnet', effort: null })).toBe(
      "claude --dangerously-skip-permissions --session-id 'abc' --model 'sonnet'\r",
    )
  })

  it('loop-off appends --settings with enabledPlugins false', () => {
    const cmd = buildEpicClaudeCommand({ sessionId: 'abc', resume: true, model: 'sonnet', developLoop: false })!
    expect(cmd.endsWith('\r')).toBe(true)
    const m = cmd.slice(0, -1).match(/ --settings '(.*)'$/)
    expect(m).not.toBeNull()
    expect(JSON.parse(m![1])).toEqual({ enabledPlugins: { [DEV_PLUGIN_ENABLED_KEY]: false } })
  })

  it('appends pack args, each shell-quoted, after the loop-off settings', () => {
    const laws = "# Context packs\n\n## iOS pack\nDon't use force unwraps."
    const cmd = buildEpicClaudeCommand({
      sessionId: 'abc',
      resume: false,
      model: 'sonnet',
      developLoop: false,
      packArgs: ['--plugin-dir', '/p/ios', '--append-system-prompt', laws],
    })
    const settings = `'${JSON.stringify({ enabledPlugins: { [DEV_PLUGIN_ENABLED_KEY]: false } })}'`
    expect(cmd).toBe(
      `claude --dangerously-skip-permissions --session-id 'abc' --model 'sonnet' --settings ${settings}` +
        ` '--plugin-dir' '/p/ios' '--append-system-prompt' '# Context packs\n\n## iOS pack\nDon'\\''t use force unwraps.'\r`,
    )
  })

  it('empty pack args leave the line unchanged', () => {
    const base = { sessionId: 'abc', resume: true, model: 'sonnet' }
    expect(buildEpicClaudeCommand({ ...base, packArgs: [] })).toBe(buildEpicClaudeCommand(base))
  })

  describe('local model', () => {
    const PREFIX = 'ANTHROPIC_BASE_URL="${SM_OLLAMA_BASE_URL:-http://127.0.0.1:11434}" ANTHROPIC_AUTH_TOKEN=sm-local-model ANTHROPIC_API_KEY= '
    it('prefixes the exact env line, passes the bare tag, omits --effort', () => {
      const cmd = buildEpicClaudeCommand({ sessionId: 'abc', resume: false, model: 'ollama:gemma4:26b-a4b', effort: 'high', platform: 'linux' })
      expect(cmd).toBe(`${PREFIX}claude --dangerously-skip-permissions --session-id 'abc' --model 'gemma4:26b-a4b'\r`)
      expect(cmd).not.toContain('--effort')
    })
    it('sonnet is unchanged with a platform passed', () => {
      expect(buildEpicClaudeCommand({ sessionId: 'abc', resume: true, model: 'sonnet', effort: 'high', platform: 'win32' })).toBe(
        "claude --dangerously-skip-permissions --resume 'abc' --model 'sonnet' --effort 'high'\r",
      )
    })
    it('refuses a local model on win32', () => {
      expect(buildEpicClaudeCommand({ sessionId: 'abc', resume: true, model: 'ollama:llama3', platform: 'win32' })).toBeNull()
    })
  })
})
