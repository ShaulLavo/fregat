import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { projectionControl } from '../../../../../test/factories/diff-attachment'
import { testDiffLanguageHost } from '../../../../../test/factories/diff-language-host'
import { waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import userEvent from '@testing-library/user-event'
import type { Editor } from '@singapore-editor/dom'
import { createDiffRegionStore, createTextDiff } from '@singapore-editor/diff'

import { DiffPane } from '@/features/editor/components/diff-pane'
import type { DiffLanguageServerContext } from '@/features/editor/utils/language/diff-language-context'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { expect, test } from '../../../../../test/fixtures'
import { stubHighlightApi } from '../../../../../test/env/highlight-api'
import { editorRowPoint, stubEditorViewport } from '../../../../../test/env/editor-viewport'
import { renderWithProviders } from '../../../../../test/render'

const LINE_COUNT = 60

test.beforeEach(() => {
  stubEditorViewport({ height: 160 })
})

test('expanding a skipped range splices rows in without moving the reader', async () => {
  const { editor, rowElements } = await mountStackedDiff()
  editor.setScrollPosition({ top: 120 })
  const scrolled = editor.getScrollPosition().top
  // A scroll offset that clamped to zero would make the assertion below say nothing.
  expect(scrolled).toBeGreaterThan(0)

  const before = textLineCount(editor)
  const separator = rowElements().find((row) =>
    row.classList.contains('editor-diff-row-expandable'),
  )
  expect(separator).toBeDefined()
  // The plugin finds the separator by point query, so the press has to land on its row.
  await userEvent.pointer({
    coords: editorRowPoint(separator!),
    keys: '[MouseLeft]',
    target: separator!,
  })

  await waitFor(() => expect(textLineCount(editor)).toBeGreaterThan(before))
  expect(editor.getScrollPosition().top).toBe(scrolled)
})

test('hovering an expandable separator keeps the pointer cursor when no language server is available', async () => {
  const { rowElements } = await mountStackedDiff()
  const separator = await waitFor(() => {
    const row = rowElements().find((candidate) =>
      candidate.classList.contains('editor-diff-row-expandable'),
    )
    expect(row).toBeDefined()
    return row!
  })
  const scroller = separator.closest<HTMLElement>('.editor-virtualized')
  expect(scroller).not.toBeNull()

  scroller!.dispatchEvent(
    new MouseEvent('mousemove', { bubbles: true, ...editorRowPoint(separator) }),
  )

  expect(scroller!.style.cursor).toBe('pointer')
})

test('moving from a Cmd-hovered source line into an expandable separator gutter keeps the pointer cursor', async ({
  client,
  server,
}) => {
  void client
  const repoDir = path.join(server.root, 'repo')
  await mkdir(repoDir, { recursive: true })
  await writeFile(path.join(repoDir, 'a.ts'), 'const line = 1\n')

  const { queryClient, rowElements } = await mountStackedDiff({
    documentPath: filesystemPath('repo/a.ts'),
    host: testDiffLanguageHost,
    newSideIsWorkingTree: true,
    ownedText: null,
    rootPath: filesystemPath('repo'),
  })

  await waitFor(() => {
    const matches = queryClient
      .getQueriesData<readonly { serverId: string }[]>({ queryKey: ['language-server-matches'] })
      .flatMap(([, data]) => data ?? [])
    expect(matches.length).toBeGreaterThan(0)
  })

  const { changedRow, separator } = await waitFor(() => {
    const rows = rowElements()
    const addition = rows.find((row) => row.classList.contains('editor-diff-row-addition'))
    const expandable = rows.find((row) => row.classList.contains('editor-diff-row-expandable'))
    expect(addition).toBeDefined()
    expect(expandable).toBeDefined()
    return { changedRow: addition!, separator: expandable! }
  })
  const scroller = separator.closest<HTMLElement>('.editor-virtualized')
  expect(scroller).not.toBeNull()

  scroller!.dispatchEvent(
    new MouseEvent('mousemove', { bubbles: true, metaKey: true, ...editorRowPoint(changedRow) }),
  )
  await nextFrame()
  await nextFrame()
  expect(scroller!.dataset.diffLanguageCursor).toBe('pointer')

  scroller!.dispatchEvent(
    new MouseEvent('mousemove', {
      bubbles: true,
      clientX: 8,
      clientY: editorRowPoint(separator).clientY,
    }),
  )
  await nextFrame()
  await nextFrame()

  expect(scroller!.dataset.diffLanguageCursor).toBeUndefined()
  expect(scroller!.style.cursor).toBe('pointer')
})

function nextFrame() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

function textLineCount(editor: Editor): number {
  return editor.materializeFullText().split('\n').length
}

async function mountStackedDiff(languageServer: DiffLanguageServerContext | null = null) {
  stubHighlightApi()
  const text = (replacements: Record<number, string> = {}) =>
    `${Array.from({ length: LINE_COUNT }, (_, index) => replacements[index + 1] ?? `line ${index + 1}`).join('\n')}\n`
  const file = createTextDiff({
    newFile: { path: 'repo/a.ts', text: text({ 2: 'two changed', 55: 'fifty five' }) },
    oldFile: { path: 'repo/a.ts', text: text() },
  })
  let mounted: Editor | null = null
  const { queryClient } = renderWithProviders(
    // The app mounts under StrictMode, which mounts, tears down and remounts. Anything that only
    // survives the first mount is invisible without it.
    <StrictMode>
      <DiffPane
        attachment={projectionControl(file)}
        languageServer={languageServer}
        regions={createDiffRegionStore()}
        side='stacked'
        syntaxBackend={{ kind: 'tree-sitter', provider: null }}
        theme={{}}
        onRegisterEditor={(_side, editor) => {
          mounted = editor
        }}
      />
    </StrictMode>,
  )

  await waitFor(() => expect(mounted).not.toBeNull())

  return {
    editor: mounted as unknown as Editor,
    queryClient,
    rowElements: () => [
      ...document.querySelectorAll<HTMLElement>(
        '.editor-diff-pane-stacked [data-editor-virtual-row]:not([hidden])',
      ),
    ],
  }
}
