/**
 * Context Injections — Session-Manager-authored prompt content, distinct
 * from the AIM framework's "Input" axis (groundingBoard.ts): Input is a
 * passive, real-file inventory (never composed text); a Context Injection is
 * text Session-Manager itself contributes to the opening prompt, independent
 * of which Agent persona or Mission tag was chosen. Each one is an
 * independent on/off toggle, surfaced in the New Epic card's "advanced"
 * grounding board — not folded silently into Actor or Mission.
 */
import type { EpicTag } from './tagLibrary'

export interface ContextInjectionDef {
  key: string
  label: string
  description: string
  text: string
}

export const CONTEXT_INJECTIONS = {
  'general-behavior': {
    key: 'general-behavior',
    label: 'General behaviour',
    description:
      'Universal working-style rules for every Epic, independent of which Agent persona or ' +
      'Mission tag is chosen — the floor every session stands on, including Epics created ' +
      'before any persona resolved.',
    text:
      'Work concisely: lead with the answer or the result, skip preamble, and don\'t recap what ' +
      'you just did unless asked. Verify before claiming something is done — run the check, read ' +
      'the file back, or show the actual output; don\'t assert success from what "should" have ' +
      'happened. Search the existing code/config for a pattern or utility to reuse before writing ' +
      'something new. Ask only when something is genuinely ambiguous and would cost real rework to ' +
      'guess wrong — don\'t ask permission for the obvious next step.',
  },
  'delegate-implementation': {
    key: 'delegate-implementation',
    label: 'Delegate implementation',
    description:
      'Keeps this interactive session in a planning-and-deciding role and pushes substantial ' +
      'implementation to the headless scheduler, independent of which Agent persona is chosen — ' +
      'the same floor as General behaviour, on by default for feature/bug work.',
    text:
      'This interactive session plans and decides. Operations (MCP, scheduler, ops, git) and small ' +
      'tweaks you can prove this turn — about one file and 30 lines, an obvious correct form — you ' +
      'do here, then run the gates and commit. Anything bigger (new behavior needing new tests, ' +
      'several files or modules, a law area, or work a validator should check) goes to scheduled ' +
      'PRDs via the /develop skill. The skill gives each piece a shape, an ordinary PRD when a command ' +
      'can prove it or a mission loop when someone has to look at the result, and shows the shape in ' +
      'the plan. If unsure, queue. If the scheduler tools are unavailable, say ' +
      'so explicitly rather than hand-implementing substantial work yourself.',
  },
} as const satisfies Record<string, ContextInjectionDef>

export type ContextInjectionKey = keyof typeof CONTEXT_INJECTIONS

/** Insertion order for every toggle-list/table in the UI. */
export const CONTEXT_INJECTION_ORDER: ContextInjectionKey[] = Object.keys(CONTEXT_INJECTIONS) as ContextInjectionKey[]

/**
 * Default on/off state for every Context Injection, given the Mission tag.
 * `general-behavior` is always on; `delegate-implementation` defaults on only
 * for `feature`/`bug` (the missions that already queue work via /develop).
 * A human toggle always overrides this default.
 */
export function defaultContextInjectionsForTag(tag: EpicTag): Record<ContextInjectionKey, boolean> {
  return Object.fromEntries(
    CONTEXT_INJECTION_ORDER.map((k) => [k, k === 'delegate-implementation' ? tag === 'feature' || tag === 'bug' : true]),
  ) as Record<ContextInjectionKey, boolean>
}

/**
 * Resolves each Context Injection's final on/off state. Defaults derive from the
 * Mission (`tag`, null = none), whether an Agent was chosen (`agentless`) and
 * whether the develop loop is on; the human's `overrides` win over the defaults.
 * Exception: `delegate-implementation` is always off when the develop loop is
 * off — its text tells the session to queue work via /develop, which a
 * develop-loop-off session cannot do.
 */
export function resolveContextInjections(opts: {
  tag: EpicTag | null
  agentless: boolean
  developLoop: boolean
  overrides?: Partial<Record<ContextInjectionKey, boolean>>
}): Record<ContextInjectionKey, boolean> {
  const defaults: Record<ContextInjectionKey, boolean> = {
    'general-behavior': !(opts.agentless && opts.tag === null),
    'delegate-implementation': opts.developLoop && (opts.tag === 'feature' || opts.tag === 'bug'),
  }
  const merged = { ...defaults, ...opts.overrides }
  if (!opts.developLoop) merged['delegate-implementation'] = false
  return merged
}
