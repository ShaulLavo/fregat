import { elapsedMs } from '@workspace/utils/timing'
import {
  ORCHESTRATION_WS_RESULTS,
  chatCommandSummary,
  errorNumberField,
  errorStringField,
  orchestrationStreamFrameSchema,
  orchestrationWsServerMessageSchema,
  type ClientOrchestrationCommand,
  type OrchestrationSessionInterest,
  type OrchestrationStreamFrame,
  type OrchestrationWsClientMessage,
  type OrchestrationWsError,
  type OrchestrationWsRequest,
  type OrchestrationWsRequestOf,
  type OrchestrationWsRewindOutcomeInput,
  type OrchestrationWsServerMessage,
  type OrchestrationWsSessionCheckpointsInput,
  type OrchestrationWsSessionDetailPageInput,
  type OrchestrationWsSubscribe,
  type OrchestrationWsSubscriptionId,
  type OrchestrationWsSubscriptionInterest,
} from '@workspace/contracts'
import * as v from 'valibot'

import { canonicalServerOrigin } from './client'
import { AsyncSubscriptionQueue, drainSubscriptionQueue } from './subscription-queue'
import type { createEnvironmentsStore } from '../environments/state/store'
import { createClientError } from '../errors'
import { createOrchestrationRpcClosedError } from './structured-errors'
import { guardOrchestrationStreamFrames, orchestrationStreamScopeKey } from './utils/sequence'
import type {
  OrchestrationMultiplexedStreamHandle,
  OrchestrationMultiplexedStreamInput,
  OrchestrationStreamInterestPatch,
} from './streams'
import type {
  OrchestrationSocket,
  OrchestrationSocketEvents,
  RpcEventScope,
  RpcObservation,
} from './rpc-host'

const serverError = Symbol('orchestration RPC server response')
// A newer server may push kinds this client predates; those are dropped without a warning.
const KNOWN_SERVER_MESSAGE_KINDS: Readonly<Record<OrchestrationWsServerMessage['kind'], true>> = {
  connected: true,
  response: true,
  'subscription.next': true,
  'subscription.error': true,
  'subscription.complete': true,
  pong: true,
  'server.update': true,
}

export function isOrchestrationRpcServerError(error: unknown) {
  return error !== null && typeof error === 'object' && serverError in error
}

export function isOrchestrationCommandRejection(error: unknown) {
  return (
    error !== null &&
    typeof error === 'object' &&
    serverError in error &&
    error[serverError] === 'rejected'
  )
}

const CONNECTION_FAILURE_CODES = new Set([
  'ORCHESTRATION_WS_CLOSED',
  'ORCHESTRATION_WS_CONNECT_TIMEOUT',
  'ORCHESTRATION_WS_ERROR',
  'ORCHESTRATION_WS_HEARTBEAT_TIMEOUT',
])
// The server dropped one subscription's delivery; resubscribing from the cursor recovers it.
const RESUMABLE_SUBSCRIPTION_CODES = new Set([
  'orchestration.LIVE_STREAM_ACK_TIMEOUT',
  'orchestration.LIVE_STREAM_OVERFLOW',
])

/** The shared socket died; the connection's failure series reports it. */
export function isOrchestrationConnectionFailure(error: unknown) {
  return CONNECTION_FAILURE_CODES.has(errorStringField(error, 'code') ?? '')
}

const ORCHESTRATION_RPC_CONNECT_TIMEOUT_MS = 10_000
const ORCHESTRATION_RPC_REQUEST_TIMEOUT_MS = 60_000
const ORCHESTRATION_RPC_HEARTBEAT_MS = 30_000
const ORCHESTRATION_RPC_HEARTBEAT_TIMEOUT_MS = 10_000
/** Past this, an answer is late enough that the UI should stop pretending it is instant. */
const ORCHESTRATION_RPC_SLOW_REQUEST_MS = 4_000
/** A restart the server announced stays quiet this long before its failures warn. */
const ANNOUNCED_RESTART_GRACE_MS = 60_000

type PendingRequest = {
  method: OrchestrationWsRequest['method']
  reject: (error: unknown) => void
  resolve: (value: unknown) => void
  slowTimeoutId: ReturnType<typeof setTimeout>
  startedAt: number
  timeoutId: ReturnType<typeof setTimeout>
}

type RpcSubscription = {
  method: OrchestrationWsSubscribe['method']
  queue: Pick<AsyncSubscriptionQueue<unknown>, 'close' | 'fail'>
  accept: (item: unknown, deliveryId: number) => void
  scope: RpcEventScope
}

/** Whether the host's window is visible and focused, and a way to hear when that changes. */
export type OrchestrationPresenceSource = {
  readonly focused: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

export type OrchestrationRpcClientOptions = {
  readonly createSocket: (url: string) => OrchestrationSocket
  readonly resolveEndpoint?: (origin: string) => string
  readonly environments: ReturnType<typeof createEnvironmentsStore>
  readonly observation: RpcObservation
  readonly onDisconnect?: (error: unknown) => void
  readonly beforeRequest?: () => Promise<void> | undefined
  readonly presence?: OrchestrationPresenceSource
  readonly beforeConnect?: (signal: AbortSignal) => Promise<void> | undefined
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  slowRequestMs?: number
  readonly origin: string
}

/** How a socket ended, which decides whether it logs and whether it joins a failure series. */
type SocketEnd =
  | { readonly kind: 'owner' | 'normal' | 'refused' | 'restart' }
  | { readonly kind: 'failure'; readonly message: string }

/** Consecutive unexpected disconnects, from the first one until a socket answers a heartbeat. */
type FailureSeries = {
  readonly scope: RpcEventScope
  readonly announcedRestart: boolean
  readonly serverInstanceId: string | null
  readonly startedAt: number
  failureCount: number
  warned: boolean
}

export class OrchestrationRpcClient {
  private closedError: ReturnType<typeof createOrchestrationRpcClosedError> | null = null
  private failureSeries: FailureSeries | null = null
  private readonly lifetime = new AbortController()
  private pausedMs = 0
  private pausing: Promise<void> | null = null
  private serverInstanceId: string | null = null
  private handshakeReceived = false
  private rejectOpening: ((error: unknown) => void) | null = null
  private resolveOpening: (() => void) | null = null
  private heartbeatId: ReturnType<typeof setInterval> | null = null
  private opening: Promise<OrchestrationSocket> | null = null
  private pendingPingRequestId: string | null = null
  private pendingRequests = new Map<string, PendingRequest>()
  private pongTimeoutId: ReturnType<typeof setTimeout> | null = null
  private requestCounter = 0
  private readonly requestPrefix = crypto.randomUUID()
  private socket: OrchestrationSocket | null = null
  private socketError: unknown = null
  private socketScope: RpcEventScope | null = null
  private subscriptionCounter = 0
  private subscriptions = new Map<OrchestrationWsSubscriptionId, RpcSubscription>()
  private reportedPresence: boolean | null = null
  private readonly stopPresence: (() => void) | null

  private readonly options: OrchestrationRpcClientOptions

  constructor(options: OrchestrationRpcClientOptions) {
    this.options = { ...options, origin: canonicalServerOrigin(options.origin) }
    this.stopPresence = options.presence?.subscribe(() => this.reportPresence()) ?? null
  }

  get closed() {
    return this.closedError !== null
  }

  async ready(): Promise<void> {
    await this.connect()
  }

  close() {
    if (this.closedError) return

    const error = createOrchestrationRpcClosedError()
    this.closedError = error
    this.stopPresence?.()
    this.lifetime.abort(error)
    this.rejectOpening?.(error)
    const socket = this.socket
    if (socket) {
      this.teardownSocket(socket, error, { explicitlyClosed: true }, { kind: 'owner' })
      socket.close()
    }
    this.stopHeartbeat()
    this.rejectPendingRequests(error)
    this.failSubscriptions(error)
    this.endFailureSeries(false)
  }

  dispatchCommand(command: ClientOrchestrationCommand) {
    return this.options.observation.observeOperation(
      {
        action: 'chat.command.rpc',
        area: 'chat',
        ...chatCommandSummary(command),
      },
      async () => {
        const request: OrchestrationWsRequestOf<'dispatchCommand'> = {
          command,
          kind: 'request',
          method: 'dispatchCommand',
          requestId: this.nextRequestId('dispatchCommand'),
        }

        return this.sendRequest(request, ORCHESTRATION_WS_RESULTS.dispatchCommand)
      },
      (result) => ({
        deduped: result.deduped,
        sequence: result.sequence,
      }),
    )
  }

  sessionDetailPage(input: OrchestrationWsSessionDetailPageInput) {
    return this.options.observation.observeOperation(
      {
        action: 'chat.session_detail_page.rpc',
        area: 'chat',
        hasCursor: Boolean(input.before),
        historyGeneration: input.historyGeneration,
        sessionId: input.sessionId,
      },
      async () => {
        const request: OrchestrationWsRequestOf<'sessionDetailPage'> = {
          input,
          kind: 'request',
          method: 'sessionDetailPage',
          requestId: this.nextRequestId('sessionDetailPage'),
        }

        return this.sendRequest(request, ORCHESTRATION_WS_RESULTS.sessionDetailPage)
      },
      (result) =>
        result.status === 'ok'
          ? {
              status: result.status,
              rowCount: result.page.rows.length,
              companionCount: result.page.companions.length,
              hasEarlier: result.page.hasEarlier,
              snapshotSequence: result.page.snapshotSequence,
            }
          : {
              status: result.status,
              historyGeneration: result.historyGeneration,
              snapshotSequence: result.snapshotSequence,
            },
    )
  }

  sessionCheckpoints(input: OrchestrationWsSessionCheckpointsInput) {
    return this.options.observation.observeOperation(
      {
        action: 'chat.session_checkpoints.rpc',
        area: 'chat',
        sessionId: input.sessionId,
      },
      async () => {
        const request: OrchestrationWsRequestOf<'sessionCheckpoints'> = {
          input,
          kind: 'request',
          method: 'sessionCheckpoints',
          requestId: this.nextRequestId('sessionCheckpoints'),
        }

        return this.sendRequest(request, ORCHESTRATION_WS_RESULTS.sessionCheckpoints)
      },
      (result) => ({
        checkpointCount: result.checkpoints.length,
        hasEarlier: result.hasEarlier,
        snapshotSequence: result.snapshotSequence,
      }),
    )
  }

  rewindOutcome(input: OrchestrationWsRewindOutcomeInput) {
    return this.options.observation.observeOperation(
      {
        action: 'chat.rewind_outcome.rpc',
        area: 'chat',
        commandId: input.commandId,
        sessionId: input.sessionId,
      },
      async () => {
        const request: OrchestrationWsRequestOf<'rewindOutcome'> = {
          input,
          kind: 'request',
          method: 'rewindOutcome',
          requestId: this.nextRequestId('rewindOutcome'),
        }

        return this.sendRequest(request, ORCHESTRATION_WS_RESULTS.rewindOutcome)
      },
      (result) => ({
        found: result.outcome !== null,
        status: result.outcome?.status ?? null,
        snapshotSequence: result.snapshotSequence,
      }),
    )
  }

  openStream(
    input: OrchestrationMultiplexedStreamInput = {},
  ): OrchestrationMultiplexedStreamHandle {
    const subscriptionId = this.nextSubscriptionId('stream')
    const controller = new AbortController()
    const onParentAbort = () => controller.abort()
    input.signal?.addEventListener('abort', onParentAbort, { once: true })
    if (input.signal?.aborted) controller.abort()

    const pendingInterests: OrchestrationWsSubscriptionInterest[] = []
    let subscribed = false
    let closed = false

    const initialFloors = buildInitialScopeFloors(input.shellAfterSequence, input.sessions)

    const sendInterestMessage = (message: OrchestrationWsSubscriptionInterest) => {
      if (closed || controller.signal.aborted) return
      if (!subscribed) {
        pendingInterests.push(message)
        return
      }
      this.sendClientMessageIfOpen(message)
    }

    const updateInterest = (patch: OrchestrationStreamInterestPatch) => {
      const add = patch.add ? Array.from(patch.add) : []
      const remove = patch.remove ? Array.from(patch.remove) : []
      if (add.length === 0 && remove.length === 0) return
      sendInterestMessage({
        kind: 'subscription.interest',
        subscriptionId,
        add,
        remove,
      })
    }

    const close = () => {
      if (closed) return
      closed = true
      input.signal?.removeEventListener('abort', onParentAbort)
      controller.abort()
    }

    const rawFrames = this.subscribeMultiplexed({
      subscriptionId,
      shellAfterSequence: input.shellAfterSequence ?? 0,
      sessions: input.sessions ? Array.from(input.sessions) : [],
      signal: controller.signal,
      onSubscribed: () => {
        subscribed = true
        for (const interest of pendingInterests.splice(0)) {
          this.sendClientMessageIfOpen(interest)
        }
      },
      onCleanup: () => {
        closed = true
        input.signal?.removeEventListener('abort', onParentAbort)
      },
    })

    return {
      frames: guardOrchestrationStreamFrames(rawFrames, initialFloors),
      updateInterest,
      close,
    }
  }

  // Response envelopes omit the method; the sent request supplies its result type.
  private async sendRequest<TSchema extends v.GenericSchema>(
    message: OrchestrationWsRequest,
    resultSchema: TSchema,
  ): Promise<v.InferOutput<TSchema>> {
    const delay = this.options.beforeRequest?.()
    if (delay) await delay
    const socket = await this.connect()

    return new Promise<v.InferOutput<TSchema>>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.settlePendingRequest(message.requestId)
        reject(createOrchestrationRpcTimeoutError(message.method))
      }, ORCHESTRATION_RPC_REQUEST_TIMEOUT_MS)
      const slowTimeoutId = setTimeout(() => {
        this.options.environments.getState().markSlowRequest(this.options.origin, message.requestId)
        this.socketScope?.increment('request.slowCount')
      }, this.options.slowRequestMs ?? ORCHESTRATION_RPC_SLOW_REQUEST_MS)

      this.pendingRequests.set(message.requestId, {
        method: message.method,
        reject,
        resolve: (value) => settleParsedResult({ value, schema: resultSchema, resolve, reject }),
        slowTimeoutId,
        startedAt: performance.now(),
        timeoutId,
      })
      try {
        this.sendSocketMessage(socket, message)
      } catch (error) {
        this.settlePendingRequest(message.requestId)
        reject(error)
      }
    })
  }

  /** Single exit for a request's bookkeeping, however it ends. */
  private settlePendingRequest(requestId: string) {
    const pending = this.pendingRequests.get(requestId)
    this.pendingRequests.delete(requestId)
    if (pending) {
      clearTimeout(pending.timeoutId)
      clearTimeout(pending.slowTimeoutId)
    }
    this.options.environments.getState().clearSlowRequest(this.options.origin, requestId)

    return pending
  }

  private async *subscribeMultiplexed({
    subscriptionId,
    shellAfterSequence,
    sessions,
    signal,
    onSubscribed,
    onCleanup,
  }: {
    readonly subscriptionId: OrchestrationWsSubscriptionId
    readonly shellAfterSequence: number
    readonly sessions: OrchestrationSessionInterest[]
    readonly signal: AbortSignal
    readonly onSubscribed: () => void
    readonly onCleanup: () => void
  }): AsyncGenerator<OrchestrationStreamFrame> {
    if (signal.aborted) {
      onCleanup()
      return
    }

    const message: OrchestrationWsSubscribe = {
      kind: 'subscribe',
      method: 'subscribeStream',
      subscriptionId,
      shellAfterSequence,
      sessions,
    }
    const acknowledge = (deliveryId: number) =>
      this.sendClientMessageIfOpen({
        kind: 'subscription.ack',
        subscriptionId,
        deliveryId,
      })
    const queue = new AsyncSubscriptionQueue<DeliveredFrame>({
      isSnapshot: (frame) => frame.item.kind === 'snapshot',
      onOverflow: () =>
        this.sendClientMessageIfOpen({
          kind: 'unsubscribe',
          subscriptionId,
        }),
    })
    const scope = this.options.observation.createScope({
      action: 'orchestration.ws.subscription.summary',
      area: 'orchestration',
      method: message.method,
      sessionCount: sessions.length,
      shellAfterSequence,
      subscriptionId,
    })
    const subscription: RpcSubscription = {
      method: message.method,
      queue,
      accept: (value, deliveryId) =>
        settleParsedResult({
          value,
          schema: orchestrationStreamFrameSchema,
          resolve: (item) => queue.push({ item, deliveryId }),
          reject: (error) => queue.fail(error),
        }),
      scope,
    }
    this.subscriptions.set(subscriptionId, subscription)
    const abort = () => {
      queue.close()
      this.subscriptions.delete(subscriptionId)
      this.sendClientMessageIfOpen({ kind: 'unsubscribe', subscriptionId })
    }

    try {
      signal.addEventListener('abort', abort, { once: true })
      await this.sendClientMessage(message)
      onSubscribed()
      scope.increment('subscription.openCount')
      for await (const frame of drainSubscriptionQueue(queue)) {
        yield frame.item
        acknowledge(frame.deliveryId)
      }
    } catch (error) {
      if (!isOrchestrationRpcServerError(error)) {
        this.recordSubscriptionFailure(scope, error)
      }
      if (!signal.aborted) throw error
    } finally {
      signal.removeEventListener('abort', abort)
      this.subscriptions.delete(subscriptionId)
      this.sendClientMessageIfOpen({
        kind: 'unsubscribe',
        subscriptionId,
      })
      onCleanup()
      scope.increment('subscription.closeCount')
      scope.end({
        aborted: signal.aborted,
        explicitlyClosed: this.closed,
      })
    }
  }

  private async connect(): Promise<OrchestrationSocket> {
    if (this.closedError) throw this.closedError

    const open = this.openSocket()
    if (open) return open
    if (this.opening) return this.opening

    const pause = this.pausing ?? this.startPause()
    if (pause) {
      await pause
      return this.connect()
    }

    const { origin, resolveEndpoint } = this.options
    const url = orchestrationRpcUrl(resolveEndpoint?.(origin) ?? origin)
    if (this.socket && this.socket.readyState === 3) {
      const error = this.socketError ?? createOrchestrationRpcSocketError()
      this.rejectPendingRequests(error)
      this.failSubscriptions(error)
    }
    const socket = this.options.createSocket(url)
    this.socket = socket
    this.socketError = null
    this.handshakeReceived = false
    this.socketScope = this.options.observation.createScope({
      action: 'orchestration.ws.connection.summary',
      area: 'orchestration',
      origin,
      url,
    })
    if (this.pausedMs > 0) this.socketScope.set({ pausedMs: this.pausedMs })
    this.pausedMs = 0
    this.opening = this.openSocketConnection(socket)

    return this.opening
  }

  // One pause is shared by every caller waiting for a socket.
  private startPause() {
    const pause = this.options.beforeConnect?.(this.lifetime.signal)
    if (!pause) return null

    const startedAt = performance.now()
    this.pausing = pause.finally(() => {
      this.pausing = null
      const pausedMs = Math.round(elapsedMs(startedAt))
      this.pausedMs += pausedMs
      this.failureSeries?.scope.increment('pausedMs', pausedMs)
    })

    return this.pausing
  }

  private openSocketConnection(socket: OrchestrationSocket) {
    return new Promise<OrchestrationSocket>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.teardownSocket(
          socket,
          createOrchestrationRpcConnectTimeoutError(),
          { connectTimedOut: true },
          { kind: 'failure', message: 'Orchestration WebSocket did not open in time.' },
        )
        socket.close()
      }, ORCHESTRATION_RPC_CONNECT_TIMEOUT_MS)
      this.rejectOpening = (error) => {
        clearTimeout(timeoutId)
        this.opening = null
        this.rejectOpening = null
        this.resolveOpening = null
        reject(error)
      }
      this.resolveOpening = () => {
        clearTimeout(timeoutId)
        this.opening = null
        this.rejectOpening = null
        this.resolveOpening = null
        this.startHeartbeat(socket)
        resolve(socket)
      }
      socket.addEventListener('open', () => {
        if (this.socket !== socket) return
        this.socketScope?.increment('socket.openCount')
      })
      socket.addEventListener('message', (event) => {
        if (this.socket !== socket) return
        this.handleSocketMessage(socket, event)
      })
      let transportError = false
      socket.addEventListener('error', () => {
        if (this.socket !== socket) return
        transportError = true
        socket.close()
      })
      socket.addEventListener('close', (event) => {
        this.handleSocketClose(socket, event, transportError)
      })
    })
  }

  private openSocket() {
    if (this.closed || !this.handshakeReceived) return null
    if (this.socket?.readyState === 1) return this.socket

    return null
  }

  private async sendClientMessage(message: OrchestrationWsClientMessage) {
    const delay = this.options.beforeRequest?.()
    if (delay) await delay
    const socket = await this.connect()

    this.sendSocketMessage(socket, message)
  }

  private sendClientMessageIfOpen(message: OrchestrationWsClientMessage) {
    const socket = this.openSocket()
    if (!socket) return

    this.sendSocketMessage(socket, message)
  }

  private sendSocketMessage(socket: OrchestrationSocket, message: OrchestrationWsClientMessage) {
    if (this.closedError) throw this.closedError
    if (this.socket !== socket) throw this.socketError ?? createOrchestrationRpcSocketError()

    try {
      socket.send(JSON.stringify(message))
    } catch (error) {
      socket.close()
      throw error
    }
  }

  private handleSocketMessage(
    socket: OrchestrationSocket,
    event: OrchestrationSocketEvents['message'],
  ) {
    const message = this.parseSocketMessage(event.data)
    if (!message) return
    if (message.kind === 'connected') {
      try {
        this.options.environments.getState().recordHandshake(this.options.origin, message.config)
      } catch (error) {
        this.teardownSocket(socket, error, { identityRefused: true }, { kind: 'refused' })
        socket.close()
        return
      }
      this.handshakeReceived = true
      this.serverInstanceId = message.config.serverInstanceId
      this.resolveOpening?.()
      this.socketScope?.set({
        environmentId: message.config.environmentId,
        protocolVersion: message.config.protocolVersion,
        serverInstanceId: message.config.serverInstanceId,
      })
      this.reportPresence()
      return
    }
    if (!this.handshakeReceived) return
    if (message.kind === 'response') {
      this.handleResponseMessage(message)
      return
    }

    if (message.kind === 'subscription.next') {
      this.handleSubscriptionNext(message)
      return
    }

    if (message.kind === 'subscription.error') {
      this.handleSubscriptionError(message)
      return
    }

    if (message.kind === 'pong') {
      this.handlePongMessage(message.requestId)
      return
    }

    if (message.kind === 'server.update') {
      this.options.environments.getState().recordServerUpdate(this.options.origin, message.update)
      return
    }

    if (message.kind === 'subscription.complete') {
      this.subscriptions.get(message.subscriptionId)?.queue.close()
    }
  }

  private reportPresence(refresh = false) {
    const presence = this.options.presence
    if (!presence) return
    const focused = presence.focused()
    if ((!refresh && focused === this.reportedPresence) || !this.openSocket()) return
    try {
      this.sendClientMessageIfOpen({ kind: 'presence', focused })
      this.reportedPresence = focused
    } catch {
      // A failed send closes the socket, and the next handshake reports again.
    }
  }

  private handleResponseMessage(
    message: Extract<OrchestrationWsServerMessage, { kind: 'response' }>,
  ) {
    const pending = this.settlePendingRequest(message.requestId)
    if (!pending) return

    this.socketScope?.increment('response.count')
    this.socketScope?.increment(message.ok ? 'response.okCount' : 'response.errorCount')
    this.socketScope?.set({
      response: {
        latestDurationMs: elapsedMs(pending.startedAt),
        latestMethod: pending.method,
        latestOk: message.ok,
      },
    })
    if (message.ok) {
      pending.resolve(message.data)
      return
    }

    pending.reject(createOrchestrationRpcServerError(message.error))
  }

  private handleSubscriptionNext(
    message: Extract<OrchestrationWsServerMessage, { kind: 'subscription.next' }>,
  ) {
    const subscription = this.subscriptions.get(message.subscriptionId)
    if (!subscription) return

    subscription.scope.increment('subscription.nextCount')
    if (message.item.kind === 'synchronized') {
      subscription.scope.set({ synchronizedSequence: message.item.sequence })
    }
    subscription.accept(message.item, message.deliveryId)
  }

  private handleSubscriptionError(
    message: Extract<OrchestrationWsServerMessage, { kind: 'subscription.error' }>,
  ) {
    const subscription = this.subscriptions.get(message.subscriptionId)
    if (!subscription) return

    const error = createOrchestrationRpcServerError(message.error)
    this.recordSubscriptionFailure(subscription.scope, error)
    subscription.queue.fail(error)
  }

  private recordSubscriptionFailure(scope: RpcEventScope, error: unknown) {
    if (error === this.closedError) return

    const failure = {
      code: errorStringField(error, 'code'),
      status: errorNumberField(error, 'status'),
    }
    if (isReportedElsewhere(error)) {
      scope.set({ failure })
      return
    }
    if (isResumableSubscriptionFailure(error)) {
      scope.warn('Live updates overflowed the client subscription buffer.', { failure })
      return
    }
    scope.error(error, failure)
  }

  private handleSocketClose(
    socket: OrchestrationSocket,
    event: OrchestrationSocketEvents['close'],
    transportError: boolean,
  ) {
    const error = transportError
      ? createOrchestrationRpcSocketError()
      : createOrchestrationRpcCloseError(event)
    this.teardownSocket(
      socket,
      error,
      { code: event.code, reason: event.reason, transportError, wasClean: event.wasClean },
      socketCloseEnd(event, transportError),
    )
  }

  // Every owner must settle when its socket dies, including a connection still opening.
  private teardownSocket(
    socket: OrchestrationSocket,
    error: unknown,
    summary: Record<string, unknown>,
    end: SocketEnd,
  ) {
    if (this.socket !== socket) return

    this.socketError = error
    this.rejectOpening?.(error)
    this.socket = null
    this.handshakeReceived = false
    this.reportedPresence = null
    this.opening = null
    this.stopHeartbeat()
    this.options.environments.getState().markDisconnected(this.options.origin)
    const scope = this.socketScope
    this.socketScope = null
    this.rejectPendingRequests(error)
    this.failSubscriptions(error)
    if (scope) this.recordSocketEnd(scope, end)
    scope?.increment('socket.closeCount')
    scope?.end(summary)
    if (!this.closed) this.notifyDisconnect(error)
  }

  /** The first unexpected disconnect warns; the rest of its series count toward one summary. */
  private recordSocketEnd(scope: RpcEventScope, end: SocketEnd) {
    if (end.kind === 'owner' || end.kind === 'normal' || end.kind === 'refused') return

    const series = this.failureSeries ?? this.startFailureSeries(end.kind === 'restart')
    series.failureCount += 1
    series.scope.increment('failureCount')
    scope.set({ failureSeries: { count: series.failureCount } })
    if (end.kind !== 'failure' || !shouldWarnFailureSeries(series)) return

    series.warned = true
    scope.warn(end.message)
  }

  private startFailureSeries(announcedRestart: boolean) {
    const series: FailureSeries = {
      scope: this.options.observation.createScope({
        action: 'orchestration.ws.failure_series.summary',
        announcedRestart,
        area: 'orchestration',
        origin: this.options.origin,
      }),
      announcedRestart,
      serverInstanceId: this.serverInstanceId,
      startedAt: performance.now(),
      failureCount: 0,
      warned: false,
    }
    this.failureSeries = series

    return series
  }

  private endFailureSeries(recovered: boolean) {
    const series = this.failureSeries
    if (!series) return

    this.failureSeries = null
    const startedOn = series.serverInstanceId
    series.scope.end({
      recovered,
      serverRestarted: startedOn !== null && startedOn !== this.serverInstanceId,
    })
  }

  private notifyDisconnect(error: unknown) {
    try {
      this.options.onDisconnect?.(error)
    } catch {
      // A host callback must not prevent the socket from closing.
    }
  }

  private rejectPendingRequests(error: unknown) {
    const requestIds = Array.from(this.pendingRequests.keys())

    for (const requestId of requestIds) {
      this.settlePendingRequest(requestId)?.reject(error)
    }
  }

  private failSubscriptions(error: unknown) {
    const subscriptions = Array.from(this.subscriptions.values())

    for (const subscription of subscriptions) {
      subscription.queue.fail(error)
    }
  }

  private parseSocketMessage(data: unknown): OrchestrationWsServerMessage | null {
    if (typeof data !== 'string') {
      this.socketScope?.increment('message.invalidCount')
      this.socketScope?.warn('Invalid orchestration WebSocket message.', {
        reason: 'non_string_message',
      })
      return null
    }

    try {
      const parsed: unknown = JSON.parse(data)
      if (isUnknownMessageKind(parsed)) {
        this.socketScope?.increment('message.unknownKindCount')
        return null
      }
      return v.parse(orchestrationWsServerMessageSchema, parsed)
    } catch (error) {
      this.socketScope?.increment('message.invalidCount')
      this.socketScope?.warn('Invalid orchestration WebSocket message.', { error })
      return null
    }
  }

  private startHeartbeat(socket: OrchestrationSocket) {
    this.stopHeartbeat()
    this.heartbeatId = setInterval(
      () => this.sendHeartbeat(socket),
      this.options.heartbeatIntervalMs ?? ORCHESTRATION_RPC_HEARTBEAT_MS,
    )
  }

  // A half-open socket stays OPEN while starving subscriptions; an unanswered ping closes it.
  private sendHeartbeat(socket: OrchestrationSocket) {
    if (this.socket !== socket) return
    if (this.pendingPingRequestId !== null) return

    this.reportPresence(true)
    const requestId = this.nextRequestId('ping')
    this.pendingPingRequestId = requestId
    this.pongTimeoutId = setTimeout(
      () => this.failSocketLiveness(socket, requestId),
      this.options.heartbeatTimeoutMs ?? ORCHESTRATION_RPC_HEARTBEAT_TIMEOUT_MS,
    )
    this.socketScope?.increment('heartbeat.pingCount')
    this.sendClientMessageIfOpen({ kind: 'ping', requestId })
  }

  private handlePongMessage(requestId: string) {
    if (this.pendingPingRequestId !== requestId) return

    this.clearPendingPing()
    this.socketScope?.increment('heartbeat.pongCount')
    this.endFailureSeries(true)
  }

  private failSocketLiveness(socket: OrchestrationSocket, requestId: string) {
    if (this.socket !== socket) return
    if (this.pendingPingRequestId !== requestId) return

    this.socketScope?.increment('heartbeat.timeoutCount')
    this.teardownSocket(
      socket,
      createOrchestrationRpcHeartbeatTimeoutError(),
      { heartbeatTimedOut: true, requestId },
      { kind: 'failure', message: 'Orchestration WebSocket heartbeat went unanswered.' },
    )
    socket.close()
  }

  private stopHeartbeat() {
    this.clearPendingPing()
    if (this.heartbeatId === null) return

    clearInterval(this.heartbeatId)
    this.heartbeatId = null
  }

  private clearPendingPing() {
    this.pendingPingRequestId = null
    if (this.pongTimeoutId === null) return

    clearTimeout(this.pongTimeoutId)
    this.pongTimeoutId = null
  }

  private nextRequestId(method: string) {
    this.requestCounter += 1

    return `orpc-${method}-${this.requestPrefix}-${this.requestCounter}`
  }

  private nextSubscriptionId(kind: string) {
    this.subscriptionCounter += 1

    return `osub-${kind}-${this.subscriptionCounter}`
  }
}

type DeliveredFrame = {
  readonly item: OrchestrationStreamFrame
  readonly deliveryId: number
}

function buildInitialScopeFloors(
  shellAfterSequence: number | undefined,
  sessions: readonly OrchestrationSessionInterest[] | undefined,
) {
  const floors = new Map<string, number>()
  if (shellAfterSequence !== undefined && shellAfterSequence > 0) {
    floors.set('shell', shellAfterSequence)
  }
  for (const session of sessions ?? []) {
    if ((session.afterSequence ?? 0) <= 0) continue
    floors.set(
      orchestrationStreamScopeKey({
        kind: 'session',
        sessionId: session.sessionId,
        interestGeneration: session.interestGeneration,
      }),
      session.afterSequence ?? 0,
    )
  }
  return floors
}

// Appended, not resolved against the root: an origin may carry a base path
// (`/platform`, a machine proxy prefix) that the socket must keep.
function orchestrationRpcUrl(origin: string) {
  const url = new URL(`${origin.replace(/\/+$/u, '')}/orchestration/rpc`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  return url.toString()
}

function isResumableSubscriptionFailure(error: unknown) {
  return RESUMABLE_SUBSCRIPTION_CODES.has(errorStringField(error, 'code') ?? '')
}

/** A dead socket warns in its failure series, and the server logs the drops it reports. */
function isReportedElsewhere(error: unknown) {
  if (isOrchestrationConnectionFailure(error)) return true
  if (!isResumableSubscriptionFailure(error)) return false

  return isOrchestrationRpcServerError(error)
}

function socketCloseEnd(
  event: OrchestrationSocketEvents['close'],
  transportError: boolean,
): SocketEnd {
  if (transportError)
    return { kind: 'failure', message: 'Orchestration WebSocket transport error.' }
  if (event.code === 1000) return { kind: 'normal' }
  if (event.code === 1001 || event.code === 1012) return { kind: 'restart' }
  if (event.code === 1008) return { kind: 'refused' }

  return { kind: 'failure', message: 'Orchestration WebSocket closed unexpectedly.' }
}

function shouldWarnFailureSeries(series: FailureSeries) {
  if (series.warned) return false
  if (!series.announcedRestart) return true

  return elapsedMs(series.startedAt) > ANNOUNCED_RESTART_GRACE_MS
}

function createOrchestrationRpcServerError(error: OrchestrationWsError) {
  return Object.assign(
    createClientError({
      cause: error,
      code: error.code ?? 'client.RPC_FAILED',
      message: error.message,
      status: error.status ?? 502,
      why: 'The server answered with an error.',
      fix: 'Try again. If it keeps failing, open the Logs panel to see what went wrong.',
    }),
    { [serverError]: error.commandReceipt ?? 'response' },
  )
}

function createOrchestrationRpcTimeoutError(method: string) {
  return createClientError({
    code: 'ORCHESTRATION_RPC_TIMEOUT',
    message: `The chat server did not answer in time (${method})`,
    status: 504,
    why: 'The server took too long to answer this chat request.',
    fix: 'Try again. If it keeps happening, open the Logs panel to see what went wrong.',
  })
}

function createOrchestrationRpcConnectTimeoutError() {
  return createClientError({
    code: 'ORCHESTRATION_WS_CONNECT_TIMEOUT',
    message: 'Could not connect to the chat server in time.',
    status: 504,
    why: 'The connection that carries chats did not open in time.',
    fix: 'Check that the server is running, then try again.',
  })
}

function createOrchestrationRpcSocketError() {
  return createClientError({
    code: 'ORCHESTRATION_WS_ERROR',
    message: 'The connection to the chat server failed.',
    status: 502,
    why: 'The connection that carries chats broke before the server answered.',
    fix: 'The app reconnects on its own. If it keeps failing, open the Logs panel to see what went wrong.',
  })
}

function createOrchestrationRpcCloseError(event: OrchestrationSocketEvents['close']) {
  if (event.code === 1008) {
    return createClientError({
      code: 'ORCHESTRATION_WS_UNAUTHORIZED',
      message: 'The chat server refused the connection.',
      status: 401,
      why: "The server did not accept this browser's sign-in.",
      fix: 'Sign in again. Retrying without signing in keeps failing.',
    })
  }

  return createClientError({
    code: 'ORCHESTRATION_WS_CLOSED',
    message: 'The connection to the chat server closed before the request finished.',
    status: event.wasClean ? 499 : 502,
    why: 'The connection that carries chats closed while a request was still running.',
    fix: 'The app reconnects on its own. Try the request again once it is back.',
  })
}

function createOrchestrationRpcHeartbeatTimeoutError() {
  return createClientError({
    code: 'ORCHESTRATION_WS_HEARTBEAT_TIMEOUT',
    message: 'The chat server stopped responding.',
    status: 504,
    why: 'The connection stayed open, but the server stopped answering checks that it is still there.',
    fix: 'The app reconnects on its own. If it keeps happening, check that the server is running.',
  })
}

function settleParsedResult<TSchema extends v.GenericSchema>({
  value,
  schema,
  resolve,
  reject,
}: {
  value: unknown
  schema: TSchema
  resolve: (result: v.InferOutput<TSchema>) => void
  reject: (error: unknown) => void
}) {
  const parsed = v.safeParse(schema, value)
  if (parsed.success) {
    resolve(parsed.output)
    return
  }
  reject(
    createClientError({
      code: 'ORCHESTRATION_RPC_INVALID_RESULT',
      message: 'The chat server sent an answer the app could not read.',
      status: 502,
      why: 'The server and this page may run different versions of Fregat.',
      fix: 'Reload the app. If it keeps happening, open the Logs panel to see what went wrong.',
      cause: parsed.issues,
    }),
  )
}

function isUnknownMessageKind(message: unknown): boolean {
  if (message === null || typeof message !== 'object' || !('kind' in message)) return false
  return (
    typeof message.kind === 'string' && !Object.hasOwn(KNOWN_SERVER_MESSAGE_KINDS, message.kind)
  )
}
