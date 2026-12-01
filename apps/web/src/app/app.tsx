import { ProductUi } from '@/app/product-ui'
import { SessionNotificationCoordinator } from '@/features/chat-mode/components/session-notification-coordinator'
import { AppRuntimeContent } from '@/app/app-runtime-content'
import { QueuedFollowUpDelivery } from '@/features/chat/components/timeline/queued-follow-up-delivery'
import { ChatProviderSignInProvider } from '@/features/chat/components/providers/provider-sign-in-provider'

export function App() {
  return (
    <ProductUi>
      <ChatProviderSignInProvider>
        <AppRuntimeContent />
      </ChatProviderSignInProvider>
      <SessionNotificationCoordinator />
      <QueuedFollowUpDelivery />
    </ProductUi>
  )
}
