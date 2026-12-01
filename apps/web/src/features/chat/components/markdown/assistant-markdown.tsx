import {
  Markdown,
  type MarkdownComponents,
  type MarkdownProps,
} from '@workspace/markdown/components/markdown'
import { CodeHighlighterContext } from '@workspace/markdown/providers/code-highlighter-context'
import { cn } from '@workspace/ui/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import { Fragment, type ClipboardEvent } from 'react'

import { serverEndpoint } from '@/lib/environments/client'
import { useCodeHighlighter } from '@/lib/content/code-highlight/hooks/use-code-highlighter'
import { originForQueryClient } from '@/lib/environments/state/query-clients'
import { useEnvironmentsStore } from '@/lib/environments/store'

import { useMermaid } from '../../hooks/timeline/use-mermaid'
import { MarkdownRuntimeProvider } from '@/lib/markdown/providers/runtime-provider'
import { useOpenFileReference } from '../../hooks/timeline/use-open-file-reference'
import { MarkdownDiagramContext } from '../../providers/markdown-diagram-context'
import { MarkdownFileLinkContext } from '../../providers/markdown-file-link-context'
import { normalizeAgentMarkdown } from '@/features/chat/utils/markdown/agent-markdown'
import { chatMarkdownClipboardPayload } from '@/features/chat/utils/markdown/markdown-clipboard'
import { remarkFileLinkChips } from '@/features/chat/utils/markdown/markdown-file-link-chips'
import { remarkWorkspaceImages } from '@/features/chat/utils/markdown/markdown-images'
import { remarkNormalizeListItemIndentation } from '@/features/chat/utils/markdown/markdown-list-indentation'
import { ArtifactTemplateCard } from '../artifact-template-card'
import { AssistantMarkdownCodeBlock } from './assistant-markdown-code-block'
import {
  splitArtifactTemplateMarkdown,
  type ArtifactTemplateSegment,
} from '@/features/chat/utils/artifact-templates'
import { AssistantMarkdownImage } from './assistant-markdown-image'
import { AssistantMarkdownInlineCode } from './assistant-markdown-inline-code'
import { AssistantMarkdownLink } from './assistant-markdown-link'
import { AssistantMarkdownStrong } from './assistant-markdown-strong'

const markdownComponents: MarkdownComponents = {
  a: AssistantMarkdownLink,
  code: AssistantMarkdownInlineCode,
  img: AssistantMarkdownImage,
  strong: AssistantMarkdownStrong,
}

export function AssistantMarkdown({
  className,
  streaming = false,
  text,
}: {
  className?: string
  streaming?: boolean
  text: string
}) {
  const highlighter = useCodeHighlighter()
  const { openFileReference, prepareFileReference, rootPath, workspacePath } =
    useOpenFileReference()
  const owner = originForQueryClient(useQueryClient())
  const environment = useEnvironmentsStore((state) => state.entries[owner])
  const origin = serverEndpoint(environment?.origin ?? owner)
  const renderedText = normalizeAgentMarkdown(text)
  const mermaid = useMermaid(renderedText, streaming)
  const fileLinkActions = { openFileReference, prepareFileReference, rootPath }
  // The plugin list is the parser's identity: a new list is a new parser and
  // an empty incremental cache, so it changes only with the workspace.
  const remarkPlugins: MarkdownProps['remarkPlugins'] = [
    remarkNormalizeListItemIndentation,
    [remarkFileLinkChips, { rootPath }],
    [remarkWorkspaceImages, { rootPath, workspacePath, origin }],
  ]

  // Re-emit the rendered view as markdown so copying a selection keeps links,
  // emphasis, lists and fences instead of flattening to text.
  function handleCopy(event: ClipboardEvent<HTMLDivElement>) {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed) return

    const payload = chatMarkdownClipboardPayload(selection)
    if (!payload) return

    event.preventDefault()
    event.clipboardData.setData('text/plain', payload.text)
    event.clipboardData.setData('text/html', payload.html)
  }

  const segments = splitArtifactTemplateMarkdown(renderedText, streaming)
  const onlyMarkdown =
    segments.length === 1 && segments[0]?.kind === 'markdown' ? segments[0].markdown : null
  const renderMarkdown = (markdown: string, live: boolean, lineOffset = 0) => (
    <Markdown
      caret={live}
      className={cn('max-w-full min-w-0 break-words whitespace-pre-wrap', className)}
      codeBlock={AssistantMarkdownCodeBlock}
      components={markdownComponents}
      pureRemarkPlugins
      remarkPlugins={remarkPlugins}
      streaming={live}
      text={markdown}
      sourceLineOffset={lineOffset}
    />
  )

  // A card splits the answer, so only the last Markdown part carries the live caret.
  function renderSegment(segment: ArtifactTemplateSegment, index: number) {
    if (segment.kind === 'artifact-template') {
      return <ArtifactTemplateCard key={index} template={segment.template} />
    }
    const live = streaming && index === segments.length - 1

    return (
      <Fragment key={index}>{renderMarkdown(segment.markdown, live, segment.lineOffset)}</Fragment>
    )
  }

  return (
    <div className='min-w-0' data-chat-markdown='true' onCopy={handleCopy}>
      <MarkdownRuntimeProvider
        label='message renderer'
        fallback={
          <div
            className={cn('max-w-full min-w-0 break-words whitespace-pre-wrap', className)}
            data-chat-markdown-raw='true'
            onCopy={(event) => event.stopPropagation()}
          >
            {text}
          </div>
        }
      >
        <MarkdownFileLinkContext value={fileLinkActions}>
          <CodeHighlighterContext value={highlighter}>
            <MarkdownDiagramContext value={mermaid}>
              {onlyMarkdown === null
                ? segments.map(renderSegment)
                : renderMarkdown(onlyMarkdown, streaming)}
            </MarkdownDiagramContext>
          </CodeHighlighterContext>
        </MarkdownFileLinkContext>
      </MarkdownRuntimeProvider>
    </div>
  )
}
