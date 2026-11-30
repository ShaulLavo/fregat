import { useEffect, useState } from 'react'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import {
  CONNECTING_STATE,
  subscribeChatShell,
  type ChatShellSubscriptionState,
} from '@/lib/chat-session/state/shell-subscription'

export type { ChatShellSubscriptionState } from '@/lib/chat-session/state/shell-subscription'

export function useChatShellSubscription(
  transport: ChatSessionRuntime,
): ChatShellSubscriptionState {
  const [state, setState] = useState<ChatShellSubscriptionState>(CONNECTING_STATE)
  useEffect(() => subscribeChatShell(transport, setState), [transport])
  return state
}
