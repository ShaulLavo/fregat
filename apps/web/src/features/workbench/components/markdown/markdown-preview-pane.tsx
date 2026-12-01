import type { EditorTextBuffer } from '@singapore-editor/core/document'
import { useQueryClient } from '@tanstack/react-query'
import { renderDomNodes } from '@workspace/markdown/components/dom-nodes'
import { Markdown, type MarkdownSlots } from '@workspace/markdown/components/markdown'
import type {
  MarkdownCodeBlockSlotInput,
  MarkdownImageSlotInput,
  MarkdownLinkSlotInput,
  MarkdownPictureSlotInput,
} from '@workspace/markdown/dom/emit-nodes'
import { CodeHighlighterContext } from '@workspace/markdown/providers/code-highlighter-context'
import { useCallback, useDeferredValue, useEffect, useRef, useSyncExternalStore } from 'react'

import { useEditorCommands } from '@/features/editor/hooks/use-editor-commands'
import { MarkdownPreviewCodeBlock } from '@/features/workbench/components/markdown/markdown-preview-code-block'
import { MarkdownPreviewImage } from '@/features/workbench/components/markdown/markdown-preview-image'
import { MarkdownPreviewLink } from '@/features/workbench/components/markdown/markdown-preview-link'
import { MarkdownPreviewPicture } from '@/features/workbench/components/markdown/markdown-preview-source'
import { MarkdownPreviewContext } from '@/features/workbench/providers/markdown-preview-context'
import type { MarkdownScrollSync } from '@/features/workbench/state/markdown-scroll-sync'
import {
  lineForRenderedTop,
  renderedTopForLine,
  sourceAnchors,
} from '@/features/workbench/utils/markdown-scroll-positions'
import { useEditorColorTheme } from '@/lib/appearance/editor-theme/hooks/use-editor-color-theme'
import { useCodeHighlighter } from '@/lib/content/code-highlight/hooks/use-code-highlighter'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { serverEndpoint } from '@/lib/environments/client'
import { originForQueryClient } from '@/lib/environments/state/query-clients'
import { MarkdownRuntimeProvider } from '@/lib/markdown/providers/runtime-provider'

function renderPreviewCodeBlock(input: MarkdownCodeBlockSlotInput) {
  return <MarkdownPreviewCodeBlock {...input} />
}

function renderPreviewImage(input: MarkdownImageSlotInput) {
  return (
    <MarkdownPreviewImage
      alt={input.alt}
      height={input.height}
      src={input.src}
      title={input.title}
      width={input.width}
    />
  )
}

function renderPreviewLink(input: MarkdownLinkSlotInput) {
  return (
    <MarkdownPreviewLink
      aria-describedby={input.ariaDescribedBy}
      aria-label={input.ariaLabel}
      className={input.className}
      data-footnote-backref={input.dataFootnoteBackref ? '' : undefined}
      data-footnote-ref={input.dataFootnoteRef ? '' : undefined}
      data-source-end-line={input.sourceLines?.end}
      data-source-line={input.sourceLines?.start}
      href={input.href}
      id={input.id}
      title={input.title}
    >
      {renderDomNodes(input.childNodes)}
    </MarkdownPreviewLink>
  )
}

function renderPreviewPicture(input: MarkdownPictureSlotInput) {
  return <MarkdownPreviewPicture img={input.img} sources={input.sources} />
}

export const PREVIEW_MARKDOWN_SLOTS: MarkdownSlots = {
  codeBlock: renderPreviewCodeBlock,
  image: renderPreviewImage,
  link: renderPreviewLink,
  picture: renderPreviewPicture,
}

/**
 * The rendered side of the markdown split view: the file as the chat renderer draws it, fences
 * in the editor's theme, scrolled in step with the source beside it.
 */
export function MarkdownPreviewPane({
  buffer,
  documentPath,
  rootPath,
  sync,
}: {
  readonly buffer: EditorTextBuffer
  readonly documentPath: string
  readonly rootPath: string
  readonly sync: MarkdownScrollSync
}) {
  // Manual memo: useSyncExternalStore resubscribes whenever `subscribe` changes identity.
  const subscribe = useCallback((listener: () => void) => buffer.subscribe(listener), [buffer])
  const snapshot = useSyncExternalStore(subscribe, () => buffer.getTextSnapshot())
  const deferredSnapshot = useDeferredValue(snapshot)
  const text = deferredSnapshot.readRange(0, deferredSnapshot.length)
  const highlighter = useCodeHighlighter()
  const { colorMode } = useEditorColorTheme()
  const origin = serverEndpoint(originForQueryClient(useQueryClient()))
  const commands = useEditorCommands()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const quietUntil = useRef(0)
  const pendingLine = useRef<number | null>(null)
  const cancelPendingScroll = useRef<(() => void) | null>(null)
  const preview = {
    origin,
    documentPath,
    rootPath,
    openFile: (path: string) => void commands.openFileSurface(filesystemPath(path)),
    colorMode,
  }

  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    let observer: MutationObserver | null = null

    const stopObserving = () => {
      observer?.disconnect()
      observer = null
    }

    const clearPending = () => {
      pendingLine.current = null
      stopObserving()
    }

    cancelPendingScroll.current = clearPending

    const applyLine = (line: number) => {
      const anchors = sourceAnchors(container)
      if (anchors.length === 0) return false
      quietUntil.current = performance.now() + 150
      container.scrollTop = renderedTopForLine(anchors, line + 1)
      return true
    }

    const flushPending = () => {
      const line = pendingLine.current
      if (line === null) {
        stopObserving()
        return
      }
      if (!applyLine(line)) return
      clearPending()
    }

    const unsubscribe = sync.subscribe((line) => {
      if (applyLine(line)) {
        clearPending()
        return
      }
      pendingLine.current = line
      if (observer) return
      observer = new MutationObserver(flushPending)
      observer.observe(container, { childList: true, subtree: true })
    })

    flushPending()

    return () => {
      cancelPendingScroll.current = null
      unsubscribe()
      stopObserving()
    }
  }, [sync])

  function followSource() {
    const container = scrollRef.current
    if (!container || performance.now() < quietUntil.current) return
    cancelPendingScroll.current?.()
    const anchors = sourceAnchors(container)
    if (anchors.length === 0) return
    sync.revealLine(lineForRenderedTop(anchors, container.scrollTop) - 1)
  }

  return (
    <section
      aria-label='Markdown preview'
      className='flex h-full min-h-0 min-w-0 flex-col overflow-hidden'
      data-markdown-preview=''
    >
      <div
        className='app-scrollbar-thin min-h-0 flex-1 overflow-auto px-6 py-4 text-sm leading-6'
        ref={scrollRef}
        onScroll={followSource}
      >
        <MarkdownRuntimeProvider
          fallback={
            <div
              className='max-w-full min-w-0 break-words whitespace-pre-wrap'
              data-markdown-preview-raw='true'
            >
              {text}
            </div>
          }
          label='Markdown preview'
        >
          <MarkdownPreviewContext value={preview}>
            <CodeHighlighterContext value={highlighter}>
              <Markdown slots={PREVIEW_MARKDOWN_SLOTS} text={text} />
            </CodeHighlighterContext>
          </MarkdownPreviewContext>
        </MarkdownRuntimeProvider>
      </div>
    </section>
  )
}
