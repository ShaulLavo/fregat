import { QueryObserver, type QueryClient } from '@tanstack/query-core'
import type {
  EnvironmentId,
  OrchestrationSessionDetailPageResult,
  OrchestrationSessionTimelinePage,
  OrchestrationTimelineCursor,
  OrchestrationWsSessionDetailPageInput,
  SessionId,
} from '@workspace/contracts'
import { chatSessionEarlierPageInput, selectChatSessionHasEarlier } from './selectors'
import type { ChatProjectionSlice } from './types'

export type EarlierPageObserver = QueryObserver<OrchestrationSessionDetailPageResult>

type PageIdentity = {
  readonly environmentId: EnvironmentId
  readonly lifetime: string
  readonly connectionIncarnation: number
  readonly generation: number
  readonly historyGeneration: number
  readonly input: OrchestrationWsSessionDetailPageInput
}

type EarlierPageHost = {
  readonly environmentId: EnvironmentId
  readonly queryClient: QueryClient
  readonly projection: () => ChatProjectionSlice
  readonly connectionIncarnation: () => number
  readonly read: (
    input: OrchestrationWsSessionDetailPageInput,
  ) => Promise<OrchestrationSessionDetailPageResult>
  readonly prepend: (
    page: OrchestrationSessionTimelinePage,
    requestedBefore: OrchestrationTimelineCursor | null,
  ) => void
  readonly onHistoryChanged?: (sessionId: SessionId, nextGeneration: number) => void
  readonly onError?: (error: unknown, sessionId: SessionId) => void
}

export function earlierPageQueryOptions(identity: PageIdentity, read: EarlierPageHost['read']) {
  return {
    queryKey: [
      'chat',
      'earlier-page',
      identity.environmentId,
      identity.lifetime,
      identity.input.sessionId,
      identity.connectionIncarnation,
      identity.generation,
      identity.historyGeneration,
      identity.input.before ?? null,
    ] as const,
    queryFn: () => read(identity.input),
    meta: {
      connectionIncarnation: identity.connectionIncarnation,
      generation: identity.generation,
      historyGeneration: identity.historyGeneration,
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
  }
}

export function createSessionEarlierPages(host: EarlierPageHost) {
  const lifetime = globalThis.crypto.randomUUID()
  const prefix = ['chat', 'earlier-page', host.environmentId, lifetime] as const
  const observers = new Map<SessionId | null, EarlierPageObserver>()
  let generation = 0
  let disposed = false

  function idleOptions(sessionId: SessionId | null) {
    const idlePrefix: readonly (string | number | null)[] = prefix
    return { queryKey: idlePrefix.concat(sessionId, generation, 'idle'), enabled: false, gcTime: 0 }
  }

  function observer(sessionId: SessionId | null) {
    const existing = observers.get(sessionId)
    if (existing) return existing
    const created = new QueryObserver<OrchestrationSessionDetailPageResult>(
      host.queryClient,
      idleOptions(sessionId),
    )
    created.subscribe(() => {})
    observers.set(sessionId, created)
    return created
  }

  function current(identity: PageIdentity) {
    if (disposed || generation !== identity.generation) return false
    if (host.connectionIncarnation() !== identity.connectionIncarnation) return false
    return (
      (host.projection().sessionHistoryGenerationById[identity.input.sessionId] ?? 0) ===
      identity.historyGeneration
    )
  }

  async function acquire(identity: PageIdentity) {
    try {
      const result = await host.read(identity.input)
      if (!current(identity)) return result
      if (result.status === 'history-changed') {
        host.onHistoryChanged?.(identity.input.sessionId, result.historyGeneration)
        return result
      }
      host.prepend(result.page, identity.input.before ?? null)
      return result
    } catch (error) {
      if (current(identity)) host.onError?.(error, identity.input.sessionId)
      throw error
    }
  }

  async function load(sessionId: SessionId) {
    const projection = host.projection()
    if (disposed || !selectChatSessionHasEarlier(projection, sessionId)) return false
    const active = observer(sessionId)
    const identity: PageIdentity = {
      environmentId: host.environmentId,
      lifetime,
      connectionIncarnation: host.connectionIncarnation(),
      generation,
      historyGeneration: projection.sessionHistoryGenerationById[sessionId] ?? 0,
      input: chatSessionEarlierPageInput(projection, sessionId),
    }
    const pending =
      active.getCurrentResult().isFetching &&
      active.options.meta?.generation === generation &&
      active.options.meta?.connectionIncarnation === identity.connectionIncarnation &&
      active.options.meta?.historyGeneration === identity.historyGeneration
    const options = pending
      ? active.options
      : earlierPageQueryOptions(identity, () => acquire(identity))
    if (!pending) active.setOptions({ ...options, enabled: false })
    let result: OrchestrationSessionDetailPageResult
    try {
      result = await host.queryClient.query(options)
    } catch {
      return false
    }
    if (active.options.queryKey === options.queryKey) active.setOptions(idleOptions(sessionId))
    return result.status === 'ok' && current(identity)
  }

  function resetSession(sessionId: SessionId) {
    host.queryClient.removeQueries({
      queryKey: (prefix as readonly unknown[]).concat([sessionId]),
    })
    const active = observers.get(sessionId)
    if (active) active.setOptions(idleOptions(sessionId))
  }

  function reset() {
    generation += 1
    host.queryClient.removeQueries({ queryKey: prefix })
    for (const [sessionId, active] of observers) active.setOptions(idleOptions(sessionId))
  }

  return {
    observer,
    load,
    resetSession,
    reset,
    dispose() {
      if (disposed) return
      disposed = true
      reset()
      for (const active of observers.values()) active.destroy()
      host.queryClient.removeQueries({ queryKey: prefix })
    },
  }
}

export type SessionEarlierPages = ReturnType<typeof createSessionEarlierPages>
