import { useState } from 'react'
import { ContextStructure } from './ContextStructure'
import { openContextRow, useActiveProjectCwd, useAgentContext } from './useAgentContext'
import type { OpenProject } from './AgentDetail'

/** Read-only page for plain claude: who it is, that everything is allowed, and its context structure. */
export function ClaudeAgentPage({ projects, onBack }: { projects: OpenProject[]; onBack: () => void }) {
  const activeCwd = useActiveProjectCwd()
  const [picked, setPicked] = useState<string | null>(() =>
    activeCwd && projects.some((p) => p.cwd === activeCwd) ? activeCwd : null)
  const { model, modelName } = useAgentContext({ cwd: picked, agentName: null })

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
          onOpen={(o) => openContextRow(o, picked)}
        />
      )}
    </div>
  )
}
