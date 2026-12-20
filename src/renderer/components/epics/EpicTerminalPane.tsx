import { useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { mountTerminalSettings, DEFAULT_TERMINAL_SETTINGS, TERMINAL_THEMES } from '../../lib/terminalSettings'
import { writeInChunks } from '../Terminal'
import { buildEpicClaudeCommand, LOCAL_MODEL_WIN32_REFUSAL } from '../../lib/epicLaunchCommand'
import { isWin32 } from '../../lib/chatFileLinks'
import { canFit } from '../../lib/terminalFit'
import { transcriptExists } from '../../lib/transcriptExists'
import { useEpicTerminal } from '../../state/epicTerminal'
import { usePromptSessions } from '../../state/promptSessions'
import { toast, useToast } from '../../state/toast'

/** Mirrors agentModelResolve.cjs's FALLBACK_MODEL — the floor this pane falls
 *  back to if the IPC hop itself fails (never on a normal resolution: the
 *  main-side resolveEpicModel already never throws). --model must never be
 *  left unpinned (CLAUDE.md model-pinning rule). */
const FALLBACK_MODEL = 'sonnet'

/**
 * Resolves the `--model` this Epic's Terminal launch should use by calling
 * the SAME authority Chat's headless launch calls in-process
 * (agentModelResolve.cjs's resolveEpicModel, via the agents:resolve-epic-model
 * IPC) — so Chat and Terminal agree on this Epic's model by construction, not
 * by two implementations that are merely supposed to agree. `sessionId` IS
 * this Epic's claudeSessionId (see the Props doc below), the same join key
 * chatRunner.cjs passes.
 */
/**
 * The Epic's context-pack args (`--plugin-dir` + `--append-system-prompt`),
 * composed main-side by packs:terminal-args — the same composePackSpawnArgs
 * chat turns use, so Terminal loads the same packs. A failed hop = no packs
 * (today's line).
 */
async function resolveEpicPackArgs(cwd: string, claudeSessionId: string): Promise<string[]> {
  if (!cwd || !claudeSessionId) return []
  try {
    const res = await window.api.packs.terminalArgs({ cwd, claudeSessionId })
    return res && res.ok && Array.isArray(res.args) ? res.args : []
  } catch {
    return []
  }
}

async function resolveEpicModel(cwd: string, claudeSessionId: string): Promise<string> {
  if (!cwd || !claudeSessionId) return FALLBACK_MODEL
  try {
    return await window.api.agents.resolveEpicModel({ cwd, claudeSessionId })
  } catch {
    return FALLBACK_MODEL
  }
}

/** Effort twin of resolveEpicModel (agents:resolve-epic-effort). Returns null
 *  — append NO `--effort` flag — for inherit/absent/dangling or an IPC failure. */
async function resolveEpicEffort(cwd: string, claudeSessionId: string): Promise<string | null> {
  if (!cwd || !claudeSessionId) return null
  try {
    return (await window.api.agents.resolveEpicEffort({ cwd, claudeSessionId })).effort
  } catch {
    return null
  }
}

interface Props {
  epicId: string
  cwd: string
  /** The Epic's claudeSessionId — pty.cjs's PtyManager is keyed by an
   *  arbitrary string, so this reuses that same map without a SessionTab. */
  sessionId: string
  onReturnToChat: () => void
}

/**
 * In-pane xterm + PTY for an Epic's Terminal mode (PRD 831). Deliberately NOT
 * a <Terminal tabId cwd> mount: that component is wired to useSessions' tabs
 * array (isDormant/back-to-chat/startupCommand), and TerminalStage only
 * renders EpicsWorkspace when that array is empty — adding an Epic session as
 * a SessionTab would kick the workspace out from under itself. This pane
 * reuses Terminal.tsx's xterm setup (fit/theme/chunked writes) but owns its
 * own independent spawn/dispose lifecycle keyed directly by claudeSessionId.
 */
export function EpicTerminalPane({ epicId, cwd, sessionId, onReturnToChat }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const xtermRef = useRef<XTerm | null>(null)
  const spawnedRef = useRef(false)
  const [exited, setExited] = useState<{ code: number | null } | null>(null)
  const setAttached = useEpicTerminal((s) => s.setAttached)
  // Primitive selector (boolean | undefined). Read through a ref so a later
  // store change never re-runs the spawn effect.
  const developLoop = usePromptSessions((s) => s.sessions[epicId]?.developLoop)
  const developLoopRef = useRef(developLoop)
  developLoopRef.current = developLoop
  // Primitive selector (string | undefined), read through a ref like
  // developLoop. Set and not 'claude' = this Epic's session belongs to another
  // agent CLI, whose resume line main builds (agentCli:terminal-command).
  const agentCli = usePromptSessions((s) => s.sessions[epicId]?.agentCli)
  const agentCliRef = useRef(agentCli)
  agentCliRef.current = agentCli

  // Attached the instant this pane mounts (before the pty round-trip
  // resolves) so chat.ts's send() guard blocks immediately on mode switch.
  //
  // Deliberately NOT cleared on unmount: this pane unmounts whenever the user
  // browses to a different Epic, but the PTY keeps running and keeps holding
  // this Epic's claudeSessionId. Clearing here would let chat.ts dispatch a
  // headless `--resume` against a session a live interactive claude still
  // owns. Attachment ends only when the PTY actually ends — on its exit event,
  // or on the explicit Chat toggle, both of which clear it.
  useEffect(() => {
    setAttached(epicId, true)
  }, [epicId, setAttached])

  useEffect(() => {
    if (!hostRef.current || spawnedRef.current) return
    spawnedRef.current = true

    // Two-phase mount: paint with the default immediately (loadTerminalSettings
    // is an async IPC read) then apply the real value once it resolves, below.
    const term = new XTerm({
      fontFamily: '"IBM Plex Mono", JetBrains Mono, ui-monospace, Menlo, monospace',
      fontSize: DEFAULT_TERMINAL_SETTINGS.fontSize,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
      theme: TERMINAL_THEMES[DEFAULT_TERMINAL_SETTINGS.theme],
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    const guardedFit = () => {
      const el = hostRef.current
      if (!el || !canFit(el.clientWidth, el.clientHeight)) return
      try { fit.fit() } catch { /* ignore */ }
    }
    const offSettings = mountTerminalSettings(term, guardedFit)

    term.open(hostRef.current)
    guardedFit()
    term.focus()
    xtermRef.current = term

    const { cols, rows } = term
    const offData = window.api.pty.onData(sessionId, (data) => term.write(data))
    const offExit = window.api.pty.onExit(sessionId, ({ exitCode }) => {
      term.write(`\r\n\x1b[38;5;240m[session exited code=${exitCode}]\x1b[0m\r\n`)
      setAttached(epicId, false)
      setExited({ code: exitCode ?? null })
    })
    term.onData((data) => writeInChunks(sessionId, data))
    term.onResize(({ cols, rows }) => window.api.pty.resize({ tabId: sessionId, cols, rows }))

    window.api.pty
      .spawn({ tabId: sessionId, cwd, cols, rows })
      .then(async ({ reattached }) => {
        // Reattached to a surviving PTY (renderer reload) — claude is already
        // running in it; typing the launch command again would inject it into
        // the live REPL as a prompt. Same guard as Terminal.tsx (PRD 833 I3).
        if (reattached) return
        const cli = agentCliRef.current
        if (cli && cli !== 'claude') {
          // Non-Claude Epic: main owns the native CLI's resume line for this
          // session — Chat and Terminal stay two views over the same session.
          let notice: string
          try {
            const result = await window.api.agentCli.terminalCommand({ cwd, claudeSessionId: sessionId })
            if (result.ok) {
              const line = `${result.command}\r`
              setTimeout(() => writeInChunks(sessionId, line), 1500)
              return
            }
            notice = result.message
          } catch (err) {
            notice = err instanceof Error ? err.message : String(err)
          }
          term.write(`\r\n[session-manager] ${notice}\r\n`)
          return
        }
        // First interaction of an Epic in Terminal mode has no transcript yet:
        // `--resume` of a nonexistent session errors out. Same durable
        // resume-vs-create decision chat.ts's send() makes (PRD 833 I2).
        // No id = no launch command at all (never `--session-id ''`).
        if (!sessionId) return
        const resume = await transcriptExists(cwd, sessionId).catch(() => true)
        // Guard: an empty/undefined id or cwd must never cross IPC — pin the
        // floor model and skip effort/packs (mirrors sessions.ts).
        const haveIds = Boolean(cwd && sessionId)
        const model = haveIds ? await resolveEpicModel(cwd, sessionId) : FALLBACK_MODEL
        const effort = haveIds ? await resolveEpicEffort(cwd, sessionId) : null
        const packArgs = haveIds ? await resolveEpicPackArgs(cwd, sessionId) : []
        const cmd = buildEpicClaudeCommand({ sessionId: sessionId || '', resume, model, effort, developLoop: developLoopRef.current, packArgs, platform: isWin32() ? 'win32' : undefined })
        if (cmd === null) {
          useToast.getState().show('error', LOCAL_MODEL_WIN32_REFUSAL)
          return
        }
        setTimeout(() => writeInChunks(sessionId, cmd), 1500)
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        term.write(`\r\n\x1b[31mfailed to start terminal: ${msg}\x1b[0m\r\n`)
        toast.error(`Terminal failed to start: ${msg}`)
      })

    const onWinResize = () => guardedFit()
    window.addEventListener('resize', onWinResize)
    const ro = new ResizeObserver(() => guardedFit())
    ro.observe(hostRef.current)

    return () => {
      window.removeEventListener('resize', onWinResize)
      ro.disconnect()
      offData()
      offExit()
      offSettings()
      term.dispose()
      // The PTY is deliberately LEFT RUNNING. An Epic IS its claude session,
      // and viewing another Epic must not destroy it — killing here is what
      // made switching away lose the session's live context (only the
      // transcript survived, so returning got a cold `--resume`). Teardown is
      // now owned by the explicit exits: the Chat toggle, Mark completed, and
      // the PTY's own exit. Main-process output keeps buffering meanwhile and
      // is replayed on remount, so the viewport comes back with its history.
    }
  }, [sessionId, cwd, epicId, setAttached])

  if (exited) {
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-3 text-sm text-fg-faint"
        data-testid="epic-terminal-exited"
      >
        <p>Terminal session exited{exited.code !== null ? ` (code ${exited.code})` : ''}.</p>
        <button
          type="button"
          onClick={onReturnToChat}
          data-testid="epic-terminal-back-to-chat"
          className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent/90"
        >
          Back to Chat
        </button>
      </div>
    )
  }

  return (
    <div
      ref={hostRef}
      data-testid="epic-terminal-host"
      onMouseDown={() => xtermRef.current?.focus()}
      className="h-full w-full bg-bg"
    />
  )
}
