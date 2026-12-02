import {
  captureTokenPaint,
  resolveTokenPaintRuns,
  sourceTokenPaintWindow,
  tokenPaintMismatch,
} from '../../../../scripts/agent/scenarios/editor-tab-hover-highlights-probe'
import { allEditorGroups } from '@/lib/documents/utils/groups'
import { tabFileResource } from '@/lib/documents/utils/capabilities'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import { editorPreparedDocumentTags } from '@/features/editor/state/document/prepared-document'
import { retentionAcceptanceOwnerMismatch } from './retention-acceptance-projection'
import { languageIdForFilePath } from '@/lib/files/file-language'
import {
  EDITOR_THEME_SOURCE,
  editorSyntaxProvider,
} from '@/features/editor/state/language/syntax-highlighting'

export function captureRetentionAcceptanceEntry() {
  const owner = window.__retentionAcceptanceEntry
  if (!owner) return { kind: 'unmounted' } as const
  const groups = allEditorGroups(owner.workspace.getState().workbenchPanels.editorGroups)
  return {
    kind: 'mounted',
    views: groups.map((group) => {
      const tab = group.tabs.find((candidate) => candidate.id === group.selectedTabId)
      const view = tab ? owner.documents.getState().viewsByTabId[tab.id] : null
      const controller = tab ? owner.ui.getState().controllersByTabId.get(tab.id) : null
      const snapshot = controller?.getSnapshot()
      const canonical = view
        ? owner.documents.getState().getLiveEditorDocument(view.documentKey)
        : null
      const path = tab ? tabFileResource(tab.content)?.path : null
      const selector = `[data-editor-group-id="${group.id}"]`
      const headerPath = tab
        ? (document.querySelector<HTMLElement>(
            `${selector} [data-editor-tab-id="${tab.id}"][aria-selected="true"]`,
          )?.dataset.editorTabPath ?? null)
        : null
      if (!tab || !snapshot || !canonical || !path)
        return {
          kind: 'unready',
          groupId: group.id,
          path,
          headerPath,
          binding: {
            selectedTabId: group.selectedTabId ?? null,
            viewDocumentKey: view?.documentKey ?? null,
            controllerRegistered: Boolean(controller),
            nativePresentation: controller?.getEditor()?.getPresentationState() ?? null,
            nativeInitialHighlightStatus:
              controller?.getEditor()?.getState().initialHighlightStatus ?? null,
            snapshot: snapshot
              ? {
                  documentId: snapshot.documentId,
                  revision: snapshot.documentSyncPoint.revision,
                  syntaxStatus: snapshot.syntaxStatus,
                  initialHighlightStatus: snapshot.initialHighlightStatus,
                  paintLayersAvailable: snapshot.paintLayers !== null,
                }
              : null,
            canonical: canonical
              ? {
                  documentId: canonical.analysis.documentId,
                  revision: canonical.buffer.getRevision(),
                  source: canonical.buffer.materializeFullText(),
                }
              : null,
          },
        } as const
      const source = canonical.buffer.materializeFullText()
      const configuration = editorPreparedDocumentTags(
        path,
        {
          selectedThemeId: owner.theme.selectedThemeId,
          appliedThemeId: owner.theme.appliedThemeId,
          appliedThemeContentHash: owner.theme.appliedThemeContentHash,
          syntaxHighlightingEnabled: readSettingsMirror()['editor.syntaxHighlighting.enabled'],
        },
        true,
      ).structuralConfigurationTag
      const identity = {
        document: snapshot.documentId,
        revision: snapshot.documentSyncPoint.revision,
        configuration: 'unknown',
        paintedGeneration: 'unknown' as const,
      }
      const viewportSelector = `${selector} .editor-virtualized-viewport`
      const raw = captureTokenPaint({
        source,
        viewportSelector,
        rowSelector: '.editor-virtualized-row',
        excludedLayers:
          '.editor-virtualized-selection-layer,.editor-virtualized-hidden-character-layer,.editor-virtualized-fold-placeholder,.editor-virtualized-gutter-row',
        highlightPrefix: 'editor-shared-token-',
      })
      const frame = {
        ...raw,
        window: sourceTokenPaintWindow({ source, geometryWindow: raw.window }),
        identity,
      }
      const unsupported =
        snapshot.foldMarkers.length > 0 || snapshot.visibleRows.some((row) => !row.firstWrapSegment)
      if (unsupported)
        return {
          kind: 'unsupported',
          path,
          headerPath,
          frame,
          why: 'projection requires calibrated metadata adapter',
        } as const
      if (isPendingReloadObservation(snapshot))
        return {
          kind: 'unready',
          path,
          headerPath,
          frame,
          source,
          currentIdentity: {
            ...identity,
            document: canonical.analysis.documentId,
            revision: canonical.buffer.getRevision(),
          },
          syntaxStatus: snapshot.syntaxStatus,
          initialHighlightStatus: snapshot.initialHighlightStatus,
          paintLayers: snapshot.paintLayers,
        } as const
      const configuredOwner = {
        configuration: JSON.stringify(configuration),
        languageId: languageIdForFilePath(path),
        theme: owner.theme.editorTheme,
      }
      const captured = controller?.getEditor()?.captureSnapshot() ?? null
      const publicCapture = captured
        ? {
            documentId: captured.documentId,
            bufferRevision: captured.bufferRevision,
            textVersion: captured.textVersion,
            bufferMatchesCanonical: captured.buffer === canonical.buffer,
            paintBytes: captured.paint.length,
          }
        : null
      const metadata = snapshot.toVisibleSnapshot()?.toJSON() ?? null
      if (snapshot.syntaxStatus === 'plain') {
        const reference = {
          identity: {
            ...identity,
            document: canonical.analysis.documentId,
            revision: canonical.buffer.getRevision(),
          },
          source,
          configuredOwner,
          runs: [],
          expected: 'plain' as const,
        }
        return {
          kind: 'observed',
          path,
          headerPath,
          frame,
          reference,
          mismatch:
            snapshot.initialHighlightStatus !== 'plain'
              ? 'pending plain paint'
              : tokenPaintMismatch(frame, reference),
          metadata,
          publicCapture,
          syntaxStatus: snapshot.syntaxStatus,
          initialHighlightStatus: snapshot.initialHighlightStatus,
        } as const
      }
      if (snapshot.syntaxStatus !== 'ready')
        return { kind: 'unready', path, headerPath, frame } as const
      const lease = canonical.analysis.borrowStructural({
        provider: editorSyntaxProvider(EDITOR_THEME_SOURCE),
        languageId: snapshot.languageId,
        includeHighlights: true,
        includeCaptures: false,
        syntaxMode: 'range',
        configurationTag: configuration,
      })
      if (!lease) return { kind: 'unready', path, headerPath, frame } as const
      try {
        const range = frame.window
          ? { startIndex: frame.window.start, endIndex: frame.window.end }
          : { startIndex: 0, endIndex: source.length }
        const read = lease.read(range)
        if (read.kind !== 'ready' || read.revision !== canonical.buffer.getRevision())
          return { kind: 'unready', path, headerPath, frame } as const
        const tokens =
          'toTokens' in read.result.tokens ? read.result.tokens.toTokens() : read.result.tokens
        const reference = {
          identity: {
            ...identity,
            document: canonical.analysis.documentId,
            revision: read.revision,
          },
          source: read.snapshot.materializeFullText(),
          runs: resolveTokenPaintRuns({
            source,
            tokens,
            viewportSelector,
          }),
          expected: 'colored' as const,
          configuredOwner,
        }
        return {
          kind: 'observed',
          path,
          headerPath,
          frame,
          reference,
          mismatch:
            retentionAcceptanceOwnerMismatch(
              {
                identity,
                configuredProviderConfiguration: configuredOwner.configuration,
                languageId: snapshot.languageId,
                theme: snapshot.theme,
                syntaxStatus: snapshot.syntaxStatus,
                initialHighlightStatus: snapshot.initialHighlightStatus,
                paintLayers: snapshot.paintLayers,
              },
              reference,
            ) ?? tokenPaintMismatch(frame, reference),
          metadata,
          publicCapture,
          syntaxStatus: snapshot.syntaxStatus,
          initialHighlightStatus: snapshot.initialHighlightStatus,
        } as const
      } finally {
        lease.dispose()
      }
    }),
  } as const
}

function isPendingReloadObservation(snapshot: {
  readonly paintLayers: unknown
  readonly syntaxStatus: string
  readonly initialHighlightStatus: string
}) {
  return (
    snapshot.paintLayers === null ||
    !['ready', 'plain'].includes(snapshot.syntaxStatus) ||
    snapshot.initialHighlightStatus === 'loading'
  )
}
