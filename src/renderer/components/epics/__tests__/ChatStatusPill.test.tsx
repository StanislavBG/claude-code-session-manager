// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { useChat } from '../../../state/chat'
import { ChatStatusPill } from '../ChatStatusPill'

let root: Root | null = null
let container: HTMLDivElement | null = null

function mount(): HTMLDivElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(createElement(ChatStatusPill, { epicId: 'e1' })))
  return container
}

describe('ChatStatusPill', () => {
  beforeEach(() => useChat.setState({ chats: {} }))
  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    root = null
    container = null
  })

  it('is hidden when Idle', () => {
    const el = mount()
    expect(el.querySelector('[data-testid="chat-status-pill"]')).toBeNull()
    expect(el.innerHTML).toBe('')
  })

  it('shows Working: <tool> while the last event is a tool, even with streamed text before it', () => {
    useChat.setState({
      chats: { e1: { running: true, stream: 'hi', lastEventKind: 'tool', liveToolUses: [{ label: 'Bash' }] } as never },
    })
    const el = mount()
    expect(el.querySelector('[data-testid="chat-status-pill"]')?.textContent).toBe('Working: Bash')
  })
})
