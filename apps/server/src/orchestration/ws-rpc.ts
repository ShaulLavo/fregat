import { elapsedMs } from '@workspace/utils/timing'
import { isRecord } from '@workspace/utils/objects'
import {
  ORCHESTRATION_RESUME_MAX_GAP,
  ORCHESTRATION_WS_PROTOCOL_VERSION,
  errorSummary as serializeOrchestrationRpcError,
  orchestrationWsClientMessageSchema,
  type OrchestrationSessionDetailPageResult,
  type OrchestrationWsClientMessage,
  type OrchestrationWsRequest,
  type OrchestrationWsRequestOf,
  type OrchestrationWsResult,
  type OrchestrationWsServerConfig,
  type OrchestrationWsServerMessage,
  type OrchestrationWsSubscribe,
  type OrchestrationWsSubscriptionId,
  type OrchestrationWsSubscriptionInterest,
} from '@workspace/contracts'
import { Elysia } from 'elysia'

import serverPackage from '../../package.json' with { type: 'json' }
import {
  authenticateWebSocketData,
  holdWebSocket,
  releaseWebSocket,
  type AuthConfig,
} from '../auth'
import type { EnvironmentIdentity } from '../db/environment-identity'
import {
  orchestrationCommandSummary,
  recordChatPipelineInfo,
  recordChatPipelineWarning,
} from '../observability/chat-pipeline'
import type { ServerUpdate } from '../update/service'
import { adaptWebSocket, isAbnormalWebSocketClose } from '../utils/websocket'
import {
  disableWebSocketMessages,
  enforceWebSocketPayloadLimit,
  ORCHESTRATION_PAYLOAD_LIMIT,
} from '../request-limits'
import type { ClientPresence } from './client-presence'
import type { OrchestrationEngine } from './engine'
import { isLiveStreamAckTimeout, LiveStreamBudget } from './live-stream-budget'
import { SHELL_COALESCE_WINDOW_MS, type MultiplexedOrchestrationStream } from './streams'

/**
 * Identity of this server process. `serverInstanceId` changes on every restart,
 * which is how a reconnecting client learns that its resume cursor belongs to a
 * server generation that no longer holds a live tail for it.
 */
const SERVER_INSTANCE_ID = crypto.randomUUID()
const SERVER_STARTED_AT = new Date().toISOString()
const ACK_TIMEOUT_MS = 30_000
// Private-use code: the client files it in its failure series, which warns once per series.
const ACK_TIMEOUT_CLOSE_CODE = 4408
const ACK_TIMEOUT_CLOSE_REASON = 'live-stream-ack-timeout'

export function orchestrationWsServerConfig(
  identity: EnvironmentIdentity,
): OrchestrationWsServerConfig {
  return {
    environmentId: identity.id,
    capabilities: {
      resume: true,
      synchronizedMarker: true,
    },
    limits: {
      resumeMaxGap: ORCHESTRATION_RESUME_MAX_GAP,
    },
    protocolVersion: ORCHESTRATION_WS_PROTOCOL_VERSION,
    serverInstanceId: SERVER_INSTANCE_ID,
    serverVersion: serverPackage.version,
    startedAt: SERVER_STARTED_AT,
  }
}

type OrchestrationRpcWebSocket = {
  close(code?: number, reason?: string): unknown
  data: unknown
  key: object
  send(message: string): unknown
}

type ConnectionLogContext = { client?: { instanceId: string } }

type OrchestrationRpcConnectionState = {
  log: ConnectionLogContext
  nextDeliveryId: number
  openedAt: number
  serverCloseReason: string | null
  subscriptions: Map<OrchestrationWsSubscriptionId, OrchestrationRpcSubscription>
  unsubscribeUpdate: () => void
}

type OrchestrationRpcSubscription = {
  abortController: AbortController
  stream: MultiplexedOrchestrationStream | null
  inFlightByDeliveryId: Map<number, string>
  idleAckTimer: ReturnType<typeof setTimeout> | null
  ackTimeoutBudget: LiveStreamBudget
  pendingInterests: OrchestrationWsSubscriptionInterest[]
}

const SERVICE_RESTART_CLOSE_CODE = 1012
const SERVICE_RESTART_CLOSE_REASON = 'service restart'

export type OrchestrationSockets = ReturnType<typeof createOrchestrationSockets>

/** The open orchestration sockets, so a shutdown can announce itself before the listener stops. */
export function createOrchestrationSockets() {
  let closing = false
  const open = new Map<
    object,
    { socket: OrchestrationRpcWebSocket; state: OrchestrationRpcConnectionState }
  >()

  return {
    add(socket: OrchestrationRpcWebSocket, state: OrchestrationRpcConnectionState) {
      if (closing) {
        closeForRestart(socket, state)
        return false
      }
      open.set(socket.key, { socket, state })
      return true
    },
    delete(socket: OrchestrationRpcWebSocket) {
      open.delete(socket.key)
    },
    // 1012 is the registered "service restart"; a client logs the reconnect that follows at info.
    closeAll() {
      closing = true
      for (const { socket, state } of Array.from(open.values())) {
        closeForRestart(socket, state)
      }
    },
  }
}

function closeForRestart(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
) {
  state.serverCloseReason = SERVICE_RESTART_CLOSE_REASON
  socket.close(SERVICE_RESTART_CLOSE_CODE, SERVICE_RESTART_CLOSE_REASON)
}

export function orchestrationWsRoutes(
  engine: OrchestrationEngine,
  auth: AuthConfig,
  identity: EnvironmentIdentity,
  sockets: OrchestrationSockets,
  update: Pick<ServerUpdate, 'enabled' | 'state' | 'subscribe'>,
  presence: ClientPresence,
) {
  const states = new WeakMap<object, OrchestrationRpcConnectionState>()
  const config = orchestrationWsServerConfig(identity)

  return new Elysia({ name: 'orchestration-ws-rpc' }).ws('/orchestration/rpc', {
    body: orchestrationWsClientMessageSchema,
    open(ws) {
      enforceWebSocketPayloadLimit(ws, ORCHESTRATION_PAYLOAD_LIMIT)
      const socket = adaptWebSocket(ws)
      if (!socket) return

      const log = connectionLogContext(socket.data)
      const authError = authenticateWebSocketData(socket.data, auth)
      if (authError) {
        disableWebSocketMessages(ws)
        recordChatPipelineWarning('chat.pipeline.ws.auth_failed', {
          ...log,
          errorCode: authError.code,
          status: authError.statusCode,
        })
        socket.close(1008, 'unauthorized')
        return
      }

      const state: OrchestrationRpcConnectionState = {
        log,
        nextDeliveryId: 1,
        openedAt: performance.now(),
        serverCloseReason: null,
        subscriptions: new Map(),
        unsubscribeUpdate: noop,
      }
      states.set(socket.key, state)
      if (!sockets.add(socket, state)) return
      holdWebSocket(socket.data, auth, () => socket.close(1008, 'device removed'))
      sendOrchestrationRpcMessage(socket, state, { config, kind: 'connected' })
      publishServerUpdate(socket, state, update)
      recordChatPipelineInfo('chat.pipeline.ws.open', {
        ...log,
        environmentId: config.environmentId,
        protocolVersion: config.protocolVersion,
        serverInstanceId: config.serverInstanceId,
        serverVersion: config.serverVersion,
      })
    },
    message(ws, message) {
      const socket = adaptWebSocket(ws)
      if (!socket) return

      const state = states.get(socket.key)
      if (!state) return

      if (message.kind === 'presence') {
        presence.report(socket.key, message.focused)
        return
      }
      handleOrchestrationRpcMessage(engine, socket, state, message, config)
    },
    close(ws, code, reason) {
      const socket = adaptWebSocket(ws)
      if (!socket) return

      const state = states.get(socket.key)
      const subscriptionCount = state?.subscriptions.size ?? 0
      state?.unsubscribeUpdate()
      if (state) closeOrchestrationRpcState(state)

      states.delete(socket.key)
      sockets.delete(socket)
      releaseWebSocket(socket.data)
      presence.forget(socket.key)
      const abnormal = isAbnormalWebSocketClose(code) && !state?.serverCloseReason
      const record = abnormal ? recordChatPipelineWarning : recordChatPipelineInfo
      record('chat.pipeline.ws.close', {
        ...state?.log,
        code,
        durationMs: state ? Math.round(performance.now() - state.openedAt) : null,
        reason: reason || null,
        serverCloseReason: state?.serverCloseReason ?? null,
        subscriptionCount,
      })
    },
  })
}

function handleOrchestrationRpcMessage(
  engine: OrchestrationEngine,
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  message: Exclude<OrchestrationWsClientMessage, { kind: 'presence' }>,
  config: OrchestrationWsServerConfig,
) {
  if (message.kind === 'subscription.ack') {
    handleSubscriptionAck(socket, state, message.subscriptionId, message.deliveryId)
    return
  }

  if (message.kind === 'subscription.interest') {
    handleSubscriptionInterest(socket, state, message)
    return
  }

  if (message.kind === 'request') {
    void handleOrchestrationRpcRequest(engine, socket, state, message, config)
    return
  }

  if (message.kind === 'subscribe') {
    handleOrchestrationRpcSubscribe(engine, socket, state, message)
    return
  }

  if (message.kind === 'unsubscribe') {
    unsubscribeOrchestrationRpcState(state, message.subscriptionId)
    return
  }

  sendOrchestrationRpcMessage(socket, state, {
    kind: 'pong',
    requestId: message.requestId,
  })
}

function handleSubscriptionAck(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  subscriptionId: OrchestrationWsSubscriptionId,
  deliveryId: number,
) {
  const subscription = state.subscriptions.get(subscriptionId)
  if (!subscription) return
  const scopeKey = subscription.inFlightByDeliveryId.get(deliveryId)
  if (scopeKey === undefined) return

  subscription.inFlightByDeliveryId.delete(deliveryId)
  subscription.stream?.ackScope(scopeKey, deliveryId)
  refreshIdleAckTimer(socket, state, subscriptionId, subscription)
}

function handleSubscriptionInterest(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  message: OrchestrationWsSubscriptionInterest,
) {
  const subscription = state.subscriptions.get(message.subscriptionId)
  if (!subscription) return
  if (!subscription.stream) {
    subscription.pendingInterests.push(message)
    return
  }
  applySubscriptionInterest(socket, state, message.subscriptionId, subscription, message)
}

function applySubscriptionInterest(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  subscriptionId: OrchestrationWsSubscriptionId,
  subscription: OrchestrationRpcSubscription,
  message: OrchestrationWsSubscriptionInterest,
) {
  try {
    subscription.stream?.updateInterest({ add: message.add, remove: message.remove })
  } catch (error) {
    handleOrchestrationRpcSubscriptionError(socket, state, subscriptionId, subscription, error)
  }
}

async function handleOrchestrationRpcRequest(
  engine: OrchestrationEngine,
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  message: OrchestrationWsRequest,
  config: OrchestrationWsServerConfig,
) {
  const startedAt = performance.now()
  const context = { ...state.log, ...orchestrationRpcRequestSummary(message) }
  recordChatPipelineInfo('chat.pipeline.ws.request.received', context)

  try {
    const data = await resolveOrchestrationRpcRequest(engine, message, config)
    sendOrchestrationRpcMessage(socket, state, {
      data,
      kind: 'response',
      ok: true,
      requestId: message.requestId,
    })
    recordChatPipelineInfo('chat.pipeline.ws.request.complete', {
      ...context,
      ...orchestrationRpcResultSummary(message, data),
      durationMs: elapsedMs(startedAt),
    })
  } catch (error) {
    sendOrchestrationRpcMessage(socket, state, {
      error: requestError(engine, message, error),
      kind: 'response',
      ok: false,
      requestId: message.requestId,
    })
    recordChatPipelineWarning('chat.pipeline.ws.request.error', {
      ...context,
      durationMs: elapsedMs(startedAt),
      error,
    })
  }
}

function requestError(
  engine: OrchestrationEngine,
  request: OrchestrationWsRequest,
  error: unknown,
) {
  const response = serializeOrchestrationRpcError(error)
  if (request.method !== 'dispatchCommand') return response
  try {
    if (engine.clientCommandWasRejected(request.command)) {
      return { ...response, commandReceipt: 'rejected' as const }
    }
  } catch {
    // Receipt storage can be unavailable during the failure being reported.
  }
  return response
}

type OrchestrationRpcHandlers = {
  [M in Exclude<OrchestrationWsRequest['method'], 'serverConfig'>]: (
    engine: OrchestrationEngine,
    message: OrchestrationWsRequestOf<M>,
  ) => OrchestrationWsResult<M> | Promise<OrchestrationWsResult<M>>
}

const orchestrationRpcHandlers: OrchestrationRpcHandlers = {
  dispatchCommand: (engine, message) => engine.dispatchClientCommand(message.command),
  rewindOutcome: (engine, message) => engine.rewindOutcome(message.input),
  sessionCheckpoints: (engine, message) => engine.sessionCheckpoints(message.input),
  sessionDetailPage: (engine, message) => engine.sessionDetailPage(message.input),
}

function resolveOrchestrationRpcRequest(
  engine: OrchestrationEngine,
  message: OrchestrationWsRequest,
  config: OrchestrationWsServerConfig,
) {
  if (message.method === 'dispatchCommand') {
    return orchestrationRpcHandlers.dispatchCommand(engine, message)
  }
  if (message.method === 'serverConfig') {
    return config
  }
  if (message.method === 'sessionDetailPage') {
    return orchestrationRpcHandlers.sessionDetailPage(engine, message)
  }
  if (message.method === 'sessionCheckpoints') {
    return orchestrationRpcHandlers.sessionCheckpoints(engine, message)
  }
  return orchestrationRpcHandlers.rewindOutcome(engine, message)
}

function handleOrchestrationRpcSubscribe(
  engine: OrchestrationEngine,
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  message: OrchestrationWsSubscribe,
) {
  unsubscribeOrchestrationRpcState(state, message.subscriptionId)

  const abortController = new AbortController()
  const subscription: OrchestrationRpcSubscription = {
    abortController,
    stream: null,
    inFlightByDeliveryId: new Map(),
    idleAckTimer: null,
    ackTimeoutBudget: new LiveStreamBudget(),
    pendingInterests: [],
  }
  state.subscriptions.set(message.subscriptionId, subscription)
  recordChatPipelineInfo('chat.pipeline.ws.subscription.start', {
    ...state.log,
    method: message.method,
    shellAfterSequence: message.shellAfterSequence,
    sessionCount: message.sessions.length,
    subscriptionId: message.subscriptionId,
  })

  void pumpOrchestrationRpcSubscription(engine, socket, state, message, subscription)
}

async function pumpOrchestrationRpcSubscription(
  engine: OrchestrationEngine,
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  message: OrchestrationWsSubscribe,
  subscription: OrchestrationRpcSubscription,
) {
  try {
    const stream = await engine.openMultiplexedStream({
      shellAfterSequence: message.shellAfterSequence,
      sessions: message.sessions,
      shellCoalesceWindowMs: SHELL_COALESCE_WINDOW_MS,
      signal: subscription.abortController.signal,
    })
    if (subscription.abortController.signal.aborted) {
      stream.close()
      return
    }
    subscription.stream = stream
    for (const pending of subscription.pendingInterests.splice(0)) {
      applySubscriptionInterest(socket, state, message.subscriptionId, subscription, pending)
    }

    while (!subscription.abortController.signal.aborted && !stream.isClosed) {
      const next = stream.pollNextReady()
      if (!next) {
        await stream.waitForReady()
        continue
      }
      const deliveryId = state.nextDeliveryId++
      stream.markScopeInFlight(next.scopeKey, deliveryId)
      subscription.inFlightByDeliveryId.set(deliveryId, next.scopeKey)
      if (subscription.idleAckTimer === null) {
        refreshIdleAckTimer(socket, state, message.subscriptionId, subscription)
      }
      const sent = sendOrchestrationRpcMessage(socket, state, {
        item: next.frame,
        kind: 'subscription.next',
        subscriptionId: message.subscriptionId,
        deliveryId,
      })
      if (!sent) subscription.abortController.abort()
    }
  } catch (error) {
    handleOrchestrationRpcSubscriptionError(
      socket,
      state,
      message.subscriptionId,
      subscription,
      error,
    )
  } finally {
    clearIdleAckTimer(subscription)
    subscription.stream?.close()
    subscription.ackTimeoutBudget.dispose()
    completeOrchestrationRpcSubscription(socket, state, message.subscriptionId, subscription)
  }
}

function refreshIdleAckTimer(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  subscriptionId: OrchestrationWsSubscriptionId,
  subscription: OrchestrationRpcSubscription,
) {
  clearIdleAckTimer(subscription)
  if (subscription.inFlightByDeliveryId.size === 0 || subscription.abortController.signal.aborted) {
    return
  }
  subscription.idleAckTimer = setTimeout(() => {
    const deliveryId = subscription.inFlightByDeliveryId.keys().next().value ?? 0
    const error = subscription.ackTimeoutBudget.ackTimeout({
      deliveryId,
      inFlightScopes: subscription.inFlightByDeliveryId.size,
      timeoutMs: ACK_TIMEOUT_MS,
    })
    handleOrchestrationRpcSubscriptionError(socket, state, subscriptionId, subscription, error)
    subscription.abortController.abort(error)
  }, ACK_TIMEOUT_MS)
}

function clearIdleAckTimer(subscription: OrchestrationRpcSubscription) {
  if (subscription.idleAckTimer === null) return
  clearTimeout(subscription.idleAckTimer)
  subscription.idleAckTimer = null
}

function handleOrchestrationRpcSubscriptionError(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  subscriptionId: OrchestrationWsSubscriptionId,
  subscription: OrchestrationRpcSubscription,
  error: unknown,
) {
  if (subscription.abortController.signal.aborted) return

  sendOrchestrationRpcMessage(socket, state, {
    error: serializeOrchestrationRpcError(error),
    kind: 'subscription.error',
    subscriptionId,
  })
  const ackTimedOut = isLiveStreamAckTimeout(error)
  const record = ackTimedOut ? recordChatPipelineInfo : recordChatPipelineWarning
  record('chat.pipeline.ws.subscription.error', {
    ...state.log,
    error,
    method: 'subscribeStream',
    subscriptionId,
  })
  if (ackTimedOut) closeSilentPeer(socket, state)
}

// A peer that leaves all deliveries unacknowledged for the whole timeout is gone.
function closeSilentPeer(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
) {
  if (state.serverCloseReason) return

  state.serverCloseReason = ACK_TIMEOUT_CLOSE_REASON
  socket.close(ACK_TIMEOUT_CLOSE_CODE, ACK_TIMEOUT_CLOSE_REASON)
}

function completeOrchestrationRpcSubscription(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  subscriptionId: OrchestrationWsSubscriptionId,
  subscription: OrchestrationRpcSubscription,
) {
  const current = state.subscriptions.get(subscriptionId)
  if (current !== subscription) return

  state.subscriptions.delete(subscriptionId)
  if (!subscription.abortController.signal.aborted) {
    sendOrchestrationRpcMessage(socket, state, {
      kind: 'subscription.complete',
      subscriptionId,
    })
  }
  recordChatPipelineInfo('chat.pipeline.ws.subscription.closed', {
    ...state.log,
    aborted: subscription.abortController.signal.aborted,
    method: 'subscribeStream',
    subscriptionId,
  })
}

function unsubscribeOrchestrationRpcState(
  state: OrchestrationRpcConnectionState,
  subscriptionId: OrchestrationWsSubscriptionId,
) {
  const subscription = state.subscriptions.get(subscriptionId)
  if (!subscription) return

  state.subscriptions.delete(subscriptionId)
  clearIdleAckTimer(subscription)
  subscription.abortController.abort()
  subscription.stream?.close()
  subscription.ackTimeoutBudget.dispose()
  recordChatPipelineInfo('chat.pipeline.ws.subscription.unsubscribe', {
    ...state.log,
    method: 'subscribeStream',
    subscriptionId,
  })
}

function publishServerUpdate(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  update: Pick<ServerUpdate, 'enabled' | 'state' | 'subscribe'>,
) {
  if (!update.enabled) return

  sendOrchestrationRpcMessage(socket, state, { kind: 'server.update', update: update.state() })
  state.unsubscribeUpdate = update.subscribe((next) => {
    sendOrchestrationRpcMessage(socket, state, { kind: 'server.update', update: next })
  })
}

function closeOrchestrationRpcState(state: OrchestrationRpcConnectionState) {
  const subscriptions = Array.from(state.subscriptions.keys())

  for (const subscriptionId of subscriptions) {
    unsubscribeOrchestrationRpcState(state, subscriptionId)
  }
}

function sendOrchestrationRpcMessage(
  socket: OrchestrationRpcWebSocket,
  state: OrchestrationRpcConnectionState,
  message: OrchestrationWsServerMessage,
) {
  try {
    socket.send(JSON.stringify(message))
    return true
  } catch (error) {
    recordChatPipelineWarning('chat.pipeline.ws.send_failed', {
      ...state.log,
      error,
      messageKind: message.kind,
    })
    socket.close()
    return false
  }
}

function orchestrationRpcRequestSummary(message: OrchestrationWsRequest) {
  if (message.method === 'dispatchCommand') return orchestrationCommandSummary(message.command)
  if (message.method === 'sessionDetailPage') {
    return {
      fromCursor: Boolean(message.input.before),
      historyGeneration: message.input.historyGeneration,
      limit: message.input.limit,
      method: message.method,
      sessionId: message.input.sessionId,
    }
  }
  if (message.method === 'sessionCheckpoints') {
    return {
      beforeTurnCount: message.input.beforeTurnCount ?? null,
      limit: message.input.limit,
      method: message.method,
      sessionId: message.input.sessionId,
    }
  }
  if (message.method === 'rewindOutcome') {
    return {
      commandId: message.input.commandId,
      method: message.method,
      sessionId: message.input.sessionId,
    }
  }

  return { method: message.method }
}

function orchestrationRpcResultSummary(message: OrchestrationWsRequest, data: unknown) {
  if (message.method !== 'sessionDetailPage') return {}

  const result = data as OrchestrationSessionDetailPageResult
  if (result.status === 'history-changed') {
    return {
      historyChanged: true,
      historyGeneration: result.historyGeneration,
    }
  }
  return {
    rowCount: result.page.rows.length,
    companionCount: result.page.companions.length,
    hasEarlier: result.page.hasEarlier,
  }
}

function connectionLogContext(data: unknown): ConnectionLogContext {
  const instanceId = clientInstanceId(data)

  return instanceId ? { client: { instanceId } } : {}
}

function clientInstanceId(data: unknown) {
  if (!isRecord(data)) return null
  const query = isRecord(data.query) ? data.query.instance : undefined
  const header = isRecord(data.headers) ? data.headers['x-client-instance'] : undefined
  const value = typeof query === 'string' ? query : header
  if (typeof value !== 'string') return null

  return value.trim().slice(0, 64) || null
}

function noop() {}
