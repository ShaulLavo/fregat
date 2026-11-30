import { activeEnvironmentId } from '@/lib/environments/state/domain'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'

export function activeChatProjection() {
  return selectChatProjectionSlice(useChatProjectionStore.getState(), activeEnvironmentId())
}
