/**
 * SessionActionsBar — the Sessions workspace toolbar, one chip per hot key.
 *
 * Built for a column as narrow as 180px; the parent owns the width. Three
 * stacked parts: "+ New Session" (always visible); the Hot keys line, which
 * folds the chips and carries the "New Macro" and "⋯" manage icon buttons;
 * then one chip per Macro shown in the active project (machine-local macro
 * library, `lib/useMacros.ts`). The manage panel (per-project visibility,
 * edit, delete) opens inline; the macro editor and the inputs form open in a
 * Modal, because neither fits the column. A
 * `surface: 'project-video'` macro is one project's own Video tool (Project
 * Home ▸ Video): it is never shown here — not in the strip, not in the manage
 * panel — so no other project can switch it on.
 *
 * Pressing a Macro button is the same act as pressing "+ New Session" and
 * filling the card in — it goes through the one Epic-minting IPC handler that
 * holds MINT_AUTHORITY_NEW_EPIC_UI (see `src/main/lib/epic/epicMint.cjs`), composes
 * its opening prompt through `composeEpicIntake` (Actor = the macro's agent,
 * Mission = its tag, Goal = its prompt), approves it out of `proposed`, and
 * sends that prompt. A shortcut around the New Session card, never a second
 * creation path.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { toast } from '../../state/toast'
import { useAgentPersonas } from '../../lib/useAgentPersonas'
import { useMacros, macrosForProject } from '../../lib/useMacros'
import { useMacroLaunch } from '../../lib/useMacroLaunch'
import { useUiChromePrefs } from '../../state/uiChromePrefs'
import { normalizeCwd } from '../../lib/knownProjectAggregate'
import type { Macro } from '../../../preload/api'
import { AlmanacIcon } from '../layout/AlmanacIcon'
import { Modal } from '../ui/Modal'
import { MacroEditor } from './MacroEditor'
import { MacroInputsForm } from './MacroInputsForm'

/** Id in uiChromePrefs.collapsedColumns that holds the folded state. */
const FOLD_ID = 'sidebar-hotkeys'

const CHIP =
  'inline-block h-6 max-w-full truncate rounded-md border border-line bg-bg-hi px-1.5 text-[11px] font-semibold text-fg-dim transition-colors'
/** In a narrow column a chip takes at most half the line, so two always share it. */
const CHIP_NARROW = '[@container(max-width:200px)]:max-w-[calc(50%-2px)]'
const ICON_BTN =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-dim transition-colors hover:bg-bg-hi hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed'

function macroTooltip(m: Macro): string {
  const first = m.prompt.split('\n').find((l) => l.trim()) ?? ''
  return `${m.label} — Start a new ${m.tag} session as "${m.agentName}": ${first.trim()}`
}

/** Modal whose body scrolls, so the form's buttons stay reachable on a short window. */
function FormModal({ title, size, onClose, children }: { title: string; size: 'sm' | 'md'; onClose: () => void; children: ReactNode }) {
  return (
    <Modal open onClose={onClose} title={title} size={size}>
      <div className="max-h-[80vh] overflow-y-auto">{children}</div>
    </Modal>
  )
}

function ManagePanel({
  macros,
  cwd,
  onEdit,
}: {
  macros: Macro[]
  cwd: string | null
  onEdit: (m: Macro) => void
}) {
  const [confirming, setConfirming] = useState<string | null>(null)
  const here = cwd ? normalizeCwd(cwd) : null

  const toggle = async (m: Macro, enabled: boolean) => {
    if (!cwd) return
    try {
      const r = await window.api.macros.setProject({ id: m.id, cwd, enabled })
      if (!r.ok) toast.error(r.error)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }
  // A '*' macro is shown in every project, so "remove from this project" is
  // refused by macroLibrary — its Delete is the editor's "Delete everywhere"
  // (deleteMacro resolves { ok: true } or throws; the catch toasts).
  const remove = async (m: Macro, all: boolean) => {
    setConfirming(null)
    try {
      if (all) {
        await window.api.macros.delete({ id: m.id })
        return
      }
      if (!cwd) return
      const r = await window.api.macros.removeFromProject({ id: m.id, cwd })
      if (!r.ok) toast.error(r.error)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div data-testid="hotkey-manage-panel" className="flex flex-col gap-1 rounded-lg border border-line bg-bg-hi p-2">
      {macros.map((m) => {
        const all = m.projects.includes('*')
        const shown = all || (here !== null && m.projects.some((p) => normalizeCwd(p) === here))
        return (
          <div key={m.id} data-testid="hotkey-manage-row" data-macro-id={m.id} className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11.5px]">
            {/* flex-auto: takes its full label width, so the controls wrap below it in a narrow column. */}
            <label className="flex min-w-0 max-w-full flex-auto items-center gap-1.5 text-fg-dim" title={all ? 'Shown in every project' : 'Shown in this project'}>
              <input
                type="checkbox"
                data-testid="hotkey-manage-toggle"
                checked={shown}
                disabled={all || !cwd}
                onChange={(e) => void toggle(m, e.target.checked)}
                aria-label={`Show ${m.label} in this project`}
              />
              <span className="truncate text-fg" title={m.label}>{m.label}</span>
            </label>
            {all && <span className="text-[10px] text-fg-faint">every project</span>}
            {m.surface === 'project-home' && (
              <span data-testid="hotkey-manage-surface" className="text-[10px] text-fg-faint">Project Home</span>
            )}
            {confirming === m.id ? (
              <>
                <span className="min-w-0 text-fg-dim">{all ? 'Delete from every project?' : 'Remove from this project?'}</span>
                <button type="button" data-testid="hotkey-delete-yes" onClick={() => void remove(m, all)} className="font-semibold text-red-500">
                  Yes
                </button>
                <button type="button" data-testid="hotkey-delete-no" onClick={() => setConfirming(null)} className="text-fg-dim hover:text-fg">
                  No
                </button>
              </>
            ) : (
              // One flex item, so the two never land on different lines.
              <span className="flex shrink-0 items-center gap-x-1.5">
                <button type="button" data-testid="hotkey-edit" onClick={() => onEdit(m)} className="text-fg-dim hover:text-fg">
                  Edit
                </button>
                {/* removeFromProject refuses built-ins and rows not listed here. */}
                {!m.builtin && shown && (
                  <button type="button" data-testid="hotkey-delete" onClick={() => setConfirming(m.id)} className="text-fg-dim hover:text-red-500">
                    Delete
                  </button>
                )}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export interface SessionActionsBarProps {
  onNew: () => void
  onSelect: (id: string) => void
}

export function SessionActionsBar({ onNew, onSelect }: SessionActionsBarProps) {
  const personas = useAgentPersonas()
  const { launch, launching, cwd } = useMacroLaunch(onSelect, personas)
  const { macros: all, loaded } = useMacros()
  // Project Video tools live only in their project's Project Home ▸ Video.
  const library = all.filter((m) => m.surface !== 'project-video')
  const macros = macrosForProject(library, cwd)
  const [editor, setEditor] = useState<{ macro: Macro | null } | null>(null)
  const folded = useUiChromePrefs((s) => s.collapsedColumns.includes(FOLD_ID))
  const setColumnCollapsed = useUiChromePrefs((s) => s.setColumnCollapsed)
  const hydrate = useUiChromePrefs((s) => s.hydrate)
  const [managing, setManaging] = useState(false)
  const [pending, setPending] = useState<Macro | null>(null)

  useEffect(() => {
    void hydrate()
  }, [hydrate])

  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="session-actions-bar">
      <button
        type="button"
        onClick={onNew}
        data-testid="epic-queue-new"
        className="w-full truncate rounded-md border border-transparent bg-accent px-2.5 py-1 text-[11.5px] font-semibold text-white shadow-sm transition-colors"
      >
        + New Session
      </button>

      <div className="flex min-w-0 items-center gap-0.5">
        <button
          type="button"
          onClick={() => setColumnCollapsed(FOLD_ID, !folded)}
          aria-expanded={!folded}
          title={folded ? 'Show hot keys' : 'Hide hot keys'}
          data-testid="hotkeys-toggle"
          className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md text-left text-[11px] font-semibold text-fg-dim transition-colors hover:text-fg"
        >
          <AlmanacIcon name={folded ? 'chevron' : 'caret'} size={12} className="shrink-0" />
          <span className="truncate">
            Hot keys <span className="font-normal text-fg-faint">{macros.length}</span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => setEditor({ macro: null })}
          disabled={!cwd}
          aria-label="New Macro"
          title={cwd ? 'New Macro: create a hot key that starts a session with a saved agent, tag and prompt' : 'Open a project tab to create a macro'}
          data-testid="hotkey-new-macro"
          className={ICON_BTN}
        >
          <AlmanacIcon name="plus" size={13} />
        </button>
        {library.length > 0 && (
          <button
            type="button"
            onClick={() => setManaging((v) => !v)}
            aria-label="Manage hot keys"
            aria-expanded={managing}
            title="Manage hot keys"
            data-testid="hotkey-manage"
            className={ICON_BTN}
          >
            ⋯
          </button>
        )}
      </div>

      {!folded && (!loaded || macros.length > 0) && (
        <div className="[container-type:inline-size] flex min-w-0 flex-wrap gap-1">
          {!loaded && (
            <span data-testid="hotkey-loading" className={`${CHIP} leading-[22px] opacity-60 cursor-default`}>
              Loading hot keys…
            </span>
          )}
          {macros.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => (m.inputs && m.inputs.length > 0 ? setPending(m) : void launch(m))}
              disabled={launching !== null}
              title={macroTooltip(m)}
              data-testid="hotkey-macro"
              data-macro-id={m.id}
              className={`${CHIP} ${CHIP_NARROW} hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {launching === m.id ? 'Starting…' : m.label}
            </button>
          ))}
        </div>
      )}

      {managing && library.length > 0 && (
        <ManagePanel
          macros={library}
          cwd={cwd}
          onEdit={(m) => {
            setEditor({ macro: m })
          }}
        />
      )}

      {pending && (
        <FormModal title="Start hot key" size="sm" onClose={() => setPending(null)}>
          <MacroInputsForm
            key={pending.id}
            macro={pending}
            onCancel={() => setPending(null)}
            onSubmit={(values) => {
              const m = pending
              setPending(null)
              void launch(m, undefined, values)
            }}
          />
        </FormModal>
      )}

      {editor && cwd && (
        <FormModal title={editor.macro ? 'Edit macro' : 'New macro'} size="md" onClose={() => setEditor(null)}>
          <MacroEditor
            key={editor.macro?.id ?? 'new'}
            cwd={cwd}
            agents={personas}
            macro={editor.macro}
            latest={editor.macro ? library.find((m) => m.id === editor.macro!.id) ?? null : null}
            onClose={() => setEditor(null)}
          />
        </FormModal>
      )}
    </div>
  )
}
