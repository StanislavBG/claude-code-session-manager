import { useEffect, useRef, useState } from 'react'
import { computeAgentContext, type AgentContext } from '../../../lib/agentContextLayers'
import { openClaudeConfig } from '../../../lib/openClaudeConfig'
import { normalizeCwd } from '../../../lib/knownProjectAggregate'
import { useExtensionCounts } from '../../../lib/useExtensionCounts'
import { useHomeDir } from '../../../lib/useHomeDir'
import { useSessions } from '../../../state/sessions'
import { toast } from '../../../state/toast'
import { ContextStructure } from './ContextStructure'
import type { OpenProject } from './AgentDetail'

/** Read-only page for plain claude: who it is, that everything is allowed, and its context structure. */
export function ClaudeAgentPage({ projects, onBack }: { projects: OpenProject[]; onBack: () => void }) {
  const home = useHomeDir()
  const pluginCount = useExtensionCounts().plugins
  const activeCwd = useSessions((s) => {
    const t = s.tabs.find((x) => x.id === s.activeTabId)
    return t && typeof t.cwd === 'string' && t.cwd ? normalizeCwd(t.cwd) : null
  })
  const [picked, setPicked] = useState<string | null>(() =>
    activeCwd && projects.some((p) => p.cwd === activeCwd) ? activeCwd : null)
  const [model, setModel] = useState<AgentContext | null>(null)
  const [modelName, setModelName] = useState<string | null>(null)
  const reqId = useRef(0)

  useEffect(() => {
    if (!home) return
    const id = ++reqId.current
    void (async () => {
      let failing = 0
      let armoryFailed = false
      try {
        const a = await window.api.agents.armory({})
        failing = a.mcpServers.filter((m) => m.scope === 'user' && m.status === 'failing').length
      } catch { armoryFailed = true }
      let name: string | null = null
      let settingsFailed = false
      try {
        const r = await window.api.config.readJson(`${home}/.claude/settings.json`)
        if (r.error) throw new Error(r.error)
        const m = (r.data as { model?: unknown } | null)?.model
        name = typeof m === 'string' && m ? m : null
      } catch { settingsFailed = true }
      const ctx = await computeAgentContext({ home, cwd: picked, agent: null, pluginCount: pluginCount ?? null, failingUserServers: failing })
      if (id !== reqId.current) return
      setModel(ctx)
      setModelName(name)
      if (ctx.errors.length > 0) toast.error(ctx.errors.join(' '))
      if (settingsFailed) toast.error('Could not read ~/.claude/settings.json.')
      if (armoryFailed) toast.error('Could not read the tools list.')
    })()
    return () => { reqId.current++ }
  }, [home, picked, pluginCount])

  return (
    <div data-testid="claude-agent-page" className="flex flex-col gap-4">
      <div>
        <button type="button" onClick={onBack} className="text-[12px] font-medium text-accent hover:underline">← All agents</button>
      </div>
      <section className="px-[18px] py-4 rounded-[14px] bg-bg-hi border border-line flex flex-col gap-1">
        <div className="text-[15px] font-semibold text-fg">claude</div>
        <div className="text-[12px] text-fg-dim">Plain Claude Code, as you run it yourself. Nothing here changes it.</div>
        <div data-testid="claude-model" className="text-[12px] text-fg-dim">Model: {modelName ?? 'default model'}</div>
        <div className="text-[12px] text-fg">Everything allowed</div>
      </section>
      <label className="flex items-center gap-2 text-[12px] text-fg-dim">
        Project
        <select
          data-testid="claude-project-picker"
          value={picked ?? ''}
          onChange={(e) => setPicked(e.target.value || null)}
          className="rounded-md bg-bg-hi border border-line px-2 py-1 text-fg"
        >
          <option value="">No project</option>
          {projects.map((p) => <option key={p.cwd} value={p.cwd}>{p.name}</option>)}
        </select>
      </label>
      {model && (
        <ContextStructure
          model={model}
          agentName="claude"
          onOpen={(o) => openClaudeConfig(o.face === 'home'
            ? { face: 'home', tab: o.tab as never }
            : { face: 'project', cwd: picked ?? '', tab: o.tab as never })}
        />
      )}
    </div>
  )
}
