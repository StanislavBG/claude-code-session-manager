import { headerLoadout } from './GearPanel'
import type { Draft } from './AgentDetail'

type Choice = 'none' | 'chosen' | 'all'

const OPTIONS: { choice: Choice; label: string }[] = [
  { choice: 'none', label: 'None' },
  { choice: 'chosen', label: 'Chosen' },
  { choice: 'all', label: 'All' },
]

const CHECKED: Record<ReturnType<typeof headerLoadout>, Choice | null> = { bare: 'none', equipped: 'chosen', unbound: 'all', undecided: null }

/** Tools segmented control: edits only the draft, with the same encodings as the first-run cards and GearPanel's equip path. */
export function ToolsChoice({ obj, set }: { obj: Draft; set: (patch: Partial<Draft>) => void }) {
  const checked = CHECKED[headerLoadout(obj)]
  const pick = (c: Choice) => {
    if (c === 'none') set({ loadout: 'bare', tools: [] })
    else if (c === 'all') set({ loadout: 'unbound', tools: ['*'] })
    else set({ loadout: 'equipped', tools: obj.tools.filter((t) => t !== '*') })
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span id="agent-tools-choice-label" className="text-[12px] font-semibold text-fg">Tools</span>
        <div role="radiogroup" aria-labelledby="agent-tools-choice-label" data-testid="agent-tools-choice" className="inline-flex rounded-[10px] border border-line overflow-hidden">
          {OPTIONS.map(({ choice, label }) => {
            const on = checked === choice
            return (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={on}
                data-choice={choice}
                onClick={() => pick(choice)}
                className={`px-2.5 h-7 text-[12px] border ${on ? 'border-accent bg-accent/10 text-fg' : 'border-transparent text-fg-dim hover:text-fg'}`}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>
      {checked === null && (
        <div data-testid="agent-tools-undecided" className="text-[11px] text-fg-faint">
          No choice saved, so it currently runs with every tool.
        </div>
      )}
    </div>
  )
}
