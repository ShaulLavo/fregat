import type { EditorPreparedTagValue } from '@singapore-editor/core/editor'

import { editorSyntaxColors } from '@/features/editor/state/language/syntax-highlighting'
import { languageIdForFilePath } from '@/lib/files/file-language'

export type EditorPreparedEnvironment = {
  readonly appliedThemeContentHash: string | null
  readonly appliedThemeId: string | null
  readonly selectedThemeId: string
  readonly analysisLimitMiCodeUnits: number
  readonly syntaxHighlightingEnabled: boolean
  readonly tabSize: number
}

export type EditorPreparedDocumentTags = {
  readonly documentConfigurationTag: readonly EditorPreparedTagValue[]
  readonly highlighterConfigurationTag: readonly EditorPreparedTagValue[]
  readonly structuralConfigurationTag: readonly EditorPreparedTagValue[]
}

export function editorPreparedDocumentTags(
  path: string,
  environment: Omit<EditorPreparedEnvironment, 'tabSize' | 'analysisLimitMiCodeUnits'>,
  analysisAllowed: boolean,
  languageId = languageIdForFilePath(path),
): EditorPreparedDocumentTags {
  const source =
    environment.syntaxHighlightingEnabled && analysisAllowed
      ? editorSyntaxColors(environment.selectedThemeId, languageId)
      : 'disabled'
  const captures = languageId === 'markdown'
  return {
    documentConfigurationTag: ['platform-editor', languageId, source, analysisAllowed],
    highlighterConfigurationTag: [
      'platform-shiki',
      source,
      environment.appliedThemeId,
      environment.appliedThemeContentHash,
      environment.selectedThemeId,
    ],
    structuralConfigurationTag: ['platform-tree-sitter', source, captures],
  }
}
