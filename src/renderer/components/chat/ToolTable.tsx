import type { ToolUseTrace } from '../../state/chat'
import type { TranscriptEventRef } from '../../../preload/api'

export interface ToolTableRow {
  id: string
  name: string
  arg: string
  result?: string
  output?: string
  ref?: TranscriptEventRef
}

/** Limits page size only (a result can be one huge line); the visible cut is the cell's CSS `truncate`. */
const RESULT_GLANCE_MAX_CHARS = 500

function resultGlance(s: string): string {
  const line = s.split('\n').find((l) => l.trim()) ?? ''
  return line.slice(0, RESULT_GLANCE_MAX_CHARS)
}

/** Maps chat tool traces to ToolTable rows; `arg` is the full call argument, never the label. */
export function toolRowsFromTraces(traces: ToolUseTrace[]): ToolTableRow[] {
  return traces.map((t) => {
    const row: ToolTableRow = { id: t.id, name: t.label, arg: t.detail ?? t.diff?.filePath ?? '' }
    if (t.result !== undefined) {
      row.result = resultGlance(t.result)
      row.output = t.result
    }
    if (t.ref) row.ref = t.ref
    return row
  })
}

const ROW_CLASS =
  'grid w-full grid-cols-[minmax(0,min(130px,24cqw))_minmax(0,1fr)_auto] items-center gap-3 px-3 py-[7px] text-left text-[13px]'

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
    <div data-testid="chat-tool-table" className="overflow-hidden rounded-[10px] bg-elev [container-type:inline-size]">
      {rows.map((row) => {
        const cells = (
          <>
            <span className="truncate font-semibold" title={row.name}>{row.name}</span>
            <span
              data-testid="chat-tool-row-arg"
              className="min-w-0 truncate whitespace-nowrap font-mono text-[12px]"
              title={row.arg || undefined}
            >
              {row.arg}
            </span>
            <span
              data-testid="chat-tool-row-result"
              className="max-w-[40cqw] truncate whitespace-nowrap text-right text-[12px] text-fg-dim"
              title={row.result || undefined}
            >
              {row.result ?? ''}
            </span>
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
