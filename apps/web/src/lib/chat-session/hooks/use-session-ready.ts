import { useEffect } from 'react'
import { useStore } from 'zustand'
import type { SessionId } from '@workspace/contracts'
import { IDLE_SESSION_DETAIL_SYNC } from '@workspace/client-core/chat/owner'
import {
  selectChatProjectionSlice,
  useChatProjectionStore,
} from '@/lib/chat-session/state/chat-projection-store'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'

/** Starts the selected conversation's stream interest before either host replaces its shown conversation. */
export function useSessionReady(transport: ChatSessionRuntime, sessionId: SessionId | null) {
  const detailSynced = useChatProjectionStore(
    (state) =>
      sessionId !== null &&
      selectChatProjectionSlice(state, transport.environmentId).sessionById[sessionId]
        ?.detailSynced === true,
  )
  const connectionFailed = useStore(transport.store, (state) => {
    const sync = sessionId
      ? (state.detailSyncBySessionId[sessionId] ?? IDLE_SESSION_DETAIL_SYNC)
      : IDLE_SESSION_DETAIL_SYNC
    return sync.status === 'blocked' || sync.attempt > 0
  })
  useEffect(() => {
    if (!sessionId || transport.closed) return
    return transport.retainSessionDetail(sessionId)
  }, [transport, sessionId])
  // A failed stream must reveal its own connection notice so a hold cannot hide the failure.
  return sessionId === null || detailSynced || connectionFailed || transport.closed
}
