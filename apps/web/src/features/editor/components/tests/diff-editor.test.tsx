import { writeFile } from 'node:fs/promises'
import path from 'node:path'

import { detectPlatform } from '@shaulavo/hotkeys'
import { projectionControl } from '../../../../../test/factories/diff-attachment'
import { testDiffLanguageHost } from '../../../../../test/factories/diff-language-host'
import { binding } from '../../../../../test/factories/key-binding'
import { createTextDiff } from '@singapore-editor/diff'
import { waitFor } from '@testing-library/react'
import { DiffEditor } from '@/features/editor/components/diff-editor'
import { subscribeDiffPresentationInstalls } from '@/features/editor/state/diff-presentation'
import { filesystemPath, tabId } from '@/lib/documents/utils/identity'
import { expect, test } from '../../../../../test/fixtures'
import { renderWithProviders } from '../../../../../test/render'
import { stubHighlightApi } from '../../../../../test/env/highlight-api'
import { stubEditorViewport } from '../../../../../test/env/editor-viewport'

test('switching split comparisons reuses both editor instances', async () => {
  stubHighlightApi()
  stubEditorViewport()
  const files = ['alpha', 'bravo'].map((name) =>
    createTextDiff({
      oldFile: { path: `${name}.txt`, text: `${name} before` },
      newFile: { path: `${name}.txt`, text: `${name} after` },
    }),
  )
  const { rerender, container } = renderWithProviders(
    <DiffEditor attachment={projectionControl(files[0]!)} mode='split' tabId={tabId('alpha')} />,
  )
  await waitFor(() => expect(container.textContent).toContain('alpha after'))
  const editors = [...container.querySelectorAll('.editor-diff-pane .editor-virtualized')]
  expect(editors).toHaveLength(2)
  rerender(
    <DiffEditor attachment={projectionControl(files[1]!)} mode='split' tabId={tabId('bravo')} />,
  )
  await waitFor(() => expect(container.textContent).toContain('bravo after'))
  const switched = container.querySelectorAll('.editor-diff-pane .editor-virtualized')
  expect(switched).toHaveLength(2)
  for (const [index, editor] of editors.entries()) expect(switched[index]).toBe(editor)
})

test('equal projected text opens a different comparison subject', async () => {
  stubHighlightApi()
  stubEditorViewport()
  const installedIds: string[] = []
  const stop = subscribeDiffPresentationInstalls(({ documentId }) => {
    installedIds.push(documentId)
  })
  const file = createTextDiff({
    oldFile: { path: 'source.txt', text: 'before' },
    newFile: { path: 'source.txt', text: 'after' },
  })
  try {
    const { rerender, container } = renderWithProviders(
      <DiffEditor
        attachment={projectionControl(file, 'first-subject')}
        mode='stacked'
        tabId={tabId('first-subject')}
      />,
    )
    await waitFor(() => expect(container.textContent).toContain('after'))
    const first = installedIds.at(-1)
    expect(first).toMatch(/^projection:/)
    rerender(
      <DiffEditor
        attachment={projectionControl(file, 'second-subject')}
        mode='stacked'
        tabId={tabId('second-subject')}
      />,
    )
    await waitFor(() => expect(installedIds.at(-1)).not.toBe(first))
  } finally {
    stop()
  }
})

test('split diff routes workspace-configured editor chords through the hosted keymap on both panes', async () => {
  stubHighlightApi()
  stubEditorViewport()
  const file = createTextDiff({
    oldFile: { path: 'sample.ts', text: 'const a = 1\n' },
    newFile: { path: 'sample.ts', text: 'const a = 2\n' },
  })
  const calls: boolean[] = []

  const { container } = renderWithProviders(
    <DiffEditor attachment={projectionControl(file)} mode='split' tabId={tabId('chord')} />,
    {
      command: {
        bindings: [
          binding('Mod+K Mod+D', {
            command: 'workspace.toggleWallpaper',
            context: 'Editor && mode == diff',
            platform: detectPlatform(),
          }),
        ],
        runtime: {
          settings: {
            setWallpaperEnabled: (value) => {
              calls.push(value)
              return { kind: 'noop' }
            },
          },
        },
      },
    },
  )

  await waitFor(() => expect(container.textContent).toContain('const a = 2'))

  const modKey = detectPlatform() === 'mac' ? { metaKey: true } : { ctrlKey: true }
  const pressChord = (target: HTMLElement) => {
    target.focus()
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...modKey }),
    )
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true, ...modKey }),
    )
  }

  const panes = [
    ...container.querySelectorAll<HTMLElement>('.editor-diff-pane .editor-virtualized'),
  ]
  expect(panes).toHaveLength(2)
  // Outside the diff editor the Editor && mode == "diff" predicate does not match.
  pressChord(document.body)
  expect(calls).toEqual([])
  // Both original (left) and modified (right) panes run on the hosted window keymap with diff context.
  pressChord(panes[0]!)
  expect(calls).toEqual([false])
  pressChord(panes[1]!)
  expect(calls).toEqual([false, false])
})

test('split diff keeps both editor instances when language-server matches arrive', async ({
  client,
  server,
}) => {
  void client
  stubHighlightApi()
  stubEditorViewport()
  await writeFile(path.join(server.root, 'sample.ts'), 'const a = 2\n')
  const file = createTextDiff({
    oldFile: { path: 'sample.ts', text: 'const a = 1\n' },
    newFile: { path: 'sample.ts', text: 'const a = 2\n' },
  })
  const { container, queryClient } = renderWithProviders(
    <DiffEditor
      attachment={projectionControl(file)}
      languageServer={{
        documentPath: filesystemPath('sample.ts'),
        host: testDiffLanguageHost,
        newSideIsWorkingTree: true,
        ownedText: null,
        rootPath: filesystemPath('.'),
      }}
      mode='split'
      tabId={tabId('lsp-match-reuse')}
    />,
  )

  const before = Array.from(container.querySelectorAll('.editor-diff-pane .editor-virtualized'))
  expect(before).toHaveLength(2)

  await waitFor(() => {
    const matches = queryClient
      .getQueriesData<readonly { serverId: string }[]>({ queryKey: ['language-server-matches'] })
      .flatMap(([, data]) => data ?? [])
    expect(matches.length).toBeGreaterThan(0)
  })

  const after = container.querySelectorAll('.editor-diff-pane .editor-virtualized')
  expect(after).toHaveLength(2)
  for (const [index, editor] of before.entries()) expect(after[index]).toBe(editor)
})
