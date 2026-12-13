/**
 * In-app Editor scene — open / preview / edit / save + HTML sandbox.
 *
 * The Editor is launched from the Files sidebar and terminal links, neither of
 * which needs a live Claude session here. We drive it through a window test
 * handle (`window.__editor` → the useEditor store), then assert the rendered
 * DOM. Fixtures live under the launchApp sandbox HOME (createSandbox) because
 * files.read and the smfile:// handler enforce home containment.
 */
import { test, expect } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

let sandbox: E2ESandbox
let dir: string
const files: Record<string, string> = {}

const FRONTMATTER = '---\ntitle: Frontmatter fixture\ntags: [a, b]\n---\n'

test.beforeAll(() => {
  sandbox = createSandbox()
  // The app runs with HOME=sandbox.home, so fixtures must live there to pass
  // files.read / smfile:// home containment.
  dir = path.join(sandbox.home, 'editor-e2e')
  fs.mkdirSync(dir, { recursive: true })
  files.md = path.join(dir, 'note.md')
  files.mdFrontmatter = path.join(dir, 'with-frontmatter.md')
  files.ts = path.join(dir, 'data.ts')
  files.html = path.join(dir, 'viz.html')
  fs.writeFileSync(files.md, '# Hello Editor\n\nA **bold** idea and a list:\n\n- one\n- two\n')
  fs.writeFileSync(files.mdFrontmatter, `${FRONTMATTER}# Doc\n\nSome body text.\n`)
  fs.writeFileSync(files.ts, 'export const x: number = 1\n')
  fs.writeFileSync(
    files.html,
    '<!doctype html><html><body><h1 id="viz">Chart</h1>' +
      '<script>document.getElementById("viz").textContent = "drawn:" + (2+2)</script>' +
      '</body></html>\n',
  )
})

test.afterAll(() => {
  disposeSandbox(sandbox)
})

async function openInEditor(win: import('@playwright/test').Page, absPath: string) {
  // Mount the Editor scene FIRST and wait for its one-time session hydrate:
  // EditorView.tsx:171-173 calls hydrateEditorSession() on mount, and
  // state/editor.ts:222-234 restoreSession() REPLACES openFiles/activeFilePath —
  // an openFile() issued before the mount is wiped (the CI-red cause).
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('sm:open-editor'))) // App.tsx:160-164
  await win.waitForFunction(() => {
    const ed = (window as unknown as { __editor?: { getState: () => { hydrated: boolean } } }).__editor
    return ed?.getState().hydrated === true // state/editor.ts restoreSession sets hydrated: true
  }, null, { timeout: 10_000 })
  await win.evaluate((p) => {
    const ed = (window as unknown as { __editor: { getState: () => { openFile: (x: string) => void } } }).__editor
    ed.getState().openFile(p) // src/renderer/state/editor.ts:409 exposes __editor
  }, absPath)
}

test('markdown opens rendered, with a tab', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.md)
    // Tab strip shows the file.
    // src/renderer/components/tabs/EditorView.tsx:EditorView header renders {name} (basename)
    await expect(win.locator('text=note.md').first()).toBeVisible({ timeout: 5000 })
    // Default view for .md is Preview → marked renders the H1.
    // src/renderer/components/tabs/editor/MarkdownPreview.tsx:MarkdownPreview markdown-body
    await expect(win.locator('.markdown-body h1', { hasText: 'Hello Editor' })).toBeVisible({ timeout: 5000 })
    // Strong text survived sanitization.
    // src/renderer/components/tabs/editor/MarkdownPreview.tsx:MarkdownPreview markdown-body
    await expect(win.locator('.markdown-body strong', { hasText: 'bold' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('markdown Wysiwyg mode renders Tiptap and preserves frontmatter untouched', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.mdFrontmatter)
    // src/renderer/components/tabs/EditorView.tsx:EditorView header renders {name} (basename)
    await expect(win.locator('text=with-frontmatter.md').first()).toBeVisible({ timeout: 5000 })

    // The view-mode toggle for markdown includes Wysiwyg alongside Edit/Preview/Split.
    // src/renderer/components/tabs/EditorView.tsx:EditorView modes 'wysiwyg'
    const wysiwygBtn = win.locator('button', { hasText: /^wysiwyg$/i })
    await expect(wysiwygBtn).toBeVisible({ timeout: 5000 })

    // Switch via the store directly for determinism (avoids click/viewport timing).
    await win.evaluate((p) => {
      const ed = (window as unknown as { __editor: { getState: () => { setViewMode: (a: string, b: string) => void } } }).__editor
      ed.getState().setViewMode(p, 'wysiwyg')
    }, files.mdFrontmatter)

    // src/renderer/components/tabs/editor/TiptapBody.tsx:TiptapBody tiptap-editor
    await expect(win.locator('[data-testid="tiptap-editor"]')).toBeVisible({ timeout: 5000 })

    // Opening into Wysiwyg without editing must leave the frontmatter block
    // byte-identical in the buffer — TiptapBody never lets Tiptap see it.
    const buffer = await win.evaluate((p) => {
      const ed = (window as unknown as { __editor: { getState: () => { buffers: Record<string, string> } } }).__editor
      return ed.getState().buffers[p]
    }, files.mdFrontmatter)
    expect(buffer?.startsWith(FRONTMATTER)).toBe(true)
  } finally {
    await app.close()
  }
})

test('html preview runs in a sandboxed iframe without allow-same-origin', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.html)
    // src/renderer/components/tabs/editor/HtmlPreview.tsx:HtmlPreview smfileUrl / PdfPane.tsx:PdfPane smfile://
    const iframe = win.locator('iframe[src^="smfile://"]')
    await expect(iframe).toBeVisible({ timeout: 5000 })
    const sandboxAttr = await iframe.getAttribute('sandbox')
    expect(sandboxAttr).toBeTruthy()
    expect(sandboxAttr).toContain('allow-scripts')
    expect(sandboxAttr).not.toContain('allow-same-origin')
  } finally {
    await app.close()
  }
})

test('code file opens in Monaco edit mode with no preview toggle', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.ts)
    // Monaco mounts.
    // src/renderer/components/tabs/editor/CodeEditorPane.tsx:CodeEditorPane monaco-editor
    await expect(win.locator('.monaco-editor').first()).toBeVisible({ timeout: 8000 })
    // No Edit/Preview toggle for non-renderable types.
    // src/renderer/components/tabs/EditorView.tsx:EditorView modes 'preview' (none for .ts)
    await expect(win.locator('button', { hasText: /^Preview$/ })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('editing marks dirty; Ctrl-S saves to disk and clears dirty', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.ts)
    // src/renderer/components/tabs/editor/CodeEditorPane.tsx:CodeEditorPane monaco-editor
    await expect(win.locator('.monaco-editor').first()).toBeVisible({ timeout: 8000 })
    // Drive an edit through the store (controlled Monaco picks it up).
    await win.evaluate((p) => {
      const ed = (window as unknown as { __editor: { getState: () => { setBuffer: (a: string, b: string) => void; setActive: (a: string) => void } } }).__editor
      ed.getState().setActive(p)
      ed.getState().setBuffer(p, 'export const x: number = 42\n')
    }, files.ts)
    // Dirty dot appears in the tab strip.
    const dirty = await win.evaluate((p) => {
      const ed = (window as unknown as { __editor: { getState: () => { dirty: Record<string, boolean> } } }).__editor
      return ed.getState().dirty[p] === true
    }, files.ts)
    expect(dirty).toBe(true)
    // Save via the scene shortcut — the listener is on window, so dispatch the
    // keydown there directly (no element focus needed).
    await win.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true })))
    await win.waitForTimeout(600)
    // On-disk content changed and dirty cleared.
    const onDisk = fs.readFileSync(files.ts, 'utf8')
    expect(onDisk).toContain('= 42')
    const stillDirty = await win.evaluate((p) => {
      const ed = (window as unknown as { __editor: { getState: () => { dirty: Record<string, boolean> } } }).__editor
      return ed.getState().dirty[p] === true
    }, files.ts)
    expect(stillDirty).toBe(false)
  } finally {
    await app.close()
  }
})
