import {
  mapBlockInlines,
  type MarkdownInlineNode,
  type MarkdownTransform,
} from '@workspace/markdown/utils/semantic-ir'

import {
  resolveMarkdownLinkFileReference,
  type MarkdownFileReference,
} from '@/features/chat/utils/markdown/markdown-file-links'
import { workspaceRelativePath } from '@/lib/files/workspace-relative-path'

/**
 * `[foo](src/foo.ts)` is rewritten to the inline-code form of the same
 * reference so both syntaxes render through one chip. It happens before
 * rendering so the destination is still the author's text.
 */
export function fileLinkChips(rootPath: string | null): MarkdownTransform {
  return (blocks) => mapBlockInlines(blocks, (inlines) => rewriteInlines(inlines, rootPath))
}

function rewriteInlines(
  nodes: readonly MarkdownInlineNode[],
  rootPath: string | null,
): readonly MarkdownInlineNode[] {
  let changed = false
  const next = nodes.map((node) => {
    const updated = rewriteInline(node, rootPath)
    if (updated !== node) changed = true
    return updated
  })
  return changed ? next : nodes
}

function rewriteInline(node: MarkdownInlineNode, rootPath: string | null): MarkdownInlineNode {
  if (node.type === 'link') {
    const reference = resolveMarkdownLinkFileReference(node.url, rootPath)
    if (reference) {
      return {
        type: 'code',
        value: fileReferenceCodeText(reference, rootPath),
        sourceMap: null,
        range: node.range,
        sourceLines: node.sourceLines,
      }
    }
    const children = rewriteInlines(node.children, rootPath)
    return children === node.children ? node : { ...node, children }
  }
  if (node.type !== 'emphasis' && node.type !== 'strong' && node.type !== 'delete') return node
  const children = rewriteInlines(node.children, rootPath)
  return children === node.children ? node : { ...node, children }
}

/**
 * Kept in the shape the inline-code resolver accepts, so the chip is built from
 * one resolution path rather than two: `./` marks a workspace-relative path.
 */
function fileReferenceCodeText(reference: MarkdownFileReference, rootPath: string | null) {
  const relative = workspaceRelativePath(reference.path, rootPath)
  const base = relative === null ? reference.path : `./${relative}`
  if (reference.line === null) return base
  if (reference.column === null) return `${base}:${reference.line}`

  return `${base}:${reference.line}:${reference.column}`
}
