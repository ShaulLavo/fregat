import {
  EDITOR_MINIMAP_FEATURE,
  type EditorMinimapDecoration,
  type EditorPlugin,
  type EditorViewContribution,
  type EditorViewContributionContext,
  type EditorViewContributionUpdateKind,
  type EditorViewSnapshot,
} from '@singapore-editor/dom'
import {
  diagnosticHighlightGroups,
  type LanguageServerDiagnosticHighlightLayer,
} from '@singapore-editor/lsp'
import { viewDocumentSnapshot } from '@singapore-editor/lsp/editor'

import { documentKey, settingsJsonDocument } from '@/lib/documents/utils/identity'
import { textSnapshotEqualsText } from '@/lib/editor-documents/text-snapshot-equality'
import { settingsEditorDiagnostics } from '@/features/settings/utils/diagnostics'
import type { SettingsDiagnosticsSource } from '@/features/settings/state/diagnostics-source'

const PLUGIN_NAME = 'platform.settings-diagnostics'
const HIGHLIGHT_NAMESPACE = 'settings-diagnostics'
const MINIMAP_SOURCE_ID = 'platform.settings.diagnostics'

const DIAGNOSTIC_LAYERS: readonly LanguageServerDiagnosticHighlightLayer[] = [
  'error',
  'warning',
  'information',
  'hint',
  'deprecated',
  'unnecessary',
]

const LAYER_STYLES: Readonly<
  Record<
    LanguageServerDiagnosticHighlightLayer,
    Parameters<EditorViewContributionContext['setRangeHighlight']>[2]
  >
> = {
  error: { textDecoration: 'underline wavy var(--editor-diagnostic-error, #f14c4c)' },
  warning: { textDecoration: 'underline wavy var(--editor-diagnostic-warning, #cca700)' },
  information: { textDecoration: 'underline wavy var(--editor-diagnostic-info, #3794ff)' },
  hint: {
    textDecoration: 'underline dotted var(--editor-diagnostic-hint, rgba(238, 238, 238, 0.7))',
  },
  deprecated: { textDecoration: 'line-through' },
  unnecessary: { overlay: { dim: 0.65 } },
}

const MINIMAP_SEVERITY_COLOR: Readonly<
  Record<number, { readonly color: string; readonly zIndex: number }>
> = {
  1: { color: 'var(--editor-diagnostic-error, #f14c4c)', zIndex: 40 },
  2: { color: 'var(--editor-diagnostic-warning, #cca700)', zIndex: 30 },
  3: { color: 'var(--editor-diagnostic-info, #3794ff)', zIndex: 20 },
  4: { color: 'var(--editor-diagnostic-hint, rgba(238, 238, 238, 0.7))', zIndex: 10 },
}

export function createSettingsDiagnosticsPlugin(source: SettingsDiagnosticsSource): EditorPlugin {
  return {
    name: PLUGIN_NAME,
    activate: (context) =>
      context.registerViewContribution({
        createContribution: (contributionContext) =>
          new SettingsDiagnosticsContribution(contributionContext, source),
      }),
  }
}

function clampLineNumber(lineNumber: number, lineCount: number): number {
  return Math.max(1, Math.min(lineCount, lineNumber))
}

function minimapDecorationsForDiagnostics(
  lineCount: number,
  diagnostics: ReturnType<typeof settingsEditorDiagnostics>,
): readonly EditorMinimapDecoration[] {
  if (lineCount <= 0 || diagnostics.length === 0) return []
  return diagnostics.map((diagnostic) => {
    const startLineNumber = clampLineNumber(diagnostic.range.start.line + 1, lineCount)
    const rawEnd =
      diagnostic.range.end.line > diagnostic.range.start.line &&
      diagnostic.range.end.character === 0
        ? diagnostic.range.end.line
        : diagnostic.range.end.line + 1
    const endLineNumber = Math.max(startLineNumber, clampLineNumber(rawEnd, lineCount))
    const meta = MINIMAP_SEVERITY_COLOR[diagnostic.severity ?? 1] ?? MINIMAP_SEVERITY_COLOR[1]!
    return {
      startLineNumber,
      startColumn: 1,
      endLineNumber,
      endColumn: 1,
      color: meta.color,
      position: 'inline',
      zIndex: meta.zIndex,
    }
  })
}

class SettingsDiagnosticsContribution implements EditorViewContribution {
  readonly inputs = ['content'] as const
  private readonly highlightNames: Readonly<Record<LanguageServerDiagnosticHighlightLayer, string>>
  private readonly unsubscribe: () => void

  constructor(
    private readonly context: EditorViewContributionContext,
    private readonly source: SettingsDiagnosticsSource,
  ) {
    this.highlightNames = {
      error: `${context.highlightPrefix}-${HIGHLIGHT_NAMESPACE}-error`,
      warning: `${context.highlightPrefix}-${HIGHLIGHT_NAMESPACE}-warning`,
      information: `${context.highlightPrefix}-${HIGHLIGHT_NAMESPACE}-information`,
      hint: `${context.highlightPrefix}-${HIGHLIGHT_NAMESPACE}-hint`,
      deprecated: `${context.highlightPrefix}-${HIGHLIGHT_NAMESPACE}-deprecated`,
      unnecessary: `${context.highlightPrefix}-${HIGHLIGHT_NAMESPACE}-unnecessary`,
    }
    this.unsubscribe = source.subscribe(() => this.render(context.getSnapshot()))
  }

  update(snapshot: EditorViewSnapshot, kind: EditorViewContributionUpdateKind): void {
    if (kind === 'clear') {
      this.clear()
      return
    }
    this.render(snapshot)
  }

  dispose(): void {
    this.unsubscribe()
    this.clear()
  }

  private clear(): void {
    this.context.getFeature(EDITOR_MINIMAP_FEATURE)?.clearDecorations(MINIMAP_SOURCE_ID)
    for (const layer of DIAGNOSTIC_LAYERS) {
      this.context.clearRangeHighlight(this.highlightNames[layer])
    }
  }

  private render(editor: EditorViewSnapshot): void {
    const snapshot = this.source.getSnapshot()
    const documentId = documentKey(settingsJsonDocument(snapshot.target))
    // The defaults document is generated, so nothing in it can be a diagnostic.
    if (snapshot.target === 'default' || !snapshot.file || editor.documentId !== documentId) {
      this.clear()
      return
    }
    if (!textSnapshotEqualsText(editor.textSnapshot, snapshot.file.text)) {
      this.clear()
      return
    }

    const diagnostics = settingsEditorDiagnostics(
      snapshot.target,
      snapshot.file,
      snapshot.diagnostics,
    )
    const groups = diagnosticHighlightGroups(viewDocumentSnapshot(editor), diagnostics)
    for (const layer of DIAGNOSTIC_LAYERS) {
      this.context.setRangeHighlight(this.highlightNames[layer], groups[layer], LAYER_STYLES[layer])
    }
    this.context
      .getFeature(EDITOR_MINIMAP_FEATURE)
      ?.setDecorations(
        MINIMAP_SOURCE_ID,
        minimapDecorationsForDiagnostics(editor.lineCount, diagnostics),
      )
  }
}
