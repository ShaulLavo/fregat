import type { DiffPaneProjection, DiffPlugin } from '@singapore-editor/diff/editor'
import type { DiffGutterSide, DiffRenderRow, DiffSyntaxBackend } from '@singapore-editor/diff'
import type { HighlightingThemeSource } from '@singapore-editor/highlighting'
import type { Editor, EditorPlugin, EditorViewContributionContext } from '@singapore-editor/dom'
import type { EditorToken, TextReadSnapshot } from '@singapore-editor/core'
import {
  diffInputClaim,
  matchingDiffView,
  pendingDiffRestore,
  type DiffPanePresentation,
  type DiffPanePublication,
  type DiffPanePublicationSink,
} from '@/features/editor/state/tab-presentation'
import {
  diffAttachmentRevision,
  diffAttachmentSubject,
  sameDiffAttachmentSubject,
  type DiffAttachment,
} from '@/lib/comparisons/diff-attachment'
import { diffAttachmentLines } from '@/features/editor/utils/attachment-presentation'
import {
  captureDiffAnchors,
  resolveDiffAnchors,
  type DiffPaneAnchors,
} from '@/features/editor/utils/language/diff-source-anchors'

export type DiffSyntaxConfiguration = {
  readonly backend: DiffSyntaxBackend
  readonly theme: HighlightingThemeSource | null
  readonly enabled: boolean
}

type InstalledProjection = {
  editor: Editor
  attachment: DiffAttachment
  rows: readonly DiffRenderRow[]
  tokens: readonly EditorToken[]
  lines: ReturnType<typeof diffAttachmentLines>
  configuration: DiffSyntaxConfiguration
  documentId: string
  textVersion: number
  textSnapshot: TextReadSnapshot
  projectionLength: number
  lastCapturedAnchors: DiffPaneAnchors | null
}

type InstalledObserver = (event: {
  readonly editor: Editor
  readonly side: DiffGutterSide
  readonly documentId: string
  readonly tokens: readonly EditorToken[]
}) => void

const installedDocuments = new WeakMap<Editor, string>()
const installedObservers = new Set<InstalledObserver>()

/** Logical `projection:diff:...` identity currently reconciled onto a diff `Editor`. */
export function diffPresentationDocumentId(editor: Editor): string | null {
  return installedDocuments.get(editor) ?? null
}

/** Observes logical projection installations across mounted diff editors (for diagnostics/tests). */
export function subscribeDiffPresentationInstalls(observer: InstalledObserver): () => void {
  installedObservers.add(observer)
  return () => {
    installedObservers.delete(observer)
  }
}

export function createDiffPresentationBinding(
  initialPresentation: DiffPanePresentation,
  side: DiffGutterSide = 'stacked',
  initialOnPublication?: DiffPanePublicationSink,
) {
  let presentation = initialPresentation
  let onPublication = initialOnPublication
  let view: EditorViewContributionContext | null = null
  let restored = false
  let publication: DiffPanePublication | null = null
  let queued: { currentView: EditorViewContributionContext; entry: object } | null = null
  let installed: InstalledProjection | null = null
  let scrollSubscription: { dispose(): void } | null = null
  let scrollEditor: Editor | null = null

  function bindScrollCapture(editor: Editor | null) {
    if (scrollEditor === editor) return
    scrollSubscription?.dispose()
    scrollSubscription = null
    scrollEditor = editor
    if (editor) scrollSubscription = editor.onDidScroll(capture)
  }

  function withdraw() {
    if (!publication) return
    const previous = publication
    publication = null
    onPublication?.({ kind: 'withdrawn', publication: previous })
  }

  function schedulePublication() {
    if (!onPublication || !view || !installed || !restored) return
    const currentView = view
    const entry = installed
    if (queued?.currentView === currentView && queued.entry === entry) return
    const pending = { currentView, entry }
    queued = pending
    // Contribution updates run inside paint delivery; inspect the committed view after it returns.
    queueMicrotask(() => {
      if (queued !== pending || view !== currentView || installed !== entry || !restored) return
      queued = null
      const snapshot = currentView.getSnapshot()
      if (
        snapshot.textVersion !== entry.textVersion ||
        snapshot.textSnapshot !== entry.textSnapshot ||
        snapshot.geometryCommitted !== true ||
        snapshot.viewport.clientWidth <= 0 ||
        snapshot.viewport.clientHeight <= 0 ||
        (entry.projectionLength > 0 && snapshot.visibleRows.length === 0)
      ) {
        withdraw()
        return
      }
      const next: DiffPanePublication = {
        attachment: entry.attachment,
        side,
        editor: entry.editor,
        documentId: entry.documentId,
        textVersion: snapshot.textVersion,
        geometryCommitted: true,
        viewportWidth: snapshot.viewport.clientWidth,
        viewportHeight: snapshot.viewport.clientHeight,
        visibleRowCount: snapshot.visibleRows.length,
        projectionLength: entry.projectionLength,
      }
      if (publication && samePublication(publication, next)) return
      withdraw()
      publication = next
      onPublication?.({ kind: 'presented', publication: next })
    })
  }

  function installedAnchors(
    entry: InstalledProjection,
    snapshot: ReturnType<EditorViewContributionContext['getSnapshot']>,
  ) {
    const anchors = captureDiffAnchors(
      entry.lines,
      entry.rows,
      side,
      snapshot,
      !entry.editor.isWordWrapEnabled(),
    )
    if (anchors.viewport || snapshot.viewport.clientHeight > 0) return anchors
    const saved = matchingDiffView(presentation, entry.attachment)
    return saved ? { ...anchors, viewport: saved.anchors.viewport } : anchors
  }

  function capture() {
    schedulePublication()
    if (!view || !restored || !installed) return
    const snapshot = view.getSnapshot()
    // `createDiffPlugin` calls `setText` before firing `onProjectionChange`; skip capturing while
    // the view holds a newer document than our last reconciled projection so pre-change anchors
    // survive until `reconcile` restores them.
    if (
      snapshot.textVersion !== installed.textVersion ||
      snapshot.textSnapshot !== installed.textSnapshot
    )
      return
    const anchors = installedAnchors(installed, snapshot)
    installed.lastCapturedAnchors = anchors
    presentation.views.set(diffAttachmentSubject(installed.attachment).key, {
      ...diffInputClaim(installed.attachment),
      anchors,
    })
  }

  function setPresentation(next: DiffPanePresentation) {
    if (presentation === next) return
    capture()
    presentation = next
  }

  function setPublicationSink(next: DiffPanePublicationSink | undefined) {
    if (onPublication === next) return
    const hadSink = onPublication !== undefined
    onPublication = next
    if (!next) {
      queued = null
      publication = null
      return
    }
    if (!hadSink) schedulePublication()
  }

  function detach() {
    capture()
    bindScrollCapture(null)
    if (installed) installedDocuments.delete(installed.editor)
    restored = false
    installed = null
    queued = null
    withdraw()
  }

  function dispose() {
    detach()
    view = null
  }

  function createContribution(current: EditorViewContributionContext) {
    view = current
    return { update: capture, dispose }
  }

  const plugin: EditorPlugin = {
    name: 'platform-diff-presentation',
    activate: (context) => context.registerViewContribution({ createContribution }),
  }

  function reconcile(
    editor: Editor,
    attachment: DiffAttachment,
    projection: DiffPaneProjection,
    configuration: DiffSyntaxConfiguration,
  ): boolean {
    if (!view) return false
    const previous = installed
    const snapshot = view.getSnapshot()
    const restoring = pendingDiffRestore(presentation, attachment)
    if (
      !presentation.pendingRestore &&
      previous?.editor === editor &&
      sameAttachment(previous.attachment, attachment) &&
      previous.rows === projection.rows &&
      sameConfiguration(previous.configuration, configuration) &&
      previous.textVersion === snapshot.textVersion &&
      previous.textSnapshot === snapshot.textSnapshot
    ) {
      if (previous.tokens !== projection.tokens) {
        installed = { ...previous, tokens: projection.tokens }
        schedulePublication()
      }
      return false
    }
    if (
      previous &&
      restored &&
      snapshot.textVersion === previous.textVersion &&
      snapshot.textSnapshot === previous.textSnapshot
    ) {
      capture()
    }
    presentation.pendingRestore = null
    const subject = diffAttachmentSubject(attachment)
    const sameSubject =
      previous?.editor === editor &&
      sameDiffAttachmentSubject(diffAttachmentSubject(previous.attachment), subject)
    restored = false
    const saved = matchingDiffView(presentation, attachment)
    const retainedAnchors = sameSubject ? (previous?.lastCapturedAnchors ?? null) : null
    const selected = restoring?.anchors ?? retainedAnchors ?? saved?.anchors ?? null
    const lines =
      previous && sameAttachment(previous.attachment, attachment)
        ? previous.lines
        : diffAttachmentLines(attachment)
    const sameInput =
      !previous ||
      Boolean(restoring) ||
      diffAttachmentRevision(previous.attachment) === diffAttachmentRevision(attachment)
    const mapped = selected
      ? resolveDiffAnchors(
          selected,
          sameSubject && !restoring ? (previous?.lines ?? null) : null,
          lines,
          projection.rows,
          snapshot.metrics.rowHeight,
          sameInput,
        )
      : null
    const documentId = `projection:diff:${subject.key}:${side}`
    if (previous && previous.editor !== editor) installedDocuments.delete(previous.editor)
    installedDocuments.set(editor, documentId)
    bindScrollCapture(editor)
    installed = {
      editor,
      attachment,
      rows: projection.rows,
      tokens: projection.tokens,
      lines,
      configuration,
      documentId,
      textVersion: snapshot.textVersion,
      textSnapshot: snapshot.textSnapshot,
      projectionLength: projection.text.length,
      lastCapturedAnchors: null,
    }
    if (mapped) {
      view.setSelections(mapped.selections, 'editor.restoreDiffAnchor')
      if (snapshot.metrics.rowHeight > 0) editor.setScrollPosition(mapped.scroll)
    } else {
      view.setSelections([{ anchor: 0, head: 0 }], 'editor.startDiffSubject')
      editor.setScrollPosition({ left: 0, top: 0 })
    }
    restored = true
    capture()
    if (!sameSubject) {
      for (const observer of installedObservers) {
        observer({ editor, side, documentId, tokens: projection.tokens })
      }
    }
    return true
  }

  function isPendingProjection(): boolean {
    if (!installed || !view) return false
    const snapshot = view.getSnapshot()
    return (
      snapshot.textVersion !== installed.textVersion ||
      snapshot.textSnapshot !== installed.textSnapshot
    )
  }

  return {
    plugin,
    setPresentation,
    setPublicationSink,
    detach,
    reconcile,
    isPendingProjection,
    isRestoringProjection: () => !restored || isPendingProjection(),
  }
}

function sameAttachment(left: DiffAttachment, right: DiffAttachment): boolean {
  if (left === right) return true
  if (left.file !== right.file || left.kind !== right.kind) return false
  switch (left.kind) {
    case 'settings':
      return right.kind === 'settings' && left.read === right.read
    case 'filesystem':
      return (
        right.kind === 'filesystem' && left.read === right.read && left.meaning === right.meaning
      )
    case 'operation':
      return right.kind === 'operation' && left.read === right.read
    case 'snapshot':
      return right.kind === 'snapshot' && left.read === right.read && left.child === right.child
    case 'saved':
      return right.kind === 'saved' && left.read === right.read
    case 'history':
      return right.kind === 'history' && left.read === right.read && left.meaning === right.meaning
    case 'projection-control':
      return (
        right.kind === 'projection-control' &&
        left.subject === right.subject &&
        left.revision === right.revision
      )
  }
}

function samePublication(left: DiffPanePublication, right: DiffPanePublication): boolean {
  return (
    sameAttachment(left.attachment, right.attachment) &&
    left.side === right.side &&
    left.editor === right.editor &&
    left.documentId === right.documentId &&
    left.textVersion === right.textVersion &&
    left.viewportWidth === right.viewportWidth &&
    left.viewportHeight === right.viewportHeight &&
    left.visibleRowCount === right.visibleRowCount &&
    left.projectionLength === right.projectionLength
  )
}

function sameConfiguration(left: DiffSyntaxConfiguration, right: DiffSyntaxConfiguration): boolean {
  return (
    left.backend.kind === right.backend.kind &&
    left.backend.provider === right.backend.provider &&
    left.theme === right.theme &&
    left.enabled === right.enabled
  )
}

export function bindDiffPlugin(presentation: DiffPanePresentation, plugin: DiffPlugin) {
  presentation.plugin = plugin
  return () => {
    if (presentation.plugin === plugin) presentation.plugin = null
  }
}
