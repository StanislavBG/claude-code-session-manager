// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { GenerateComposer, type GenerateComposerProps } from '../GenerateComposer'
import { pageDefaults, type VideoCfg } from '../composerTemplates'
import { Z } from '../../../../../lib/zLayers'

type OnGenerate = GenerateComposerProps['onGenerate']

const COMPOSER = '[data-testid="project-home-composer"]'

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
}

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

// The composer portals into document.body, so every query reads the whole document.
function $<T extends HTMLElement = HTMLElement>(sel: string): T {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`no element matches ${sel}`)
  return el
}
const click = (el: HTMLElement) => act(() => el.click())
const lines = () => $('[data-testid="composer-lines"]').textContent
const eyebrow = () => $('[data-testid="composer-eyebrow"]').textContent
const focusBox = () => $<HTMLTextAreaElement>('[data-testid="composer-focus"]')
const topic = () => $<HTMLInputElement>('[data-testid="composer-topic"]')
const target = () => $<HTMLInputElement>('[data-testid="composer-target"]')
const generate = () => $<HTMLButtonElement>('[data-testid="composer-generate"]')
const template = (id: string) => $(`[data-testid="composer-template"][data-tpl="${id}"]`)
const pickedTemplate = () => $('[data-testid="composer-template"][aria-pressed="true"]').dataset.tpl
const option = (group: string, label: string) => {
  const btn = Array.from(document.querySelectorAll<HTMLElement>(`[role="group"][aria-label="${group}"] button`)).find(
    (b) => b.textContent === label,
  )
  if (!btn) throw new Error(`no "${label}" option in ${group}`)
  return btn
}
const picked = (group: string) => $(`[role="group"][aria-label="${group}"] [aria-pressed="true"]`).textContent
const readsOn = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-read][aria-pressed="true"]')).map((b) => b.dataset.read)
const style = (id: string) => $(`[data-testid="composer-style"][data-style="${id}"]`)
const pickedStyle = () => $('[data-testid="composer-style"][aria-pressed="true"]').dataset.style
const character = () => $('[data-testid="composer-character"]')
const review = () => $('[data-testid="video-review-toggle"]')
const lengthOptions = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Length"] button')).map((b) => b.textContent)
const chip = (label: string) => $(`[data-testid="composer-chip"][data-chip="${label}"]`)

/** React tracks input values itself — set through the native setter, then fire `input`. */
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setValue = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  act(() => {
    setValue.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** A caller that unmounts the composer on close and can reopen it — close paths assert on the DOM. */
function Host({ kind }: { kind: 'page' | 'video' }) {
  const [open, setOpen] = useState(true)
  if (!open) {
    return (
      <button type="button" data-testid="reopen" onClick={() => setOpen(true)}>
        reopen
      </button>
    )
  }
  return <GenerateComposer kind={kind} onClose={() => setOpen(false)} onGenerate={() => {}} />
}

describe('GenerateComposer — Generate mode', () => {
  it('opens on the first template in a Z.dialog modal; picking a page template resets every setting', () => {
    mount(<GenerateComposer kind="page" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    const overlay = $(COMPOSER)
    expect(overlay.className.split(/\s+/)).toContain(Z.dialog)
    expect($('[role="dialog"]').getAttribute('aria-modal')).toBe('true')
    expect($('[data-testid="composer-title"]').textContent).toBe('Generate page')
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid="composer-template"]')).map((t) => t.dataset.tpl),
    ).toEqual(['overview', 'how', 'faq', 'start', 'recent', 'custom'])
    expect(pickedTemplate()).toBe('overview')
    expect(eyebrow()).toBe('TEMPLATE · OVERVIEW')
    expect($('[data-testid="composer-agent"]').textContent).toBe('Sent to project-home-builder as')
    expect(document.querySelector('[data-testid="composer-topic"]')).toBeNull()

    click(option('Written for', 'Contributors'))
    click(option('Length', 'In-depth'))
    click($('[data-read="git"]'))
    type(focusBox(), 'Skip the history')
    expect(lines()).toBe(
      'Page: Overview · Audience: Contributors · Length: In-depth · Read from: README & docs, Source tree · Skip the history',
    )

    click(template('faq'))
    expect(pickedTemplate()).toBe('faq')
    expect(eyebrow()).toBe('TEMPLATE · FAQ')
    expect(picked('Written for')).toBe('Newcomers')
    expect(picked('Length')).toBe('Brief')
    expect(readsOn()).toEqual(['docs'])
    expect(focusBox().value).toBe('')
    expect(lines()).toBe('Page: FAQ · Audience: Newcomers · Length: Brief · Read from: README & docs')
  })

  it('picking a video template resets kind, target, style, length and Character', () => {
    mount(<GenerateComposer kind="video" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect($('[data-testid="composer-title"]').textContent).toBe('Generate video')
    expect(pickedTemplate()).toBe('demo')
    expect($('[data-testid="composer-agent"]').textContent).toBe('Sent to demo-video-builder as')
    expect(document.querySelector('[data-testid="composer-target"]')).toBeNull()

    click(option('Kind', 'Feature'))
    type(target(), 'Scheduler')
    click(style('Fun'))
    click(character())
    expect(lines()).toBe('Video kind: Feature · Video target: Scheduler · Video style: Fun · Video length: 30 · Character: off')

    click(template('whiteboard'))
    expect(eyebrow()).toBe('TEMPLATE · WHITEBOARD EXPLAINER')
    expect(picked('Kind')).toBe('Project demo')
    expect(document.querySelector('[data-testid="composer-target"]')).toBeNull()
    expect(pickedStyle()).toBe('Animated whiteboard')
    expect(picked('Length')).toBe('1 minute')
    expect(character().getAttribute('aria-checked')).toBe('true')
    expect(lines()).toBe('Video kind: Project demo · Video style: Animated whiteboard · Video length: 60 · Character: on')

    click(option('Kind', 'Feature'))
    expect(target().value).toBe('')
  })

  it('keeps Generate disabled until a Custom topic page has a topic', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="page" initialTplId="custom" onClose={vi.fn()} onGenerate={onGenerate} />)
    expect(pickedTemplate()).toBe('custom')
    expect(generate().disabled).toBe(true)
    expect(lines()).toBe('Page: Custom topic: … · Audience: Users · Length: Standard · Read from: README & docs, Source tree, Git log')
    click(generate())
    expect(onGenerate).not.toHaveBeenCalled()

    type(topic(), '   ')
    expect(generate().disabled).toBe(true)
    type(topic(), 'The security model')
    expect(generate().disabled).toBe(false)
    expect(lines()).toBe(
      'Page: Custom topic: The security model · Audience: Users · Length: Standard · Read from: README & docs, Source tree, Git log',
    )

    // A template that is not a Custom topic has no Topic field and never blocks.
    click(template('overview'))
    expect(document.querySelector('[data-testid="composer-topic"]')).toBeNull()
    expect(generate().disabled).toBe(false)
  })

  it('a focus chip appends to the focus text', () => {
    mount(<GenerateComposer kind="page" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(Array.from(document.querySelectorAll('[data-testid="composer-chip"]')).map((c) => c.textContent)).toEqual([
      '+ Lead with what it does best',
      '+ Keep install to one line',
      '+ Name who it is for',
    ])
    click(chip('Lead with what it does best'))
    expect(focusBox().value).toBe('Lead with what it does best')
    type(focusBox(), 'Lead with what it does best first.')
    click(chip('Name who it is for'))
    expect(focusBox().value).toBe('Lead with what it does best first. Name who it is for')
    expect(lines()?.endsWith(' · Lead with what it does best first. Name who it is for')).toBe(true)
  })

  it('passes the exact page lines to onGenerate, with no entry to replace', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="page" onClose={vi.fn()} onGenerate={onGenerate} />)
    click(option('Written for', 'Users'))
    click($('[data-read="tree"]'))
    type(focusBox(), '  Lead with the scheduler  ')
    expect(generate().textContent).toBe('Generate page')
    click(generate())
    expect(onGenerate.mock.calls).toEqual([
      [['Page: Overview', 'Audience: Users', 'Length: Standard', 'Read from: README & docs, Git log', 'Lead with the scheduler']],
    ])
  })

  it('passes the exact video lines to onGenerate; Project demo hides and drops the target', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="video" initialTplId="feature" onClose={vi.fn()} onGenerate={onGenerate} />)
    expect(target().value).toBe('')
    expect(target().placeholder).toBe('Name one feature, e.g. the search box')
    expect(generate().disabled).toBe(true)
    expect($('[data-testid="composer-target-label"]').textContent).toBe('Feature · required')
    type(target(), 'Scheduler')
    click(style('Fun'))
    click(option('Length', '1 minute'))
    click(character())
    type(focusBox(), 'Show a real PRD')
    expect(generate().textContent).toBe('Generate video')
    click(generate())
    expect(onGenerate.mock.calls).toEqual([
      [['Video kind: Feature', 'Video target: Scheduler', 'Video style: Fun', 'Video length: 60', 'Character: on', 'Show a real PRD']],
    ])

    click(option('Kind', 'Blog post'))
    expect($('[data-testid="composer-target-label"]').textContent).toBe('Post · required')
    click(option('Kind', 'Project demo'))
    expect(document.querySelector('[data-testid="composer-target"]')).toBeNull()
    expect(lines()).toBe('Video kind: Project demo · Video style: Fun · Video length: 60 · Character: on · Show a real PRD')
  })
})

describe('GenerateComposer — voice', () => {
  const VOICES = [{ id: 'am_michael', label: 'Michael' }, { id: 'kit', label: 'kit' }]
  const voice = () => $<HTMLSelectElement>('[data-testid="press-voice-select"]')
  function pickVoice(value: string) {
    act(() => {
      voice().value = value
      voice().dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('lists the voices with labels after Default; Default sends no Voice line', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="video" voices={VOICES} onClose={vi.fn()} onGenerate={onGenerate} />)
    expect(Array.from(voice().options).map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Default'],
      ['am_michael', 'Michael · am_michael'],
      ['kit', 'kit'],
    ])
    expect(voice().value).toBe('')
    click(generate())
    expect(onGenerate.mock.calls[0][0].some((l) => l.startsWith('Voice:'))).toBe(false)
  })

  it('a picked voice adds Voice: <id> right after Video style', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="video" voices={VOICES} onClose={vi.fn()} onGenerate={onGenerate} />)
    pickVoice('am_michael')
    expect(lines()).toBe('Video kind: Project demo · Video style: Auto · Voice: am_michael · Video length: 30 · Character: on')
    click(generate())
    expect(onGenerate.mock.calls[0][0]).toEqual([
      'Video kind: Project demo',
      'Video style: Auto',
      'Voice: am_michael',
      'Video length: 30',
      'Character: on',
    ])
    pickVoice('')
    expect(lines()).not.toContain('Voice:')
  })

  it('shows no Voice select on a page form', () => {
    mount(<GenerateComposer kind="page" voices={VOICES} onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(document.querySelector('[data-testid="press-voice-select"]')).toBeNull()
  })
})

describe('GenerateComposer — video target', () => {
  it('keeps Generate disabled until a Blog post names its post; the target is required', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="video" initialTplId="blog" onClose={vi.fn()} onGenerate={onGenerate} />)
    const label = $('[data-testid="composer-target-label"]')
    expect(label.textContent).toBe('Post · required')
    expect(label.querySelector('span')?.className).toContain('text-accent-dark')
    expect(target().placeholder).toBe('Post path or URL')
    expect(generate().disabled).toBe(true)
    click(generate())
    expect(onGenerate).not.toHaveBeenCalled()
    type(target(), '   ')
    expect(generate().disabled).toBe(true)
    type(target(), 'blog/launch.md')
    expect(generate().disabled).toBe(false)
    click(generate())
    expect(onGenerate.mock.calls[0][0]).toContain('Video target: blog/launch.md')
  })
})

describe('GenerateComposer — Regenerate mode', () => {
  it('shows config only, pre-filled from the entry, and passes the entry id', () => {
    const onGenerate = vi.fn<OnGenerate>()
    const regen = {
      entryId: 'security-model',
      title: 'The security model',
      tplId: 'custom',
      cfg: { ...pageDefaults('custom'), topic: 'The security model' },
    }
    mount(<GenerateComposer kind="page" regen={regen} onClose={vi.fn()} onGenerate={onGenerate} />)
    expect($('[data-testid="composer-title"]').textContent).toBe('Regenerate “The security model”')
    expect(document.querySelectorAll('[data-testid="composer-template"]')).toHaveLength(0)
    expect(eyebrow()).toBe('REBUILDING · security-model')
    expect(topic().value).toBe('The security model')
    expect(generate().textContent).toBe('Regenerate')

    click(option('Length', 'Brief'))
    click(generate())
    expect(onGenerate.mock.calls).toEqual([
      [
        [
          'Page: Custom topic: The security model',
          'Audience: Users',
          'Length: Brief',
          'Read from: README & docs, Source tree, Git log',
        ],
        'security-model',
      ],
    ])
  })

  it('pre-fills a video from its recorded settings and passes the entry id', () => {
    const onGenerate = vi.fn<OnGenerate>()
    const cfg: VideoCfg = { kind: 'Project demo', target: '', style: 'Fun', length: 60, mascot: false, review: false, focus: '' }
    mount(
      <GenerateComposer
        kind="video"
        regen={{ entryId: 'project-demo', title: 'Project demo', tplId: 'demo', cfg }}
        onClose={vi.fn()}
        onGenerate={onGenerate}
      />,
    )
    expect(pickedStyle()).toBe('Fun')
    expect(picked('Length')).toBe('1 minute')
    expect(character().getAttribute('aria-checked')).toBe('false')
    click(generate())
    expect(onGenerate.mock.calls).toEqual([
      [['Video kind: Project demo', 'Video style: Fun', 'Video length: 60', 'Character: off'], 'project-demo'],
    ])
  })
})

describe('GenerateComposer — TikTok and Marketing', () => {
  it('lists the two new templates and the two new kinds', () => {
    mount(<GenerateComposer kind="video" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(Array.from(document.querySelectorAll<HTMLElement>('[data-testid="composer-template"]')).map((b) => b.dataset.tpl)).toEqual([
      'demo', 'real-content', 'feature', 'blog', 'whiteboard', 'custom', 'tiktok', 'marketing',
    ])
    expect(Array.from(document.querySelectorAll('[role="group"][aria-label="Kind"] button')).map((b) => b.textContent)).toEqual([
      'Project demo', 'Real content', 'Blog post', 'Feature', 'TikTok', 'Marketing',
    ])
  })

  it('offers 15 seconds only for TikTok; leaving TikTok resets 15 s to 30 s', () => {
    mount(<GenerateComposer kind="video" initialTplId="tiktok" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(lengthOptions()).toEqual(['15 seconds', '30 seconds', '1 minute'])
    click(option('Length', '15 seconds'))
    expect(lines()).toContain('Video length: 15')
    click(option('Kind', 'Marketing'))
    expect(lengthOptions()).toEqual(['30 seconds', '1 minute'])
    click(option('Kind', 'Feature'))
    expect(lengthOptions()).toEqual(['30 seconds', '1 minute', '2 minutes', '3 minutes', '5 minutes'])
    click(option('Kind', 'Marketing'))
    expect(picked('Length')).toBe('30 seconds')
    expect(lines()).toContain('Video length: 30')
    click(option('Kind', 'TikTok'))
    click(option('Length', '1 minute'))
    click(option('Kind', 'Feature'))
    expect(picked('Length')).toBe('1 minute')
    click(option('Length', '5 minutes'))
    expect(lines()).toContain('Video length: 300')
    click(option('Kind', 'TikTok'))
    expect(picked('Length')).toBe('1 minute')
    expect(lines()).toContain('Video length: 60')
  })

  it('shows an optional target per kind; both kinds generate without one', () => {
    mount(<GenerateComposer kind="video" initialTplId="tiktok" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(target().placeholder).toBe('Series brief path (optional)')
    expect($('[data-testid="composer-target-label"]').textContent).toBe('Series brief · optional')
    expect(generate().disabled).toBe(false)
    click(template('marketing'))
    expect(target().placeholder).toBe('Landing page URL (optional)')
    expect($('[data-testid="composer-target-label"]').textContent).toBe('Landing page · optional')
    expect(generate().disabled).toBe(false)
    type(target(), 'https://example.com')
    expect(lines()).toContain('Video target: https://example.com')
  })

  it('Review first defaults on for TikTok only and rides along as { review: true }, never as a line', () => {
    const onGenerate = vi.fn<OnGenerate>()
    mount(<GenerateComposer kind="video" initialTplId="tiktok" onClose={vi.fn()} onGenerate={onGenerate} />)
    expect(review().getAttribute('aria-checked')).toBe('true')
    expect(lines()).not.toMatch(/Review/)
    click(generate())
    expect(onGenerate.mock.calls).toEqual([
      [['Video kind: TikTok', 'Video style: Fun', 'Video length: 30', 'Character: on'], undefined, { review: true }],
    ])

    onGenerate.mockClear()
    click(template('marketing'))
    expect(review().getAttribute('aria-checked')).toBe('false')
    click(generate())
    expect(onGenerate.mock.calls).toEqual([
      [['Video kind: Marketing', 'Video style: Kinetic typography', 'Video length: 30', 'Character: on']],
    ])

    onGenerate.mockClear()
    click(template('demo'))
    expect(review().getAttribute('aria-checked')).toBe('false')
    click(review())
    click(generate())
    expect(onGenerate.mock.calls[0][2]).toEqual({ review: true })
    expect(onGenerate.mock.calls[0][0].some((l) => l.startsWith('Review'))).toBe(false)
  })

  it('passes review with the entry id when regenerating', () => {
    const onGenerate = vi.fn<OnGenerate>()
    const cfg: VideoCfg = { kind: 'TikTok', target: '', style: 'Fun', length: 15, mascot: true, review: true, focus: '' }
    mount(
      <GenerateComposer
        kind="video"
        regen={{ entryId: 'tt-1', title: 'TikTok', tplId: 'tiktok', cfg }}
        onClose={vi.fn()}
        onGenerate={onGenerate}
      />,
    )
    expect(picked('Length')).toBe('15 seconds')
    click(generate())
    expect(onGenerate.mock.calls[0].slice(1)).toEqual(['tt-1', { review: true }])
  })

  it('labels Character with the persona name and starts it on when the project has a persona', () => {
    mount(<GenerateComposer kind="video" initialTplId="feature" personaName="Pip" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(character().textContent).toBe('Persona: Pip')
    expect(character().getAttribute('aria-checked')).toBe('true')
    click(template('blog'))
    expect(character().getAttribute('aria-checked')).toBe('true')
  })

  it('keeps the mascot label and template defaults without a persona', () => {
    mount(<GenerateComposer kind="video" initialTplId="feature" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(character().textContent).toBe('Use the project’s mascot')
    expect(character().getAttribute('aria-checked')).toBe('false')
  })
})

describe('GenerateComposer — closing', () => {
  it('closes on Escape, an overlay click, Cancel and the × button; clicks inside the panel do not', () => {
    mount(<Host kind="page" />)
    const reopen = () => click($('[data-testid="reopen"]'))

    click($('[data-testid="composer-eyebrow"]'))
    click($('[role="dialog"]'))
    click(option('Length', 'Brief'))
    expect(document.querySelector(COMPOSER)).not.toBeNull()

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector(COMPOSER)).toBeNull()

    reopen()
    // A press that starts in the panel (selecting focus text) and is released over the overlay
    // must not close it — the browser fires that click on the overlay.
    act(() => {
      focusBox().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      $(COMPOSER).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(document.querySelector(COMPOSER)).not.toBeNull()
    act(() => {
      $(COMPOSER).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      $(COMPOSER).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(document.querySelector(COMPOSER)).toBeNull()

    reopen()
    click($('[data-testid="composer-cancel"]'))
    expect(document.querySelector(COMPOSER)).toBeNull()

    reopen()
    click($('[data-testid="composer-close"]'))
    expect(document.querySelector(COMPOSER)).toBeNull()
  })
})

describe('GenerateComposer — Real content sign-in hint', () => {
  it('says pages behind a login are recorded from Session Manager\'s own browser profile', () => {
    mount(<GenerateComposer kind="video" initialTplId="real-content" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    type(target(), 'https://example.com')
    const hint = $('[data-testid="composer-target-hint"]').textContent ?? ''
    expect(hint).toMatch(/Session Manager.s own browser profile/)
    expect(hint).toMatch(/sign in once/)
    expect(hint).not.toMatch(/Public pages only/)
  })

  const hintText = () => $('[data-testid="composer-target-hint"]').textContent ?? ''
  const hasCharacter = () => document.querySelector('[data-testid="composer-character"]') !== null

  it('hides the Character toggle on Real content and restores it on Project demo', () => {
    mount(<GenerateComposer kind="video" initialTplId="demo" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    expect(picked('Kind')).toBe('Project demo')
    expect(hasCharacter()).toBe(true)
    click(option('Kind', 'Real content'))
    expect(hasCharacter()).toBe(false)
    expect(lines()).toContain('Character: off')
    click(option('Kind', 'Project demo'))
    expect(hasCharacter()).toBe(true)
  })

  it('shows the invalid-URL hint and disables Generate until the URL is a real http(s) URL', () => {
    mount(<GenerateComposer kind="video" initialTplId="real-content" onClose={vi.fn()} onGenerate={vi.fn<OnGenerate>()} />)
    for (const bad of ['', 'example.com']) {
      type(target(), bad)
      expect(hintText()).toMatch(/Enter an http or https URL/)
      expect(generate().disabled).toBe(true)
    }
    type(target(), 'https://example.com')
    expect(hintText()).not.toMatch(/Enter an http or https URL/)
    expect(hintText()).toMatch(/sign in once/)
    expect(generate().disabled).toBe(false)
  })
})
