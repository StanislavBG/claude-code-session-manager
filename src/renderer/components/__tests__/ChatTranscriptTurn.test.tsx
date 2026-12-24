// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

/**
 * ChatTranscriptTurn's consent-notice 'Retry' button (PRD
 * 901-inline-consent-retry-wiring) — once InlineConsentTerminal's onGranted
 * fires, the collapsed notice card should offer to resend the exact prompt
 * that triggered the MCP consent denial, using the same turns-array data the
 * caller already has (passed in as `precedingUserPrompt`), never a guess.
 *
 * InlineConsentTerminal itself needs a real PTY/xterm mount (see
 * InlineConsentTerminal.test.tsx) — irrelevant here, so it's stubbed with a
 * button that fires onGranted synchronously, mirroring the real widget
 * detecting the CLI's success phrasing.
 */

vi.mock('../InlineConsentTerminal', () => ({
  InlineConsentTerminal: ({ onGranted }: { onGranted: () => void }) =>
    createElement('button', { 'data-testid': 'fake-consent-granted', onClick: onGranted }, 'simulate granted'),
}))

function installWindowApiMock() {
  const run = vi.fn().mockResolvedValue(undefined)
  const cancel = vi.fn().mockResolvedValue(undefined)
  const api = {
    chat: {
      run,
      cancel,
      onQueued: vi.fn(),
      onRunStarted: vi.fn(),
      onOutput: vi.fn(),
      onToolUse: vi.fn(),
      onComplete: vi.fn(() => () => {}),
      onNeedsInput: vi.fn(),
      onError: vi.fn(),
      onNotice: vi.fn(),
      onExternalSend: vi.fn(),
      classifyTicket: vi.fn(async () => 'inline' as const),
      createPrd: vi.fn(async () => ({ ok: true as const, nn: 1, filename: '1-fake.md' })),
    },
    transcripts: { pathFor: vi.fn().mockResolvedValue('/tmp/fake/transcript.jsonl') },
    config: { exists: vi.fn().mockResolvedValue(true) },
    logs: { write: vi.fn() },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return { api, run, cancel }
}

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

const CONSENT_NOTICE_TEXT = 'This session needs interactive consent for an MCP server before it can continue.'

const ERROR_TINT_FIRST = 'border-[#b8443c]/40'
describe('toolChipLabel', () => {
  it('Read -> "Read <basename>"', async () => {
    const { toolChipLabel } = await import('../ChatTranscriptTurn')
    expect(
      toolChipLabel({ id: 't-1', kind: 'tool', label: 'Read', detail: 'session-manager-operations/CLAUDE.md' }),
    ).toBe('Read CLAUDE.md')
  })

  it('Glob/Grep -> "<ToolName> <pattern>"', async () => {
    const { toolChipLabel } = await import('../ChatTranscriptTurn')
    expect(toolChipLabel({ id: 't-2', kind: 'tool', label: 'Glob', detail: 'ops/macros/**' })).toBe(
      'Glob ops/macros/**',
    )
    expect(toolChipLabel({ id: 't-3', kind: 'tool', label: 'Grep', detail: 'toolChipLabel' })).toBe(
      'Grep toolChipLabel',
    )
  })

  it('Bash -> "Bash <first word>"', async () => {
    const { toolChipLabel } = await import('../ChatTranscriptTurn')
    expect(toolChipLabel({ id: 't-4', kind: 'tool', label: 'Bash', detail: 'npm run typecheck' })).toBe('Bash npm')
  })

  it('unknown tool -> tool name', async () => {
    const { toolChipLabel } = await import('../ChatTranscriptTurn')
    expect(toolChipLabel({ id: 't-5', kind: 'tool', label: 'TodoWrite', detail: 'ignored' })).toBe('TodoWrite')
    expect(toolChipLabel({ id: 't-6', kind: 'tool', label: 'Bash' })).toBe('Bash')
  })

  it('prefers diff.filePath over detail for Edit/Write', async () => {
    const { toolChipLabel } = await import('../ChatTranscriptTurn')
    expect(
      toolChipLabel({
        id: 't-7',
        kind: 'tool',
        label: 'Edit',
        detail: 'ignored',
        diff: { filePath: 'src/foo/Bar.tsx', oldText: 'a', newText: 'b' },
      }),
    ).toBe('Edit Bar.tsx')
  })
})

describe('CollapsibleToolStrip — collapsed label shows real tool activity', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    if (root && container) {
      act(() => root!.unmount())
      container.remove()
    }
    container = null
    root = null
  })

  it('joins the first 3 tool labels, with a trailing total count beyond 3', async () => {
    const { CollapsibleToolStrip } = await import('../ChatTranscriptTurn')
    const el = mount(
      createElement(CollapsibleToolStrip, {
        items: [
          { id: 'tu-1', kind: 'tool', label: 'Read', detail: 'CLAUDE.md' },
          { id: 'tu-2', kind: 'tool', label: 'Read', detail: 'ProjectHome.tsx' },
          { id: 'tu-3', kind: 'tool', label: 'Glob', detail: 'ops/macros/**' },
          { id: 'tu-4', kind: 'tool', label: 'Bash', detail: 'npm test' },
        ] as any,
      }),
    )
    const toggle = el.querySelector('[data-testid="tool-strip-toggle"]')!
    expect(toggle.textContent).toBe('▸Read CLAUDE.md · Read ProjectHome.tsx · Glob ops/macros/** · 4 tools')
    expect(toggle.className).toContain('font-mono')
    expect(toggle.className).toContain('text-[11px]')
    expect(toggle.className).toContain('bg-bg-elev')
    expect(toggle.className).toContain('rounded')
    expect(toggle.className).toContain('px-1.5')
  })
})

describe('Turn — consent-notice Retry button', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    if (root && container) {
      act(() => root!.unmount())
      container.remove()
    }
    container = null
    root = null
    delete (window as unknown as { api?: unknown }).api
  })

  it('resends the preceding user prompt when Retry is clicked after consent is granted', async () => {
    const { api } = installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: {
          id: 't-notice',
          role: 'notice',
          text: CONSENT_NOTICE_TEXT,
          at: Date.now(),
        } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
        precedingUserPrompt: 'please deploy the widget',
      }),
    )

    // Expand the widget and simulate InlineConsentTerminal detecting the
    // CLI's success phrasing.
    const grantButton = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Grant consent')!
    await act(async () => {
      grantButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => { await Promise.resolve() })

    const fakeGranted = el.querySelector('[data-testid="fake-consent-granted"]')!
    await act(async () => {
      fakeGranted.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const retryButton = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Retry →')
    expect(retryButton).not.toBeUndefined()
    // The old "Grant consent →" affordance is gone once granted.
    expect(Array.from(el.querySelectorAll('button')).some((b) => b.textContent === 'Grant consent')).toBe(false)

    await act(async () => {
      retryButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(api.chat.run).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-1', sessionId: 'sess-1', prompt: 'please deploy the widget' }),
    )
  })

  it('omits the Retry button when no preceding user prompt was identified', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: {
          id: 't-notice',
          role: 'notice',
          text: CONSENT_NOTICE_TEXT,
          at: Date.now(),
        } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
        // precedingUserPrompt intentionally omitted — e.g. notice is the
        // first turn, or the prior turn wasn't a plain user prompt.
      }),
    )

    const grantButton = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Grant consent')!
    await act(async () => {
      grantButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => { await Promise.resolve() })

    const fakeGranted = el.querySelector('[data-testid="fake-consent-granted"]')!
    await act(async () => {
      fakeGranted.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const buttons = Array.from(el.querySelectorAll('button')).map((b) => b.textContent)
    expect(buttons).not.toContain('Retry →')
    expect(buttons).not.toContain('Grant consent')
    expect(el.textContent).toContain(CONSENT_NOTICE_TEXT)
  })
})

describe('Turn — consent NeedsYouCard + streaming LiveStep', () => {
  beforeEach(() => { vi.resetModules() })
  afterEach(() => {
    if (root && container) { act(() => root!.unmount()); container.remove() }
    container = null
    root = null
    delete (window as unknown as { api?: unknown }).api
  })

  it('renders an approval card with no terminal until Grant consent, cancelling a live run first', async () => {
    const { cancel } = installWindowApiMock()
    const { useChat } = await import('../../state/chat')
    useChat.setState((s: any) => ({ chats: { ...s.chats, 'tab-1': { ...(s.chats['tab-1'] ?? {}), running: true } } }))
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'n', role: 'notice', text: 'This run needs interactive consent for an MCP server (e.g. Claude Design), which x', at: Date.now() } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1',
    }))
    expect(el.querySelector('[data-testid="chat-needs-you-kind"]')!.textContent).toContain('approval')
    expect(el.querySelector('[data-testid="chat-needs-you-headline"]')!.textContent).toBe('Claude wants to use Claude Design')
    expect(el.querySelector('[data-testid="fake-consent-granted"]')).toBeNull()
    expect(el.querySelector('[data-testid="chat-needs-you-details"]')).toBeNull()
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="chat-consent-grant"]')!.click()
    })
    await act(async () => { await Promise.resolve() })
    expect(cancel).toHaveBeenCalledWith('tab-1')
    expect(el.querySelector('[data-testid="chat-needs-you-details"] [data-testid="fake-consent-granted"]')).not.toBeNull()
  })

  it('shows the terminal right after Grant; collapsing hides it without remount and keeps Grant hidden', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'n', role: 'notice', text: 'This run needs interactive consent for an MCP server (e.g. Claude Design), which x', at: Date.now() } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1',
    }))
    expect(el.querySelector('[data-testid="fake-consent-granted"]')).toBeNull()
    await act(async () => { el.querySelector<HTMLButtonElement>('[data-testid="chat-consent-grant"]')!.click() })
    await act(async () => { await Promise.resolve() })
    const details = el.querySelector<HTMLElement>('[data-testid="chat-needs-you-details"]')!
    expect(details.hidden).toBe(false)
    const term = details.querySelector('[data-testid="fake-consent-granted"]')
    expect(term).not.toBeNull()
    act(() => { el.querySelector<HTMLButtonElement>('[data-testid="chat-needs-you-details-toggle"]')!.click() })
    const after = el.querySelector<HTMLElement>('[data-testid="chat-needs-you-details"]')!
    expect(after.hidden).toBe(true)
    expect(el.querySelector('[data-testid="fake-consent-granted"]')).toBe(term)
    expect(el.querySelector('[data-testid="chat-consent-grant"]')).toBeNull()
  })

  it('user-turn footer is hidden until hover/focus', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'u', role: 'user', text: 'hello', at: Date.now() } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1',
    }))
    const f = el.querySelector('[data-testid="chat-turn-user-footer"]')!
    for (const c of ['opacity-0', 'group-hover:opacity-100', 'focus-within:opacity-100']) expect(f.classList.contains(c)).toBe(true)
  })

  it('streamed-text running turn keeps the working header and LiveStep below the text', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'live', role: 'assistant', text: 'Writing the fix now', at: Date.now(),
        toolUses: [{ id: 'tu', kind: 'tool', label: 'Edit', detail: 'a.ts' }] } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1', runActive: true, streaming: true,
      toolStripVariant: 'collapsible', liveStartedAt: Date.now() - 3 * 60_000,
    }))
    const working = el.querySelector('[data-testid="chat-turn-header"] [data-testid="chat-turn-working"]')!
    expect(working.textContent).toBe('working · 3m')
    expect(working.className).toContain('text-fg-dim')
    expect(working.className).not.toContain('text-accent')
    const dot = working.querySelector('[data-testid="chat-turn-working-dot"]')!
    for (const c of ['inline-block', 'h-[6px]', 'w-[6px]', 'rounded-full', 'bg-fg']) expect(dot.classList.contains(c)).toBe(true)
    expect(dot.textContent).toBe('')
    expect(el.querySelector('[data-testid="chat-turn-assistant"]')!.className).toBe('group w-full')
    const step = el.querySelector('[data-testid="chat-live-step"]')!
    expect(step).not.toBeNull()
    expect(el.textContent).toContain('Writing the fix now')
    const body = el.querySelector('.prose-chat')!
    expect(body.compareDocumentPosition(step) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const fold = el.querySelector('[data-testid="chat-fold-tools"]')
    expect(fold).not.toBeNull()
    expect(step.compareDocumentPosition(fold!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('LiveStep renders no timer when neither tool start nor run start is known', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'live', role: 'assistant', text: '', at: Date.now() - 60_000 } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1', runActive: true, streaming: true,
      toolStripVariant: 'collapsible',
    }))
    expect(el.querySelector('[data-testid="chat-live-step"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="chat-live-step-elapsed"]')).toBeNull()
  })

  it('LiveStep: latest tool without startedAt and no liveStartedAt renders no timer; with startedAt it does', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const base = { cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1', runActive: true, streaming: true, toolStripVariant: 'collapsible' as const }
    const bare = mount(createElement(Turn, {
      turn: { id: 'live', role: 'assistant', text: '', at: Date.now(), toolUses: [{ id: 'tu', kind: 'tool', label: 'Bash', detail: 'ls' }] } as any,
      ...base,
    }))
    expect(bare.querySelector('[data-testid="chat-live-step"]')).not.toBeNull()
    expect(bare.querySelector('[data-testid="chat-live-step-elapsed"]')).toBeNull()
    const timed = mount(createElement(Turn, {
      turn: { id: 'live2', role: 'assistant', text: '', at: Date.now(), toolUses: [{ id: 'tu2', kind: 'tool', label: 'Bash', detail: 'ls', startedAt: Date.now() - 65_000 }] } as any,
      ...base,
    }))
    expect(timed.querySelector('[data-testid="chat-live-step-elapsed"]')).not.toBeNull()
  })

  it('user Quote sits in the Raw/Copy row; opening raw adds in-flow content', async () => {
    const api = installWindowApiMock() as any
    ;(window as any).api.transcripts = { ...((window as any).api.transcripts ?? {}), readRef: vi.fn(async () => ({ ok: true, text: '{"raw":1}' })) }
    void api
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'u', role: 'user', text: 'hello', at: Date.now(), ref: { file: 'x', line: 1 } } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1', onQuote: () => {},
    }))
    const quote = el.querySelector('[data-testid="chat-turn-quote"]')!
    expect(quote.className).not.toMatch(/right-\[|absolute/)
    expect(quote.parentElement!.getAttribute('data-testid')).toBe('turn-raw-footer')
    const row = el.querySelector('[data-testid="turn-raw-footer"]')!
    expect(row.className).toContain('absolute') // hidden controls take no layout space
    await act(async () => { el.querySelector<HTMLButtonElement>('[data-testid="turn-raw-footer-show-raw"]')!.click() })
    await act(async () => { await Promise.resolve() })
    const pre = el.querySelector('[data-testid="chat-turn-user-footer"] pre')!
    expect(pre).not.toBeNull()
    for (let n: Element | null = pre; n && n !== el; n = n.parentElement) expect(n.className).not.toMatch(/\babsolute\b/)
    expect(el.querySelector('[data-testid="turn-raw-footer"]')!.className).not.toContain('absolute')
  })

  it('renders LiveStep inside the working row of a streaming turn', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const onStop = vi.fn()
    const el = mount(createElement(Turn, {
      turn: { id: 'live', role: 'assistant', text: '', at: Date.now(),
        toolUses: [{ id: 'tu', kind: 'tool', label: 'Bash', detail: 'npx vitest run src', startedAt: Date.now() - 65_000 }] } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1', runActive: true, streaming: true, onStop,
    }))
    const row = el.querySelector('[data-testid="turn-working-row"]')!
    expect(row.querySelector('[data-testid="chat-live-step"]')).not.toBeNull()
    expect(row.querySelector('[data-testid="chat-live-step-label"]')!.textContent).toBe('Running tests')
    expect(row.querySelector('[data-testid="chat-live-step-command"]')!.textContent).toBe('npx vitest run src')
    expect(row.querySelector('[data-testid="chat-live-step-elapsed"]')!.textContent).toBe('1:05')
    act(() => { row.querySelector<HTMLButtonElement>('[data-testid="chat-live-step-stop"]')!.click() })
    expect(onStop).toHaveBeenCalled()
  })
})

describe('Turn — assistant diff card (PRD chat-turn-diff-rendering)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    if (root && container) {
      act(() => root!.unmount())
      container.remove()
    }
    container = null
    root = null
    delete (window as unknown as { api?: unknown }).api
  })

  it('renders a diff card for a toolUse carrying a diff payload, with added/removed content', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: {
          id: 't-assistant-diff',
          role: 'assistant',
          text: 'Updated the config.',
          at: Date.now(),
          toolUses: [
            {
              id: 'tu-1',
              kind: 'tool',
              label: 'Edit',
              diff: { filePath: 'src/foo.ts', oldText: 'const a = 1', newText: 'const a = 2' },
            },
          ],
        } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
      }),
    )

    const card = el.querySelector('[data-testid="diff-card"]')
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('src/foo.ts')
    expect(card!.textContent).toContain('+1')
    expect(card!.textContent).toContain('-1')

    // Collapsed by default — line content not yet in the DOM.
    expect(el.querySelector('[data-testid="diff-card-lines"]')).toBeNull()

    const toggle = el.querySelector('[data-testid="diff-card-toggle"]')!
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const lines = el.querySelector('[data-testid="diff-card-lines"]')
    expect(lines).not.toBeNull()
    expect(lines!.textContent).toContain('const a = 1')
    expect(lines!.textContent).toContain('const a = 2')
  })

  it('renders one diff card per Edit/Write toolUse, and no card for a plain-text turn', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: {
          id: 't-assistant-multi-diff',
          role: 'assistant',
          text: 'Updated two files.',
          at: Date.now(),
          toolUses: [
            { id: 'tu-1', kind: 'tool', label: 'Edit', diff: { filePath: 'src/a.ts', oldText: 'x', newText: 'y' } },
            { id: 'tu-2', kind: 'tool', label: 'Write', diff: { filePath: 'src/b.ts', newText: 'brand new file' } },
            { id: 'tu-3', kind: 'tool', label: 'Bash' },
          ],
        } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
      }),
    )

    const cards = el.querySelectorAll('[data-testid="diff-card"]')
    expect(cards.length).toBe(2)
  })

  it('renders no diff card at all for a turn with no diff-carrying toolUses', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: {
          id: 't-assistant-plain',
          role: 'assistant',
          text: 'Just some prose, no edits.',
          at: Date.now(),
          toolUses: [{ id: 'tu-1', kind: 'tool', label: 'Bash' }],
        } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
      }),
    )

    expect(el.querySelector('[data-testid="diff-card"]')).toBeNull()
    expect(el.textContent).toContain('Just some prose, no edits.')
  })
})

describe('Turn — chat turn visuals restyle (PRD chat-turn-visuals)', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    if (root && container) {
      act(() => root!.unmount())
      container.remove()
    }
    container = null
    root = null
    delete (window as unknown as { api?: unknown }).api
  })

  it('renders the assistant avatar as a filled accent square with no border', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: { id: 't-assistant', role: 'assistant', text: 'Hello there.', at: Date.now() } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
      }),
    )

    const avatar = Array.from(el.querySelectorAll('div')).find((d) => d.textContent === 'C')!
    expect(avatar).not.toBeUndefined()
    expect(avatar.className).toContain('rounded-md')
    expect(avatar.className).toContain('bg-accent')
    expect(avatar.className).toContain('text-white')
    expect(avatar.className).not.toContain('border')
    expect(avatar.className).not.toContain('bg-elev')
  })

  it('renders the assistant prose body with no bordered/bg-elev bubble wrapper', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: { id: 't-assistant-2', role: 'assistant', text: 'Plain prose reply.', at: Date.now() } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
      }),
    )

    const body = el.querySelector('.prose-chat')!
    expect(body).not.toBeNull()
    expect(body.className).not.toContain('border')
    expect(body.className).not.toContain('bg-elev')
    expect(body.className).not.toContain('bg-bg-elev')
    expect(body.textContent).toContain('Plain prose reply.')
  })

  it('renders the user bubble dark/right-aligned with no "you · ago" label row, time moved to title', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')

    const el = mount(
      createElement(Turn, {
        turn: { id: 't-user', role: 'user', text: 'Hi, please help.', at: Date.now() } as any,
        cwd: '/tmp/proj',
        tabId: 'tab-1',
        sessionId: 'sess-1',
        onQuote: () => {},
      }),
    )

    expect(el.textContent).not.toContain('you ·')
    const bubble = el.querySelector('[data-testid="chat-turn-user-card"]')!
    expect(bubble).not.toBeNull()
    expect(bubble.textContent).toContain('Hi, please help.')
    expect(bubble.className).toContain('bg-elev')
    expect(bubble.className).not.toContain('bg-fg')
    expect(bubble.className).toContain('rounded-[14px_14px_4px_14px]')
    expect(bubble.className).toContain('max-w-[75%]')
    expect(el.querySelector('[data-testid="chat-turn-sender"]')).not.toBeNull()
    expect(bubble.getAttribute('title')).toMatch(/^you ·/)
    expect(el.querySelector('[data-testid="chat-turn-quote"]')).not.toBeNull()
  })
  it('resolves a clicked file link against linkCwd first, with cwd as fallback', async () => {
    const { api } = installWindowApiMock()
    const read = vi.fn(async (p: string) =>
      p === '/tmp/wt/src/only-in-worktree.ts'
        ? { ok: true, text: 'x', error: null, size: 1 }
        : { ok: false, text: '', error: 'ENOENT', size: 0 },
    )
    ;(api as any).files = { read }
    const { useEditor } = await import('../../state/editor')
    const openFile = vi.fn()
    useEditor.setState({ openFile } as any)
    const { Turn } = await import('../ChatTranscriptTurn')
    const { FILE_LINK_ATTR } = await import('../../lib/chatFileLinks')

    const el = mount(
      createElement(Turn, {
        turn: { id: 't-link', role: 'assistant', text: 'See src/only-in-worktree.ts for details.', at: Date.now() } as any,
        cwd: '/tmp/proj',
        linkCwd: '/tmp/wt',
        tabId: 'tab-1',
        sessionId: 'sess-1',
      } as any),
    )
    const chip = el.querySelector(`.prose-chat [${FILE_LINK_ATTR}]`) as HTMLElement
    expect(chip).not.toBeNull()
    await act(async () => {
      chip.click()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(read.mock.calls[0][0]).toBe('/tmp/wt/src/only-in-worktree.ts')
    expect(openFile).toHaveBeenCalledWith('/tmp/wt/src/only-in-worktree.ts', expect.anything())
  })
})

describe('brief level (PRD 5872)', () => {
  const at = Date.parse('2026-12-01T10:00:00Z')
  const turn = { id: 'a', role: 'assistant' as const, text: 'First thing. Second thing. Third thing.', at }

  it('briefTextFor: fallback strips markdown', async () => {
    const { briefTextFor } = await import('../ChatTranscriptTurn')
    expect(briefTextFor({ text: '## Plan\n\n**Fixed** the `bug`. Then [docs](x). More.', at }, [])).toBe('Fixed the bug. Then docs.')
  })

  it('briefTextFor: exact result match wins', async () => {
    const { briefTextFor } = await import('../ChatTranscriptTurn')
    expect(briefTextFor(turn, [
      { ts: '2026-12-01T10:01:00Z', result: 'other', summary: 'Near.' },
      { ts: '2026-12-01T09:00:00Z', result: '  First thing. Second thing. Third thing. ', summary: 'Exact.' },
    ])).toBe('Exact.')
  })

  it('briefTextFor: nearest exchange at or after the turn within 10 minutes', async () => {
    const { briefTextFor } = await import('../ChatTranscriptTurn')
    expect(briefTextFor(turn, [
      { ts: '2026-12-01T10:08:00Z', result: 'x', summary: 'Later.' },
      { ts: '2026-12-01T10:02:00Z', result: 'y', summary: 'Nearest.' },
      { ts: '2026-12-01T09:59:00Z', result: 'z', summary: 'Before.' },
    ])).toBe('Nearest.')
  })

  it('briefTextFor: no exchange (terminal turn) falls back to the first two sentences', async () => {
    const { briefTextFor } = await import('../ChatTranscriptTurn')
    expect(briefTextFor(turn, [])).toBe('First thing. Second thing.')
    expect(briefTextFor(turn, [{ ts: '2026-12-01T10:11:00Z', result: 'x', summary: 'Too late.' }])).toBe('First thing. Second thing.')
  })

  it('renders briefText instead of the body with a closed tools fold; user turn is one truncated line', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement('div', null,
      createElement(Turn, {
        turn: { ...turn, toolUses: [{ id: 't', label: 'Read', input: {} }] } as any,
        cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 's', level: 'brief', toolStripVariant: 'collapsible', briefText: 'Short summary.',
      }),
      createElement(Turn, {
        turn: { id: 'u', role: 'user', text: 'line one\nline two', at } as any,
        cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 's', level: 'brief',
      }),
    ))
    expect(el.querySelector('[data-testid="chat-turn-brief"]')!.textContent).toBe('Short summary.')
    expect(el.textContent).not.toContain('Third thing')
    expect(el.querySelector('[data-testid="chat-fold-tools"]')!.getAttribute('aria-expanded')).toBe('false')
    const user = el.querySelector('[data-testid="chat-turn-user-brief"] [data-testid="chat-turn-user-card"]')!
    expect(user.lastElementChild!.textContent).toBe('line one line two')
    expect(user.lastElementChild!.className).toContain('truncate')
    expect(user.className).toContain('bg-elev')
    expect(el.querySelector('[data-testid="chat-turn-user-brief"] [data-testid="chat-turn-sender"]')).not.toBeNull()
  })
})


describe('ChatTranscriptTurn artifact cards', () => {
  const at = '2026-12-01T10:00:00Z'
  const existing = new Set([
    '/tmp/proj/shot.png', '/tmp/proj/clip.mp4', '/tmp/proj/notes.md', '/tmp/proj/code.ts', '/tmp/proj/at12.png',
    '/tmp/proj/a.png', '/tmp/proj/b.png', '/tmp/proj/c.png', '/tmp/proj/d.png', '/tmp/proj/e.png', '/tmp/proj/f.png',
  ])
  let openItem: (i: unknown) => void

  beforeEach(() => {
    vi.resetModules()
    const { api } = installWindowApiMock()
    ;(api as any).files = {
      read: vi.fn(async (p: string) =>
        existing.has(p) ? (p.endsWith('.md') || p.endsWith('.ts') ? { ok: true, text: '# x' } : { ok: false, binary: true }) : { ok: false, error: 'ENOENT' }),
    }
    openItem = vi.fn() as unknown as (i: unknown) => void
  })
  afterEach(() => {
    if (root && container) {
      act(() => root!.unmount())
      container.remove()
    }
    container = null
    root = null
    delete (window.api as any).__remote
  })

  async function render(text: string, opts: { provider?: boolean; role?: string; origin?: string } = {}) {
    const { Turn } = await import('../ChatTranscriptTurn')
    const panelMod = await import('../chat/ChatPanel')
    const { useChatPanelStore } = await import('../../state/chatPanel')
    useChatPanelStore.setState(useChatPanelStore.getInitialState(), true)
    const real = panelMod.ChatPanelProvider
    let api: any = null
    function Spy() {
      api = panelMod.useChatPanel()
      return null
    }
    const turn = createElement(Turn, {
      turn: { id: 't', role: opts.role ?? 'assistant', text, at, origin: opts.origin } as any,
      cwd: '/tmp/proj', tabId: 'tab', sessionId: 's',
    })
    const el = mount(opts.provider === false ? turn : createElement(real, { scopeId: 's', sessionId: 's', cwd: '/tmp/proj' }, createElement(Spy), turn))
    if (api) { const orig = api.openItem; api.openItem = (i: any) => { openItem(i); orig(i) } }
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    return el
  }
  const q = (el: Element, id: string) => el.querySelectorAll(`[data-testid="${id}"]`)

  it('image and video mentions render media ArtifactCards that open in the panel', async () => {
    const el = await render('Made shot.png and clip.mp4 for you.')
    expect(q(el, 'chat-artifact-media').length).toBe(2)
    expect(el.querySelector('video')).not.toBeNull()
    expect(el.textContent).toContain('shot.png')
    act(() => (q(el, 'chat-artifact-open-in-panel')[0] as HTMLElement).click())
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image', path: '/tmp/proj/shot.png' }))
    const { useChatPanelStore } = await import('../../state/chatPanel')
    expect(useChatPanelStore.getState().scopes.s).toMatchObject({ activeId: '/tmp/proj/shot.png' })
  })

  it('.md renders a doc card titled with the basename', async () => {
    const el = await render('See notes.md please.')
    const doc = q(el, 'chat-artifact-doc')[0]
    expect(doc.textContent).toContain('notes.md')
    expect(doc.textContent).toContain('Document')
    act(() => (doc.querySelector('[data-testid="chat-artifact-open"]') as HTMLElement).click())
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ kind: 'doc', path: '/tmp/proj/notes.md' }))
  })

  it('other file types and unresolved mentions keep FileCallout', async () => {
    const el = await render('Edited code.ts and missing.png today.')
    expect(q(el, 'chat-artifact-media').length).toBe(0)
    expect(el.textContent).toContain('code.ts')
    expect(el.textContent).toContain('missing.png')
    expect(el.querySelectorAll('button[title="Open in Editor"]').length).toBe(2)
  })

  it(':12-suffixed mention resolves with the suffix stripped', async () => {
    const el = await render('Look at at12.png:12 now.')
    expect(q(el, 'chat-artifact-media').length).toBe(1)
    expect(el.querySelector('img')!.getAttribute('alt')).toBe('at12.png')
  })

  it('no ChatPanelProvider keeps FileCallout', async () => {
    const el = await render('Made shot.png and notes.md.', { provider: false })
    expect(q(el, 'chat-artifact-media').length + q(el, 'chat-artifact-doc').length).toBe(0)
    expect(el.querySelectorAll('button[title="Open in Editor"]').length).toBe(2)
  })

  it('web remote keeps FileCallout', async () => {
    ;(window.api as any).__remote = true
    const el = await render('Made shot.png.')
    expect(q(el, 'chat-artifact-media').length).toBe(0)
    expect(el.querySelectorAll('button[title="Open in Editor"]').length).toBe(1)
  })

  it('caps media cards at 4 with +N more opening the first hidden one', async () => {
    const el = await render('a.png b.png c.png d.png e.png f.png')
    expect(q(el, 'chat-artifact-media').length).toBe(4)
    const more = q(el, 'chat-artifact-more')[0] as HTMLElement
    expect(more.textContent).toBe('+2 more')
    act(() => more.click())
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ path: '/tmp/proj/e.png' }))
  })

  it('user attachment renders a 220x132 thumbnail opening in the panel', async () => {
    const el = await render('look\n\nAttached: /tmp/proj/shot.png', { role: 'user' })
    const thumb = q(el, 'chat-turn-attachment-thumb')[0] as HTMLElement
    expect(thumb.className).toContain('w-[220px]')
    expect(thumb.className).toContain('h-[132px]')
    act(() => thumb.click())
    expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image', path: '/tmp/proj/shot.png' }))
  })

  it('sender labels follow origin', async () => {
    for (const [origin, label] of [[undefined, 'You'], ['human', 'You'], ['external', 'Another project'], ['inbound-proposal', 'Proposal']] as const) {
      const el = await render('hi', { role: 'user', origin })
      expect(q(el, 'chat-turn-sender')[0].textContent).toBe(label)
      act(() => root!.unmount()); container!.remove(); root = null; container = null
    }
  })
})

describe('Turn — settled question has no needs frame (PRD 5889)', () => {
  beforeEach(() => { vi.resetModules() })
  afterEach(() => {
    if (root && container) { act(() => root!.unmount()); container.remove() }
    container = null
    root = null
    delete (window as unknown as { api?: unknown }).api
  })

  async function renderQ(state: 'open' | 'answered' | 'superseded') {
    installWindowApiMock()
    const { Turn, ERROR_TINT } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'q', role: 'question', text: 'Ship it?', questions: ['Ship it?'], at: Date.now() } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1',
      questionCardState: state,
    } as any))
    return { el, ERROR_TINT }
  }

  it.each(['answered', 'superseded'] as const)('%s: no tint, no NEEDS YOUR DECISION', async (state) => {
    const { el, ERROR_TINT } = await renderQ(state)
    const q = el.querySelector('[data-testid="chat-turn-question"]')!
    expect(q).not.toBeNull()
    const tintFirst = ERROR_TINT.split(' ')[0]
    for (const node of [q, ...Array.from(q.querySelectorAll('*'))]) {
      const cls = node.getAttribute('class') ?? ''
      expect(cls).not.toContain('border-[#b8443c]')
      expect(cls.split(/\s+/)).not.toContain(tintFirst)
    }
    expect(q.textContent).not.toContain('NEEDS YOUR DECISION')
    expect(q.textContent).not.toContain('Needs your answer')
    expect(q.querySelector('[data-testid="chat-decided-notice"]')).not.toBeNull()
  })

  it('open: still renders the NeedsYouCard', async () => {
    const { el } = await renderQ('open')
    expect(el.querySelector('[data-testid="chat-turn-question"] [data-testid="chat-needs-you-card"]')).not.toBeNull()
  })

  it('open: exactly one NeedsYouCard, no tinted ancestor, shared header', async () => {
    const { el } = await renderQ('open')
    const { AMBER_TINT } = await import('../ChatTranscriptTurn')
    const cards = el.querySelectorAll('[data-testid="chat-needs-you-card"]')
    expect(cards.length).toBe(1)
    const tints = [ERROR_TINT_FIRST, AMBER_TINT.split(' ')[0]]
    for (let n = cards[0].parentElement; n; n = n.parentElement) {
      const cls = (n.getAttribute('class') ?? '').split(/\s+/)
      for (const t of tints) expect(cls).not.toContain(t)
    }
    const q = el.querySelector('[data-testid="chat-turn-question"]')!
    expect(q.textContent).not.toContain('NEEDS YOUR DECISION')
    // Open question renders its card standalone — no Claude header above it (render 03).
    expect(q.querySelector('[data-testid="chat-turn-header"]')).toBeNull()
  })

  it.each(['answered', 'superseded'] as const)('%s: shared header reads Claude', async (state) => {
    const { el } = await renderQ(state)
    const h = el.querySelector('[data-testid="chat-turn-question"] [data-testid="chat-turn-header"]')!
    expect(h.textContent).toContain('Claude')
    expect(h.textContent).not.toContain('claude ·')
  })

  it('open single question: row has no question text and no progress line', async () => {
    const { el } = await renderQ('open')
    const headline = el.querySelector('[data-testid="chat-needs-you-headline"]')!.textContent!
    expect(headline).toContain('Ship it?')
    const row = el.querySelector('[data-testid="question-row"]')!
    expect(row.textContent).not.toContain(headline)
    expect(el.querySelector('[data-testid="question-progress"]')).toBeNull()
  })
})

describe('formatWorkingPhrase — unprefixed', () => {
  it('returns bare/aged phrases without a bullet prefix', async () => {
    const { formatWorkingPhrase } = await import('../ChatTranscriptTurn')
    expect(formatWorkingPhrase(undefined, 0)).toBe('working')
    expect(formatWorkingPhrase(0, 30_000)).toBe('working · <1m')
    expect(formatWorkingPhrase(0, 3 * 60_000)).toBe('working · 3m')
    expect(formatWorkingPhrase(0, 2 * 3_600_000)).toBe('working · 2h')
  })
})

describe('ChatTranscriptTurn density', () => {
  it('finished assistant turn is full width', async () => {
    installWindowApiMock()
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'done', role: 'assistant', text: 'Done.', at: Date.now() } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1',
    }))
    expect(el.querySelector('[data-testid="chat-turn-assistant"]')!.className).toBe('group w-full')
  })
})

describe('incomplete turn tone', () => {
  async function renderTurn(attribution?: Record<string, boolean>) {
    installWindowApiMock()
    const { Turn, ERROR_TEXT } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, {
      turn: { id: 'a1', role: 'assistant', text: 'Partial answer', at: Date.now(), attribution } as any,
      cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1',
    }))
    return { el, ERROR_TEXT, body: el.querySelector('.prose-chat')! }
  }

  it('isApiErrorMessage turn body carries ERROR_TEXT', async () => {
    const { body, ERROR_TEXT } = await renderTurn({ isApiErrorMessage: true })
    expect(ERROR_TEXT).toBe('text-[#8a2f28]')
    expect(body.className).toContain(ERROR_TEXT)
  })

  it('interruptedByShutdown turn body carries ERROR_TEXT', async () => {
    const { body, ERROR_TEXT } = await renderTurn({ interruptedByShutdown: true })
    expect(body.className).toContain(ERROR_TEXT)
  })

  it('normal finished turn body is text-fg in a w-full wrapper', async () => {
    const { el, body, ERROR_TEXT } = await renderTurn()
    expect(body.className).toContain('text-fg')
    expect(body.className).not.toContain(ERROR_TEXT)
    expect(el.querySelector('[data-testid="chat-turn-assistant"]')!.classList.contains('w-full')).toBe(true)
  })
})
