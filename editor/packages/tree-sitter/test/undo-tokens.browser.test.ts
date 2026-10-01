import { expect, it } from 'vitest'
import { Editor } from '@singapore-editor/core/editor'
import { createEditorBufferSession, createEditorTextBuffer } from '@singapore-editor/core/document'
import type { EditorPlugin, EditorViewSnapshot } from '@singapore-editor/core/extensions'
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
    const prefix = fixture === 'short-lines' ? text.split('\n', 12).join('\n') + '\n' : head
    let prefixEnd = prefix.length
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
    const fresh = new TreeSitterSyntaxSession({
      documentId: 'fresh.ts',
      languageId: 'typescript',
      languageResolver: provider,
      backend,
      snapshot: buffer.getSnapshot(),
      textSnapshot: buffer.getTextSnapshot(),
      syntaxMode: 'range',
    })
    const freshTokens = async () => {
      await fresh.refresh(buffer.getTextSnapshot())
      const result = (await fresh.queryRange({ startIndex: 0, endIndex: prefixEnd })).tokens
      return 'toTokens' in result ? result.toTokens() : result
    }
    const tokens = () =>
      editors.flatMap((_, index) => {
        if (hosts[index]!.hidden) return []
        return [
          snapshots
            .get(index)
            ?.tokens.toTokens()
            .filter((token) => token.start < prefixEnd),
        ]
      })
    const visibleRangeCounts = () => hosts.filter((host) => !host.hidden).map(paintedRanges)
    try {
      const expected = await freshTokens()
      expect(expected.length).toBeGreaterThan(0)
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
      await expect.poll(tokens, { timeout: 30_000 }).toEqual(tokens().map(() => expected))
      await expect
        .poll(() => visibleRangeCounts().every((count) => count > 0), { timeout: 30_000 })
        .toBe(true)

      const count = fixture === 'short-lines' ? 12 : 1
      const offset = fixture === 'short-lines' ? text.split('\n', 8).join('\n').length + 1 : 6
      for (let index = 0; index < count; index++) {
        editors[0]!.edit(
          { from: offset + index, to: offset + index, text: 'x' },
          { history: 'record', selection: { anchor: offset + index + 1 } },
        )
      }
      prefixEnd += count
      const editedExpected = await freshTokens()
      await expect.poll(tokens, { timeout: 30_000 }).toEqual(tokens().map(() => editedExpected))
      for (let index = 0; index < count; index++) {
        expect(editors[1]!.dispatchCommand('undo')).toBe(true)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
      expect(buffer.getTextSnapshot().readRange(0, prefix.length)).toBe(prefix)
      prefixEnd = prefix.length
      hosts[2]!.hidden = false
      hosts[2]!.style.display = 'flex'
      const undoExpected = await freshTokens()
      expect(undoExpected).toEqual(expected)
      await expect.poll(tokens, { timeout: 30_000 }).toEqual(editors.map(() => undoExpected))
      await expect
        .poll(() => visibleRangeCounts().every((count) => count > 0), { timeout: 30_000 })
        .toBe(true)
    } finally {
      for (const editor of editors) editor.dispose()
      for (const host of hosts) host.remove()
      fresh.dispose()
      await backend.dispose()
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
