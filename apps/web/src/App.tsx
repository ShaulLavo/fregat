import { SessionNotificationCoordinator } from '@/features/chat-mode/components/sessions/session-notification-coordinator'
import { AppContent } from '@/components/app-content'
import { QueuedFollowUpDelivery } from '@/features/chat/components/requests/queued-follow-up-delivery'
import { ChatProviderSignInProvider } from '@/features/chat/providers/provider-sign-in-provider'
import { WorkspaceEditRecoveryDialog } from '@/features/editor/components/workspace-edit-recovery-dialog'

export function App() {
  return (
    <>
      <ChatProviderSignInProvider>
        <AppContent />
      </ChatProviderSignInProvider>
      <SessionNotificationCoordinator />
      <QueuedFollowUpDelivery />
      <WorkspaceEditRecoveryDialog />
    </>
  )
}
