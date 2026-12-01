import {
  errorMessage as reactorErrorMessage,
  orchestrationStreamFrameSequence,
  ORCHESTRATION_RESUME_MAX_GAP,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationSessionDelta,
  type OrchestrationSessionInterest,
  type OrchestrationSessionShell,
  type OrchestrationShellDelta,
  type OrchestrationShellScopeFrame,
  type OrchestrationStreamFrame,
  type OrchestrationStreamScope,
  type OrchestrationWorktreeShell,
  type ProjectId,
  type SessionId,
  type WorktreeId,
} from '@workspace/contracts'
import type { PlatformDatabase } from '../db/client'
import {
  orchestrationEventBatchSummary,
  recordChatPipelineInfo,
} from '../observability/chat-pipeline'
import {
  LiveStreamBudget,
  type LiveStreamLimits,
  type RetainedLiveItem,
} from './live-stream-budget'
import {
  commitDeltaFromEvents,
  resolveCommitDelta,
  type ProjectedCommitRecord,
} from './projection/commit-delta'
import {
  createShellRowReader,
  type OrchestrationShellRowReader,
} from './projection/shell-row-reader'
import type { OrchestrationSnapshotQuery } from './snapshot-query'

/**
 * Shell deltas are coalesced over this window on live WebSocket streams so a
 * streaming turn's burst collapses into one sidebar update per window.
 */
export const SHELL_COALESCE_WINDOW_MS = 25

export type OrchestrationStreamOptions = {
  readonly shellAfterSequence?: number
  readonly sessions?: readonly OrchestrationSessionInterest[]
  readonly limits?: LiveStreamLimits
  readonly shellCoalesceWindowMs?: number
  readonly signal?: AbortSignal
}

export type OrchestrationStreamsOptions = {
  readonly database?: PlatformDatabase
  readonly hub?: OrchestrationStreamHub
}

/**
 * A server-side consumer of committed domain events. Reactors are named so a
 * failure can be attributed on the dispatching operation's wide event.
 */
export type OrchestrationDomainEventReactor = {
  readonly name: string
  readonly handleEvents: (events: OrchestrationEvent[]) => void
}

type OrchestrationReactorFailure = {
  readonly code?: string
  readonly message: string
  readonly reactor: string
}

export type OrchestrationDomainPublishResult = {
  readonly failures: readonly OrchestrationReactorFailure[]
  readonly reactorCount: number
}

type OrchestrationResumeSkipReason =
  | 'cursor-ahead'
  | 'gap-too-large'
  | 'history-evicted'
  | 'no-cursor'

export type OrchestrationResumePlan =
  | {
      readonly kind: 'replay'
      readonly records: readonly ProjectedCommitRecord[]
      readonly gap: number
    }
  | {
      readonly kind: 'snapshot'
      readonly reset: boolean
      readonly gap: number
      readonly reason: OrchestrationResumeSkipReason
    }

type HubSubscriber = {
  readonly publish: (record: ProjectedCommitRecord) => void
  readonly close: () => void
}

const RETAINED_RECORD_LIMIT = 4_000

/**
 * Retains compact projected commit records so reconnecting subscribers resume
 * via projected deltas or progress watermarks. History imports store only a
 * tiny replacement marker and never clear the ring for unrelated sessions.
 */
export class OrchestrationStreamHub {
  private readonly retained: ProjectedCommitRecord[] = []
  private readonly subscribers = new Set<HubSubscriber>()
  private headSequence = 0
  private retainedFloorSequence = 0

  get subscriberCount() {
    return this.subscribers.size
  }

  get currentHeadSequence() {
    return this.headSequence
  }

  publish(record: ProjectedCommitRecord) {
    if (record.sequence <= 0) return

    this.retain(record)
    recordChatPipelineInfo('chat.pipeline.stream_hub.publish', {
      headSequence: this.headSequence,
      retainedCount: this.retained.length,
      sequence: record.sequence,
      sessionCount: record.sessions.size,
      hasShellDelta: record.shellDelta !== null,
      subscriberCount: this.subscribers.size,
    })
    for (const subscriber of this.subscribers) {
      subscriber.publish(record)
    }
  }

  observeSequence(sequence: number) {
    if (sequence <= this.headSequence) return
    if (this.retained.length === 0) this.retainedFloorSequence = sequence
    this.headSequence = sequence
  }

  resumePlan(afterSequence: number): OrchestrationResumePlan {
    const gap = this.headSequence - afterSequence
    if (afterSequence <= 0) {
      return { gap, kind: 'snapshot', reset: false, reason: 'no-cursor' }
    }
    if (gap < 0) {
      return { gap, kind: 'snapshot', reset: true, reason: 'cursor-ahead' }
    }
    if (gap > ORCHESTRATION_RESUME_MAX_GAP) {
      return { gap, kind: 'snapshot', reset: false, reason: 'gap-too-large' }
    }
    if (afterSequence < this.retainedFloorSequence) {
      return { gap, kind: 'snapshot', reset: false, reason: 'history-evicted' }
    }
    if (gap === 0) {
      return { gap: 0, kind: 'replay', records: [] }
    }

    return {
      gap,
      kind: 'replay',
      records: this.retained.filter((record) => record.sequence > afterSequence),
    }
  }

  addSubscriber(subscriber: HubSubscriber) {
    this.subscribers.add(subscriber)
    recordChatPipelineInfo('chat.pipeline.stream_hub.subscribe', {
      subscriberCount: this.subscribers.size,
    })
    return () => {
      if (!this.subscribers.delete(subscriber)) return
      recordChatPipelineInfo('chat.pipeline.stream_hub.unsubscribe', {
        subscriberCount: this.subscribers.size,
      })
    }
  }

  private retain(record: ProjectedCommitRecord) {
    this.retained.push(record)
    if (this.retained.length > RETAINED_RECORD_LIMIT) {
      const evicted = this.retained.shift()
      if (evicted) this.retainedFloorSequence = evicted.sequence
    }
    if (record.sequence > this.headSequence) this.headSequence = record.sequence
  }
}

/**
 * Fan-out for committed domain events to server-side reactors.
 */
export class OrchestrationDomainEventBus {
  private readonly reactors = new Set<OrchestrationDomainEventReactor>()

  subscribe(reactor: OrchestrationDomainEventReactor) {
    this.reactors.add(reactor)

    return () => {
      this.reactors.delete(reactor)
    }
  }

  publish(events: OrchestrationEvent[]): OrchestrationDomainPublishResult {
    const reactorCount = this.reactors.size
    if (events.length === 0) return { failures: [], reactorCount }

    const failures: OrchestrationReactorFailure[] = []
    for (const reactor of this.reactors) {
      const failure = runReactor(reactor, events)
      if (!failure) continue

      failures.push(failure)
    }

    return { failures, reactorCount }
  }
}

type ScopeQueue = {
  readonly key: string
  readonly scope: OrchestrationStreamScope
  readonly budget: LiveStreamBudget
  cursorSequence: number
  deliveredSequence: number
  pendingProgressSequence: number
  pendingSnapshotReset: boolean
  overflowedAtSequence: number | null
  overflowEmitted: boolean
  inFlightDeliveryId: number | null
  coalesceTimer: ReturnType<typeof setTimeout> | null
  readonly initialFrames: OrchestrationStreamFrame[]
  readonly liveDeltas: RetainedLiveItem<OrchestrationStreamFrame>[]
}

export type ReadyStreamFrame = {
  readonly scopeKey: string
  readonly frame: OrchestrationStreamFrame
}

export class MultiplexedOrchestrationStream {
  private readonly scopes = new Map<string, ScopeQueue>()
  private readonly snapshots: OrchestrationSnapshotQuery
  private readonly hub: OrchestrationStreamHub
  private readonly limits: LiveStreamLimits | undefined
  private readonly shellCoalesceWindowMs: number
  private readonly unsubscribeHub: () => void
  private readonly signal: AbortSignal | undefined
  private readonly onAbort: () => void
  private roundRobinIndex = 0
  private closed = false
  private wakeResolve: (() => void) | null = null

  constructor(
    hub: OrchestrationStreamHub,
    snapshots: OrchestrationSnapshotQuery,
    options: OrchestrationStreamOptions,
  ) {
    this.hub = hub
    this.snapshots = snapshots
    this.limits = options.limits
    this.shellCoalesceWindowMs = options.shellCoalesceWindowMs ?? 0
    this.signal = options.signal
    this.onAbort = () => this.close()

    this.unsubscribeHub = this.hub.addSubscriber({
      publish: (record) => this.handleCommitRecord(record),
      close: () => this.close(),
    })

    if (this.signal) {
      this.signal.addEventListener('abort', this.onAbort, { once: true })
      if (this.signal.aborted) {
        this.close()
        return
      }
    }

    this.startShellScope(options.shellAfterSequence ?? 0)
    for (const interest of options.sessions ?? []) {
      this.startSessionScope(interest)
    }
  }

  get isClosed() {
    return this.closed
  }

  updateInterest(input: {
    readonly add?: readonly OrchestrationSessionInterest[]
    readonly remove?: readonly SessionId[]
  }) {
    if (this.closed) return
    for (const sessionId of input.remove ?? []) {
      this.removeScope(sessionScopeKey(sessionId))
    }
    for (const interest of input.add ?? []) {
      this.startSessionScope(interest)
    }
    this.wake()
  }

  markScopeInFlight(scopeKey: string, deliveryId: number) {
    const queue = this.scopes.get(scopeKey)
    if (!queue) return
    queue.inFlightDeliveryId = deliveryId
  }

  ackScope(scopeKey: string, deliveryId: number) {
    const queue = this.scopes.get(scopeKey)
    if (!queue || queue.inFlightDeliveryId !== deliveryId) return
    queue.inFlightDeliveryId = null
    if (this.scopeHasWork(queue)) this.wake()
  }

  scopeBudgetUsage(scopeKey: string) {
    return this.scopes.get(scopeKey)?.budget.usage ?? null
  }

  pollNextReady(): ReadyStreamFrame | null {
    if (this.closed || this.scopes.size === 0) return null
    const queues = Array.from(this.scopes.values())
    const count = queues.length

    for (let offset = 0; offset < count; offset += 1) {
      const index = (this.roundRobinIndex + offset) % count
      const queue = queues[index]
      if (!queue || queue.inFlightDeliveryId !== null) continue
      const frame = this.takeNextFrameFromScope(queue)
      if (!frame) continue
      this.roundRobinIndex = (index + 1) % count
      return { scopeKey: queue.key, frame }
    }
    return null
  }

  waitForReady(): Promise<void> {
    if (this.closed || this.hasReadyFrame()) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const previous = this.wakeResolve
      this.wakeResolve = () => {
        previous?.()
        resolve()
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.signal?.removeEventListener('abort', this.onAbort)
    this.unsubscribeHub()
    for (const queue of this.scopes.values()) {
      if (queue.coalesceTimer !== null) {
        clearTimeout(queue.coalesceTimer)
        queue.coalesceTimer = null
      }
      queue.budget.dispose()
      queue.liveDeltas.length = 0
      queue.initialFrames.length = 0
    }
    this.scopes.clear()
    this.wake()
  }

  private startShellScope(afterSequence: number) {
    this.removeScope(SHELL_SCOPE_KEY)
    const scope: OrchestrationStreamScope = { kind: 'shell' }
    const queue = this.createScopeQueue(SHELL_SCOPE_KEY, scope)
    this.scopes.set(SHELL_SCOPE_KEY, queue)

    const plan = this.hub.resumePlan(afterSequence)
    if (plan.kind === 'replay') {
      const merged = mergeShellRecords(plan.records)
      const sequence = Math.max(afterSequence, this.hub.currentHeadSequence)
      if (merged) queue.initialFrames.push({ scope, kind: 'delta', delta: merged })
      queue.initialFrames.push({ scope, kind: 'synchronized', sequence })
      queue.cursorSequence = sequence
      queue.deliveredSequence = afterSequence
      recordChatPipelineInfo('chat.pipeline.shell_stream.start', {
        afterSequence,
        mode: 'replay',
        recordCount: plan.records.length,
        resumeGap: plan.gap,
        sequence,
      })
      return
    }

    const snapshot = this.snapshots.shellSnapshot()
    this.hub.observeSequence(snapshot.snapshotSequence)
    const sequence = plan.reset
      ? snapshot.snapshotSequence
      : Math.max(afterSequence, snapshot.snapshotSequence)
    queue.initialFrames.push({
      scope,
      kind: 'snapshot',
      ...(plan.reset ? { reset: true } : {}),
      snapshot,
    })
    queue.initialFrames.push({ scope, kind: 'synchronized', sequence })
    queue.cursorSequence = snapshot.snapshotSequence
    queue.deliveredSequence = plan.reset ? 0 : afterSequence
    recordChatPipelineInfo('chat.pipeline.shell_stream.start', {
      afterSequence,
      mode: 'snapshot',
      reset: plan.reset,
      projectCount: snapshot.projects.length,
      resumeGap: plan.gap,
      resumeSkipReason: plan.reason,
      snapshotSequence: snapshot.snapshotSequence,
      sessionCount: snapshot.sessions.length,
    })
  }

  private startSessionScope(interest: OrchestrationSessionInterest) {
    const key = sessionScopeKey(interest.sessionId)
    this.removeScope(key)
    const scope: OrchestrationStreamScope = {
      kind: 'session',
      sessionId: interest.sessionId,
      interestGeneration: interest.interestGeneration,
    }
    const queue = this.createScopeQueue(key, scope)
    this.scopes.set(key, queue)

    const afterSequence = interest.afterSequence ?? 0
    const plan = this.hub.resumePlan(afterSequence)
    if (plan.kind === 'replay') {
      const replay = collectSessionReplay(plan.records, interest.sessionId)
      if (!replay.replaced) {
        const sequence = Math.max(afterSequence, this.hub.currentHeadSequence)
        for (const delta of replay.deltas) {
          queue.initialFrames.push({ scope, kind: 'delta', delta })
        }
        queue.initialFrames.push({ scope, kind: 'synchronized', sequence })
        queue.cursorSequence = sequence
        queue.deliveredSequence = afterSequence
        recordChatPipelineInfo('chat.pipeline.session_stream.start', {
          afterSequence,
          mode: 'replay',
          deltaCount: replay.deltas.length,
          resumeGap: plan.gap,
          sequence,
          sessionId: interest.sessionId,
        })
        return
      }
      this.enqueueSessionSnapshot(
        queue,
        scope,
        interest.sessionId,
        true,
        afterSequence,
        'history-replaced',
      )
      return
    }

    this.enqueueSessionSnapshot(
      queue,
      scope,
      interest.sessionId,
      plan.reset,
      afterSequence,
      plan.reason,
    )
  }

  private enqueueSessionSnapshot(
    queue: ScopeQueue,
    scope: Extract<OrchestrationStreamScope, { kind: 'session' }>,
    sessionId: SessionId,
    reset: boolean,
    afterSequence: number,
    reason: string,
  ) {
    const snapshot = this.snapshots.sessionDetailSnapshot(sessionId)
    this.hub.observeSequence(snapshot.snapshotSequence)
    const sequence = reset
      ? snapshot.snapshotSequence
      : Math.max(afterSequence, snapshot.snapshotSequence)
    queue.initialFrames.push({
      scope,
      kind: 'snapshot',
      ...(reset ? { reset: true } : {}),
      snapshot,
    })
    queue.initialFrames.push({ scope, kind: 'synchronized', sequence })
    queue.cursorSequence = snapshot.snapshotSequence
    queue.deliveredSequence = reset ? 0 : afterSequence
    recordChatPipelineInfo('chat.pipeline.session_stream.start', {
      afterSequence,
      historyGeneration: snapshot.historyGeneration,
      mode: 'snapshot',
      reset,
      resumeSkipReason: reason,
      rowCount: snapshot.page.rows.length,
      snapshotSequence: snapshot.snapshotSequence,
      sessionId,
    })
  }

  private handleCommitRecord(record: ProjectedCommitRecord) {
    if (this.closed) return
    let woke = false
    for (const queue of this.scopes.values()) {
      if (record.sequence <= queue.cursorSequence) continue
      if (queue.overflowedAtSequence !== null) continue
      if (queue.scope.kind === 'shell') {
        this.routeToShellScope(queue, record)
      } else {
        this.routeToSessionScope(queue, queue.scope, record)
      }
      if (queue.inFlightDeliveryId === null && this.scopeHasWork(queue)) woke = true
    }
    if (woke) this.wake()
  }

  private routeToShellScope(queue: ScopeQueue, record: ProjectedCommitRecord) {
    if (!record.shellDelta) {
      if (record.sequence > queue.pendingProgressSequence) {
        queue.pendingProgressSequence = record.sequence
      }
      return
    }
    this.enqueueShellDelta(queue, record.shellDelta)
  }

  private enqueueShellDelta(queue: ScopeQueue, delta: OrchestrationShellDelta) {
    const last = queue.liveDeltas.at(-1)
    if (last && isShellDeltaFrame(last.value)) {
      const merged = mergeShellDeltas(last.value.delta, delta)
      const frame: OrchestrationStreamFrame = {
        scope: { kind: 'shell' },
        kind: 'delta',
        delta: merged,
      }
      try {
        const [replacement] = queue.budget.replace([last], [frame])
        if (replacement) queue.liveDeltas[queue.liveDeltas.length - 1] = replacement
      } catch {
        this.markScopeOverflowed(queue, delta.sequence)
      }
      return
    }
    const frame: OrchestrationStreamFrame = { scope: { kind: 'shell' }, kind: 'delta', delta }
    this.chargeAndPushLiveFrame(queue, frame, delta.sequence)
    if (
      this.shellCoalesceWindowMs > 0 &&
      queue.coalesceTimer === null &&
      queue.overflowedAtSequence === null
    ) {
      queue.coalesceTimer = setTimeout(() => {
        queue.coalesceTimer = null
        if (!this.closed && queue.inFlightDeliveryId === null && this.scopeHasWork(queue)) {
          this.wake()
        }
      }, this.shellCoalesceWindowMs)
    }
  }

  private routeToSessionScope(
    queue: ScopeQueue,
    scope: Extract<OrchestrationStreamScope, { kind: 'session' }>,
    record: ProjectedCommitRecord,
  ) {
    const change = record.sessions.get(scope.sessionId)
    if (!change) {
      // Unmatched traffic: advance only the scalar watermark (zero queue/budget cost).
      if (record.sequence > queue.pendingProgressSequence) {
        queue.pendingProgressSequence = record.sequence
      }
      return
    }
    if (change.kind === 'replaced') {
      // Coalesce into one bounded snapshot read on delivery; never queue imported messages.
      queue.budget.release(queue.liveDeltas)
      queue.liveDeltas.length = 0
      queue.pendingSnapshotReset = true
      if (record.sequence > queue.pendingProgressSequence) {
        queue.pendingProgressSequence = record.sequence
      }
      return
    }
    if (queue.pendingSnapshotReset) {
      if (record.sequence > queue.pendingProgressSequence) {
        queue.pendingProgressSequence = record.sequence
      }
      return
    }
    const frame: OrchestrationStreamFrame = { scope, kind: 'delta', delta: change.delta }
    this.chargeAndPushLiveFrame(queue, frame, record.sequence)
  }

  private chargeAndPushLiveFrame(
    queue: ScopeQueue,
    frame: OrchestrationStreamFrame,
    sequence: number,
  ) {
    try {
      const retained = queue.budget.retain(frame)
      queue.liveDeltas.push(retained)
    } catch {
      this.markScopeOverflowed(queue, sequence)
    }
  }

  private markScopeOverflowed(queue: ScopeQueue, sequence: number) {
    queue.budget.release(queue.liveDeltas)
    queue.liveDeltas.length = 0
    queue.pendingSnapshotReset = false
    queue.overflowedAtSequence = sequence
    queue.overflowEmitted = false
  }

  private takeNextFrameFromScope(queue: ScopeQueue): OrchestrationStreamFrame | null {
    const initial = queue.initialFrames.shift()
    if (initial) {
      const seq = orchestrationStreamFrameSequence(initial)
      if (seq > queue.deliveredSequence) queue.deliveredSequence = seq
      return initial
    }
    if (queue.overflowedAtSequence !== null) {
      if (queue.overflowEmitted) return null
      queue.overflowEmitted = true
      if (queue.scope.kind === 'shell') {
        return {
          scope: queue.scope,
          kind: 'overflow',
          sequence: queue.overflowedAtSequence,
        }
      }
      return {
        scope: queue.scope,
        kind: 'overflow',
        sequence: queue.overflowedAtSequence,
      }
    }
    if (queue.pendingSnapshotReset && queue.scope.kind === 'session') {
      queue.pendingSnapshotReset = false
      const snapshot = this.readSessionSnapshotSafely(queue.scope.sessionId)
      if (!snapshot) return null
      queue.cursorSequence = snapshot.snapshotSequence
      queue.deliveredSequence = snapshot.snapshotSequence
      return {
        scope: queue.scope,
        kind: 'snapshot',
        reset: true,
        snapshot,
      }
    }
    if (queue.coalesceTimer === null) {
      const live = queue.liveDeltas.shift()
      if (live) {
        queue.budget.release([live])
        const seq = orchestrationStreamFrameSequence(live.value)
        if (seq > queue.deliveredSequence) queue.deliveredSequence = seq
        return live.value
      }
    }
    if (queue.coalesceTimer === null && queue.pendingProgressSequence > queue.deliveredSequence) {
      const sequence = queue.pendingProgressSequence
      queue.deliveredSequence = sequence
      if (queue.scope.kind === 'shell') {
        return {
          scope: queue.scope,
          kind: 'progress',
          sequence,
        }
      }
      return {
        scope: queue.scope,
        kind: 'progress',
        sequence,
      }
    }
    return null
  }

  private readSessionSnapshotSafely(sessionId: SessionId) {
    try {
      return this.snapshots.sessionDetailSnapshot(sessionId)
    } catch {
      return null
    }
  }

  private scopeHasWork(queue: ScopeQueue) {
    if (queue.initialFrames.length > 0) return true
    if (queue.overflowedAtSequence !== null && !queue.overflowEmitted) return true
    if (queue.pendingSnapshotReset) return true
    if (queue.coalesceTimer !== null) return false
    if (queue.liveDeltas.length > 0) return true
    return queue.pendingProgressSequence > queue.deliveredSequence
  }

  private hasReadyFrame() {
    for (const queue of this.scopes.values()) {
      if (queue.inFlightDeliveryId !== null) continue
      if (this.scopeHasWork(queue)) return true
    }
    return false
  }

  private createScopeQueue(key: string, scope: OrchestrationStreamScope): ScopeQueue {
    return {
      key,
      scope,
      budget: new LiveStreamBudget(this.limits),
      cursorSequence: 0,
      deliveredSequence: 0,
      pendingProgressSequence: 0,
      pendingSnapshotReset: false,
      overflowedAtSequence: null,
      overflowEmitted: false,
      inFlightDeliveryId: null,
      coalesceTimer: null,
      initialFrames: [],
      liveDeltas: [],
    }
  }

  private removeScope(key: string) {
    const existing = this.scopes.get(key)
    if (!existing) return
    if (existing.coalesceTimer !== null) {
      clearTimeout(existing.coalesceTimer)
      existing.coalesceTimer = null
    }
    existing.budget.dispose()
    existing.liveDeltas.length = 0
    existing.initialFrames.length = 0
    this.scopes.delete(key)
  }

  private wake() {
    const resolve = this.wakeResolve
    this.wakeResolve = null
    resolve?.()
  }
}

export class OrchestrationStreams {
  private readonly database: PlatformDatabase | undefined
  private readonly hub: OrchestrationStreamHub
  private readonly rowReader: OrchestrationShellRowReader
  private readonly snapshots: OrchestrationSnapshotQuery

  constructor(snapshots: OrchestrationSnapshotQuery, options: OrchestrationStreamsOptions = {}) {
    this.database = options.database
    this.hub = options.hub ?? new OrchestrationStreamHub()
    this.rowReader = createShellRowReader(snapshots, options.database)
    this.snapshots = snapshots
  }

  publishRecord(record: ProjectedCommitRecord) {
    this.hub.publish(record)
  }

  observeSequence(sequence: number) {
    this.hub.observeSequence(sequence)
  }

  publish(events: OrchestrationEvent[]) {
    if (events.length === 0) return
    recordChatPipelineInfo('chat.pipeline.streams.publish', {
      ...orchestrationEventBatchSummary(events),
    })
    if (!this.database) return
    const delta = commitDeltaFromEvents(this.database, events)
    const record = resolveCommitDelta(
      this.database,
      this.rowReader,
      (sessionId) => this.snapshots.readSessionHead(sessionId),
      delta,
    )
    this.hub.publish(record)
  }

  openMultiplexedStream(options: OrchestrationStreamOptions = {}) {
    return new MultiplexedOrchestrationStream(this.hub, this.snapshots, options)
  }
}

const SHELL_SCOPE_KEY = 'shell'
const SESSION_SCOPE_PREFIX = 'session:'

export function sessionScopeKey(sessionId: string) {
  return SESSION_SCOPE_PREFIX + sessionId
}

function collectSessionReplay(
  records: readonly ProjectedCommitRecord[],
  sessionId: SessionId,
): { readonly replaced: boolean; readonly deltas: OrchestrationSessionDelta[] } {
  const deltas: OrchestrationSessionDelta[] = []
  for (const record of records) {
    const entry = record.sessions.get(sessionId)
    if (!entry) continue
    if (entry.kind === 'replaced') return { replaced: true, deltas: [] }
    deltas.push(entry.delta)
  }
  return { replaced: false, deltas }
}

function mergeShellRecords(
  records: readonly ProjectedCommitRecord[],
): OrchestrationShellDelta | null {
  let merged: OrchestrationShellDelta | null = null
  for (const record of records) {
    if (!record.shellDelta) continue
    merged = merged ? mergeShellDeltas(merged, record.shellDelta) : record.shellDelta
  }
  return merged
}

function mergeShellDeltas(
  first: OrchestrationShellDelta,
  second: OrchestrationShellDelta,
): OrchestrationShellDelta {
  const projects = mergeEntityUpsertRemove<ProjectId, OrchestrationProjectShell>(
    first.upsertedProjects,
    first.removedProjectIds,
    second.upsertedProjects,
    second.removedProjectIds,
  )
  const worktrees = mergeEntityUpsertRemove<WorktreeId, OrchestrationWorktreeShell>(
    first.upsertedWorktrees,
    first.removedWorktreeIds,
    second.upsertedWorktrees,
    second.removedWorktreeIds,
  )
  const sessions = mergeEntityUpsertRemove<SessionId, OrchestrationSessionShell>(
    first.upsertedSessions,
    first.removedSessionIds,
    second.upsertedSessions,
    second.removedSessionIds,
  )

  return {
    sequence: Math.max(first.sequence, second.sequence),
    upsertedProjects: projects.upserted,
    removedProjectIds: projects.removed,
    upsertedWorktrees: worktrees.upserted,
    removedWorktreeIds: worktrees.removed,
    upsertedSessions: sessions.upserted,
    removedSessionIds: sessions.removed,
  }
}

function mergeEntityUpsertRemove<TId extends string, TEntity extends { readonly id: TId }>(
  firstUpserted: readonly TEntity[],
  firstRemoved: readonly TId[],
  secondUpserted: readonly TEntity[],
  secondRemoved: readonly TId[],
): { readonly upserted: TEntity[]; readonly removed: TId[] } {
  const upserted = new Map<TId, TEntity>()
  const removed = new Set<TId>()

  for (const item of firstUpserted) upserted.set(item.id, item)
  for (const id of firstRemoved) {
    upserted.delete(id)
    removed.add(id)
  }
  for (const item of secondUpserted) {
    removed.delete(item.id)
    upserted.set(item.id, item)
  }
  for (const id of secondRemoved) {
    upserted.delete(id)
    removed.add(id)
  }

  return {
    upserted: Array.from(upserted.values()),
    removed: Array.from(removed),
  }
}

function isShellDeltaFrame(
  frame: OrchestrationStreamFrame,
): frame is Extract<OrchestrationShellScopeFrame, { kind: 'delta' }> {
  return frame.scope.kind === 'shell' && frame.kind === 'delta'
}

function runReactor(
  reactor: OrchestrationDomainEventReactor,
  events: OrchestrationEvent[],
): OrchestrationReactorFailure | null {
  try {
    reactor.handleEvents(events)

    return null
  } catch (error) {
    return {
      ...reactorErrorCode(error),
      message: reactorErrorMessage(error),
      reactor: reactor.name,
    }
  }
}

function reactorErrorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return {}

  return { code }
}
