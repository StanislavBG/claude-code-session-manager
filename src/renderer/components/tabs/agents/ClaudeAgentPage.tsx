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
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="w-9 h-9 shrink-0 rounded-lg flex items-center justify-center font-serif text-lg font-semibold text-white"
            style={{ background: '#8a7a60' }}
          >
            C
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold text-fg">claude</div>
            <div className="text-[12px] text-fg-dim">Built in — your general agent. It has no file; it is your Claude setup.</div>
          </div>
        </div>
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
      {!model && (
        <div data-testid="claude-context-loading" role="status" className="text-[13px] text-fg-dim">Reading what claude starts with…</div>
      )}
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
