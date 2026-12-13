/**
 * Editor v0.17 — Google-Docs feel + wide file-type support.
 *
 * Covers the new paths: markdown document outline + split view, CSV → table,
 * binary-file fallback pane, and PDF dispatch. Driven through the same
 * `window.__editor` store handle as editor.spec.ts. Fixtures live under the
 * launchApp sandbox HOME (createSandbox) — files.read + smfile:// are home-scoped.
 */
import { test, expect } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

let sandbox: E2ESandbox
let dir: string
const files: Record<string, string> = {}

test.beforeAll(() => {
  sandbox = createSandbox()
  // The app runs with HOME=sandbox.home, so fixtures must live there to pass
  // files.read / smfile:// home containment.
  dir = path.join(sandbox.home, 'editor-gdocs-e2e')
  fs.mkdirSync(dir, { recursive: true })
  files.md = path.join(dir, 'doc.md')
  files.csv = path.join(dir, 'data.csv')
  files.bin = path.join(dir, 'blob.bin')
  files.pdf = path.join(dir, 'paper.pdf')
  fs.writeFileSync(files.md, '# Title\n\nIntro.\n\n## Section A\n\ntext\n\n## Section B\n\nmore\n')
  fs.writeFileSync(files.csv, 'name,age,city\nAda,36,London\nBabbage,79,"Devon, UK"\n')
  // A NUL byte makes readFile classify this as binary.
  fs.writeFileSync(files.bin, Buffer.from([0x00, 0x01, 0x02, 0x42, 0x00, 0xff]))
  // Minimal valid-enough PDF header; dispatch is by extension, not content.
  fs.writeFileSync(files.pdf, '%PDF-1.4\n%%EOF\n')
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

test('markdown shows a document outline of its headings', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.md)
    // src/renderer/components/tabs/editor/MarkdownPreview.tsx:MarkdownPreview markdown-body
    await expect(win.locator('.markdown-body h1', { hasText: 'Title' })).toBeVisible({ timeout: 5000 })
    // Outline panel lists the headings.
    // src/renderer/components/tabs/editor/DocOutline.tsx:DocOutline {h.text} buttons
    await expect(win.locator('button', { hasText: /^Section A$/ })).toBeVisible({ timeout: 5000 })
    // src/renderer/components/tabs/editor/DocOutline.tsx:DocOutline {h.text} buttons
    await expect(win.locator('button', { hasText: /^Section B$/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('markdown split view shows Monaco and the live preview together', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.md)
    // src/renderer/components/tabs/editor/MarkdownPreview.tsx:MarkdownPreview markdown-body
    await expect(win.locator('.markdown-body h1').first()).toBeVisible({ timeout: 5000 })
    // Switch to Split.
    await win.evaluate((p) => {
      const ed = (window as unknown as { __editor: { getState: () => { setViewMode: (a: string, b: string) => void } } }).__editor
      ed.getState().setViewMode(p, 'split')
    }, files.md)
    // src/renderer/components/tabs/editor/CodeEditorPane.tsx:CodeEditorPane monaco-editor
    await expect(win.locator('.monaco-editor').first()).toBeVisible({ timeout: 8000 })
    // src/renderer/components/tabs/editor/MarkdownPreview.tsx:MarkdownPreview markdown-body
    await expect(win.locator('.markdown-body h1', { hasText: 'Title' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('csv renders as a table', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.csv)
    // src/renderer/components/tabs/editor/TablePane.tsx:TablePane <thead>/<th>
    await expect(win.locator('table thead th', { hasText: /^name$/ })).toBeVisible({ timeout: 5000 })
    // Quoted field with an embedded comma stays one cell.
    // src/renderer/components/tabs/editor/TablePane.tsx:TablePane <td>
    await expect(win.locator('table td', { hasText: 'Devon, UK' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('binary file shows the fallback pane, not garbled text', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.bin)
    // src/renderer/components/tabs/editor/BinaryPane.tsx:BinaryPane Open in default app
    await expect(win.locator('text=Open in default app')).toBeVisible({ timeout: 5000 })
    // src/renderer/components/tabs/editor/CodeEditorPane.tsx:CodeEditorPane monaco-editor
    await expect(win.locator('.monaco-editor')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('pdf dispatches to the smfile iframe viewer', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox })
  try {
    await openInEditor(win, files.pdf)
    // src/renderer/components/tabs/editor/HtmlPreview.tsx:HtmlPreview smfileUrl / PdfPane.tsx:PdfPane smfile://
    await expect(win.locator('iframe[src^="smfile://"]')).toBeVisible({ timeout: 5000 })
  } finally {
    await app.close()
  }
})
