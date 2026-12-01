import { renderDomNodes } from '@workspace/markdown/components/dom-nodes'
import { Markdown, type MarkdownSlots } from '@workspace/markdown/components/markdown'
import type {
  MarkdownCodeBlockSlotInput,
  MarkdownImageSlotInput,
  MarkdownInlineCodeSlotInput,
  MarkdownLinkSlotInput,
} from '@workspace/markdown/dom/emit-nodes'
import { CodeHighlighterContext } from '@workspace/markdown/providers/code-highlighter-context'
import type { MarkdownTransform } from '@workspace/markdown/utils/semantic-ir'
import { cn } from '@workspace/ui/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import { Fragment, useMemo, type ClipboardEvent } from 'react'

import { serverEndpoint } from '@/lib/environments/client'
import { useCodeHighlighter } from '@/lib/content/code-highlight/hooks/use-code-highlighter'
import { originForQueryClient } from '@/lib/environments/state/query-clients'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { MarkdownRuntimeProvider } from '@/lib/markdown/providers/runtime-provider'

import {
  splitArtifactTemplateMarkdown,
  type ArtifactTemplateSegment,
} from '@/features/chat/utils/artifact-templates'
import { normalizeAgentMarkdown } from '@/features/chat/utils/markdown/agent-markdown'
import { chatMarkdownClipboardPayload } from '@/features/chat/utils/markdown/markdown-clipboard'
import { fileLinkChips } from '@/features/chat/utils/markdown/markdown-file-link-chips'
import { resolveInlineCodeFileReference } from '@/features/chat/utils/markdown/markdown-file-links'
import { workspaceImages } from '@/features/chat/utils/markdown/markdown-images'
import { normalizeListItemIndentation } from '@/features/chat/utils/markdown/markdown-list-indentation'
import { useMermaid } from '../../hooks/timeline/use-mermaid'
import { useOpenFileReference } from '../../hooks/timeline/use-open-file-reference'
import { MarkdownDiagramContext } from '../../providers/markdown-diagram-context'
import { MarkdownFileLinkContext } from '../../providers/markdown-file-link-context'
import { ArtifactTemplateCard } from '../artifact-template-card'
import { AssistantMarkdownCodeBlock } from './assistant-markdown-code-block'
import { AssistantMarkdownFileLink } from './assistant-markdown-file-link'
import { AssistantMarkdownImage } from './assistant-markdown-image'
import { AssistantMarkdownLink } from './assistant-markdown-link'

function renderAssistantCodeBlock(input: MarkdownCodeBlockSlotInput) {
  return <AssistantMarkdownCodeBlock {...input} />
}

function renderAssistantImage(input: MarkdownImageSlotInput) {
  if (input.insideLink) return null
  return <AssistantMarkdownImage alt={input.alt} src={input.src} title={input.title} />
}

function renderAssistantInlineCode(input: MarkdownInlineCodeSlotInput, rootPath: string | null) {
  if (input.insideLink) return null
  const reference = resolveInlineCodeFileReference(input.value, rootPath)
  if (!reference) return null
  return (
    <AssistantMarkdownFileLink
      copyMarkdown={`\`${input.value}\``}
      label={reference.label}
      reference={reference}
    />
  )
}

function renderAssistantLink(input: MarkdownLinkSlotInput) {
  return (
    <AssistantMarkdownLink
      aria-describedby={input.ariaDescribedBy}
      aria-label={input.ariaLabel}
      className={input.className}
      data-footnote-backref={input.dataFootnoteBackref ? '' : undefined}
      data-footnote-ref={input.dataFootnoteRef ? '' : undefined}
      data-incomplete={input.incomplete ? 'true' : undefined}
      data-source-end-line={input.sourceLines?.end}
      data-source-line={input.sourceLines?.start}
      href={input.href}
      id={input.id}
      title={input.title}
    >
      {renderDomNodes(input.childNodes)}
    </AssistantMarkdownLink>
  )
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
  // Manual memo: useMarkdownBlocks keys parser lifecycle on transforms identity and the DOM
  // reconciler keys settled-block reuse on slots identity across dev and test builds.
  const transforms: readonly MarkdownTransform[] = useMemo(
    () => [
      normalizeListItemIndentation,
      fileLinkChips(rootPath),
      workspaceImages({ rootPath, workspacePath, origin }),
    ],
    [origin, rootPath, workspacePath],
  )
  // Manual memo: keeps hostOptions identity stable across streaming renders.
  const slots: MarkdownSlots = useMemo(
    () => ({
      codeBlock: renderAssistantCodeBlock,
      image: renderAssistantImage,
      inlineCode: (input) => renderAssistantInlineCode(input, rootPath),
      link: renderAssistantLink,
    }),
    [rootPath],
  )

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
      allowImageDataUri
      caret={live}
      className={cn('max-w-full min-w-0 break-words whitespace-pre-wrap', className)}
      pureTransforms
      slots={slots}
      sourceLineOffset={lineOffset}
      streaming={live}
      text={markdown}
      transforms={transforms}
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
