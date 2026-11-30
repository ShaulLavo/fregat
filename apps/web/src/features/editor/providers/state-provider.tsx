import { useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react'

import { useLanguageCensus } from '@/features/editor/hooks/use-language-census'
import { useEditorColorTheme } from '@/lib/appearance/editor-theme/hooks/use-editor-color-theme'
import { useLanguageServerMatchConfiguration } from '@/features/editor/state/language/language-server-match-context'
import { MountedEditorProvider } from '@/features/editor/providers/mounted-editor-provider'
import { EditorRuntimeContext } from '@/features/editor/state/runtime-context'
import { WorkspaceEditProvider } from '@/features/editor/providers/workspace-edit-provider'
import { EditorConflictStateContext } from '@/features/editor/state/conflict-state'
import { EditorDocumentStateContext } from '@/features/editor/state/document/document-state'
import type { EditorRuntime } from '@/features/editor/state/runtime'
import { EditorUiStateContext } from '@/features/editor/state/ui-state'
import { EditorWorkspaceStateContext } from '@/lib/workbench-layout/workspace-store'
import { languageServerMatchQueryOptions } from '@/features/editor/utils/language/language-server-match-query'
import { createPlatformFileOpenPreparer } from '@/features/editor/state/document/prepared-document'
import { useSettingValue } from '@/hooks/use-setting-value'
import { FileOpenIntentProvider } from '@/lib/file-open-intent/providers/context'

export function EditorStateProvider({
  children,
  runtime,
}: {
  readonly children: ReactNode
  readonly runtime: EditorRuntime
}) {
  useLanguageCensus(runtime)
  const { appliedThemeContentHash, appliedThemeId, selectedThemeId } = useEditorColorTheme()
  const syntaxHighlightingEnabled = useSettingValue('editor.syntaxHighlighting.enabled')
  const analysisLimitMiCodeUnits = useSettingValue('editor.largeFile.analysisLimitMiCodeUnits')
  const tabSize = useSettingValue('editor.tabSize')
  const languageServerMatchConfiguration = useLanguageServerMatchConfiguration()
  const { fileOpenIntentOwner, queryClient } = runtime
  const service = fileOpenIntentOwner.service
  const preparationIdentity = useSyncExternalStore(
    service.subscribePreparationIdentity,
    service.getPreparationIdentity,
  )
  const fileOpenIntent = { service, preparationIdentity, previewSource: runtime.previewSource }

  useLayoutEffect(() => {
    runtime.languageServerDocuments.setLimit(analysisLimitMiCodeUnits)
    fileOpenIntentOwner.setEnvironment(
      createPlatformFileOpenPreparer({
        appliedThemeContentHash,
        appliedThemeId,
        selectedThemeId,
        syntaxHighlightingEnabled,
        analysisLimitMiCodeUnits,
        tabSize,
      }),
    )
  }, [
    appliedThemeContentHash,
    appliedThemeId,
    fileOpenIntentOwner,
    runtime,
    selectedThemeId,
    syntaxHighlightingEnabled,
    analysisLimitMiCodeUnits,
    tabSize,
  ])

  useLayoutEffect(() => {
    runtime.languageServerDocuments.configure(languageServerMatchConfiguration.generation)
    fileOpenIntentOwner.setRelatedPrefetch((rootPath, path) =>
      queryClient
        .query(languageServerMatchQueryOptions(rootPath, path, languageServerMatchConfiguration))
        .then(() => undefined)
        .catch(() => undefined),
    )
  }, [fileOpenIntentOwner, languageServerMatchConfiguration, queryClient, runtime])

  return (
    <EditorRuntimeContext value={runtime}>
      <EditorWorkspaceStateContext value={runtime.workspaceStore}>
        <EditorConflictStateContext value={runtime.conflictStore}>
          <EditorDocumentStateContext value={runtime.documentStore}>
            <EditorUiStateContext value={runtime.uiStore}>
              <FileOpenIntentProvider value={fileOpenIntent}>
                <MountedEditorProvider registry={runtime.mountedEditors}>
                  <WorkspaceEditProvider
                    host={runtime.workspaceEditHost}
                    service={runtime.workspaceEditService}
                  >
                    {children}
                  </WorkspaceEditProvider>
                </MountedEditorProvider>
              </FileOpenIntentProvider>
            </EditorUiStateContext>
          </EditorDocumentStateContext>
        </EditorConflictStateContext>
      </EditorWorkspaceStateContext>
    </EditorRuntimeContext>
  )
}
