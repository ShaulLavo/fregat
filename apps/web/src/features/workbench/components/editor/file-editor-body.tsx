import { lazy, Suspense, useMemo, useState } from 'react'
import { documentKey } from '@/lib/documents/utils/identity'
import { MarkdownPreviewPane } from '@/features/workbench/components/markdown/markdown-preview-pane'
import { createMarkdownScrollSync } from '@/features/workbench/state/markdown-scroll-sync'
import { fileBodyGridClass } from '@/features/workbench/utils/file-body-grid'
import { useMarkdownRenderedPane } from '@/lib/content/markdown-mode/hooks/use-markdown-rendered-pane'
import { useMarkdownView } from '@/lib/content/markdown-mode/hooks/use-markdown-view'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@workspace/ui/components/resizable'
import { isMarkdownPath } from '@/lib/content/markdown-mode/utils/mode'
import { filesystemResource } from '@/lib/documents/utils/capabilities'
import type { FilesystemPath, StandaloneDocumentRef, TabId } from '@/lib/documents/utils/types'
import { useEditorRuntime } from '@/features/editor/hooks/use-runtime'
import { useEditorDocumentState } from '@/features/editor/state/document/document-state'
import { FileLoadError } from '@/features/workbench/components/editor/file-load-error'
import { CsvFileBody } from '@/features/workbench/components/csv/csv-file-body'
import { isCsvPath } from '@/features/workbench/utils/csv-path'

import { CompareSavedView } from '@/features/editor/components/compare-saved-view'
import { HistoryView } from '@/features/editor/components/history-view'
import { Editor } from '@/features/editor/components/editor'
import { useEditorColorTheme } from '@/lib/appearance/editor-theme/hooks/use-editor-color-theme'
import { Spinner } from '@workspace/ui/components/spinner'
import { cn } from '@workspace/ui/lib/utils'
import { LanguageServerReferencesPane } from '@/features/editor/components/language-server-references-pane'
import type { EditorRenderDocument } from '@/lib/editor-documents/render-document'
import { DiffView } from '@/features/git/components/diff-view'
import { useEditorSurfaceActions } from '@/features/workbench/hooks/use-editor-surface-actions'
import { useEditorVisibleSnapshot } from '@/features/workbench/hooks/use-editor-visible-snapshot'
import { useFileOpenIntent } from '@/lib/file-open-intent/providers/context'
import { notePressPaint } from '@/lib/intent-prefetch/state/press-paint'
import type { FileSnapshot } from '@/lib/files/file-snapshot'
import type { LoadState } from '@/lib/requests/load-state'
import type { EditorInitialPaintEvent } from '@singapore-editor/core/extensions'
import type { LanguageServerDefinitionTarget } from '@singapore-editor/lsp-plugin/websocket'
import type { LanguageServerReferencesResult } from '@singapore-editor/lsp-plugin'

// The read-only viewer and its paged package load when an oversized file asks for them.
const PagedFileViewer = lazy(() =>
  import('@/features/workbench/components/paged-file-viewer').then((module) => ({
    default: module.PagedFileViewer,
  })),
)

export function FileEditorBody({
  active,
  liveDocument,
  definitionTarget,

  fileState,
  fileVersion,
  readError,
  languageServerReferences,
  target,
  rootPath,
  tabId,
}: {
  active: boolean
  liveDocument: EditorRenderDocument | null
  definitionTarget: LanguageServerDefinitionTarget | null

  fileState: LoadState<FileSnapshot>
  fileVersion: string | null
  readError: string | null
  languageServerReferences: LanguageServerReferencesResult | null
  target: StandaloneDocumentRef
  rootPath: FilesystemPath
  tabId: TabId
}) {
  const [pagedKey, setPagedKey] = useState<string | null>(null)
  const { storage } = useEditorRuntime()
  const actions = useEditorSurfaceActions()
  const { service: fileOpenIntent } = useFileOpenIntent()
  const comparison = target.kind === 'git-diff' ? target.source : null
  const comparePath = target.kind === 'compare-saved' ? target.file.path : null
  const historyPath = target.kind === 'history' ? target.file.path : null
  const resource = filesystemResource(target)
  const key = documentKey(target)
  const orphaned = useEditorDocumentState((state) => {
    const sync = state.liveDocumentsByKey[key]?.sync
    return sync?.kind === 'file' && sync.orphaned
  })
  const loadError =
    readError ??
    (fileState.status === 'error' ? fileState.message : null) ??
    (orphaned ? 'File missing on disk.' : null)
  const editorDocument = liveDocument?.key === key ? liveDocument : null
  const ownsCurrentTab = editorDocument !== null
  const currentActions = ownsCurrentTab ? actions : null
  const currentReferences = currentActions ? languageServerReferences : null
  const { appliedThemeId, committedThemeId, selectedThemeId } = useEditorColorTheme()
  const snapshotActive = active && resource !== null
  const visibleSnapshot = useEditorVisibleSnapshot({
    storage,
    active: snapshotActive,
    documentKey: key,
    renderedDocument:
      editorDocument && resource
        ? {
            buffer: editorDocument.buffer,
            documentKey: editorDocument.key,
            path: resource.path,
            rootPath,
          }
        : null,
    selectedTarget: resource
      ? { contentVersion: fileVersion, path: resource.path, rootPath }
      : null,
    theme: { appliedThemeId, committedThemeId, selectedThemeId },
  })

  const renderedPane = useMarkdownRenderedPane(key)
  const markdownView = useMarkdownView(key)
  const markdownFile = editorDocument !== null && resource !== null && isMarkdownPath(resource.path)
  // The rendered page alone: the editor stays laid out underneath, invisible and inert, so switching
  // back finds it as it was.
  const renderedOnly = markdownFile && markdownView === 'rendered'
  const splitMarkdown = markdownFile && renderedPane && !renderedOnly
  const [scrollSync] = useState(createMarkdownScrollSync)
  // Manual memo: plugin identity is the editor's registration lifetime; a new array re-registers
  // every plugin on each render.
  const editorPlugins = useMemo(
    () =>
      splitMarkdown
        ? visibleSnapshot.additionalPlugins.concat([scrollSync.plugin])
        : visibleSnapshot.additionalPlugins,
    [scrollSync, splitMarkdown, visibleSnapshot.additionalPlugins],
  )

  function recordInitialPaint(event: EditorInitialPaintEvent) {
    if (!resource) return
    fileOpenIntent.recordInitialPaint(resource.path, event)
    if (event.phase === 'text') notePressPaint('files', resource.path, 'text')
    else notePressPaint('files', resource.path, 'colour', { highlight: event.status })
  }

  if (comparison) {
    return (
      <DiffView comparison={comparison} languageHost={actions} rootPath={rootPath} tabId={tabId} />
    )
  }

  if (historyPath) {
    return (
      <HistoryView
        path={historyPath}
        rootPath={rootPath}
        tabId={tabId}
        onLeave={() => actions.showFile(historyPath)}
      />
    )
  }

  if (comparePath) {
    return (
      <CompareSavedView
        languageHost={actions}
        path={comparePath}
        rootPath={rootPath}
        tabId={tabId}
      />
    )
  }

  if (resource && pagedKey === key && active && fileState.status === 'error')
    return (
      <Suspense fallback={<Spinner size='md' label='Loading read-only viewer' />}>
        <PagedFileViewer path={resource.path} />
      </Suspense>
    )

  if (!editorDocument && fileState.status === 'error' && resource)
    return (
      <FileLoadError
        path={resource.path}
        message={fileState.message}
        hasContent={false}
        onOpenReadOnly={() => setPagedKey(key)}
      />
    )

  const editorColumn = (
    <div
      className={cn(
        'relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden',
        renderedOnly && 'invisible',
      )}
      inert={renderedOnly}
    >
      {loadError && resource ? (
        <FileLoadError
          path={resource.path}
          message={loadError}
          hasContent
          retained
          onOpenReadOnly={() => setPagedKey(key)}
        />
      ) : null}
      <Editor
        active={active && currentActions !== null}
        concealed={renderedOnly}
        additionalPlugins={editorPlugins}
        definitionTarget={currentActions ? definitionTarget : null}
        document={editorDocument}
        paintKey={visibleSnapshot.paintKey}
        target={target}
        snapshot={visibleSnapshot.snapshot}
        onCaptureSourceChange={visibleSnapshot.onCaptureSourceChange}
        rootPath={rootPath}
        tabId={tabId}
        onInitialPaint={recordInitialPaint}
        onScrollPositionChange={
          currentActions
            ? (changedKey, scrollPosition, reopenScrollPosition) => {
                if (changedKey !== key) return
                currentActions.setScrollPosition(scrollPosition, reopenScrollPosition)
              }
            : undefined
        }
        onStatusSourceChange={currentActions?.setStatusSource}
        onTextChange={currentActions?.handleTextChange}
        onOpenDefinition={currentActions?.openDefinition}
        onOpenReferences={currentActions?.openReferences}
      />
      {!editorDocument && fileState.status !== 'error' ? (
        <div className='bg-background text-muted-foreground absolute inset-x-0 bottom-0 flex items-center gap-2 px-3 py-2 text-xs'>
          <Spinner size='xs' label='Loading file' />
          Loading file…
        </div>
      ) : null}
    </div>
  )
  const renderedPage =
    (splitMarkdown || renderedOnly) && editorDocument && resource ? (
      <MarkdownPreviewPane
        buffer={editorDocument.buffer}
        documentPath={resource.path}
        rootPath={rootPath}
        sync={scrollSync}
      />
    ) : null

  // One group whether or not the page shows beside the source, so toggling it never remounts the
  // editor; the rendered-only page covers the editor in the source panel.
  const textBody = (
    <div className={fileBodyGridClass(currentReferences !== null)}>
      <ResizablePanelGroup className='min-h-0 min-w-0' id={`markdown-split-${tabId}`}>
        <ResizablePanel
          className='relative min-h-0 min-w-0'
          id={`markdown-source-${tabId}`}
          minSize={240}
        >
          {editorColumn}
          {renderedOnly ? <div className='absolute inset-0'>{renderedPage}</div> : null}
        </ResizablePanel>
        {splitMarkdown ? (
          <>
            <ResizableHandle id={`markdown-split-handle-${tabId}`} withHandle />
            <ResizablePanel
              className='min-h-0 min-w-0'
              id={`markdown-rendered-${tabId}`}
              minSize={240}
            >
              {renderedPage}
            </ResizablePanel>
          </>
        ) : null}
      </ResizablePanelGroup>
      {currentReferences && currentActions ? (
        <LanguageServerReferencesPane
          references={currentReferences}
          rootPath={rootPath}
          onClose={currentActions.closeReferences}
          onOpenReference={currentActions.openDefinition}
          onPreviewReference={currentActions.previewReference}
        />
      ) : null}
    </div>
  )
  if (!resource || !isCsvPath(resource.path)) return textBody
  return (
    <CsvFileBody
      buffer={editorDocument?.buffer ?? null}
      view={editorDocument?.view ?? null}
      editable={editorDocument?.editability === 'editable'}
      readFailed={loadError !== null}
      tabId={tabId}
    >
      {textBody}
    </CsvFileBody>
  )
}
