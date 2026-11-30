import type { ReactNode } from 'react'
import { ComposerRootsContext } from '@/lib/chat-session/composer-attach/providers/roots-context'
import { ProjectDeleteDialog } from '@/features/chat-mode/components/lifecycle/project-delete-dialog'
import { ProjectRenameDialog } from '@/features/chat-mode/components/lifecycle/project-rename-dialog'
import { ChatRailOrderProvider } from '@/features/chat-mode/components/rail/rail-order-provider'
import { useSessionController } from '@/features/chat-mode/hooks/use-session-controller'
import { ChatModeSessionContext } from '@/features/chat-mode/providers/session-context'

export function ChatModeSessionController({
  children,
  editorRootPath,
}: {
  readonly children: ReactNode
  /** Where the editor currently is. Chat follows it only until a project is activated. */
  readonly editorRootPath: string
}) {
  const { rootPath, session } = useSessionController(editorRootPath)
  return (
    <ChatModeSessionContext value={session}>
      {/* The editor addresses captures by its own root; a linked worktree's composer takes them. */}
      <ComposerRootsContext value={[rootPath, editorRootPath]}>
        {/* Inside the session context, which is where the dispatching transport
            lives, and above the rail, which is the only surface that reorders. */}
        <ChatRailOrderProvider>{children}</ChatRailOrderProvider>
      </ComposerRootsContext>
      <ProjectDeleteDialog />
      <ProjectRenameDialog />
    </ChatModeSessionContext>
  )
}
