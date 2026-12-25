import { useEffect, useRef, useState } from 'react'
import { computeAgentContext, type AgentContext, type AgentContextRow } from '../../../lib/agentContextLayers'
import { openClaudeConfig } from '../../../lib/openClaudeConfig'
import { normalizeCwd } from '../../../lib/knownProjectAggregate'
import { useExtensionCounts } from '../../../lib/useExtensionCounts'
import { useHomeDir } from '../../../lib/useHomeDir'
import { useSessions } from '../../../state/sessions'
import { toast } from '../../../state/toast'

/** The active tab's project, or null when there is none. */
export function useActiveProjectCwd(): string | null {
  return useSessions((s) => {
    const t = s.tabs.find((x) => x.id === s.activeTabId)
    return t && typeof t.cwd === 'string' && t.cwd ? normalizeCwd(t.cwd) : null
  })
}

/** Open the Claude config page a context row points at; project rows open in `cwd`. */
export function openContextRow(open: NonNullable<AgentContextRow['open']>, cwd: string | null): void {
  openClaudeConfig(open.face === 'home'
    ? { face: 'home', tab: open.tab as never }
    : { face: 'project', cwd: cwd ?? '', tab: open.tab as never })
}

/**
 * Loads what a session starts with, for plain claude (`agentName` null) or a user agent, in `cwd`.
 * Reads as soon as it mounts, so mount it only where the result is shown. `model` is null until the
 * read for the current agent and project lands. `modelName` (settings.json) is read for plain claude only.
 */
export function useAgentContext({ cwd, agentName }: { cwd: string | null; agentName: string | null }): {
  model: AgentContext | null
  modelName: string | null
} {
  const home = useHomeDir()
  const pluginCount = useExtensionCounts().plugins
  const [result, setResult] = useState<{ target: string; model: AgentContext } | null>(null)
  const [modelName, setModelName] = useState<string | null>(null)
  const reqId = useRef(0)
  const target = JSON.stringify([agentName, cwd])
  // A late plugin count re-reads the same target; the same failure is then not toasted again.
  const toasted = useRef<{ target: string; messages: Set<string> }>({ target, messages: new Set() })

  useEffect(() => {
    if (!home) return
    const id = ++reqId.current
    void (async () => {
      const failures: string[] = []
      let failing = 0
      try {
        const a = await window.api.agents.armory({})
        failing = a.mcpServers.filter((m) => m.scope === 'user' && m.status === 'failing').length
      } catch { failures.push('Could not read the tools list.') }
      let name: string | null = null
      if (agentName === null) {
        try {
          const r = await window.api.config.readJson(`${home}/.claude/settings.json`)
          if (r.error) throw new Error(r.error)
          const m = (r.data as { model?: unknown } | null)?.model
          name = typeof m === 'string' && m ? m : null
        } catch { failures.unshift('Could not read ~/.claude/settings.json.') }
      }
      const agent = agentName === null ? null : { name: agentName, path: `${home}/.claude/agents/${agentName}.md` }
      const model = await computeAgentContext({ home, cwd, agent, pluginCount, failingUserServers: failing })
      if (id !== reqId.current) return
      setResult({ target, model })
      setModelName(name)
      if (model.errors.length > 0) failures.unshift(model.errors.join(' '))
      if (toasted.current.target !== target) toasted.current = { target, messages: new Set() }
      for (const message of failures) {
        if (toasted.current.messages.has(message)) continue
        toasted.current.messages.add(message)
        toast.error(message)
      }
    })()
    return () => { reqId.current++ }
  }, [home, cwd, agentName, pluginCount, target])

  return { model: result?.target === target ? result.model : null, modelName }
}
