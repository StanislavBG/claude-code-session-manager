import { useEffect, type ReactNode } from 'react'
import { useUiChromePrefs } from '../../state/uiChromePrefs'
import { AlmanacIcon } from './AlmanacIcon'

export interface CollapsibleColumnProps {
  /** Stable id persisted in uiChromePrefs.collapsedColumns. */
  id: string
  /** Human label, e.g. "Sessions" -> "Collapse Sessions" / "Show Sessions". */
  label: string
  /** Whole Tailwind width class literal for the expanded state, e.g. "w-72". */
  widthClass: string
  testId: string
  /** Whole Tailwind literal applied to the expanded wrapper only (surface + border). */
  surfaceClass?: string
  className?: string
  children: ReactNode
}

/**
 * Left side column that collapses to a 32px vertical rail. Children stay
 * mounted while collapsed (their container becomes `hidden`) so scroll
 * position and local state survive a toggle.
 */
export function CollapsibleColumn({ id, label, widthClass, testId, surfaceClass, className, children }: CollapsibleColumnProps) {
  const collapsed = useUiChromePrefs((s) => s.collapsedColumns.includes(id))
  const setColumnCollapsed = useUiChromePrefs((s) => s.setColumnCollapsed)
  const hydrate = useUiChromePrefs((s) => s.hydrate)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  const extra = className ? ` ${className}` : ''

  return (
    <div
      data-testid={testId}
      className={(collapsed ? 'relative flex h-full shrink-0 w-8' : `relative flex h-full shrink-0 ${widthClass}` + (surfaceClass ? ' ' + surfaceClass : '')) + extra}
    >
      {collapsed && (
        <button
          type="button"
          onClick={() => setColumnCollapsed(id, false)}
          data-testid={`${testId}-expand`}
          title={`Show ${label}`}
          aria-label={`Show ${label}`}
          aria-expanded={false}
          className="w-8 h-full shrink-0 flex flex-col items-center gap-2 py-2 border-r border-line text-fg-faint hover:text-fg hover:bg-bg-hi transition-colors"
        >
          <span style={{ display: 'inline-flex', transform: 'rotate(0deg)' }}>
            <AlmanacIcon name="chevron" size={13} stroke={1.8} />
          </span>
          <span className="text-[10px] tracking-wide [writing-mode:vertical-rl]">{label}</span>
        </button>
      )}
      <div data-testid={`${testId}-body`} className={collapsed ? 'hidden' : 'flex flex-col h-full min-h-0 min-w-0 flex-1'}>
        {children}
      </div>
      {!collapsed && (
        <div className="w-3 shrink-0 h-full flex items-center justify-center">
          <button
            type="button"
            onClick={() => setColumnCollapsed(id, true)}
            data-testid={`${testId}-collapse`}
            title={`Collapse ${label}`}
            aria-label={`Collapse ${label}`}
            aria-expanded={true}
            className="w-3 h-8 flex items-center justify-center rounded-sm text-current opacity-60 hover:opacity-100 transition-opacity"
          >
            <span style={{ display: 'inline-flex', transform: 'rotate(180deg)' }}>
              <AlmanacIcon name="chevron" size={11} stroke={1.8} />
            </span>
          </button>
        </div>
      )}
    </div>
  )
}
