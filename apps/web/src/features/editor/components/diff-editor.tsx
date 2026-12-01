import type { DiffAttachment } from '@/lib/comparisons/diff-attachment'
import type {
  DiffPanePublicationSink,
  TabPresentation,
} from '@/features/editor/state/tab-presentation'
import type { TabId } from '@/lib/documents/utils/types'
import type { EditorTheme } from '@singapore-editor/core'
import type { Editor } from '@singapore-editor/dom'
import {
  createDiffEditorOptions,
  createDiffPlugin,
  type DiffOptions,
  type DiffPaneElements,
  type DiffPaneState,
  type DiffProjection,
  type DiffSplitLayout,
} from '@singapore-editor/diff/editor'
import type { DiffRegionStore, DiffRenderRow, DiffSyntaxBackend } from '@singapore-editor/diff'
import type { HighlightingThemeSource } from '@singapore-editor/highlighting'
import { useEditor, type ReactEditorController } from '@singapore-editor/react'
import {
  type GroupImperativeHandle,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@workspace/ui/components/resizable'
import { use, useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { EditorDocumentStateContext } from '@/features/editor/state/document/document-state'
import { useTabPresentation } from '@/features/editor/hooks/use-tab-presentation'
import { LoadingState } from '@workspace/ui/components/loading-state'

import { DiffPane } from '@/features/editor/components/diff-pane'
import { useDiffLanguage } from '@/features/editor/hooks/use-diff-language'
import { useDiffPanes } from '@/features/editor/hooks/use-diff-panes'
import { useEditorTypography } from '@/features/editor/hooks/use-editor-typography'
import { useUnicodeHighlights } from '@/features/editor/hooks/use-unicode-highlights'
import { useEditorGutterInset } from '@/hooks/use-editor-gutter-inset'
import { useCommand } from '@/keymap/hooks/use-command'
import { useEditorColorTheme } from '@/lib/appearance/editor-theme/hooks/use-editor-color-theme'
import { highlightingService } from '@/lib/content/highlighting/state/service'
import {
  editorDiffSyntax,
  editorSyntaxColors,
} from '@/features/editor/state/language/syntax-highlighting'
import {
  bindDiffPlugin,
  createDiffPresentationBinding,
} from '@/features/editor/state/diff-presentation'
import { diffSyntaxState } from '@/features/editor/utils/language/diff-syntax-state'
import type { DiffLanguageServerContext } from '@/features/editor/utils/language/diff-language-context'
import type { EditorDiffViewMode } from '@/features/editor/utils/language/diff-view-mode'
import { fileExtension } from '@/lib/documents/utils/path-formatters'
import { log } from '@/lib/client-logging/client-logging'
import { notePressPaint } from '@/lib/intent-prefetch/state/press-paint'
import { useEditorFocusTarget } from '@/lib/focus/hooks/use-editor-target'

const EMPTY_ROWS: readonly DiffRenderRow[] = []

/**
 * A diff, drawn as one or two real `Editor`s with `@singapore-editor/diff/editor`'s
 * `createDiffPlugin` supplying the rows, gutter, syntax borrowing, and split layout.
 *
 * `editor-diff-view` on the root is not decoration: the package declares its `--editor-diff-*`
 * block there, and a context row carries no row class of its own, so it inherits from here.
 */
export function DiffEditor({
  attachment,
  failure,
  languageServer = null,
  mode,
  regions,
  presentation: suppliedPresentation,
  tabId,
  onPublication,
}: {
  attachment: DiffAttachment | null
  failure?: string | null
  languageServer?: DiffLanguageServerContext | null
  mode: EditorDiffViewMode
  presentation?: TabPresentation
  regions?: DiffRegionStore
  tabId?: TabId
  onPublication?: DiffPanePublicationSink
}) {
  const documentStore = use(EditorDocumentStateContext)
  const operation =
    attachment?.kind === 'operation' || attachment?.kind === 'filesystem'
      ? attachment.read.input
      : null
  useLayoutEffect(() => {
    if (!operation || !documentStore) return
    const lease = documentStore.getState().acquireSnapshotComparison({
      input: operation,
      signal: new AbortController().signal,
    })
    return () => lease.release()
  }, [documentStore, operation])
  const file = attachment?.file ?? null
  const { editorTheme, shikiTheme } = useEditorColorTheme()
  const colors = editorSyntaxColors(shikiTheme)
  // Stable backend identity preserves diff sessions when only their colors change.
  const syntax = editorDiffSyntax(colors)
  const tabPresentation = useTabPresentation(tabId)
  const presentation = suppliedPresentation ?? tabPresentation
  const regionStore = regions ?? presentation.regions
  useLayoutEffect(() => {
    if (file) presentation.setDiffFile(file)
  }, [file, presentation])

  if (failure && !file) return null

  if (!file || !attachment)
    return (
      <LoadingState className='flex h-full flex-col gap-3 p-4' label='Loading comparison'>
        <div className='skeleton-sweep h-4 w-3/4 rounded-md' />
        <div className='skeleton-sweep h-4 w-1/2 rounded-md' />
      </LoadingState>
    )

  if (mode === 'stacked') {
    return (
      <div className='editor-diff-view flex h-full min-h-0 w-full min-w-0 overflow-hidden'>
        <DiffPane
          attachment={attachment}
          languageServer={languageServer}
          regions={regionStore}
          presentation={presentation.diffPanes.stacked}
          side='stacked'
          syntaxBackend={syntax.backend}
          syntaxHighlight={syntax.theme !== null}
          syntaxTheme={syntax.theme}
          tabId={tabId}
          theme={editorTheme}
          onPublication={onPublication}
        />
      </div>
    )
  }

  return (
    <SplitDiffEditor
      attachment={attachment}
      languageServer={languageServer}
      presentation={presentation}
      regions={regionStore}
      syntaxBackend={syntax.backend}
      syntaxHighlight={syntax.theme !== null}
      syntaxTheme={syntax.theme}
      tabId={tabId}
      theme={editorTheme}
      onPublication={onPublication}
    />
  )
}

function SplitDiffEditor({
  attachment,
  languageServer,
  presentation,
  regions,
  syntaxBackend,
  syntaxHighlight,
  syntaxTheme,
  tabId,
  theme,
  onPublication,
}: {
  attachment: DiffAttachment
  languageServer: DiffLanguageServerContext | null
  presentation: TabPresentation
  regions: DiffRegionStore
  syntaxBackend: DiffSyntaxBackend
  syntaxHighlight: boolean
  syntaxTheme: HighlightingThemeSource | null
  tabId?: TabId
  theme: EditorTheme
  onPublication?: DiffPanePublicationSink
}) {
  const file = attachment.file
  const highlight = syntaxHighlight && file.isPartial !== true
  const borrowPreparedSyntax = useMemo(
    () =>
      highlight && syntaxTheme ? highlightingService().borrowDiffSyntax(syntaxTheme) : undefined,
    [highlight, syntaxTheme],
  )
  const panes = useDiffPanes()
  const layout = presentation.diffLayout
  const groupRef = useRef<GroupImperativeHandle | null>(null)
  const paneStateRef = useRef<DiffPaneState | null>(null)
  const [bridge] = useState(createSplitDiffBridge)

  const [oldRows, setOldRows] = useState<readonly DiffRenderRow[]>(EMPTY_ROWS)
  const [newRows, setNewRows] = useState<readonly DiffRenderRow[]>(EMPTY_ROWS)
  const [oldSyntaxReady, setOldSyntaxReady] = useState(() => !highlight)
  const [newSyntaxReady, setNewSyntaxReady] = useState(() => !highlight)

  useLayoutEffect(() => {
    // The held comparison supplies its presentation; restore its split in the same paint.
    groupRef.current?.setLayout(layout ?? { 'diff-old': 50, 'diff-new': 50 })
  }, [layout, presentation])

  const [oldPersistence] = useState(() =>
    createDiffPresentationBinding(presentation.diffPanes.old, 'old', onPublication),
  )
  const [newPersistence] = useState(() =>
    createDiffPresentationBinding(presentation.diffPanes.new, 'new', onPublication),
  )
  useLayoutEffect(() => {
    oldPersistence.setPresentation(presentation.diffPanes.old)
    oldPersistence.setPublicationSink(onPublication)
    newPersistence.setPresentation(presentation.diffPanes.new)
    newPersistence.setPublicationSink(onPublication)
  }, [newPersistence, oldPersistence, onPublication, presentation])

  const unicodeHighlights = useUnicodeHighlights()
  const oldUnicodeHighlights = useUnicodeHighlights()
  const oldLanguagePlugin = useDiffLanguage(file, oldRows, theme, languageServer)
  const newLanguagePlugin = useDiffLanguage(file, newRows, theme, languageServer)
  const typography = useEditorTypography()
  const gutterInset = useEditorGutterInset()
  const { keymap } = useCommand()

  const originalPlugins = useMemo(
    () =>
      [oldUnicodeHighlights.plugin, oldLanguagePlugin, oldPersistence.plugin].filter(
        (entry) => entry !== null && entry !== undefined,
      ),
    [oldLanguagePlugin, oldPersistence.plugin, oldUnicodeHighlights.plugin],
  )

  const extension = fileExtension(file.path)
  const splitLayout = useMemo(
    (): DiffSplitLayout => ({
      renderPanes: bridge.renderPanes,
      onPaneStateChange: bridge.onPaneState,
      paneOptions: {
        original: {
          fontSize: typography.fontSize,
          fontFamily: typography.fontFamily,
          gutterLeadingInset: gutterInset,
          hotkeys: keymap.hotkeys,
          hotkeysParent: keymap.parentFor('editor'),
          keymapContext: { mode: 'diff', extension },
          plugins: originalPlugins,
        },
        modified: {
          fontSize: typography.fontSize,
          fontFamily: typography.fontFamily,
        },
      },
    }),
    [
      bridge,
      extension,
      gutterInset,
      keymap,
      originalPlugins,
      typography.fontFamily,
      typography.fontSize,
    ],
  )

  const diffOptions = useMemo(
    (): DiffOptions => ({
      source: { kind: 'patch', file },
      mode: 'split',
      regions,
      syntaxBackend,
      syntaxHighlight: highlight,
      borrowPreparedSyntax,
      splitLayout,
      onProjectionChange: bridge.onProjection,
    }),
    [borrowPreparedSyntax, bridge, file, highlight, regions, splitLayout, syntaxBackend],
  )

  const [plugin] = useState(() => createDiffPlugin(diffOptions))
  useLayoutEffect(() => {
    const releaseOld = bindDiffPlugin(presentation.diffPanes.old, plugin)
    const releaseNew = bindDiffPlugin(presentation.diffPanes.new, plugin)
    return () => {
      releaseOld()
      releaseNew()
    }
  }, [plugin, presentation])

  const modifiedPlugins = [
    plugin,
    unicodeHighlights.plugin,
    newLanguagePlugin,
    newPersistence.plugin,
  ].filter((entry) => entry !== null && entry !== undefined)

  const controller = useEditor({
    ...createDiffEditorOptions(),
    scrollPastEnd: true,
    keymapContext: { mode: 'diff', extension: fileExtension(file.path) },
    suspiciousCharacters: unicodeHighlights.options,
    ...typography,
    gutterLeadingInset: 0,
    hotkeys: keymap.hotkeys,
    hotkeysParent: keymap.parentFor('editor'),
    plugins: modifiedPlugins,
    storeSync: 'none',
    theme,
  })
  const { ref: editorRef } = controller

  const oldController = useMemo(
    () => ({
      getEditor: () => paneStateRef.current?.original ?? null,
      commands: {
        dispatchCommand: (...args: Parameters<Editor['dispatchCommand']>) =>
          paneStateRef.current?.original.dispatchCommand(...args) ?? false,
        focus: () => paneStateRef.current?.original.focus(),
      },
    }),
    [],
  )

  const { ref: oldFocusTargetRef } = useEditorFocusTarget({
    controller: oldController as ReactEditorController,
    writable: false,
    id: { key: file.path, kind: 'editor', side: 'old', surface: 'diff', tabId },
  })
  const { ref: newFocusTargetRef } = useEditorFocusTarget({
    controller,
    writable: false,
    id: { key: file.path, kind: 'editor', side: 'new', surface: 'diff', tabId },
  })

  useLayoutEffect(
    () => () => {
      oldPersistence.detach()
      newPersistence.detach()
    },
    [newPersistence, oldPersistence],
  )

  useLayoutEffect(() => {
    bridge.setSyntax(
      diffSyntaxState(highlight, oldSyntaxReady),
      diffSyntaxState(highlight, newSyntaxReady),
    )
  }, [bridge, highlight, newSyntaxReady, oldSyntaxReady])

  const reconcileProjection = useEffectEvent((projection: DiffProjection) => {
    const oldProj = projection.original
    const newProj = projection.modified
    if (oldProj) {
      setOldRows((current) => (current === oldProj.rows ? current : oldProj.rows))
      setOldSyntaxReady(oldProj.syntaxReady)
      bridge.setOriginalSyntax(diffSyntaxState(highlight, oldProj.syntaxReady))
    }
    setNewRows((current) => (current === newProj.rows ? current : newProj.rows))
    setNewSyntaxReady(newProj.syntaxReady)
    bridge.setModifiedSyntax(diffSyntaxState(highlight, newProj.syntaxReady))

    const config = { backend: syntaxBackend, theme: syntaxTheme, enabled: highlight }
    const originalEditor = paneStateRef.current?.original ?? plugin.originalEditor
    const modifiedEditor = controller.getEditor()
    const installedOld =
      originalEditor && oldProj
        ? oldPersistence.reconcile(originalEditor, attachment, oldProj, config)
        : false
    const installedNew = modifiedEditor
      ? newPersistence.reconcile(modifiedEditor, attachment, newProj, config)
      : false
    if (installedOld && originalEditor) {
      panes.handleScroll('old', originalEditor.getScrollPosition(), 'restoration')
    }
    if (installedNew && modifiedEditor) {
      panes.handleScroll('new', modifiedEditor.getScrollPosition(), 'restoration')
    }
    notePressPaint('diffs', file.path, 'text')
    if (!highlight) notePressPaint('diffs', file.path, 'colour', { highlight: 'off' })
    else if (newProj.syntaxReady && (oldProj?.syntaxReady ?? true)) {
      notePressPaint('diffs', file.path, 'colour')
    }
    log.debug({
      action: 'editor.diff.syntax',
      area: 'editor',
      path: file.path,
      languageId: file.languageId,
      side: 'new',
      backend: syntaxBackend.kind,
      enabled: highlight,
      tokenCount: newProj.tokens.length,
      oldLineCount: file.oldLines.length,
      newLineCount: file.newLines.length,
      partial: file.isPartial,
    })
  })

  const scrollCleanupRef = useRef<(() => void) | null>(null)
  const handlePaneStateChange = useEffectEvent((state: DiffPaneState | null) => {
    scrollCleanupRef.current?.()
    scrollCleanupRef.current = null
    paneStateRef.current = state
    if (!state) {
      panes.registerEditor('old', null)
      panes.registerEditor('new', null)
      return
    }
    panes.registerEditor('old', state.original)
    panes.registerEditor('new', state.modified)
    const oldSub = state.original.onDidScroll((position) => {
      if (oldPersistence.isPendingProjection() || newPersistence.isPendingProjection()) return
      panes.handleScroll(
        'old',
        position,
        oldPersistence.isRestoringProjection() ? 'restoration' : 'scroll',
      )
    })
    const newSub = state.modified.onDidScroll((position) => {
      if (oldPersistence.isPendingProjection() || newPersistence.isPendingProjection()) return
      panes.handleScroll(
        'new',
        position,
        newPersistence.isRestoringProjection() ? 'restoration' : 'scroll',
      )
    })
    scrollCleanupRef.current = () => {
      oldSub.dispose()
      newSub.dispose()
    }
    const current = plugin.getProjection()
    if (current) reconcileProjection(current)
  })

  useLayoutEffect(() => {
    bridge.setHandlers(reconcileProjection, handlePaneStateChange)
    const pending = bridge.takePendingPaneState(paneStateRef.current)
    if (pending) handlePaneStateChange(pending)
  })

  useLayoutEffect(() => {
    if (paneStateRef.current && !scrollCleanupRef.current) {
      handlePaneStateChange(paneStateRef.current)
    }
    return () => {
      scrollCleanupRef.current?.()
      scrollCleanupRef.current = null
      panes.registerEditor('old', null)
      panes.registerEditor('new', null)
    }
  }, [panes])

  useLayoutEffect(() => {
    plugin.configure(diffOptions)
    const current = plugin.getProjection()
    if (current) reconcileProjection(current)
  }, [attachment, diffOptions, plugin, presentation])

  const attachOldSlot = useCallback(
    (node: HTMLDivElement | null) => {
      bridge.setOldSlot(node)
    },
    [bridge],
  )

  const attachNewHost = useCallback(
    (node: HTMLDivElement | null) => {
      bridge.setNewSlot(node)
      editorRef(node)
    },
    [bridge, editorRef],
  )

  return (
    <div className='editor-diff-view flex h-full min-h-0 w-full min-w-0 overflow-hidden'>
      <ResizablePanelGroup
        className='min-h-0 min-w-0'
        defaultLayout={layout}
        groupRef={groupRef}
        id={`diff-panes-${tabId ?? 'standalone'}`}
        onLayoutChanged={(nextLayout, meta) => {
          if (meta.isUserInteraction) presentation.setDiffLayout(nextLayout)
        }}
      >
        <ResizablePanel className='min-h-0 min-w-0 overflow-hidden' id='diff-old'>
          <div
            className='flex h-full min-h-0 w-full min-w-0 overflow-hidden'
            ref={oldFocusTargetRef}
            onFocusCapture={() => panes.handleFocus('old')}
          >
            <div
              className='flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden'
              ref={attachOldSlot}
            />
          </div>
        </ResizablePanel>
        <ResizableHandle id='diff-panes-handle' withHandle />
        <ResizablePanel className='min-h-0 min-w-0 overflow-hidden' id='diff-new'>
          <div
            className='flex h-full min-h-0 w-full min-w-0 overflow-hidden'
            ref={newFocusTargetRef}
            onFocusCapture={() => panes.handleFocus('new')}
          >
            <div
              className='flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden'
              ref={attachNewHost}
            />
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}

function createSplitDiffBridge() {
  let oldSlot: HTMLDivElement | null = null
  let newSlot: HTMLDivElement | null = null
  let paneElements: DiffPaneElements | null = null
  let pendingPaneState: DiffPaneState | null = null
  let onProjectionHandler: (projection: DiffProjection) => void = () => {}
  let onPaneStateHandler: (state: DiffPaneState | null) => void = (state) => {
    pendingPaneState = state
  }

  return {
    setOldSlot(node: HTMLDivElement | null) {
      oldSlot = node
    },
    setNewSlot(node: HTMLDivElement | null) {
      newSlot = node
    },
    renderPanes(elements: DiffPaneElements) {
      paneElements = elements
      elements.original.className =
        'editor-diff-pane editor-diff-pane-old flex h-full min-h-0 w-full min-w-0 overflow-hidden'
      elements.modified.className =
        'editor-diff-pane editor-diff-pane-new flex h-full min-h-0 w-full min-w-0 overflow-hidden'
      oldSlot?.append(elements.original)
      newSlot?.append(elements.modified)
    },
    onProjection(projection: DiffProjection) {
      onProjectionHandler(projection)
    },
    onPaneState(state: DiffPaneState | null) {
      onPaneStateHandler(state)
    },
    setHandlers(
      onProjection: (projection: DiffProjection) => void,
      onPaneState: (state: DiffPaneState | null) => void,
    ) {
      onProjectionHandler = onProjection
      onPaneStateHandler = onPaneState
    },
    takePendingPaneState(current: DiffPaneState | null): DiffPaneState | null {
      if (!pendingPaneState || pendingPaneState === current) return null
      const pending = pendingPaneState
      pendingPaneState = null
      return pending
    },
    setSyntax(originalSyntax: string, modifiedSyntax: string) {
      if (!paneElements) return
      paneElements.original.dataset.syntax = originalSyntax
      paneElements.modified.dataset.syntax = modifiedSyntax
    },
    setOriginalSyntax(syntax: string) {
      if (paneElements) paneElements.original.dataset.syntax = syntax
    },
    setModifiedSyntax(syntax: string) {
      if (paneElements) paneElements.modified.dataset.syntax = syntax
    },
  }
}
