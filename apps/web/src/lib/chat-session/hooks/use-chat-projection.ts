import type { ChatProjectionSlice } from '@workspace/client-core/chat/types'
import type { EnvironmentId } from '@workspace/contracts'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'

export function useChatProjection<T>(
  environmentId: EnvironmentId,
  selector: (slice: ChatProjectionSlice) => T,
): T {
  return useChatProjectionStore((state) =>
    selector(selectChatProjectionSlice(state, environmentId)),
  )
}
