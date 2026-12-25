import type { AgentContext, AgentContextRow } from '../../../lib/agentContextLayers'

/** Draws a computed agent context: total + proportion bar, then one card per layer. Presentational only. */

const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n))

export function ContextStructure({ model, onOpen, agentName }: {
  model: AgentContext
  onOpen: (open: NonNullable<AgentContextRow['open']>) => void
  agentName?: string
}) {
  const who = agentName || 'claude'
  const { totalTokens, remainderTokens } = model
  const hasBar = totalTokens !== null && totalTokens > 0 && remainderTokens !== null
  const sum = (key: string) => model.layers.find((l) => l.key === key)?.rows.reduce((a, r) => a + (r.tokens ?? 0), 0) ?? 0
  const parts = hasBar
    ? [
        { id: 'remainder', label: 'Anthropic, tools and your message', tokens: remainderTokens as number, cls: 'bg-fg-faint' },
        { id: 'system', label: 'Your system', tokens: sum('system'), cls: 'bg-accent' },
        { id: 'project', label: 'Project', tokens: sum('project'), cls: 'bg-fg-dim' },
      ]
    : []

  return (
    <div data-testid="context-structure" className="flex flex-col gap-3">
      <section className="px-[18px] py-4 rounded-[14px] bg-bg-hi border border-line flex flex-col gap-2">
        {totalTokens === null ? (
          <div data-testid="context-total" className="text-[13px] text-fg-dim">No {who} session measured here yet</div>
        ) : (
          <div data-testid="context-total" className="text-[13px] text-fg">
            Starts a session here with about {fmtK(totalTokens)} tokens
            <span className="ml-2 text-[12px] text-fg-faint">measured from the latest {who} session in this project</span>
          </div>
        )}
        {hasBar && (
          <>
            <div data-testid="context-bar" className="flex h-2 w-full overflow-hidden rounded-full bg-bg">
              {parts.map((p) => (
                <div key={p.id} className={p.cls} style={{ width: `${(p.tokens / (totalTokens as number)) * 100}%` }} />
              ))}
            </div>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-fg-dim">
              {parts.map((p) => (
                <li key={p.id} data-testid={`context-part-${p.id}`}>{p.label} {fmtK(p.tokens)}</li>
              ))}
            </ul>
          </>
        )}
      </section>

      {model.layers.map((layer, i) => (
        <section key={layer.key} data-testid={`context-layer-${layer.key}`} className="px-[18px] py-4 rounded-[14px] bg-bg-hi border border-line flex flex-col gap-3">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-[0.1em] text-fg-faint">{i + 1} {layer.label}</div>
            <div className="text-[12px] text-fg-faint">{layer.note}</div>
          </div>
          {layer.rows.map((row) => (
            <div key={row.key} data-testid={`context-row-${layer.key}-${row.key}`} className="flex items-center gap-2 text-[12px] pt-3 border-t border-line first:border-t-0 first:pt-0">
              <span className="text-fg">{row.name}</span>
              <span className="flex-1 min-w-0 truncate text-fg-dim">{row.detail}</span>
              {row.warning && <span data-testid={`context-warning-${row.key}`} className="text-amber-700">{row.warning}</span>}
              {row.tokens !== null && <span className="text-fg-faint">{fmtK(row.tokens)} tokens</span>}
              {row.open && (
                <button
                  type="button"
                  aria-label={`Open ${row.name}`}
                  onClick={() => onOpen(row.open as NonNullable<AgentContextRow['open']>)}
                  className="font-medium text-accent hover:underline"
                >
                  Open ›
                </button>
              )}
            </div>
          ))}
        </section>
      ))}
    </div>
  )
}
