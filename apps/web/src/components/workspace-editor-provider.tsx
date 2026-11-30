import { presentFilesystemConflict } from '@/features/workspace/components/filesystem-conflict-toast'
import { WorkspaceConflictNotificationContext } from '@/features/workspace/state/conflict-notification-context'
import { EditorSpellingSettingsContext } from '@/features/editor/state/spelling-settings-context'
import { useSettingsActions } from '@/features/settings/hooks/use-settings-actions'
import { DeferredSettingsPage } from '@/features/settings/components/deferred-page'
import { useSettingsJsonDocument } from '@/features/settings/hooks/use-settings-json-document'
import { SearchPane } from '@/features/workspace/components/search-pane'
import {
  EditorTabSurfacesContext,
  type SettingsTabSurfaceProps,
} from '@/features/workbench/state/editor-tab-surfaces'
import { SearchDocumentSourceContext } from '@/features/search/state/document-source'
import type { ReactNode } from 'react'
import { EditorStateProvider } from '@/features/editor/providers/state-provider'
import { SearchBufferStateContext } from '@/features/search/state/buffer-state'
import type { WorkspaceEditorRuntime } from '@/state/workspace-editor-runtime'

export function WorkspaceEditorProvider({
  children,
  runtime,
}: {
  readonly children: ReactNode
  readonly runtime: WorkspaceEditorRuntime
}) {
  const { setSpellingWord } = useSettingsActions()
  return (
    <SearchBufferStateContext value={runtime.searchBufferStore}>
      <SearchDocumentSourceContext value={runtime.documentStore}>
        <EditorTabSurfacesContext value={editorTabSurfaces}>
          <EditorSpellingSettingsContext
            value={(word, target) => {
              setSpellingWord(word, true, target)
            }}
          >
            <WorkspaceConflictNotificationContext value={presentFilesystemConflict}>
              <EditorStateProvider runtime={runtime}>{children}</EditorStateProvider>
            </WorkspaceConflictNotificationContext>
          </EditorSpellingSettingsContext>
        </EditorTabSurfacesContext>
      </SearchDocumentSourceContext>
    </SearchBufferStateContext>
  )
}

const editorTabSurfaces = { Settings: SettingsTabSurface, Search: SearchPane }

function SettingsTabSurface(props: SettingsTabSurfaceProps) {
  useSettingsJsonDocument(props.tabId)
  return <DeferredSettingsPage {...props} />
}
