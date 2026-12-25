import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Panel } from '../ui/Panel'
import { EmptyState } from '../ui/EmptyState'
import { Toggle } from '../ui/Toggle'
import { ConfigFileCard, ConfigListRow, ConfigWorkbench } from '../claudeConfig/ConfigLayout'
import { AlmanacIcon } from '../layout/AlmanacIcon'
import { Z } from '../../lib/zLayers'
import { useConfig } from '../../state/config'
import { useActiveTab } from '../../lib/useActiveTab'
import { useHomeDir } from '../../lib/useHomeDir'
import { listSkillEntries, type SkillListError } from '../../lib/listSkills'
import { useConfigDirWatch } from '../../lib/useConfigDirWatch'
import type { Scope } from '../../lib/scopes'
import type { DirEntry } from '../../../preload/api'
import { readSkillDisabled, setSkillDisabled, parseSkillMeta } from '../../lib/skillFrontmatter'
import { toast } from '../../state/toast'
import { useConfigSearchFocus } from '../../state/configSearchFocus'
import { SkillDetail } from './extensions/SkillDetail'
import { PluginSkillsGroup, usePluginSkills, type PluginSkillItem } from './extensions/PluginSkillsGroup'

const WATCH_DEBOUNCE_MS = 250
const SELF_SAVE_WINDOW_MS = 2000
/** Same cap listSkillEntries keeps on SKILL.md reads. */
const READ_CONCURRENCY = 6

type Kind = 'skills' | 'commands'

function roots(home: string, cwd: string | null) {
  return {
    user: { skills: `${home}/.claude/skills`, commands: `${home}/.claude/commands` },
    project: cwd ? { skills: `${cwd}/.claude/skills`, commands: `${cwd}/.claude/commands` } : null,
  }
}

interface Item {
  kind: Kind
  scope: Scope
  name: string
  /** Absolute path to the editable markdown file. */
  path: string
  /** Absolute path of the skill directory (if applicable). */
  dir: string | null
  /** Skills only: `disable-model-invocation: true` in frontmatter. */
  disabled: boolean
  /** `description` frontmatter field (SKILL.md or the command file), if present. */
  description?: string
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Reads each command file's frontmatter `description`, at most
 * READ_CONCURRENCY reads in flight. A failed read keeps the command listed
 * without a description and reports the failure in `errors`.
 */
async function readCommandDescriptions(
  paths: string[],
  errors: SkillListError[],
): Promise<Array<string | undefined>> {
  const out: Array<string | undefined> = paths.map(() => undefined)
  let next = 0
  const worker = async () => {
    for (let idx = next++; idx < paths.length; idx = next++) {
      try {
        const r = await window.api.config.readText(paths[idx])
        if (r.error) errors.push({ path: paths[idx], error: r.error })
        else if (r.exists) out[idx] = parseSkillMeta(r.text).description ?? undefined
      } catch (e) {
        errors.push({ path: paths[idx], error: errorText(e) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, paths.length) }, worker))
  return out
}

/** Skill folder / command file names the CLI accepts as a slash name. */
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const NAME_RULE = 'Use lowercase letters, digits and hyphens (max 64), starting with a letter or digit'

/** Minimal starting file for a new skill (SKILL.md) or command (<name>.md). */
const newFileText = (kind: Kind, name: string) =>
  kind === 'skills'
    ? ['---', `name: ${name}`, 'description: ""', '---', '', `# ${name}`, ''].join('\n')
    : ['---', 'description: ""', '---', ''].join('\n')

/** `~/…` for a path under home. */
const shortPath = (path: string, home: string) =>
  home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** List section header (3a): 11px semibold uppercase label + mono count. */
function SectionHeader({ label, count, testId }: { label: string; count: number; testId: string }) {
  return (
    <div
      data-testid={testId}
      className="flex items-center gap-2 mt-3 mx-1.5 mb-1 text-[11px] font-semibold tracking-[0.06em] uppercase text-fg-faint"
    >
      {label}
      <span data-testid={`${testId}-count`} className="font-mono font-medium tracking-normal text-fg-faint/60">
        {count}
      </span>
    </div>
  )
}

/** One quiet line under a section header: nothing matches, nothing yet, or the listing failed. */
function SectionNote({ children, testId, title }: { children: ReactNode; testId?: string; title?: string }) {
  return (
    <div data-testid={testId} title={title} className="mx-1.5 mb-1 text-xs text-fg-faint">
      {children}
    </div>
  )
}

interface NewMenuItem {
  label: string
  testId: string
  onSelect: () => void
}

/**
 * List toolbar (Filter + `+ New`) whose primary opens the New menu: New skill,
 * New command, and Browse catalog… when the page has a catalog to open.
 */
function SkillsToolbar({
  filter,
  onFilterChange,
  items,
}: {
  filter: string
  onFilterChange: (value: string) => void
  items: ReadonlyArray<NewMenuItem>
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const menuId = useId()

  // Close on Escape or a mousedown outside the toolbar (trigger) and the menu.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  // The ConfigListToolbar look (Filter + accent primary), with the primary as a real menu
  // trigger: `skills-new` + aria-haspopup, which the kit's plain button cannot carry.
  return (
    <div ref={wrapRef} data-testid="skills-toolbar" className="relative flex items-center gap-2 whitespace-nowrap">
      <label className="flex-1 min-w-0 flex items-center gap-2 h-[38px] px-3 rounded-[10px] bg-bg-hi border border-line text-[13px] text-fg-faint focus-within:border-fg-faint">
        <AlmanacIcon name="search" size={15} className="shrink-0" />
        <input
          type="search"
          data-testid="skills-filter"
          aria-label="Filter"
          placeholder="Filter"
          value={filter}
          spellCheck={false}
          onChange={(e) => onFilterChange(e.target.value)}
          className="flex-1 min-w-0 bg-transparent outline-none text-fg placeholder:text-fg-faint"
        />
      </label>
      <button
        type="button"
        data-testid="skills-new"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        className="h-[38px] px-4 rounded-[10px] bg-accent text-bg-hi hover:bg-accent/90 text-[13.5px] font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        + New
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="New"
          data-testid="skills-new-menu"
          className={`absolute ${Z.dialog} right-0 top-[44px] min-w-[190px] p-[5px] flex flex-col bg-bg-hi border border-line rounded-lg shadow-lg text-[13px] text-fg`}
        >
          {items.map((item) => (
            <button
              key={item.testId}
              type="button"
              role="menuitem"
              data-testid={item.testId}
              onClick={() => {
                setOpen(false)
                item.onSelect()
              }}
              className="px-2.5 py-[7px] rounded-[5px] text-left whitespace-nowrap hover:bg-bg-elev"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function SkillsComponent({ onAdd, scope = 'user' }: { onAdd?: () => void; scope?: Scope } = {}) {
  const home = useHomeDir()
  const activeTab = useActiveTab()
  const cwd = activeTab?.cwd ?? null

  const [items, setItems] = useState<Item[]>([])
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  // Paths that failed to list on the latest load — drives the inline error state.
  const [loadErrors, setLoadErrors] = useState<SkillListError[]>([])
  // False until the first listing lands, so the empty states never flash.
  const [listed, setListed] = useState(false)
  // Inline "+ New" name prompt: which section it is open in, its text and error.
  const [creating, setCreating] = useState<Kind | null>(null)
  const [newName, setNewName] = useState('')
  const [newNameError, setNewNameError] = useState<string | null>(null)
  // Path of a just-created item whose Description field gets focus once its editor loads.
  const focusDescriptionFor = useRef<string | null>(null)
  const listRootRef = useRef<HTMLDivElement>(null)

  // FROM PLUGINS (user scope only): enabled plugins' skills + commands, read-only.
  const { entries: pluginEntries, listError: pluginListError } = usePluginSkills(home, scope === 'user')
  const pluginItems = useMemo(() => pluginEntries.flatMap((p) => p.items), [pluginEntries])
  const pluginItemsRef = useRef<PluginSkillItem[]>(pluginItems)
  pluginItemsRef.current = pluginItems

  const scopeRoots = useMemo(() => {
    if (!home) return null
    return roots(home, cwd)
  }, [home, cwd])

  // Current scope's roots — also the set of directories watched below, so
  // both derive from the same scope/scopeRoots pair.
  const bases = useMemo(() => {
    if (!scopeRoots) return null
    return scope === 'user' ? scopeRoots.user : scopeRoots.project
  }, [scope, scopeRoots])

  // Enumerate skills and commands for the active scope. Callable both on
  // mount/scope change and from the directory watch below (Skills.tsx used
  // to only list once at mount — an external edit to a SKILL.md or command
  // file outside this app was invisible until reload).
  const loadSeq = useRef(0)
  const loadItems = useCallback(async () => {
    // Bumped before any early return too, so a still-in-flight call from a
    // just-superseded (bases/scope) pair can never win a race against this
    // one — including the "scope lost its bases" transition below.
    const seq = ++loadSeq.current
    if (!bases) {
      setItems([])
      setLoadErrors([])
      setListed(true)
      return
    }
    const next: Item[] = []
    const errors: SkillListError[] = []
    try {
      // Skills: subdirs containing SKILL.md, possibly nested under a
      // namespace dir (e.g. ~/.claude/skills/user/<name>/SKILL.md).
      const skills = await listSkillEntries(bases.skills)
      errors.push(...skills.errors)
      for (const s of skills.entries) {
        next.push({
          kind: 'skills',
          scope,
          name: s.name,
          path: s.path,
          dir: s.dir,
          disabled: readSkillDisabled(s.text),
          description: parseSkillMeta(s.text).description ?? undefined,
        })
      }
    } catch (e) {
      errors.push({ path: bases.skills, error: errorText(e) })
    }
    try {
      // Commands: each .md file is a command; its card shows the frontmatter
      // description. Read after the skills so the read cap holds overall.
      const cmdsDir = await window.api.config.listDir(bases.commands, { filesOnly: true })
      if (!cmdsDir.ok) errors.push({ path: bases.commands, error: cmdsDir.error ?? 'failed to list directory' })
      const cmdFiles = (cmdsDir.entries as DirEntry[]).filter((e) => e.name.endsWith('.md'))
      const descriptions = await readCommandDescriptions(cmdFiles.map((e) => e.path), errors)
      cmdFiles.forEach((e, idx) => {
        next.push({
          kind: 'commands',
          scope,
          name: e.name.replace(/\.md$/, ''),
          path: e.path,
          dir: null,
          disabled: false,
          description: descriptions[idx],
        })
      })
    } catch (e) {
      errors.push({ path: bases.commands, error: errorText(e) })
    }
    if (loadSeq.current !== seq) return
    for (const e of errors) toast.error(`Could not read ${e.path}: ${e.error}`)
    setLoadErrors(errors)
    next.sort((a, b) =>
      a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'skills' ? -1 : 1
    )
    setItems(next)
    setListed(true)
    setSelectedPath((cur) =>
      next.find((i) => i.path === cur) || pluginItemsRef.current.some((i) => i.path === cur) ? cur : next[0]?.path ?? null
    )
  }, [bases, scope])

  useEffect(() => { void loadItems() }, [loadItems])

  // A "Search all config" pick for this tab: once the list has landed, select the item
  // (`skills:<path>`), clearing a filter that would hide it; a miss keeps the selection.
  // Either way the request is consumed.
  const focusTab = useConfigSearchFocus((st) => st.tab)
  const focusId = useConfigSearchFocus((st) => st.id)
  const clearFocus = useConfigSearchFocus((st) => st.clear)
  useEffect(() => {
    if (focusTab !== 'skills' || !focusId || !listed) return
    const path = focusId.startsWith('skills:') ? focusId.slice('skills:'.length) : null
    if (path && items.some((i) => i.path === path)) {
      setFilter('')
      setSelectedPath(path)
    }
    clearFocus()
  }, [focusTab, focusId, listed, items, clearFocus])

  // Invalidate any still-in-flight loadItems on actual unmount — the seq bump
  // above only covers a NEW call superseding an old one; nothing else calls
  // loadItems after the component is gone.
  useEffect(() => () => { loadSeq.current += 1 }, [])

  // Watch-driven re-lists: debounced, never restarting a load in flight (one
  // trailing load follows it), and skipped when the event is the echo of this
  // page's own just-saved SKILL.md (the list cannot have changed).
  const loadItemsRef = useRef(loadItems)
  loadItemsRef.current = loadItems
  const itemsRef = useRef(items)
  itemsRef.current = items
  const selectedPathRef = useRef(selectedPath)
  selectedPathRef.current = selectedPath
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadInFlight = useRef(false)
  const loadPending = useRef(false)
  const runLoad = useCallback(async () => {
    if (loadInFlight.current) {
      loadPending.current = true
      return
    }
    loadInFlight.current = true
    try {
      await loadItemsRef.current()
    } finally {
      loadInFlight.current = false
    }
    if (loadPending.current) {
      loadPending.current = false
      void runLoad()
    }
  }, [])
  useEffect(() => () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current)
  }, [])
  const onWatchEvent = useCallback((changedPath: string) => {
    const sel = selectedPathRef.current
    const selItem = sel ? itemsRef.current.find((i) => i.path === sel) : null
    const savedAt = sel ? useConfig.getState().files[sel]?.lastSavedAt : null
    if (
      selItem?.dir && savedAt && Date.now() - savedAt < SELF_SAVE_WINDOW_MS &&
      (changedPath === selItem.dir || selItem.dir.startsWith(`${changedPath}/`))
    ) return
    if (debounceTimer.current) clearTimeout(debounceTimer.current)
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null
      void runLoad()
    }, WATCH_DEBOUNCE_MS)
  }, [runLoad])

  useConfigDirWatch(bases ? [bases.skills, bases.commands] : [], onWatchEvent)

  const files = useConfig((s) => s.files)
  const loadText = useConfig((s) => s.loadText)
  const setDraft = useConfig((s) => s.setDraft)
  const saveText = useConfig((s) => s.saveText)
  const revert = useConfig((s) => s.revert)
  const watchFile = useConfig((s) => s.watchFile)
  const unwatchFile = useConfig((s) => s.unwatchFile)

  // Enable/disable a skill by writing `disable-model-invocation` to its
  // SKILL.md frontmatter — the canonical CLI flag. Reads fresh from disk so a
  // stale in-memory copy never clobbers concurrent edits.
  async function toggleSkillDisabled(item: Item, disabled: boolean) {
    const cur = await window.api.config.readText(item.path)
    if (!cur.exists) return
    const next = setSkillDisabled(cur.text, disabled)
    if (next === cur.text) return
    const w = await window.api.config.writeText(item.path, next)
    if (!w.ok) {
      toast.error(w.error ?? 'failed to update skill')
      return
    }
    setItems((prev) => prev.map((i) => (i.path === item.path ? { ...i, disabled } : i)))
    // Refresh the editor if this skill is open so its frontmatter reflects
    // disk. keepDirty: a draft typed while the write was in flight survives.
    if (useConfig.getState().files[item.path]) void useConfig.getState().loadText(item.path, true)
  }

  // Uninstall a skill by deleting its directory. Trash-backed (recoverable) and
  // reinstallable from the Library, so this is a "remove from Installed", not a
  // destructive wipe. Disable (toggle) only stops auto-invocation; Remove takes
  // the skill out of the active set entirely.
  async function removeSkill(item: Item) {
    if (!item.dir) return
    const r = await window.api.files.delete(item.dir)
    if (!r.ok) {
      toast.error(r.error ?? 'failed to remove skill')
      return
    }
    toast.info(`Removed "${item.name}" — moved to trash`)
    unwatchFile(item.path)
    // Selection is derived from the fresh list inside the updater, never from
    // the `items` captured when the (async) remove started.
    setItems((prev) => {
      const remaining = prev.filter((i) => i.path !== item.path)
      setSelectedPath((cur) => (cur !== item.path ? cur : remaining[0]?.path ?? null))
      return remaining
    })
  }

  useEffect(() => {
    if (!selectedPath) return
    if (!files[selectedPath]) loadText(selectedPath)
    watchFile(selectedPath)
    return () => unwatchFile(selectedPath)
  }, [selectedPath])

  const [saveError, setSaveError] = useState<string | null>(null)

  // Focus the Description field of a just-created item once its detail renders.
  const selectedLoaded = !!(selectedPath && files[selectedPath])
  useEffect(() => {
    if (!selectedLoaded || !selectedPath || focusDescriptionFor.current !== selectedPath) return
    const input = listRootRef.current?.querySelector<HTMLElement>('[data-testid="skill-detail-description"]')
    if (!input) return
    focusDescriptionFor.current = null
    input.focus()
  }, [selectedLoaded, selectedPath])

  function startCreate(kind: Kind) {
    setFilter('')
    setNewName('')
    setNewNameError(null)
    setCreating(kind)
  }

  function cancelCreate() {
    setCreating(null)
    setNewName('')
    setNewNameError(null)
  }

  // Validate the name, refuse to overwrite anything (listed or on disk), then
  // write the minimal file in the active scope. config:write-text creates
  // missing parent directories, so a new skill folder needs no separate mkdir.
  async function createItem(kind: Kind, rawName: string) {
    if (!bases) return
    const name = rawName.trim()
    if (!NAME_RE.test(name)) {
      setNewNameError(NAME_RULE)
      return
    }
    const label = kind === 'skills' ? 'skill' : 'command'
    if (items.some((i) => i.kind === kind && i.name === name)) {
      setNewNameError(`A ${label} named "${name}" already exists`)
      return
    }
    const dir = kind === 'skills' ? `${bases.skills}/${name}` : null
    const path = kind === 'skills' ? `${dir}/SKILL.md` : `${bases.commands}/${name}.md`
    try {
      const cur = await window.api.config.readText(path)
      if (cur.exists) {
        setNewNameError(`A ${label} named "${name}" already exists`)
        return
      }
      const w = await window.api.config.writeText(path, newFileText(kind, name))
      if (!w.ok) throw new Error(w.error ?? 'write failed')
    } catch (e) {
      toast.error(`Could not create ${label} "${name}": ${errorText(e)}`)
      cancelCreate()
      setSelectedPath(null)
      return
    }
    cancelCreate()
    const item: Item = { kind, scope, name, path, dir, disabled: false, description: '' }
    setItems((prev) =>
      [...prev.filter((i) => i.path !== path), item].sort((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'skills' ? -1 : 1
      )
    )
    focusDescriptionFor.current = path
    setSelectedPath(path)
  }

  if (!home) return <EmptyState title="loading…" />
  if (scope === 'project' && !cwd) {
    return (
      <Panel
        toolbar={
          <>
          </>
        }
      >
        <EmptyState
          title="no active project"
          hint="open a tab in a project directory to view project skills & commands"
        />
      </Panel>
    )
  }

  const file = selectedPath ? files[selectedPath] : null
  const selectedItem = selectedPath ? items.find((i) => i.path === selectedPath) ?? null : null
  const selectedPluginItem =
    !selectedItem && selectedPath ? pluginItems.find((i) => i.path === selectedPath) ?? null : null

  // Filter on name or description, case-insensitive; a leading "/" is how a
  // name is shown, so "/deploy" finds the deploy command too.
  const needle = filter.trim().toLowerCase().replace(/^\//, '')
  const matches = (i: Item) =>
    !needle || i.name.toLowerCase().includes(needle) || !!i.description?.toLowerCase().includes(needle)
  const skillItems = items.filter((i) => i.kind === 'skills')
  const commandItems = items.filter((i) => i.kind === 'commands')
  const shownSkills = skillItems.filter(matches)
  const shownCommands = commandItems.filter(matches)
  // Load errors under a root: that section is empty because it could not be read.
  const errorsUnder = (root: string | undefined) =>
    root ? loadErrors.filter((e) => e.path === root || e.path.startsWith(`${root}/`)) : []
  const skillErrors = errorsUnder(bases?.skills)
  const commandErrors = errorsUnder(bases?.commands)

  // "Create a skill →" starts the same flow as the + New menu's New skill item.
  const startNewSkill = () => startCreate('skills')
  // Only a caller with a catalog for this scope can browse it; Project scope has none.
  const newMenu: NewMenuItem[] = [
    { label: 'New skill', testId: 'skills-new-skill', onSelect: startNewSkill },
    { label: 'New command', testId: 'skills-new-command', onSelect: () => startCreate('commands') },
    ...(onAdd ? [{ label: 'Browse catalog…', testId: 'skills-new-browse-catalog', onSelect: onAdd }] : []),
  ]

  // Inline name prompt at the top of a section while + New is creating there.
  const newRow = (kind: Kind) =>
    creating !== kind ? null : (
      <div data-testid={`skills-new-row-${kind}`} className="flex flex-col gap-1">
        <input
          autoFocus
          data-testid={`skills-new-name-${kind}`}
          aria-label={kind === 'skills' ? 'New skill name' : 'New command name'}
          aria-invalid={newNameError ? 'true' : undefined}
          placeholder={kind === 'skills' ? 'skill-name' : 'command-name'}
          value={newName}
          spellCheck={false}
          onChange={(e) => {
            setNewName(e.target.value)
            setNewNameError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              cancelCreate()
            } else if (e.key === 'Enter') {
              e.preventDefault()
              void createItem(kind, newName)
            }
          }}
          className={`h-[34px] px-3 bg-bg-hi border rounded-[10px] font-mono text-[13px] text-fg outline-none ${
            newNameError ? 'border-red-400' : 'border-accent'
          }`}
        />
        {newNameError && (
          <div data-testid={`skills-new-error-${kind}`} role="alert" className="mx-1 text-[11px] text-red-400">
            {newNameError}
          </div>
        )}
      </div>
    )

  const renderItem = (i: Item) => {
    const selected = selectedPath === i.path
    const dirty = !!files[i.path]?.dirty
    return (
      <div key={i.path} data-testid="skills-item" data-path={i.path}>
        <ConfigListRow
          title={`/${i.name}`}
          selected={selected}
          muted={i.disabled}
          onSelect={() => setSelectedPath(i.path)}
          meta={
            i.description ? (
              <span data-testid="skills-item-desc" title={i.description}>
                {i.description}
              </span>
            ) : undefined
          }
          trailing={
            dirty || i.kind === 'skills' ? (
              <span className="flex items-center gap-2">
                {dirty && (
                  <span data-testid="skills-item-dirty" title="Unsaved edits" className="w-1.5 h-1.5 rounded-full bg-accent" />
                )}
                {/* Skills turn off via `disable-model-invocation` in frontmatter; commands have no switch.
                    The switch acts on the skill without selecting its row. */}
                {i.kind === 'skills' && (
                  <span
                    onClick={(e) => e.stopPropagation()}
                    title={
                      dirty
                        ? 'This skill has unsaved edits — save or revert before toggling'
                        : i.disabled
                          ? 'Disabled — Claude will not auto-invoke this skill'
                          : undefined
                    }
                  >
                    <Toggle
                      checked={!i.disabled}
                      disabled={dirty}
                      onChange={(v) => void toggleSkillDisabled(i, !v)}
                    />
                  </span>
                )}
              </span>
            ) : undefined
          }
        />
      </div>
    )
  }

  // Each section shows its matching rows, else says why it is empty —
  // nothing at all until the first listing lands.
  let skillsBody: ReactNode = null
  if (shownSkills.length > 0) skillsBody = shownSkills.map(renderItem)
  else if (!listed) skillsBody = null
  else if (skillItems.length > 0) skillsBody = <SectionNote>No skills match the filter</SectionNote>
  else if (skillErrors.length > 0) {
    skillsBody = (
      <SectionNote testId="skills-list-skills-error" title={skillErrors.map((e) => `${e.path}: ${e.error}`).join('\n')}>
        Could not list skills
      </SectionNote>
    )
  } else {
    skillsBody = (
      <div
        data-testid="skills-empty"
        className="px-3 py-[11px] flex flex-col gap-[5px] border border-dashed border-rule rounded-xl text-xs leading-[1.45] text-fg-dim"
      >
        <span className="font-semibold text-fg">No skills yet</span>
        <span>A skill is a folder with a SKILL.md that Claude loads when a task calls for it.</span>
        <button
          type="button"
          data-testid="skills-create-link"
          onClick={() => startNewSkill()}
          className="self-start font-semibold text-accent hover:underline"
        >
          Create a skill →
        </button>
      </div>
    )
  }

  let commandsBody: ReactNode = null
  if (shownCommands.length > 0) commandsBody = shownCommands.map(renderItem)
  else if (!listed) commandsBody = null
  else if (commandItems.length > 0) commandsBody = <SectionNote>No commands match the filter</SectionNote>
  else if (commandErrors.length > 0) {
    commandsBody = (
      <SectionNote testId="skills-list-commands-error" title={commandErrors.map((e) => `${e.path}: ${e.error}`).join('\n')}>
        Could not list slash commands
      </SectionNote>
    )
  } else commandsBody = <SectionNote>No slash commands</SectionNote>

  // SKILLS FOLDER card: the scope's skills dir, how many skills are on, and where they apply.
  const onCount = skillItems.filter((i) => !i.disabled).length
  const folderPath = `${shortPath(bases?.skills ?? '', home)}/`
  const folderNote = `${plural(skillItems.length, 'skill', 'skills')} · ${
    scope === 'user' ? 'on in every project' : 'on in this project'
  }`

  const list = (
    <>
      <ConfigFileCard
        eyebrow="SKILLS FOLDER"
        badge={<span data-testid="skills-folder-on">{onCount} on</span>}
        path={folderPath}
        note={<span data-testid="skills-folder-note">{folderNote}</span>}
      />
      <SkillsToolbar filter={filter} onFilterChange={setFilter} items={newMenu} />
      <div data-testid="skills-list" role="listbox" aria-label="Skills" className="flex flex-col gap-1">
        {newRow('skills')}
        {skillsBody}
        <SectionHeader label="Slash commands" count={shownCommands.length} testId="skills-section-commands" />
        {newRow('commands')}
        {commandsBody}
        {scope === 'user' && listed && (
          <PluginSkillsGroup
            plugins={pluginEntries}
            listError={pluginListError}
            needle={needle}
            selectedPath={selectedPath}
            onSelect={setSelectedPath}
          />
        )}
      </div>
    </>
  )

  const detail =
    selectedItem && file ? (
      <SkillDetail
        item={selectedItem}
        home={home}
        draft={file.draftRaw}
        dirty={file.dirty}
        busy={file.busy}
        lastSavedAt={file.lastSavedAt}
        saveError={saveError}
        onDraftChange={(v) => {
          setSaveError(null)
          setDraft(selectedItem.path, v)
        }}
        onSave={async () => {
          setSaveError(null)
          const r = await saveText(selectedItem.path)
          if (!r.ok) setSaveError(r.error ?? 'save failed')
        }}
        onRevert={() => {
          setSaveError(null)
          revert(selectedItem.path)
        }}
        onToggleEnabled={
          selectedItem.kind === 'skills' ? (enabled) => void toggleSkillDisabled(selectedItem, !enabled) : undefined
        }
        onRemove={selectedItem.dir ? () => void removeSkill(selectedItem) : undefined}
      />
    ) : selectedPluginItem && file ? (
      <SkillDetail
        readOnly
        item={{ ...selectedPluginItem, scope }}
        home={home}
        draft={file.draftRaw}
        dirty={false}
        busy={file.busy}
        lastSavedAt={file.lastSavedAt}
        saveError={null}
        onDraftChange={() => {}}
        onSave={() => {}}
        onRevert={() => {}}
      />
    ) : items.length === 0 && loadErrors.length > 0 ? (
      <div data-testid="skills-list-error">
        <EmptyState
          title="could not list skills or commands"
          hint={loadErrors.map((e) => `${e.path}: ${e.error}`).join('\n')}
        />
      </div>
    ) : (
      <EmptyState title={items.length === 0 ? 'no skills or commands' : 'select an item'} />
    )

  return (
    <div ref={listRootRef} data-testid="skills-page" className="h-full flex flex-col">
      <ConfigWorkbench list={list} detail={detail} />
    </div>
  )
}

// Memoized: no props; own data comes from store/IPC hooks inside the component.
export const Skills = memo(SkillsComponent)
