import { useUnicodeHighlights } from '@/features/editor/hooks/use-unicode-highlights'
import type { DiffAttachment } from '@/lib/comparisons/diff-attachment'
import { createTabPresentation } from '@/features/editor/state/tab-presentation'
import type { TabId } from '@/lib/documents/utils/types'
import type { EditorTheme } from '@singapore-editor/core'
import {
  createDiffEditorOptions,
  createDiffPlugin,
  type DiffOptions,
  type DiffPaneProjection,
  type DiffProjection,
} from '@singapore-editor/diff/editor'
import {
  type DiffGutterSide,
  type DiffRegionStore,
  type DiffRenderRow,
  type DiffSyntaxBackend,
} from '@singapore-editor/diff'
import { useEditor } from '@singapore-editor/react'
import type { Editor } from '@singapore-editor/dom'
import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useDiffLanguage } from '@/features/editor/hooks/use-diff-language'
import { useEditorTypography } from '@/features/editor/hooks/use-editor-typography'
import { useEditorGutterInset } from '@/hooks/use-editor-gutter-inset'
import type { DiffLanguageServerContext } from '@/features/editor/utils/language/diff-language-context'
import { useCommand } from '@/keymap/hooks/use-command'
import { fileExtension } from '@/lib/documents/utils/path-formatters'
import { log } from '@/lib/client-logging/client-logging'
import { notePressPaint } from '@/lib/intent-prefetch/state/press-paint'
import { useEditorFocusTarget } from '@/lib/focus/hooks/use-editor-target'
import {
  bindDiffPlugin,
  createDiffPresentationBinding,
} from '@/features/editor/state/diff-presentation'
import type { HighlightingThemeSource } from '@singapore-editor/highlighting'
import { highlightingService } from '@/lib/content/highlighting/state/service'
import type {
  DiffPanePresentation,
  DiffScrollPosition,
  DiffPanePublicationSink,
} from '@/features/editor/state/tab-presentation'
import { diffSyntaxState } from '@/features/editor/utils/language/diff-syntax-state'

const EMPTY_ROWS: readonly DiffRenderRow[] = []

/**
 * Stacked single-pane diff: a real read-only `Editor` with `@singapore-editor/diff/editor`'s
 * `createDiffPlugin` owning projected rows, gutter, syntax borrowing, and region expansion.
 */
export function DiffPane({
  attachment,
  languageServer = null,
  presentation: suppliedPresentation,
  regions,
  side,
  syntaxBackend,
  syntaxHighlight = true,
  syntaxTheme = null,
  tabId,
  theme,
  onFocus,
  onRegisterEditor,
  onPublication,
  onScroll,
}: {
  attachment: DiffAttachment
  /** Present only where a language server may safely be asked about this diff; see `useDiffLanguage`. */
  languageServer?: DiffLanguageServerContext | null
  presentation?: DiffPanePresentation
  regions: DiffRegionStore
  side: DiffGutterSide
  syntaxBackend: DiffSyntaxBackend
  syntaxHighlight?: boolean
  /** The palette prepared diff syntax is kept under; omit to parse every time. */
  syntaxTheme?: HighlightingThemeSource | null
  tabId?: TabId
  theme: EditorTheme
  onFocus?: (side: DiffGutterSide) => void
  onRegisterEditor?: (side: DiffGutterSide, editor: Editor | null) => void
  onPublication?: DiffPanePublicationSink
  onScroll?: (
    side: DiffGutterSide,
    position: DiffScrollPosition,
    kind: 'restoration' | 'scroll',
  ) => void
}) {
  const file = attachment.file
  const [localPresentation] = useState(() => createTabPresentation().diffPanes[side])
  const presentation = suppliedPresentation ?? localPresentation
  // Diff syntax reads row N's tokens from source line N; a patch holds only the lines git printed.
  const highlight = syntaxHighlight && file.isPartial !== true
  const borrowPreparedSyntax = useMemo(
    () =>
      highlight && syntaxTheme ? highlightingService().borrowDiffSyntax(syntaxTheme) : undefined,
    [highlight, syntaxTheme],
  )
  const [rows, setRows] = useState<readonly DiffRenderRow[]>(EMPTY_ROWS)
  const [syntaxReady, setSyntaxReady] = useState(() => !highlight)

  const [persistence] = useState(() =>
    createDiffPresentationBinding(presentation, side, onPublication),
  )
  useLayoutEffect(() => {
    persistence.setPresentation(presentation)
    persistence.setPublicationSink(onPublication)
  }, [onPublication, persistence, presentation])

  const latestProjection = useRef<DiffPaneProjection | null>(null)
  const [callbacks] = useState(() => ({
    onProjection: (_projection: DiffProjection) => {},
  }))

  const diffOptions = useMemo(
    (): DiffOptions => ({
      source: { kind: 'patch', file },
      mode: 'unified',
      regions,
      syntaxBackend,
      syntaxHighlight: highlight,
      borrowPreparedSyntax,
      onProjectionChange: (next) => callbacks.onProjection(next),
    }),
    [borrowPreparedSyntax, callbacks, file, highlight, regions, syntaxBackend],
  )

  const [plugin] = useState(() => createDiffPlugin(diffOptions))
  useLayoutEffect(() => bindDiffPlugin(presentation, plugin), [plugin, presentation])

  const diffLanguagePlugin = useDiffLanguage(file, rows, theme, languageServer)
  const { keymap } = useCommand()
  const unicodeHighlights = useUnicodeHighlights()
  const plugins = [plugin, unicodeHighlights.plugin, diffLanguagePlugin, persistence.plugin].filter(
    (entry) => entry !== null && entry !== undefined,
  )
  const typography = useEditorTypography()
  const gutterInset = useEditorGutterInset()
  const controller = useEditor({
    ...createDiffEditorOptions(),
    scrollPastEnd: true,
    keymapContext: { mode: 'diff', extension: fileExtension(file.path) },
    suspiciousCharacters: unicodeHighlights.options,
    ...typography,
    gutterLeadingInset: side === 'new' ? 0 : gutterInset,
    hotkeys: keymap.hotkeys,
    hotkeysParent: keymap.parentFor('editor'),
    plugins,
    storeSync: 'none',
    theme,
  })
  const { ref: editorRef } = controller
  useLayoutEffect(() => () => persistence.detach(), [persistence])

  const { ref: focusTargetRef } = useEditorFocusTarget({
    controller,
    writable: false,
    id: {
      key: file.path,
      kind: 'editor',
      side,
      surface: 'diff',
      tabId,
    },
  })

  useLayoutEffect(() => {
    if (!onRegisterEditor) return
    onRegisterEditor(side, controller.getEditor())
    return () => onRegisterEditor(side, null)
  }, [controller, onRegisterEditor, side])

  const reconcileProjection = useEffectEvent((paneProjection: DiffPaneProjection) => {
    latestProjection.current = paneProjection
    setRows((current) => (current === paneProjection.rows ? current : paneProjection.rows))
    setSyntaxReady(paneProjection.syntaxReady)
    const editor = controller.getEditor()
    if (!editor) return
    const installed = persistence.reconcile(editor, attachment, paneProjection, {
      backend: syntaxBackend,
      theme: syntaxTheme,
      enabled: highlight,
    })
    if (installed) onScroll?.(side, editor.getScrollPosition(), 'restoration')
    notePressPaint('diffs', file.path, 'text')
    if (!highlight) notePressPaint('diffs', file.path, 'colour', { highlight: 'off' })
    else if (paneProjection.syntaxReady) notePressPaint('diffs', file.path, 'colour')
    log.debug({
      action: 'editor.diff.syntax',
      area: 'editor',
      path: file.path,
      languageId: file.languageId,
      side,
      backend: syntaxBackend.kind,
      enabled: highlight,
      tokenCount: paneProjection.tokens.length,
      oldLineCount: file.oldLines.length,
      newLineCount: file.newLines.length,
      partial: file.isPartial,
    })
  })

  useLayoutEffect(() => {
    Object.assign(callbacks, {
      onProjection: (projection: DiffProjection) => {
        reconcileProjection(projection.modified)
      },
    })
  })

  useLayoutEffect(() => {
    plugin.configure(diffOptions)
    const current = plugin.getPaneProjection('modified')
    if (current) reconcileProjection(current)
  }, [attachment, diffOptions, plugin, presentation])

  useLayoutEffect(() => {
    const editor = controller.getEditor()
    if (!editor || !onScroll) return
    const subscription = editor.onDidScroll((position) =>
      onScroll(side, position, persistence.isRestoringProjection() ? 'restoration' : 'scroll'),
    )
    return () => subscription.dispose()
  }, [controller, onScroll, persistence, side])

  return (
    <div
      className={`editor-diff-pane editor-diff-pane-${side} flex h-full min-h-0 w-full min-w-0 overflow-hidden`}
      data-syntax={diffSyntaxState(highlight, syntaxReady)}
      ref={focusTargetRef}
      onFocusCapture={onFocus ? () => onFocus(side) : undefined}
    >
      <div
        className='app-editor-host flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden'
        ref={editorRef}
      />
    </div>
  )
}
