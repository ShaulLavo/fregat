import { useEffect } from 'react'
import { useStore } from 'zustand'
import type { ChatConnectionState } from '@workspace/client-core/chat/owner'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

export type ChatShellSubscriptionState = ChatConnectionState

export function useChatShellSubscription(
  transport: ChatSessionRuntime,
): ChatShellSubscriptionState {
  const phase = useStore(transport.store, (state) =>
    state.phase === 'idle' ? 'connecting' : state.phase,
  )
  const attempt = useStore(transport.store, (state) => state.attempt)
  const error = useStore(transport.store, (state) => state.connectionError)

  useEffect(() => {
    if (!transport.closed) transport.start()
  }, [transport])

  return { attempt, error, phase }
}
