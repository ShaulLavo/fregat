import { init, MarkdownDocument, type SemanticSnapshot } from 'tree-sitter-md'
import { Parser } from 'web-tree-sitter'

import { cjkAutolinkBoundaries } from './cjk-autolinks'
import {
  snapshotToSemanticBlocks,
  type MarkdownBlockNode,
  type MarkdownTransform,
} from './semantic-ir'
import type { MarkdownParser } from './session'

export type TreeSitterMarkdownOptions = {
  readonly gfm?: boolean
  readonly cjk?: boolean
  readonly math?: boolean
}

export type TreeSitterMarkdownInitOptions = NonNullable<Parameters<typeof init>[0]> & {
  readonly parser?: Parameters<typeof Parser.init>[0]
}

export async function initializeTreeSitterMarkdown(options: TreeSitterMarkdownInitOptions = {}) {
  const { parser, ...nativeOptions } = options
  await Parser.init(parser)
  await init({ ...nativeOptions, math: nativeOptions.math ?? true })
}

/** One-shot parse for direct grammar and specification tests. */
export function parseTreeSitterMarkdown(
  source: string,
  options: TreeSitterMarkdownOptions = {},
): readonly MarkdownBlockNode[] {
  const document = new MarkdownDocument({
    ...options,
    gfm: options.gfm ?? true,
    frontmatter: false,
  })
  try {
    document.setText(source)
    return snapshotToSemanticBlocks(document.semantics(), source, 0)
  } finally {
    document.dispose()
  }
}

let sharedScratch: MarkdownDocument | null = null
let sharedScratchUsers = 0

function retainSharedScratch(primary: MarkdownDocument): void {
  if (sharedScratch !== null) {
    sharedScratchUsers += 1
    return
  }
  try {
    sharedScratch = new MarkdownDocument({
      gfm: true,
      frontmatter: false,
      cjk: true,
      math: true,
    })
    sharedScratchUsers = 1
  } catch (error) {
    primary.dispose()
    throw error
  }
}

function releaseSharedScratch(): void {
  sharedScratchUsers -= 1
  if (sharedScratchUsers > 0) return
  sharedScratchUsers = 0
  const current = sharedScratch
  sharedScratch = null
  current?.dispose()
}

/**
 * Creates a parser backed by one retained native `MarkdownDocument` plus a
 * ref-counted shared scratch `MarkdownDocument` when transforms are configured,
 * so render-time parses and fragment recovery allocate zero native handles.
 */
export function createTreeSitterDocument(
  transforms: readonly MarkdownTransform[] = [],
): MarkdownParser {
  const document = new MarkdownDocument({
    gfm: true,
    frontmatter: false,
    cjk: true,
    math: true,
  })
  const usesScratch = transforms.length > 0
  if (usesScratch) retainSharedScratch(document)
  let currentText = ''
  let initialized = false
  let disposed = false
  let lastSnapshot: SemanticSnapshot | null = null

  function parse(source: string, offset = 0): readonly MarkdownBlockNode[] {
    if (disposed) throw disposedDocumentError()
    syncDocument(source)
    const snapshot = lastSnapshot ?? document.semantics()
    lastSnapshot = snapshot
    return snapshotToSemanticBlocks(snapshot, source, offset)
  }

  function parseFragment(source: string): readonly MarkdownBlockNode[] {
    if (disposed || !usesScratch || !sharedScratch) throw disposedDocumentError()
    try {
      sharedScratch.setText(source)
      return snapshotToSemanticBlocks(sharedScratch.semantics(), source, 0)
    } finally {
      sharedScratch.setText('')
    }
  }

  function syncDocument(source: string): void {
    if (!initialized) {
      document.setText(source)
      currentText = source
      initialized = true
      lastSnapshot = null
      return
    }
    if (source === currentText) return
    applyDocumentChange(source)
    currentText = source
    lastSnapshot = null
  }

  function applyDocumentChange(source: string): void {
    if (source.startsWith(currentText)) {
      document.edit(currentText.length, currentText.length, source.slice(currentText.length))
      return
    }
    const edit = diffTextEdit(currentText, source)
    if (edit.start === 0 && edit.oldEnd === currentText.length) {
      document.setText(source)
      return
    }
    document.edit(edit.start, edit.oldEnd, edit.inserted)
  }

  return {
    parse,
    transform(blocks: readonly MarkdownBlockNode[], source: string): readonly MarkdownBlockNode[] {
      if (disposed) throw disposedDocumentError()
      let current = cjkAutolinkBoundaries(blocks)
      if (transforms.length === 0) return current
      const context = { source, parseFragment }
      for (const transformFn of transforms) current = transformFn(current, context)
      return current
    },
    reset(): void {
      if (disposed || !initialized || currentText.length === 0) return
      document.setText('')
      currentText = ''
      lastSnapshot = null
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      currentText = ''
      lastSnapshot = null
      document.dispose()
      if (usesScratch) releaseSharedScratch()
    },
  }
}

function diffTextEdit(previous: string, next: string) {
  const limit = Math.min(previous.length, next.length)
  let start = 0
  while (start < limit && previous.charCodeAt(start) === next.charCodeAt(start)) start += 1
  let oldEnd = previous.length
  let newEnd = next.length
  while (
    oldEnd > start &&
    newEnd > start &&
    previous.charCodeAt(oldEnd - 1) === next.charCodeAt(newEnd - 1)
  ) {
    oldEnd -= 1
    newEnd -= 1
  }
  return { start, oldEnd, inserted: next.slice(start, newEnd) }
}

function disposedDocumentError(): TypeError {
  return Object.assign(new TypeError('Markdown document is disposed'), {
    code: 'MARKDOWN_DOCUMENT_DISPOSED',
    status: 500,
    why: 'A Markdown session parsed text after its native document handle was disposed.',
    fix: 'Keep updates inside the mounted session lifetime.',
    internal: { state: 'disposed' },
  })
}
