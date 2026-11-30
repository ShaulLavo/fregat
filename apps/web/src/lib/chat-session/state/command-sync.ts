import { elapsedMs } from '@workspace/utils/timing'
import type { EnvironmentId, SessionId } from '@workspace/contracts'

import type { ChatTransport } from '@/lib/chat-session/transport/chat-transport'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'

import {
  chatSessionSnapshotSummary,
  createChatPipelineScope,
  logChatPipelineInfo,
  logChatPipelineWarn,
} from '@/lib/chat-session/utils/pipeline-logging'

export async function syncSessionProjectionAfterDispatch({
  transport,
  replayAfterSequence,
  sessionId,
  signal,
}: {
  transport: ChatTransport
  replayAfterSequence: number
  sessionId: SessionId
  signal?: AbortSignal
}) {
  const current = () => !signal?.aborted && !transport.signal.aborted && !transport.closed
  if (!current()) return
  const startedAt = performance.now()
  const scope = createChatPipelineScope('chat.dispatch.sync.summary', {
    replayAfterSequence,
    sessionId,
  })
  scope.increment('sync.startCount')

  try {
    const replayEvents = applyProjectionRead(
      () => transport.replayEvents({ afterSequence: Math.max(0, replayAfterSequence), sessionId }),
      (result) => {
        if (!current()) return
        applyReplaySyncResult(
          scope,
          useChatProjectionStore.getState(),
          transport.environmentId,
          result,
          replayAfterSequence,
        )
      },
    )
    const sessionDetailSnapshot = applyProjectionRead(
      () => transport.sessionDetailSnapshot(sessionId),
      (result) => {
        if (!current()) return
        applySnapshotSyncResult(
          scope,
          useChatProjectionStore.getState(),
          transport.environmentId,
          result,
        )
      },
    )
    const [replayStatus, snapshotStatus] = await Promise.all([replayEvents, sessionDetailSnapshot])
    if (current() && replayStatus === 'rejected' && snapshotStatus === 'rejected') {
      scope.warn('Session projection synchronization failed.', {
        sessionId,
        replayStatus,
        snapshotStatus,
      })
    }
  } finally {
    scope.end({ durationMs: elapsedMs(startedAt) })
  }
}

async function applyProjectionRead<T>(
  read: () => Promise<T>,
  apply: (result: PromiseSettledResult<T>) => void,
) {
  const result = await Promise.resolve()
    .then(read)
    .then<PromiseSettledResult<T>, PromiseSettledResult<T>>(
      (value) => ({ status: 'fulfilled', value }),
      (reason: unknown) => ({ status: 'rejected', reason }),
    )
  apply(result)
  return result.status
}

export function scheduleSessionProjectionSyncAfterDispatch({
  transport,
  replayAfterSequence,
  sessionId,
  signal,
}: {
  transport: ChatTransport
  replayAfterSequence: number
  sessionId: SessionId
  signal?: AbortSignal
}) {
  logChatPipelineInfo('chat.dispatch.sync.scheduled', {
    replayAfterSequence,
    sessionId,
  })

  void syncSessionProjectionAfterDispatch({
    transport,
    replayAfterSequence,
    sessionId,
    signal,
  }).catch((error: unknown) => {
    logChatPipelineWarn('chat.dispatch.sync.unhandled_failure', {
      error,
      sessionId,
    })
  })
}

function applyReplaySyncResult(
  scope: ReturnType<typeof createChatPipelineScope>,
  store: ReturnType<typeof useChatProjectionStore.getState>,
  environmentId: EnvironmentId,
  replay: PromiseSettledResult<Awaited<ReturnType<ChatTransport['replayEvents']>>>,
  replayAfterSequence: number,
) {
  if (replay.status !== 'fulfilled') {
    scope.increment('sync.replayFailedCount')
    scope.warn('Replay sync failed.', { error: replay.reason })
    scope.set({ replayStatus: replay.status })
    return
  }

  store.applyOrchestrationEvents(environmentId, replay.value.events)
  scope.increment('sync.replayAppliedCount')
  scope.increment('sync.replayEventCount', replay.value.events.length)
  scope.set({
    replay: {
      eventTypes: replay.value.events.map((event) => event.type),
      maxSequence: replay.value.events.at(-1)?.sequence ?? replayAfterSequence,
    },
    replayStatus: replay.status,
  })
}

function applySnapshotSyncResult(
  scope: ReturnType<typeof createChatPipelineScope>,
  store: ReturnType<typeof useChatProjectionStore.getState>,
  environmentId: EnvironmentId,
  snapshot: PromiseSettledResult<Awaited<ReturnType<ChatTransport['sessionDetailSnapshot']>>>,
) {
  if (snapshot.status !== 'fulfilled') {
    scope.increment('sync.snapshotFailedCount')
    scope.warn('Snapshot sync failed.', { error: snapshot.reason })
    scope.set({ snapshotStatus: snapshot.status })
    return
  }

  store.syncSessionDetailSnapshot(environmentId, snapshot.value)
  scope.increment('sync.snapshotAppliedCount')
  scope.set({
    snapshot: chatSessionSnapshotSummary(snapshot.value),
    snapshotStatus: snapshot.status,
  })
}
