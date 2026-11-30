import { EMPTY_GIT_FILES } from '@/features/workspace/utils/tab-model'
import { ChatModeLayout } from '@/features/chat-mode/components/layout'
import { ChatModeSessionProvider } from '@/features/chat-mode/components/session-provider'
import { useEditorConflictState } from '@/features/editor/state/conflict-state'
import { useEditorWorkspaceState } from '@/features/editor/state/workspace-state'
import { useStatus } from '@/features/git/hooks/use-status'
import { ChatConversationStage } from '@/app/chat-conversation-stage'
import { ChatStageHeader } from '@/app/chat-stage-header'
import { ChatModeToolPane } from '@/app/chat-mode-tool-pane'
import { ChatModeRail } from '@/app/chat-mode-rail'

export function ChatModeSurfaceView({ rootPath }: { readonly rootPath: string }) {
  const conflicts = useEditorConflictState((state) => state.conflicts)
  const gitStatus = useStatus(rootPath)
  const gitFiles = gitStatus.data?.files ?? EMPTY_GIT_FILES
  const panels = useEditorWorkspaceState((state) => state.chatModePanels)
  const workbenchPanels = useEditorWorkspaceState((state) => state.workbenchPanels)

  return (
    <ChatModeSessionProvider editorRootPath={rootPath}>
      <ChatModeLayout
        panels={panels}
        rail={<ChatModeRail />}
        stage={<ChatConversationStage Header={ChatStageHeader} />}
        tools={
          <ChatModeToolPane
            conflicts={conflicts}
            gitFiles={gitFiles}
            rootPath={rootPath}
            tab={panels.activeToolTab}
            workbenchPanels={workbenchPanels}
          />
        }
      />
    </ChatModeSessionProvider>
  )
}
