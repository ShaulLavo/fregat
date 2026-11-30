import { use } from 'react'
import { ChatTransportContext } from '@/lib/chat-session/providers/transport-context'
import { requireContext } from '@/lib/errors/require-context'

export function useChatTransport() {
  const transport = use(ChatTransportContext)
  requireContext(transport, 'Chat transport requires ChatTransportProvider.')
  return transport
}
