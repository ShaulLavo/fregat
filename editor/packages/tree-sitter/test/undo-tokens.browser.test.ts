import { expect, it } from 'vitest'
import { Editor } from '@singapore-editor/core/editor'
import { createEditorBufferSession, createEditorTextBuffer } from '@singapore-editor/core/document'
import type { EditorPlugin, EditorViewSnapshot } from '@singapore-editor/core/extensions'
import { toEditorTokenStore } from '@singapore-editor/core/syntax'
import '@singapore-editor/core/style.css'
import {
  createTreeSitterSyntaxPlugin,
  createTreeSitterSyntaxProvider,
  TreeSitterSyntaxSession,
  TreeSitterWorkerClient,
} from '../src'
import { TREE_SITTER_LANGUAGE_CONTRIBUTIONS } from '../../tree-sitter-languages/src/index'
import { generateFixture } from '../../../examples/stress/src/fixtures'

const head = 'const value = 1;\nfunction read() { return value; }\n'
const browserTest = it.skipIf(typeof Worker === 'undefined')

browserTest.each(['small', 'large-comment', 'short-lines'] as const)(
  'keeps fresh Tree-sitter tokens after shared undo: %s',
  async (fixture) => {
    const text =
      fixture === 'short-lines'
        ? generateFixture('short-lines')
        : head + '/*' + ' '.repeat(fixture === 'small' ? 128 : 10 * 1_048_576 + 1) + '*/\n'
    if (fixture !== 'small') expect(text.length).toBeGreaterThan(10 * 1_048_576)
    const buffer = createEditorTextBuffer(text)
    const backend = new TreeSitterWorkerClient()
    const provider = createTreeSitterSyntaxProvider({ backend })
    provider.registerLanguage(
      TREE_SITTER_LANGUAGE_CONTRIBUTIONS.find((language) => language.id === 'typescript')!,
    )
    const snapshots = new Map<number, EditorViewSnapshot>()
    const observer: EditorPlugin = {
      activate: (context) =>
        context.registerViewContribution({
          createContribution: (view) => {
            const index = Number(view.container.dataset.view)
            return {
              update: (snapshot) => snapshots.set(index, snapshot),
              dispose: () => snapshots.delete(index),
            }
          },
        }),
    }
    const hosts: HTMLElement[] = []
    const editors: Editor[] = []
    const oracleBackend = new TreeSitterWorkerClient()
    const fresh = new TreeSitterSyntaxSession({
      documentId: 'fresh.ts',
      languageId: 'typescript',
      languageResolver: provider,
      backend: oracleBackend,
      snapshot: buffer.getSnapshot(),
      textSnapshot: buffer.getTextSnapshot(),
      syntaxMode: 'range',
    })
    const assertFreshVisibleTokens = async () => {
      await fresh.refresh(buffer.getTextSnapshot())
      const ranges = hosts.flatMap((host, index) => {
        if (host.hidden) return []
        const rows = snapshots.get(index)!.visibleRows.filter((row) => row.primaryText)
        expect(rows.length).toBeGreaterThan(0)
        return [{ index, startIndex: rows[0]!.startOffset, endIndex: rows.at(-1)!.endOffset }]
      })
      const expected = []
      for (const range of ranges) {
        const result = await fresh.queryRange(range)
        expect(result.degraded).toBeNull()
        const store = toEditorTokenStore(result.tokens)
        const tokens = store.toTokens(
          store.firstStartingAtOrAfter(range.startIndex),
          store.firstStartingAtOrAfter(range.endIndex),
        )
        expect(tokens.length).toBeGreaterThan(0)
        expected.push(tokens)
      }
      await expect
        .poll(
          () =>
            ranges.map((range) => {
              const store = snapshots.get(range.index)?.tokens
              return store?.toTokens(
                store.firstStartingAtOrAfter(range.startIndex),
                store.firstStartingAtOrAfter(range.endIndex),
              )
            }),
          { timeout: 30_000 },
        )
        .toEqual(expected)
      await expect
        .poll(
          () =>
            ranges.map((range) => paintedRanges(hosts[range.index]!)).every((count) => count > 0),
          { timeout: 30_000 },
        )
        .toBe(true)
    }
    try {
      for (let index = 0; index < 3; index++) {
        const host = document.createElement('div')
        host.dataset.view = String(index)
        host.style.cssText = 'display:flex;width:600px;height:320px'
        host.hidden = fixture === 'short-lines' && index === 2
        if (host.hidden) host.style.display = 'none'
        document.body.append(host)
        hosts.push(host)
        const editor = new Editor(host, {
          lineHeight: 20,
          plugins: [createTreeSitterSyntaxPlugin(provider), observer],
        })
        editors.push(editor)
        editor.attachSession(createEditorBufferSession(buffer), {
          documentId: 'shared.ts',
          languageId: 'typescript',
        })
      }
      await assertFreshVisibleTokens()
      const count = fixture === 'short-lines' ? 12 : 1
      const offset = fixture === 'short-lines' ? text.split('\n', 8).join('\n').length + 1 : 6
      for (let index = 0; index < count; index++) {
        editors[0]!.edit(
          { from: offset + index, to: offset + index, text: 'x' },
          { history: 'record', selection: { anchor: offset + index + 1 } },
        )
      }
      await expect
        .poll(() => editors.every((editor) => editor.getState().syntaxStatus !== 'loading'), {
          timeout: 30_000,
        })
        .toBe(true)
      for (let index = 0; index < count; index++) {
        expect(editors[0]!.dispatchCommand('undo')).toBe(true)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
      expect(buffer.getSnapshot().length).toBe(text.length)
      expect(buffer.getTextSnapshot().readRange(offset, offset + 8)).toBe(
        text.slice(offset, offset + 8),
      )
      hosts[2]!.hidden = false
      hosts[2]!.style.display = 'flex'
      await assertFreshVisibleTokens()
    } finally {
      for (const editor of editors) editor.dispose()
      for (const host of hosts) host.remove()
      fresh.dispose()
      await backend.dispose()
      await oracleBackend.dispose()
    }
  },
  120_000,
)

function paintedRanges(host: HTMLElement): number {
  let count = 0
  for (const [name, highlight] of CSS.highlights) {
    if (!name.startsWith('editor-shared-token-')) continue
    for (const range of highlight)
      if (host.contains(range.startContainer) && host.contains(range.endContainer)) count++
  }
  return count
}
