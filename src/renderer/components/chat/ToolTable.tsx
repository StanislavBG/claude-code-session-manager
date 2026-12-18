import type { ToolUseTrace } from '../../state/chat'
import type { TranscriptEventRef } from '../../../preload/api'
import { toolChipLabel } from '../ChatTranscriptTurn'

export interface ToolTableRow {
  id: string
  name: string
  arg: string
  result?: string
  output?: string
  ref?: TranscriptEventRef
}

function resultGlance(s: string): string {
  const line = s.split('\n').find((l) => l.trim()) ?? ''
  return line.length > 80 ? line.slice(0, 80) : line
}

/** Maps chat tool traces to ToolTable rows; `arg` reuses the chip label helper. */
export function toolRowsFromTraces(traces: ToolUseTrace[]): ToolTableRow[] {
  return traces.map((t) => {
    const row: ToolTableRow = { id: t.id, name: t.label, arg: toolChipLabel(t) }
    if (t.result !== undefined) {
      row.result = resultGlance(t.result)
      row.output = t.result
    }
    if (t.ref) row.ref = t.ref
    return row
  })
}

const ROW_CLASS =
  'grid w-full grid-cols-[130px_1fr_auto] items-center gap-3 px-3 py-[7px] text-left'

/** Opened 'Used N tools' table: one row per call, optional output sub-row. Presentational. */
export function ToolTable({
  rows,
  showOutputs,
  onPick,
}: {
  rows: ToolTableRow[]
  showOutputs: boolean
  onPick?: (id: string) => void
}) {
  return (
    <div className="overflow-hidden rounded-[10px] bg-elev">
      {rows.map((row) => {
        const cells = (
          <>
            <span className="truncate font-medium">{row.name}</span>
            <span className="min-w-0 truncate font-mono text-[12px]" title={row.arg}>
              {row.arg}
            </span>
            <span className="text-right text-fg-dim">{row.result ?? ''}</span>
          </>
        )
        return (
          <div key={row.id} className="border-b border-border last:border-b-0">
            {onPick ? (
              <button
                type="button"
                data-testid="chat-tool-row"
                className={`${ROW_CLASS} hover:bg-hi`}
                onClick={() => onPick(row.id)}
              >
                {cells}
              </button>
            ) : (
              <div data-testid="chat-tool-row" className={ROW_CLASS}>
                {cells}
              </div>
            )}
            {showOutputs && row.output ? (
              <pre
                data-testid="chat-tool-row-output"
                className="mx-3 mb-2 whitespace-pre-wrap rounded-[6px] bg-hi p-2 font-mono text-[11.5px]"
              >
                {row.output}
              </pre>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
