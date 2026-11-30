import {
  createFocusRequestToken,
  type FocusTransitionOutcome,
} from '@workspace/client-core/commands/focus'
import type { WorkspaceEditHistoryResult } from '@workspace/contracts'
import { fileSystemKeys } from '@/lib/requests/query-keys'
import { isSavableEditorDocument } from '@/features/editor/utils/document/save'
import { sessionUndoAvailable, sessionRedoAvailable } from '@/features/chat-mode/state/session-undo'
import { settingsSelection } from '@/features/settings/state/selection'
import { documentKey } from '@/lib/documents/utils/identity'
import { activeTabDocument, sameTabContent } from '@/lib/documents/utils/tabs'
import {
  activeEditorContentForWorkbenchPanels,
  activeEditorTabForWorkbenchPanels,
} from '@/lib/workbench-layout/panels'
import { focusTargetById, type FocusService } from '@/lib/focus/state/service'
import { matchesActiveSurface } from '@/lib/focus/utils/active-surface'
import type { WorkspaceCommandRuntime, WorkspaceCommandSnapshot } from './runtime-types'

export function captureCommandSnapshot(runtime: WorkspaceCommandRuntime): WorkspaceCommandSnapshot {
  const state = runtime.workspace.getState()
  const settings = runtime.settings.readSnapshot()
  const workspaceEdit = runtime.workspaceEdits.getSnapshot()
  const activeTabContent = activeEditorContentForWorkbenchPanels(state.workbenchPanels)
  const activeTabId = activeEditorTabForWorkbenchPanels(state.workbenchPanels)?.id ?? null
  const activeDocument = activeTabContent
    ? activeTabDocument(
        activeTabContent,
        settingsSelection(runtime.documents.queryClient, activeTabId),
      )
    : null
  const liveDocument = activeDocument
    ? runtime.documents.store.getState().getLiveEditorDocument(documentKey(activeDocument))
    : null
  const workspaceMutable = runtime.workspaceEdits.canMutateWorkspace()
  const fileHistory = state.rootFolder
    ? runtime.documents.queryClient.getQueryData<WorkspaceEditHistoryResult>(
        fileSystemKeys.fileOperationHistory(state.rootFolder.path),
      )
    : undefined
  return {
    activeDocumentSavable: liveDocument ? isSavableEditorDocument(liveDocument) : false,
    activeTabContent,
    activeDocument,
    activeTabId,
    chatMode: state.uiMode === 'chat',
    chatModePanels: state.chatModePanels,
    diffViewMode: settings.diffViewMode,
    // Until the history has loaded the handler decides; it always reads the server's list first.
    fileOperationRedoable: workspaceMutable && (fileHistory?.redo.length ?? 1) > 0,
    fileOperationUndoable: workspaceMutable && (fileHistory?.undo.length ?? 1) > 0,
    rootPath: state.rootFolder?.path ?? null,
    sessionActionUndoable: sessionUndoAvailable(),
    sessionActionRedoable: sessionRedoAvailable(),
    uiMode: state.uiMode,
    wallpaperEnabled: settings.wallpaperEnabled,
    workbenchPanels: state.workbenchPanels,
    workspaceOpen: state.rootFolder !== null,
    workspaceEditRedoable: workspaceEdit.canRedo,
    workspaceEditUndoable: workspaceEdit.canUndo,
    workspaceMutable,
  }
}

export function openWorkspaceSettings(
  focus: FocusService,
  workspace: WorkspaceCommandRuntime['workspace'],
  editor: WorkspaceCommandRuntime['editor'],
  category?: string | null,
) {
  return {
    token: createFocusRequestToken(),
    completion: editor
      .openSettingsEditor(category)
      .then((result): FocusTransitionOutcome | Promise<FocusTransitionOutcome> => {
        if (result.status !== 'applied')
          return { status: 'rejected', reason: 'destination-invalid' }
        return focusOpenedSettings(focus, workspace).completion
      }),
  }
}

function focusOpenedSettings(focus: FocusService, workspace: WorkspaceCommandRuntime['workspace']) {
  if (workspace.getState().rootFolder === null)
    return focus.request(focusTargetById({ kind: 'settings-dialog' }))
  const activeTab = activeEditorTabForWorkbenchPanels(workspace.getState().workbenchPanels)
  if (!activeTab) {
    return focus.request({ isValid: () => false, kind: 'match', matches: () => false })
  }

  const layout = workspace.getState().uiMode
  const identity = { diffPath: null, layout, searchRoot: null, tabId: activeTab.id } as const
  return focus.request({
    isValid: () => activeSettingsSurfaceIsValid(workspace, activeTab, layout),
    kind: 'match',
    matches: (target) => matchesActiveSurface(target, identity),
  })
}

function activeSettingsSurfaceIsValid(
  workspace: WorkspaceCommandRuntime['workspace'],
  activeTab: NonNullable<ReturnType<typeof activeEditorTabForWorkbenchPanels>>,
  layout: WorkspaceCommandSnapshot['uiMode'],
) {
  const state = workspace.getState()
  const current = activeEditorTabForWorkbenchPanels(state.workbenchPanels)
  return (
    state.uiMode === layout &&
    current?.id === activeTab.id &&
    sameTabContent(current.content, activeTab.content)
  )
}
