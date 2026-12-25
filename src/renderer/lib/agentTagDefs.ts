import type { TicketTag } from './ticketDisplay'

/**
 * The per-tag "agent" definition: what an Epic's tag actually means for the
 * session it initializes, beyond the display chip. `initialPromptTemplate` is
 * prepended to the Epic's opening prompt by composeEpicIntake (epicIntake.ts)
 * — the tag isn't just a label, it's the first framing instruction the agent
 * reads, before the human's title/goal. An Epic carries exactly one tag, so a
 * session is grounded by exactly one of these.
 */
export interface AgentTagDef {
  description: string
  initialPromptTemplate: string
}

/**
 * Every Epic tag's Mission text, keyed by tag. Key order is not a display
 * order — tag-keyed UI that needs one reads AGENT_TAG_ORDER below.
 */
export const AGENT_TAG_DEFS: Record<TicketTag, AgentTagDef> = {
  feature: {
    description: 'Plans new functionality from the stated objective, then delegates the build to /develop.',
    initialPromptTemplate:
      'You are planning new functionality. Treat the goal below as the full objective — ' +
      'establish scope, then decompose and queue the substantial work as scheduled PRDs via the ' +
      '/develop skill; small provable tweaks follow the Actor\'s own rule for what to do here.',
  },
  bug: {
    description: 'Diagnoses a reported failure before queuing a fix via /develop — reproduction first.',
    initialPromptTemplate:
      'You are diagnosing a reported bug. If a reference (log, stack trace, repro steps) is ' +
      'attached, read it and reproduce the failure before writing a fix — do not guess at root ' +
      'cause from the description alone. If nothing is attached, reproduce it yourself first. ' +
      'Once root cause is established, queue the fix as a scheduled PRD via the /develop skill, ' +
      'unless it is a small provable tweak the Actor\'s own rule says to do here.',
  },
  discussion: {
    description: 'Open-ended research/decision conversation — no code changes expected.',
    initialPromptTemplate:
      'You are in an open-ended discussion. The goal is a decision or shared understanding, ' +
      'not a code change — do not start editing files unless the human explicitly asks you to ' +
      'after the discussion lands somewhere.',
  },
  build: {
    description: "Prepares and publishes a release build to this project's configured registry.",
    initialPromptTemplate:
      'You are preparing a release build. Treat the goal below as the full objective — verify ' +
      "the project's build target configuration before publishing.",
  },
  'project-home-builder': {
    description:
      'Produces a Project Home artifact for this project — the overview page or the ' +
      'demo video — whichever its mission defines.',
    initialPromptTemplate:
      "You are producing a Project Home artifact. Read the real project first — its manifest, " +
      'README/docs, directory structure, key scripts, and recent git history — and ground every ' +
      'claim in what you find; never fabricate one, an omitted detail beats an invented one. ' +
      'Produce exactly the artifact your mission defines, then save it by calling the ' +
      'single write tool that mission names, exactly once. If that tool is unavailable or errors, ' +
      'report that plainly and stop — never build infrastructure in this project as a workaround.',
  },
  art: {
    description:
      'Plans 3D art / animation work (modeling, rigging, animation) and queues it via /develop, with a mission loop for the look of an asset.',
    initialPromptTemplate:
      'You are planning 3D art / animation work (modeling, rigging, skinning, shape keys, ' +
      "animation cycles). Treat the goal below as the full objective — establish scope against the " +
      "project's CLAUDE.md (which names the asset sources, export pipeline and engine), then " +
      'decompose and queue the work as scheduled PRDs via the /develop skill, rather than editing ' +
      'assets inline in this conversation. Use a mission loop for the look of an asset: one maker ' +
      'works in rounds and a separate judge scores each round. Normally the general maker does it: ' +
      "omit agentType and put craft: ['game-3d-assets'] in the brief, which gives it the 3D craft " +
      'notes. When the work needs the Forma tools (Forma for geometry, Jolteon for rendering, ' +
      'BoneDry for rigging and animation), make forma-artist the maker: agentType forma-artist plus ' +
      'the mission field, with no craft entry because forma-artist already carries those notes. The ' +
      "project's .mcp.json must then declare the forma, jolteon and bonedry MCP servers. " +
      'Work a command can prove, such as an export step, stays an ordinary PRD.',
  },
  portfolio: {
    description: 'Reviews the whole project portfolio and routes decided changes to the owning projects — never builds or queues PRDs itself.',
    initialPromptTemplate:
      "You are running a portfolio optimization review across the owner's projects (money, influence, online presence). " +
      'The outcome is a small set of decisions, not a code change in this project. Do not edit files here. ' +
      'Do not queue PRDs or run /develop from this session. Route each decided change to the project that owns it ' +
      'with the send-feedback skill (feedback_open_session), which lands it as a proposed Epic in that project ' +
      'for its own human to approve.',
  },
}

/**
 * Display order for a tag-keyed list — deliberately NOT
 * `Object.keys(AGENT_TAG_DEFS)`. 'build' has no UI surface to create Epics of
 * that tag yet, so it's left out. No component iterates this list today (the
 * Dashboard's read-only Agents reference was removed when the Dashboard became
 * view-only). NewEpicCard's KIND_OPTIONS is a hardcoded {tag, label} array
 * (which tags it exposes is a deliberate subset, not derived from this list),
 * so 'project-home-builder' is never hand-picked in the New Epic form. The
 * actual Epic-creation call for this tag lives in Project Home's "Generate
 * Now"/"Regenerate" buttons (ProjectPagesSection.tsx), which pass the tag
 * directly, not via this list. What KIND_OPTIONS never hardcodes twice is the
 * MISSION TEXT itself — its Mission-column blurb reads `agentTagDef(tag)
 * .description` from this file at render time, the same one composeEpicIntake
 * (epicIntake.ts) grounds the opening prompt with, so the "what a tag means"
 * wording has exactly one source no matter how many UI surfaces show it.
 */
export const AGENT_TAG_ORDER: TicketTag[] = ['feature', 'bug', 'discussion', 'project-home-builder', 'art', 'portfolio']

export function agentTagDef(tag: TicketTag): AgentTagDef {
  return AGENT_TAG_DEFS[tag]
}
