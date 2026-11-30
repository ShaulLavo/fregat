import { useEnvironmentId } from '@/lib/environments/hooks/use-environment-id'
import type { ChatProjectionSlice } from '@workspace/client-core/chat/types'
import { useChatProjection } from '@/lib/chat-session/hooks/use-chat-projection'

export function useActiveChatProjection<T>(selector: (slice: ChatProjectionSlice) => T): T {
  return useChatProjection(useEnvironmentId(), selector)
}
