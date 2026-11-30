import { ChatTransportProvider } from '@/lib/chat-session/providers/transport-provider'
import { ChatSidePanelContent } from '@/features/chat/components/side-panel-content'

export function ChatSidePanel({ rootPath }: { readonly rootPath: string }) {
  return (
    <ChatTransportProvider>
      <ChatSidePanelContent rootPath={rootPath} />
    </ChatTransportProvider>
  )
}
