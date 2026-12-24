// Pure: which mission a Guild Hall agent is on, as a label and a colour tone.
// An id this file has never seen still gets a readable label and a stable tone.
import { TAG_LIBRARY, missionLabel } from './tagLibrary'
import { ticketTagTone } from './ticketDisplay'

export type MissionTag = { id: string; label: string; tone: { bg: string; text: string } }

type Tone = MissionTag['tone']

export interface OwnerMissionSource {
  jobs: { slug: string; agentType?: string | null; sourcePromptId?: string | null; epic?: string | null }[]
  epics: Record<string, { tag?: string | null; claudeSessionId?: string }>
  liveTabs: { tabId: string; sessionUuid: string }[]
}

// Full literal class names only: Tailwind JIT cannot see interpolated ones.
const NEUTRAL_TONE: Tone = { bg: 'bg-bg-elev', text: 'text-fg-dim' }

// Session missions (TAG_LIBRARY) are a light tint with dark text; every other id is a filled
// dark tag with white text, so the two kinds can never look the same.
const FIXED_TONES: Record<string, Tone> = {
  'dev-lead': { bg: 'bg-hive-teal-dark', text: 'text-white' },
  validator: { bg: 'bg-sage-dark', text: 'text-white' },
  'plan-reviewer': { bg: 'bg-honey-dark', text: 'text-white' },
}

const HASHED_TONES: readonly Tone[] = [
  { bg: 'bg-hive-teal-dark', text: 'text-white' },
  { bg: 'bg-honey-dark', text: 'text-white' },
  { bg: 'bg-sage-dark', text: 'text-white' },
  { bg: 'bg-accent-dark', text: 'text-white' },
]

/** Job agentTypes that name an agent, not a mission: the Epic's tag says what they are on. */
const AGENT_NAMES: readonly string[] = ['sm', 'claude', 'architect']

/** True when an agentType names an agent (sm, claude, architect), so a mission tag never shows it. */
export function isAgentName(agentType: string): boolean {
  return AGENT_NAMES.includes(agentType)
}

function hashedTone(id: string): Tone {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return HASHED_TONES[hash % HASHED_TONES.length]
}

function humanise(id: string): string {
  const words = id.replace(/[-_]/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : id
}

export function missionTagFor(id: string | null | undefined): MissionTag {
  if (!id?.trim()) return { id: 'none', label: 'No mission', tone: NEUTRAL_TONE }
  const known = TAG_LIBRARY.find((e) => e.tag === id)
  if (known) {
    const { bg, text } = ticketTagTone(known.tag)
    return { id, label: missionLabel(known.tag), tone: { bg, text } }
  }
  const tone = Object.hasOwn(FIXED_TONES, id) ? FIXED_TONES[id] : hashedTone(id)
  return { id, label: humanise(id), tone }
}

/** The mission behind a slot owner (`scheduler:` / `chat:` / `live:`); null when the owner cannot be found. */
export function ownerMission(owner: string, src: OwnerMissionSource): MissionTag | null {
  const epicById = (id: string) => (Object.hasOwn(src.epics, id) ? src.epics[id] : undefined)

  if (owner.startsWith('scheduler:')) {
    const slug = owner.slice('scheduler:'.length)
    const job = src.jobs.find((j) => j.slug === slug)
    if (!job) return null
    const agentType = job.agentType || 'dev-lead'
    if (!isAgentName(agentType)) return missionTagFor(agentType)
    return missionTagFor(epicById(job.sourcePromptId || job.epic || '')?.tag)
  }
  if (owner.startsWith('chat:')) {
    const epic = epicById(owner.slice('chat:'.length))
    return epic ? missionTagFor(epic.tag) : null
  }
  if (owner.startsWith('live:')) {
    const tabId = owner.slice('live:'.length)
    const live = src.liveTabs.find((t) => t.tabId === tabId)
    if (!live) return null
    return missionTagFor(Object.values(src.epics).find((e) => e.claudeSessionId === live.sessionUuid)?.tag)
  }
  return null
}
