import {
  mapBlockInlines,
  type MarkdownInlineNode,
  type MarkdownTransform,
} from '@workspace/markdown/utils/semantic-ir'

import { resolveMarkdownLinkFileReference } from '@/features/chat/utils/markdown/markdown-file-links'
import { markdownWorkspaceFilePath } from '@/features/chat/utils/markdown/markdown-workspace-path'

export function markdownImageSource(
  source: string,
  rootPath: string | null,
  origin: string,
  workspacePath: string | null,
) {
  if (/^(?:https?:\/\/|blob:|data:image\/(?:png|jpeg|gif|webp);)/iu.test(source)) return source
  if (source.startsWith('//')) return source
  if (/^file:\/\/[^/]/iu.test(source) && !/^file:\/\/localhost\//iu.test(source)) return null
  if (rootPath === null || source.includes('\0')) return null

  const reference = resolveMarkdownLinkFileReference(source, rootPath)
  if (!reference) return null
  const path = markdownWorkspaceFilePath(reference.path, rootPath, workspacePath)
  if (path === null) return null

  return `${origin.replace(/\/+$/u, '')}/fs/blob?${new URLSearchParams({ path })}`
}

type WorkspaceImageOptions = {
  readonly rootPath: string | null
  readonly origin: string
  readonly workspacePath: string | null
}

export function workspaceImages(options: WorkspaceImageOptions): MarkdownTransform {
  return (blocks) => mapBlockInlines(blocks, (inlines) => rewriteInlines(inlines, options))
}

function rewriteInlines(
  nodes: readonly MarkdownInlineNode[],
  options: WorkspaceImageOptions,
): readonly MarkdownInlineNode[] {
  let changed = false
  const next = nodes.map((node) => {
    const updated = rewriteInline(node, options)
    if (updated !== node) changed = true
    return updated
  })
  return changed ? next : nodes
}

function rewriteInline(
  node: MarkdownInlineNode,
  options: WorkspaceImageOptions,
): MarkdownInlineNode {
  if (node.type === 'image') {
    if (!node.url) return node
    const rewritten =
      markdownImageSource(node.url, options.rootPath, options.origin, options.workspacePath) ?? ''
    return rewritten === node.url ? node : { ...node, url: rewritten }
  }
  if (
    node.type !== 'emphasis' &&
    node.type !== 'strong' &&
    node.type !== 'delete' &&
    node.type !== 'link'
  ) {
    return node
  }
  const children = rewriteInlines(node.children, options)
  return children === node.children ? node : { ...node, children }
}
