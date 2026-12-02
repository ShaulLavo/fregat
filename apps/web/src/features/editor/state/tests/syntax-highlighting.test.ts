import { afterAll } from 'vitest'

import {
  EDITOR_PALETTE_SOURCE,
  EDITOR_THEME_SOURCE,
  disposeEditorSyntaxHighlighting,
  editorDiffSyntax,
  editorSyntaxColors,
  editorSyntaxProvider,
} from '@/features/editor/state/language/syntax-highlighting'
import { expect, test } from '../../../../../test/fixtures'

afterAll(async () => {
  await disposeEditorSyntaxHighlighting()
})

test('diffs under an imported theme borrow the themed Tree-sitter provider regular editors register', () => {
  const colors = editorSyntaxColors('dark-plus')
  const syntax = editorDiffSyntax(colors)

  expect(colors).toBe('vscode')
  expect(syntax.theme).not.toBeNull()
  // One object per theme source and engine, so a recolor keeps the diff plugin.
  expect(editorDiffSyntax(colors).backend).toBe(syntax.backend)
  expect(syntax.backend.kind).toBe('tree-sitter')
  expect(syntax.backend.provider).toBe(editorSyntaxProvider(EDITOR_THEME_SOURCE))
})

test('diffs under a built-in palette borrow the editor-palette Tree-sitter provider', () => {
  const syntax = editorDiffSyntax(editorSyntaxColors('tree-sitter-dark'))

  expect(syntax.backend.kind).toBe('tree-sitter')
  expect(syntax.backend.provider).toBe(editorSyntaxProvider(EDITOR_PALETTE_SOURCE))
})

test('markdown keeps the editor palette under an imported theme', () => {
  expect(editorSyntaxColors('dark-plus', 'markdown')).toBe('editor')
})
