import type { QueryClient } from '@tanstack/query-core'
import {
  chatCommandSummary,
  errorStringField,
  isOrchestrationShellScopeFrame,
  type ClientOrchestrationCommand,
  type ConnectionError,
  type EnvironmentId,
  type OrchestrationDispatchResult,
  type OrchestrationRewindOutcome,
  type OrchestrationSessionCheckpointsResult,
  type OrchestrationSessionDetailSnapshot,
  type OrchestrationSessionInterest,
  type OrchestrationShellSnapshot,
  type OrchestrationStreamFrame,
  type SessionId,
  type CommandId,
} from '@workspace/contracts'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type { Client } from '../transport/client'
import type { OrchestrationRpcClient } from '../transport/orchestration-rpc-client'
import type { OrchestrationMultiplexedStreamHandle } from '../transport/streams'
import { createOrchestrationRpcClosedError } from '../transport/structured-errors'
import {
  MAX_CACHED_SESSION_DETAIL_SUBSCRIPTIONS,
  SESSION_DETAIL_SUBSCRIPTION_IDLE_EVICTION_MS,
} from './cache-constants'
import {
  createSessionEarlierPages,
  type EarlierPageObserver,
  type SessionEarlierPages,
} from './earlier-pages'
import { selectChatSessionHasEarlier } from './selectors'
import { createInitialChatProjectionSlice, type ChatProjectionSlice } from './types'
import {
  applyChatProjectionStreamFrame,
  prependChatProjectionSessionDetailPage,
  sessionDeltaHasMissingMessageAppendTarget,
  syncChatProjectionSessionDetailSnapshot,
  syncChatProjectionShellSnapshot,
} from './writers'

export type ChatConnectionPhase =
  | 'idle'
  | 'connecting'
  | 'reconnecting'
  | 'live'
  | 'offline'
  | 'blocked'

export type ChatConnectionState = {
  readonly attempt: number
  readonly error: ConnectionError | null
  readonly phase: ChatConnectionPhase
}

export type SessionDetailSyncStatus = 'blocked' | 'connecting' | 'idle' | 'live' | 'reconnecting'

export type SessionDetailSyncState = {
  readonly attempt: number
  readonly error: string | null
  readonly status: SessionDetailSyncStatus
}

export const IDLE_SESSION_DETAIL_SYNC: SessionDetailSyncState = {
  attempt: 0,
  error: null,
  status: 'idle',
}

export type ChatWakeSource = {
  readonly stop: () => void
  readonly wait: (delayMs: number | null) => Promise<boolean>
}

export type ChatOwnerSnapshot = {
  readonly projection: ChatProjectionSlice
  readonly phase: ChatConnectionPhase
  readonly attempt: number
  readonly connectionError: ConnectionError | null
  readonly detailSyncBySessionId: Readonly<Record<SessionId, SessionDetailSyncState>>
  readonly selectedSessionId: SessionId | null
  readonly status: 'loading' | 'ready' | 'failed'
  readonly detailLoading: boolean
  readonly loadingEarlier: boolean
  readonly error: string | null
  readonly pendingCommands: number
}

export type ChatOwnerOptions = {
  readonly client: Client
  readonly environmentId: EnvironmentId
  readonly queryClient: QueryClient
  readonly rpc: OrchestrationRpcClient
  readonly initialProjection?: ChatProjectionSlice
  readonly awaitDispatchFence?: boolean
  readonly detailIdleGraceMs?: number
  readonly maxRetainedDetails?: number
  readonly isOnline?: () => boolean
  readonly createWakeSource?: () => ChatWakeSource
  readonly toConnectionError?: (error: unknown, fallback: string) => ConnectionError
  readonly onPhaseChange?: (state: ChatConnectionState) => void
  readonly onResetSessions?: (sessionIds: readonly SessionId[]) => void
  readonly onProjectionChange?: (projection: ChatProjectionSlice) => void
  readonly onDispose?: () => void
  readonly record?: (event: Record<string, unknown>) => void
}

export interface ChatOwner {
  readonly environmentId: EnvironmentId
  readonly store: StoreApi<ChatOwnerSnapshot>
  readonly closed: boolean
  readonly signal: AbortSignal
  readonly getSnapshot: () => ChatOwnerSnapshot
  readonly subscribe: (listener: () => void) => () => void
  start(): void
  readonly clearError: () => void
  refresh(): Promise<void>
  readonly retainSessionDetail: (sessionId: SessionId) => () => void
  selectSession(sessionId: SessionId | null): void
  readonly dispatchCommand: (
    command: ClientOrchestrationCommand,
  ) => Promise<OrchestrationDispatchResult>
  readonly dispatch: (command: ClientOrchestrationCommand) => Promise<OrchestrationDispatchResult>
  readonly loadEarlierPage: (sessionId: SessionId) => Promise<boolean>
  loadEarlier(): Promise<boolean>
  readonly earlierPageObserver: (sessionId: SessionId | null) => EarlierPageObserver
  loadSessionCheckpoints(
    sessionId: SessionId,
    beforeTurnCount?: number | null,
    limit?: number,
  ): Promise<OrchestrationSessionCheckpointsResult>
  awaitRewind(
    sessionId: SessionId,
    commandId: CommandId,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<OrchestrationRewindOutcome | null>
  readTranscriptMarkdown(sessionId: SessionId): Promise<string>
  syncShellSnapshot(snapshot: OrchestrationShellSnapshot): void
  syncSessionDetailSnapshot(snapshot: OrchestrationSessionDetailSnapshot): void
  applyStreamFrame(frame: OrchestrationStreamFrame): void
  readonly close: () => void
  dispose(): void
}

type ActiveSessionInterest = {
  readonly sessionId: SessionId
  interestGeneration: number
  refCount: number
  lastReleasedAt: number | null
  evictionTimer: ReturnType<typeof setTimeout> | null
}

type FenceWaiter = {
  readonly targetSequence: number
  readonly sessionIds: readonly SessionId[]
  readonly resolve: () => void
}

export const STREAM_RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000] as const
const PUBLICATION_FENCE_TIMEOUT_MS = 5_000
const REWIND_FALLBACK_POLL_MS = 1_500
const REWIND_DEFAULT_TIMEOUT_MS = 60_000

export function createChatOwner(options: ChatOwnerOptions): ChatOwner {
  const impl = new ChatOwnerImpl(options)
  // Plain object facade keeps all methods/getters own & enumerable so object spread works in wrappers/tests.
  return {
    environmentId: impl.environmentId,
    store: impl.store,
    get closed() {
      return impl.closed
    },
    get signal() {
      return impl.signal
    },
    getSnapshot: impl.getSnapshot,
    subscribe: impl.subscribe,
    start: () => impl.start(),
    clearError: impl.clearError,
    refresh: () => impl.refresh(),
    retainSessionDetail: impl.retainSessionDetail,
    selectSession: (sessionId) => impl.selectSession(sessionId),
    dispatchCommand: impl.dispatchCommand,
    dispatch: impl.dispatch,
    loadEarlierPage: impl.loadEarlierPage,
    loadEarlier: () => impl.loadEarlier(),
    earlierPageObserver: impl.earlierPageObserver,
    loadSessionCheckpoints: (sessionId, beforeTurnCount, limit) =>
      impl.loadSessionCheckpoints(sessionId, beforeTurnCount, limit),
    awaitRewind: (sessionId, commandId, opts) => impl.awaitRewind(sessionId, commandId, opts),
    readTranscriptMarkdown: (sessionId) => impl.readTranscriptMarkdown(sessionId),
    syncShellSnapshot: (snapshot) => impl.syncShellSnapshot(snapshot),
    syncSessionDetailSnapshot: (snapshot) => impl.syncSessionDetailSnapshot(snapshot),
    applyStreamFrame: (frame) => impl.applyStreamFrame(frame),
    close: impl.close,
    dispose: () => impl.dispose(),
  }
}

class ChatOwnerImpl implements ChatOwner {
  readonly environmentId: EnvironmentId
  private readonly lifetime = new AbortController()
  private readonly options: ChatOwnerOptions
  private readonly earlier: SessionEarlierPages
  private readonly interests = new Map<SessionId, ActiveSessionInterest>()
  private readonly sessionResetGeneration = new Map<SessionId, number>()
  private readonly fenceWaiters = new Set<FenceWaiter>()
  private readonly reconnectListeners = new Set<() => void>()
  private readonly refreshWaiters = new Set<{
    readonly owner: AbortController
    readonly resolve: () => void
  }>()
  private wakeSource: ChatWakeSource | null = null
  private supervisorAbort: AbortController | null = null
  private streamHandle: OrchestrationMultiplexedStreamHandle | null = null
  private connectionIncarnation = 0
  private globalResetGeneration = 0
  private nextInterestGeneration = 1
  private started = false
  private disposed = false
  private releaseSelectedSession: (() => void) | null = null
  private unsubscribeEarlier: (() => void) | undefined

  readonly store = createStore<ChatOwnerSnapshot>(() => ({
    projection: createInitialChatProjectionSlice(),
    phase: 'idle',
    attempt: 0,
    connectionError: null,
    detailSyncBySessionId: {},
    selectedSessionId: null,
    status: 'loading',
    detailLoading: false,
    loadingEarlier: false,
    error: null,
    pendingCommands: 0,
  }))

  constructor(options: ChatOwnerOptions) {
    this.environmentId = options.environmentId
    this.options = options
    if (options.initialProjection) {
      this.store.setState({ projection: options.initialProjection })
    }
    this.earlier = createSessionEarlierPages({
      environmentId: options.environmentId,
      queryClient: options.queryClient,
      projection: () => this.state.projection,
      connectionIncarnation: () => this.connectionIncarnation,
      read: (input) => options.rpc.sessionDetailPage(input),
      prepend: (page, requestedBefore) =>
        this.project(
          prependChatProjectionSessionDetailPage(this.state.projection, page, requestedBefore),
        ),
      onHistoryChanged: (sessionId) => this.resyncSessionFromStart(sessionId),
      onError: (error, sessionId) =>
        this.fail(error, 'Earlier messages could not be loaded.', {
          operation: 'earlier',
          sessionId,
        }),
    })
  }

  get closed() {
    return this.disposed || this.lifetime.signal.aborted
  }

  get signal() {
    return this.lifetime.signal
  }

  getSnapshot = () => this.store.getState()

  subscribe = (listener: () => void) => this.store.subscribe(() => listener())

  private get state() {
    return this.store.getState()
  }

  start() {
    if (this.started || this.closed) return
    this.started = true
    this.startSupervisor()
  }

  clearError = () => this.publish({ error: null })

  async refresh() {
    if (this.closed) return
    this.earlier.reset()
    this.stopSupervisor()
    this.started = true
    this.publish({ status: 'loading', error: null })
    const owner = new AbortController()
    const waitForRefresh = new Promise<void>((resolve) => {
      this.refreshWaiters.add({ owner, resolve })
    })
    this.startSupervisor(owner)
    await waitForRefresh
  }

  retainSessionDetail = (sessionId: SessionId): (() => void) => {
    if (this.closed) return () => {}
    let released = false
    const existing = this.interests.get(sessionId)
    if (existing) {
      existing.refCount += 1
      existing.lastReleasedAt = null
      if (existing.evictionTimer !== null) {
        clearTimeout(existing.evictionTimer)
        existing.evictionTimer = null
      }
    } else {
      const interestGeneration = this.nextInterestGeneration++
      const entry: ActiveSessionInterest = {
        sessionId,
        interestGeneration,
        refCount: 1,
        lastReleasedAt: null,
        evictionTimer: null,
      }
      this.interests.set(sessionId, entry)
      this.setDetailSync(sessionId, { attempt: 0, error: null, status: 'connecting' })
      this.streamHandle?.updateInterest({
        add: [this.toWireInterest(entry)],
      })
      this.evictIdleInterestsIfOverCapacity()
    }

    return () => {
      if (released || this.closed) return
      released = true
      this.releaseSessionInterest(sessionId)
    }
  }

  selectSession(sessionId: SessionId | null) {
    if (this.closed) return
    if (sessionId === this.state.selectedSessionId && this.releaseSelectedSession !== null) {
      return
    }
    this.unsubscribeEarlier?.()
    this.unsubscribeEarlier = undefined
    this.earlier.reset()
    this.releaseSelectedSession?.()
    this.releaseSelectedSession = null

    if (!sessionId) {
      this.publish({
        selectedSessionId: null,
        detailLoading: false,
        loadingEarlier: false,
        error: null,
      })
      return
    }

    const alreadySynced = this.state.projection.sessionById[sessionId]?.detailSynced === true
    this.publish({
      selectedSessionId: sessionId,
      detailLoading: !alreadySynced,
      loadingEarlier: false,
      error: null,
    })
    const observer = this.earlier.observer(sessionId)
    this.unsubscribeEarlier = observer.subscribe((result) =>
      this.publish({ loadingEarlier: result.isFetching }),
    )
    this.releaseSelectedSession = this.retainSessionDetail(sessionId)
  }

  dispatchCommand = async (
    command: ClientOrchestrationCommand,
  ): Promise<OrchestrationDispatchResult> => {
    this.lifetime.signal.throwIfAborted()
    this.publish({ pendingCommands: this.state.pendingCommands + 1, error: null })
    const startedAt = performance.now()
    let result: OrchestrationDispatchResult
    try {
      result = await this.dispatchWithRetry(command)
    } catch (error) {
      this.fail(error, 'Chat command failed.', {
        ...chatCommandSummary(command),
        operation: 'dispatch',
        durationMs: performance.now() - startedAt,
      })
      this.publish({ pendingCommands: Math.max(0, this.state.pendingCommands - 1) })
      throw error
    }

    if (this.options.awaitDispatchFence !== false) {
      // Acceptance is durable; wait for subscribed scopes to observe result.sequence via live frames.
      await this.waitForPublicationFence(result.sequence, commandSessions(command))
    }
    this.publish({ pendingCommands: Math.max(0, this.state.pendingCommands - 1) })
    this.options.record?.({
      ...chatCommandSummary(command),
      action: 'chat.command.summary',
      outcome: 'accepted',
      deduped: result.deduped,
      sequence: result.sequence,
      durationMs: performance.now() - startedAt,
    })
    return result
  }

  /** Alias preserved for TUI callers. */
  dispatch = (command: ClientOrchestrationCommand) => this.dispatchCommand(command)

  loadEarlierPage = (sessionId: SessionId): Promise<boolean> => {
    if (this.closed) return Promise.resolve(false)
    if (!selectChatSessionHasEarlier(this.state.projection, sessionId)) {
      return Promise.resolve(false)
    }
    this.publish({ error: null })
    return this.earlier.load(sessionId)
  }

  loadEarlier(): Promise<boolean> {
    const sessionId = this.state.selectedSessionId
    if (!sessionId) return Promise.resolve(false)
    return this.loadEarlierPage(sessionId)
  }

  earlierPageObserver = (sessionId: SessionId | null): EarlierPageObserver =>
    this.earlier.observer(sessionId)

  async loadSessionCheckpoints(
    sessionId: SessionId,
    beforeTurnCount: number | null = null,
    limit = 100,
  ): Promise<OrchestrationSessionCheckpointsResult> {
    this.lifetime.signal.throwIfAborted()
    return this.options.queryClient.query({
      queryKey: [
        'chat',
        'session-checkpoints',
        this.environmentId,
        sessionId,
        beforeTurnCount,
        limit,
      ],
      queryFn: () =>
        this.options.rpc.sessionCheckpoints({
          sessionId,
          beforeTurnCount,
          limit,
        }),
      staleTime: 0,
      gcTime: 0,
    })
  }

  async awaitRewind(
    sessionId: SessionId,
    commandId: CommandId,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<OrchestrationRewindOutcome | null> {
    const existing = this.readTerminalRewindOutcome(sessionId, commandId)
    if (existing && this.isRewindOutcomeApplied(sessionId, existing)) return existing

    const signal = options.signal
      ? AbortSignal.any([this.lifetime.signal, options.signal])
      : this.lifetime.signal
    if (signal.aborted) return null

    return new Promise<OrchestrationRewindOutcome | null>((resolve) => {
      let settled = false
      let observedOutcome: OrchestrationRewindOutcome | null = existing
      let observedResetEpoch = this.resetEpochFor(sessionId)
      const finish = (outcome: OrchestrationRewindOutcome | null) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutId)
        clearInterval(pollId)
        unsubscribe()
        this.reconnectListeners.delete(checkRpc)
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = () => finish(null)
      const checkStore = () => {
        const currentEpoch = this.resetEpochFor(sessionId)
        if (observedOutcome && currentEpoch !== observedResetEpoch) {
          observedOutcome = null
          observedResetEpoch = currentEpoch
        }
        const outcome = this.readTerminalRewindOutcome(sessionId, commandId) ?? observedOutcome
        if (outcome && this.isRewindOutcomeApplied(sessionId, outcome)) finish(outcome)
      }
      const checkRpc = () => {
        if (settled || signal.aborted) return
        const requestEpoch = this.resetEpochFor(sessionId)
        void this.options.rpc
          .rewindOutcome({ sessionId, commandId })
          .then((result) => {
            if (this.resetEpochFor(sessionId) !== requestEpoch) return
            if (!result.outcome || !isTerminalRewindOutcome(result.outcome)) return
            observedOutcome = result.outcome
            observedResetEpoch = requestEpoch
            checkStore()
          })
          .catch(() => {})
      }

      const unsubscribe = this.store.subscribe(checkStore)
      this.reconnectListeners.add(checkRpc)
      signal.addEventListener('abort', onAbort, { once: true })
      const pollId = setInterval(checkRpc, REWIND_FALLBACK_POLL_MS)
      const timeoutId = setTimeout(
        () => finish(null),
        options.timeoutMs ?? REWIND_DEFAULT_TIMEOUT_MS,
      )
      checkStore()
    })
  }

  async readTranscriptMarkdown(sessionId: SessionId) {
    const lifetime = this.lifetime.signal
    lifetime.throwIfAborted()
    const markdown = await this.options.queryClient.query({
      queryKey: ['chat', 'session-transcript', this.environmentId, sessionId],
      queryFn: async ({ signal }) => {
        const { readSessionTranscript, transcriptMarkdown } = await import('./transcript')
        const transcript = await readSessionTranscript(
          this.options.client,
          sessionId,
          AbortSignal.any([lifetime, signal]),
        )
        return transcriptMarkdown(transcript)
      },
      gcTime: 0,
      staleTime: 0,
    })
    lifetime.throwIfAborted()
    return markdown
  }

  /** Direct projection hooks used by cached boot hydration and tests. */
  syncShellSnapshot(snapshot: OrchestrationShellSnapshot) {
    this.project(syncChatProjectionShellSnapshot(this.state.projection, snapshot))
    this.resolveSatisfiedFences()
  }

  syncSessionDetailSnapshot(snapshot: OrchestrationSessionDetailSnapshot) {
    this.project(syncChatProjectionSessionDetailSnapshot(this.state.projection, snapshot))
    this.resolveSatisfiedFences()
  }

  applyStreamFrame(frame: OrchestrationStreamFrame) {
    this.handleStreamFrame(frame)
  }

  /** Alias for `dispose()` so Web transport callers can close the owner directly. */
  close = () => this.dispose()

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort(createOrchestrationRpcClosedError())
    this.stopSupervisor()
    this.unsubscribeEarlier?.()
    this.unsubscribeEarlier = undefined
    this.releaseSelectedSession = null
    for (const interest of this.interests.values()) {
      if (interest.evictionTimer !== null) clearTimeout(interest.evictionTimer)
    }
    this.interests.clear()
    this.sessionResetGeneration.clear()
    this.earlier.dispose()
    for (const waiter of Array.from(this.fenceWaiters)) {
      this.fenceWaiters.delete(waiter)
      waiter.resolve()
    }
    this.resolveRefreshWaiters()
    this.reconnectListeners.clear()
    this.options.onDispose?.()
  }

  private startSupervisor(abort = new AbortController()) {
    this.supervisorAbort = abort
    const wake = this.options.createWakeSource?.() ?? createNoopWakeSource()
    this.wakeSource = wake
    const signal = AbortSignal.any([abort.signal, this.lifetime.signal])
    void this.superviseStream(abort, signal, wake)
    return abort
  }

  private stopSupervisor() {
    const previous = this.supervisorAbort
    this.supervisorAbort?.abort()
    this.supervisorAbort = null
    this.streamHandle?.close()
    this.streamHandle = null
    this.wakeSource?.stop()
    this.wakeSource = null
    if (previous) this.resolveRefreshWaiters(previous)
  }

  private async superviseStream(owner: AbortController, signal: AbortSignal, wake: ChatWakeSource) {
    let failureCount = 0
    let lastError: ConnectionError | null = null

    while (!signal.aborted) {
      if (!(this.options.isOnline?.() ?? true)) {
        this.publishPhase({ attempt: failureCount, error: lastError, phase: 'offline' })
        this.resolveRefreshWaiters(owner)
        await wake.wait(null)
        failureCount = 0
        continue
      }

      this.publishPhase({
        attempt: failureCount,
        error: lastError,
        phase: failureCount === 0 ? 'connecting' : 'reconnecting',
      })

      const outcome = await this.runStreamAttempt(owner, signal)
      if (signal.aborted) return

      if (outcome.reconnectNow) {
        failureCount = 0
        continue
      }

      lastError = outcome.error
      if (outcome.established) failureCount = 0
      if (outcome.blocked) {
        this.publishPhase({ attempt: failureCount, error: lastError, phase: 'blocked' })
        this.publish({ status: 'failed' })
        await wake.wait(null)
        failureCount = 0
        continue
      }

      failureCount += 1
      this.publishPhase({ attempt: failureCount, error: lastError, phase: 'reconnecting' })
      const wokeEarly = await wake.wait(streamReconnectDelayMs(failureCount))
      if (wokeEarly) failureCount = 0
    }
  }

  private async runStreamAttempt(
    owner: AbortController,
    signal: AbortSignal,
  ): Promise<{
    readonly blocked: boolean
    readonly error: ConnectionError | null
    readonly established: boolean
    readonly reconnectNow: boolean
  }> {
    let established = false
    let reconnectNow = false
    this.connectionIncarnation += 1

    const sessions: OrchestrationSessionInterest[] = []
    for (const entry of this.interests.values()) {
      entry.interestGeneration = this.nextInterestGeneration++
      const currentSync = this.state.detailSyncBySessionId[entry.sessionId]
      if (!currentSync || currentSync.status === 'idle') {
        this.setDetailSync(entry.sessionId, { attempt: 0, error: null, status: 'connecting' })
      }
      sessions.push(this.toWireInterest(entry))
    }

    const handle = this.options.rpc.openStream({
      shellAfterSequence: this.state.projection.lastAppliedShellSequence,
      sessions,
      signal,
    })
    this.streamHandle = handle

    try {
      for await (const frame of handle.frames) {
        if (signal.aborted) break
        if (frame.scope.kind === 'shell' && frame.kind === 'overflow') {
          reconnectNow = true
          handle.close()
          break
        }
        if (frame.scope.kind === 'shell' && frame.kind === 'synchronized' && !established) {
          established = true
          this.handleStreamFrame(frame, { establish: true })
          this.resolveRefreshWaiters(owner)
          continue
        }
        this.handleStreamFrame(frame)
      }
      return { blocked: false, error: null, established, reconnectNow }
    } catch (error) {
      if (signal.aborted) {
        return { blocked: false, error: null, established, reconnectNow: false }
      }
      const connectionError = this.toConnectionError(error, 'Chat connection failed.')
      this.fail(error, connectionError.message, { operation: 'multiplexed-stream' })
      this.markAllInterestsReconnecting(connectionError.message)
      return {
        blocked: isBlockedStreamError(error),
        error: connectionError,
        established,
        reconnectNow: false,
      }
    } finally {
      if (this.streamHandle === handle) this.streamHandle = null
      handle.close()
      this.resolveRefreshWaiters(owner)
    }
  }

  private handleStreamFrame(
    frame: OrchestrationStreamFrame,
    options: { readonly establish?: boolean } = {},
  ) {
    if (isOrchestrationShellScopeFrame(frame)) {
      this.handleShellStreamFrame(frame, options.establish === true)
      return
    }
    this.handleSessionStreamFrame(frame)
  }

  private handleSessionStreamFrame(
    frame: Exclude<OrchestrationStreamFrame, { scope: { kind: 'shell' } }>,
  ) {
    const entry = this.interests.get(frame.scope.sessionId)
    // Drop frames from superseded or removed session interest generations.
    if (!entry || entry.interestGeneration !== frame.scope.interestGeneration) return

    if (frame.kind === 'overflow') {
      this.resyncSessionFromStart(frame.scope.sessionId)
      return
    }

    if (
      frame.kind === 'delta' &&
      sessionDeltaHasMissingMessageAppendTarget(this.state.projection, frame.delta)
    ) {
      this.resyncSessionFromStart(frame.scope.sessionId)
      return
    }

    if (frame.kind === 'snapshot' && frame.reset) {
      const previousSequence =
        this.state.projection.sessionDetailSequenceById[frame.scope.sessionId] ?? 0
      const previousGeneration =
        this.state.projection.sessionHistoryGenerationById[frame.scope.sessionId] ?? 0
      if (
        frame.snapshot.snapshotSequence < previousSequence ||
        frame.snapshot.historyGeneration < previousGeneration
      ) {
        this.bumpSessionResetGeneration(frame.scope.sessionId)
      }
      this.earlier.resetSession(frame.scope.sessionId)
      this.options.onResetSessions?.([frame.scope.sessionId])
    }

    const nextProjection = applyChatProjectionStreamFrame(this.state.projection, frame)
    const patch: { -readonly [K in keyof ChatOwnerSnapshot]?: ChatOwnerSnapshot[K] } = {}
    if (nextProjection !== this.state.projection) patch.projection = nextProjection

    if (frame.kind === 'removed') {
      this.bumpSessionResetGeneration(frame.scope.sessionId)
      this.earlier.resetSession(frame.scope.sessionId)
      const nextSync = this.nextDetailSyncMap(frame.scope.sessionId, IDLE_SESSION_DETAIL_SYNC)
      if (nextSync) patch.detailSyncBySessionId = nextSync
      if (this.state.selectedSessionId === frame.scope.sessionId && this.state.detailLoading) {
        patch.detailLoading = false
      }
    }

    if (frame.kind === 'snapshot' || frame.kind === 'synchronized') {
      const nextSync = this.nextDetailSyncMap(frame.scope.sessionId, {
        attempt: 0,
        error: null,
        status: 'live',
      })
      if (nextSync) patch.detailSyncBySessionId = nextSync
      if (this.state.selectedSessionId === frame.scope.sessionId && this.state.detailLoading) {
        patch.detailLoading = false
      }
    }

    this.publish(patch)
    if (patch.projection) {
      this.options.onProjectionChange?.(nextProjection)
    }
    this.resolveSatisfiedFences()
  }

  private handleShellStreamFrame(
    frame: Extract<OrchestrationStreamFrame, { scope: { kind: 'shell' } }>,
    establish: boolean,
  ) {
    if (frame.kind === 'snapshot' && frame.reset) {
      this.globalResetGeneration += 1
      this.earlier.reset()
    }

    const nextProjection = applyChatProjectionStreamFrame(this.state.projection, frame)
    const patch: { -readonly [K in keyof ChatOwnerSnapshot]?: ChatOwnerSnapshot[K] } = {}
    if (nextProjection !== this.state.projection) patch.projection = nextProjection
    if (frame.kind === 'snapshot' && this.state.status === 'loading') {
      patch.status = 'ready'
    }
    if (establish) {
      patch.status = 'ready'
      patch.error = null
      patch.phase = 'live'
      patch.attempt = 0
      patch.connectionError = null
    }

    this.publish(patch)
    if (patch.projection) {
      this.options.onProjectionChange?.(nextProjection)
    }
    if (establish) {
      this.options.onPhaseChange?.({ attempt: 0, error: null, phase: 'live' })
      for (const listener of Array.from(this.reconnectListeners)) listener()
    }
    this.resolveSatisfiedFences()
  }

  private resolveRefreshWaiters(owner?: AbortController) {
    if (this.refreshWaiters.size === 0) return
    for (const waiter of Array.from(this.refreshWaiters)) {
      if (owner && waiter.owner !== owner) continue
      this.refreshWaiters.delete(waiter)
      waiter.resolve()
    }
  }

  private resyncSessionFromStart(sessionId: SessionId) {
    const entry = this.interests.get(sessionId)
    if (!entry) return
    this.earlier.resetSession(sessionId)
    entry.interestGeneration = this.nextInterestGeneration++
    this.setDetailSync(sessionId, { attempt: 1, error: null, status: 'reconnecting' })
    this.streamHandle?.updateInterest({
      add: [{ sessionId, interestGeneration: entry.interestGeneration, afterSequence: 0 }],
    })
  }

  private releaseSessionInterest(sessionId: SessionId) {
    const entry = this.interests.get(sessionId)
    if (!entry) return
    entry.refCount = Math.max(0, entry.refCount - 1)
    if (entry.refCount > 0) return

    entry.lastReleasedAt = Date.now()
    const graceMs = this.options.detailIdleGraceMs ?? SESSION_DETAIL_SUBSCRIPTION_IDLE_EVICTION_MS
    if (graceMs <= 0) {
      this.evictSessionInterest(sessionId)
      return
    }
    entry.evictionTimer = setTimeout(() => {
      this.evictSessionInterest(sessionId)
    }, graceMs)
    this.evictIdleInterestsIfOverCapacity()
  }

  private evictIdleInterestsIfOverCapacity() {
    const cap = this.options.maxRetainedDetails ?? MAX_CACHED_SESSION_DETAIL_SUBSCRIPTIONS
    if (this.interests.size <= cap) return

    const idle = Array.from(this.interests.values()).filter(
      (entry) => entry.refCount === 0 && !this.hasPendingRewind(entry.sessionId),
    )
    idle.sort((left, right) => (left.lastReleasedAt ?? 0) - (right.lastReleasedAt ?? 0))

    let excess = this.interests.size - cap
    for (const candidate of idle) {
      if (excess <= 0) break
      this.evictSessionInterest(candidate.sessionId)
      excess -= 1
    }
  }

  private evictSessionInterest(sessionId: SessionId) {
    const entry = this.interests.get(sessionId)
    if (!entry || entry.refCount > 0) return
    if (entry.evictionTimer !== null) clearTimeout(entry.evictionTimer)
    this.interests.delete(sessionId)
    this.streamHandle?.updateInterest({ remove: [sessionId] })
    this.clearDetailSync(sessionId)
  }

  private hasPendingRewind(sessionId: SessionId) {
    return this.state.projection.sessionById[sessionId]?.pendingRewind != null
  }

  private toWireInterest(entry: ActiveSessionInterest): OrchestrationSessionInterest {
    return {
      sessionId: entry.sessionId,
      interestGeneration: entry.interestGeneration,
      afterSequence: this.state.projection.sessionDetailSequenceById[entry.sessionId] ?? 0,
    }
  }

  private readTerminalRewindOutcome(
    sessionId: SessionId,
    commandId: CommandId,
  ): OrchestrationRewindOutcome | null {
    const recorded = this.state.projection.sessionRewindOutcomesById[sessionId]?.[commandId]
    if (recorded && isTerminalRewindOutcome(recorded)) return recorded
    const latest = this.state.projection.sessionById[sessionId]?.latestRewindOutcome
    if (latest && latest.commandId === commandId && isTerminalRewindOutcome(latest)) {
      return latest
    }
    return null
  }

  private isRewindOutcomeApplied(sessionId: SessionId, outcome: OrchestrationRewindOutcome) {
    if (!this.interests.has(sessionId)) return true
    const appliedSequence = this.state.projection.sessionDetailSequenceById[sessionId] ?? 0
    return appliedSequence >= outcome.sequence
  }

  private bumpSessionResetGeneration(sessionId: SessionId) {
    this.sessionResetGeneration.set(
      sessionId,
      (this.sessionResetGeneration.get(sessionId) ?? 0) + 1,
    )
  }

  private resetEpochFor(sessionId: SessionId) {
    return `${this.globalResetGeneration}:${this.sessionResetGeneration.get(sessionId) ?? 0}`
  }

  private waitForPublicationFence(targetSequence: number, sessionIds: readonly SessionId[]) {
    if (this.closed || !this.streamHandle) return Promise.resolve()
    const relevantSessions = sessionIds.filter((id) => this.interests.has(id))
    if (this.isFenceSatisfied(targetSequence, relevantSessions)) return Promise.resolve()

    return new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.fenceWaiters.delete(waiter)
        resolve()
      }
      const waiter: FenceWaiter = {
        targetSequence,
        sessionIds: relevantSessions,
        resolve: done,
      }
      const timer = setTimeout(done, PUBLICATION_FENCE_TIMEOUT_MS)
      this.fenceWaiters.add(waiter)
    })
  }

  private isFenceSatisfied(targetSequence: number, sessionIds: readonly SessionId[]) {
    const projection = this.state.projection
    if (projection.lastAppliedShellSequence < targetSequence) return false
    for (const sessionId of sessionIds) {
      if (!this.interests.has(sessionId)) continue
      if ((projection.sessionDetailSequenceById[sessionId] ?? 0) < targetSequence) return false
    }
    return true
  }

  private resolveSatisfiedFences() {
    for (const waiter of Array.from(this.fenceWaiters)) {
      if (this.isFenceSatisfied(waiter.targetSequence, waiter.sessionIds)) {
        waiter.resolve()
      }
    }
  }

  private async dispatchWithRetry(command: ClientOrchestrationCommand) {
    try {
      return await this.options.rpc.dispatchCommand(command)
    } catch (error) {
      this.lifetime.signal.throwIfAborted()
      if (!retryableDispatch(error)) throw error
      return this.options.rpc.dispatchCommand(command)
    }
  }

  private publish(patch: Partial<ChatOwnerSnapshot>) {
    if (this.closed) return
    const current = this.state
    let changed = false
    for (const key of Object.keys(patch) as Array<keyof ChatOwnerSnapshot>) {
      if (!Object.is(current[key], patch[key])) {
        changed = true
        break
      }
    }
    if (!changed) return
    this.store.setState(patch)
  }

  private publishPhase(next: ChatConnectionState) {
    if (this.closed) return
    this.publish({ phase: next.phase, attempt: next.attempt, connectionError: next.error })
    this.options.onPhaseChange?.(next)
  }

  private project(projection: ChatProjectionSlice) {
    if (projection === this.state.projection) return
    this.publish({ projection })
    this.options.onProjectionChange?.(projection)
  }

  private nextDetailSyncMap(sessionId: SessionId, sync: SessionDetailSyncState) {
    const current = this.state.detailSyncBySessionId[sessionId]
    if (
      current &&
      current.attempt === sync.attempt &&
      current.error === sync.error &&
      current.status === sync.status
    ) {
      return null
    }
    return {
      ...this.state.detailSyncBySessionId,
      [sessionId]: sync,
    }
  }

  private setDetailSync(sessionId: SessionId, sync: SessionDetailSyncState) {
    if (this.closed) return
    const next = this.nextDetailSyncMap(sessionId, sync)
    if (!next) return
    this.publish({ detailSyncBySessionId: next })
  }

  private clearDetailSync(sessionId: SessionId) {
    if (this.closed) return
    if (this.state.detailSyncBySessionId[sessionId] === undefined) return
    const { [sessionId]: _removed, ...rest } = this.state.detailSyncBySessionId
    this.publish({ detailSyncBySessionId: rest })
  }

  private markAllInterestsReconnecting(error: string) {
    if (this.interests.size === 0 || this.closed) return
    const next = { ...this.state.detailSyncBySessionId }
    for (const sessionId of this.interests.keys()) {
      const prev = next[sessionId]
      next[sessionId] = {
        attempt: (prev?.attempt ?? 0) + 1,
        error,
        status: 'reconnecting',
      }
    }
    this.publish({ detailSyncBySessionId: next })
  }

  private toConnectionError(error: unknown, fallback: string): ConnectionError {
    if (this.options.toConnectionError) return this.options.toConnectionError(error, fallback)
    return {
      code: errorStringField(error, 'code') ?? 'CHAT_CONNECTION_FAILED',
      message: errorStringField(error, 'message') ?? fallback,
    }
  }

  private fail(error: unknown, fallback: string, context: Record<string, unknown>) {
    this.publish({ error: errorStringField(error, 'message') ?? fallback })
    this.options.record?.({
      ...context,
      action: 'chat.operation.summary',
      outcome: 'failed',
      error,
    })
  }
}

function isTerminalRewindOutcome(outcome: OrchestrationRewindOutcome) {
  return outcome.status === 'reverted' || outcome.status === 'failed'
}

function commandSessions(command: ClientOrchestrationCommand): SessionId[] {
  if (!('sessionId' in command) || command.type === 'session.delete') return []
  const ids = [command.sessionId]
  if (command.type === 'session.turn.start' && command.sourceProposedPlan) {
    ids.push(command.sourceProposedPlan.sessionId)
  }
  return Array.from(new Set(ids))
}

function retryableDispatch(error: unknown) {
  const code = errorStringField(error, 'code')
  return (
    code === 'ORCHESTRATION_RPC_TIMEOUT' ||
    code === 'ORCHESTRATION_WS_CLOSED' ||
    code === 'ORCHESTRATION_WS_ERROR' ||
    code === 'ORCHESTRATION_WS_HEARTBEAT_TIMEOUT'
  )
}

export function streamReconnectDelayMs(failureCount: number) {
  const rung = Math.min(Math.max(failureCount, 1), STREAM_RECONNECT_DELAYS_MS.length) - 1
  return STREAM_RECONNECT_DELAYS_MS[rung] ?? 16_000
}

export function isBlockedStreamError(error: unknown) {
  if (!error || typeof error !== 'object' || !('status' in error)) return false
  const status = error.status
  return status === 401 || status === 403 || status === 404
}

function createNoopWakeSource(): ChatWakeSource {
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const resolvers = new Set<() => void>()
  return {
    stop() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const resolve of Array.from(resolvers)) resolve()
      resolvers.clear()
    },
    wait(delayMs) {
      return new Promise<boolean>((resolve) => {
        const done = () => {
          resolvers.delete(done)
          resolve(false)
        }
        resolvers.add(done)
        if (delayMs === null) return
        const timer = setTimeout(() => {
          timers.delete(timer)
          done()
        }, delayMs)
        timers.add(timer)
      })
    },
  }
}
