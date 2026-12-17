import { useChat } from '../../state/chat'
import { chatStatusLabel } from '../../lib/chatStatus'
import { Badge } from '../ui/Badge'

/** Compact "what is the agent doing now" pill above the Chat composer. Hidden when Idle. */
export function ChatStatusPill({ epicId }: { epicId: string }) {
  const chat = useChat((s) => s.chats[epicId])
  const { label, tone } = chatStatusLabel(chat)
  if (label === 'Idle') return null
  return (
    <div className="px-3 pt-1" data-testid="chat-status-pill">
      <Badge tone={tone} title={label} className="normal-case">{label}</Badge>
    </div>
  )
}
