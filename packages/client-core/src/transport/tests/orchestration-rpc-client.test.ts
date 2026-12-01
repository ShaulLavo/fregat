import {
  commandIdSchema,
  orchestrationWsClientMessageSchema,
  sessionIdSchema,
} from '@workspace/contracts'
import { expect, test, vi } from 'vitest'
import * as v from 'valibot'

import { selectServerConnection } from '../../environments/state/store'
import { orchestrationServerConfig } from '../../../test/orchestration-server-config'
import { rpcClientFixture } from '../../../test/rpc-client'
import { FakeOrchestrationSocket } from '../../../test/orchestration-socket'
import {
  isOrchestrationCommandRejection,
  isOrchestrationRpcServerError,
} from '../orchestration-rpc-client'

test('ready verifies a handshake without subscriptions or a global WebSocket', async () => {
  vi.stubGlobal('WebSocket', undefined)
  const fixture = rpcClientFixture()
  try {
    const ready = fixture.client.ready()
    fixture.socket.open()
    await ready
    expect(fixture.socket.sent).toEqual([])
    expect(selectServerConnection(fixture.environments.getState(), fixture.origin)).toMatchObject({
      phase: 'connected',
      generation: 1,
    })
  } finally {
    fixture.client.close()
    vi.unstubAllGlobals()
  }
})

test('disconnect is reported once, preserves generation, and isolates a throwing host callback', async () => {
  const disconnect = vi.fn(() => {
    throw 'host callback failed'
  })
  const fixture = rpcClientFixture({ onDisconnect: disconnect })
  const ready = fixture.client.ready()
  fixture.socket.open()
  await ready
  fixture.socket.serverClose({ code: 1006, wasClean: false })
  fixture.socket.serverClose({ code: 1006, wasClean: false })
  fixture.client.close()
  expect(disconnect).toHaveBeenCalledTimes(1)
  expect(selectServerConnection(fixture.environments.getState(), fixture.origin)).toMatchObject({
    phase: 'disconnected',
    generation: 1,
    serverInstanceId: 'server-1',
  })
})

test('a transport error keeps the close code in the connection summary', async () => {
  const fixture = rpcClientFixture()
  const ready = fixture.client.ready()
  fixture.socket.open()
  await ready
  fixture.socket.transportFailure()

  expect(fixture.events).toContainEqual(
    expect.objectContaining({
      action: 'orchestration.ws.connection.summary',
      code: 1006,
      transportError: true,
      wasClean: false,
    }),
  )
  expect(selectServerConnection(fixture.environments.getState(), fixture.origin)).toMatchObject({
    phase: 'disconnected',
  })
})

test('owner closure rejects readiness without reporting an unexpected disconnect', async () => {
  const disconnect = vi.fn()
  const fixture = rpcClientFixture({ onDisconnect: disconnect })
  const ready = fixture.client.ready().catch((error: unknown) => error)
  fixture.client.close()
  expect(await ready).toMatchObject({ code: 'ORCHESTRATION_RPC_CLOSED' })
  fixture.socket.open()
  expect(fixture.socket.sent).toEqual([])
  expect(disconnect).not.toHaveBeenCalled()
})

test('a rejected protocol keeps its refusal state after teardown', async () => {
  const fixture = rpcClientFixture()
  const ready = fixture.client.ready().catch((error: unknown) => error)
  fixture.socket.open(false)
  fixture.socket.deliver({
    kind: 'connected',
    config: orchestrationServerConfig({ protocolVersion: 999 }),
  })
  expect(await ready).toMatchObject({ code: 'ENVIRONMENT_PROTOCOL_MISMATCH' })
  expect(selectServerConnection(fixture.environments.getState(), fixture.origin)).toMatchObject({
    phase: 'protocol-mismatch',
    generation: 0,
  })
  fixture.client.close()
})

test('openStream yields snapshot and synchronized frames in order and ACKs only after consumption', async () => {
  const fixture = rpcClientFixture()
  const handle = fixture.client.openStream()
  const iterator = handle.frames[Symbol.asyncIterator]()
  const first = iterator.next()
  fixture.socket.open()
  const subscription = await subscriptionMessage(fixture.socket)
  expect(subscription).toMatchObject({
    kind: 'subscribe',
    method: 'subscribeStream',
    shellAfterSequence: 0,
    sessions: [],
  })
  const snapshot = {
    scope: { kind: 'shell' },
    kind: 'snapshot',
    snapshot: {
      projects: [],
      worktrees: [],
      sessions: [],
      snapshotSequence: 7,
      updatedAt: '2026-09-05T00:00:00.000Z',
    },
  }
  fixture.socket.deliver({
    kind: 'subscription.next',
    deliveryId: 1,
    subscriptionId: subscription.subscriptionId,
    item: snapshot,
  })
  fixture.socket.deliver({
    kind: 'subscription.next',
    deliveryId: 2,
    subscriptionId: subscription.subscriptionId,
    item: { scope: { kind: 'shell' }, kind: 'synchronized', sequence: 7 },
  })
  expect((await first).value).toEqual(snapshot)
  // ACK for delivery 1 must NOT be sent until the consumer asks for the next frame.
  expect(
    sentMessages(fixture.socket).filter((message) => message.kind === 'subscription.ack'),
  ).toEqual([])
  const second = await iterator.next()
  expect(second.value).toEqual({
    scope: { kind: 'shell' },
    kind: 'synchronized',
    sequence: 7,
  })
  expect(
    sentMessages(fixture.socket).filter((message) => message.kind === 'subscription.ack'),
  ).toEqual([
    { kind: 'subscription.ack', subscriptionId: subscription.subscriptionId, deliveryId: 1 },
  ])
  handle.close()
  expect(await iterator.next()).toMatchObject({ done: true })
  fixture.client.close()
})

test('updateInterest flushes pending session interests after subscribe and sends live patches', async () => {
  const fixture = rpcClientFixture()
  const sessionA = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000001')
  const sessionB = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000002')
  const handle = fixture.client.openStream({ shellAfterSequence: 7 })
  // Queued before socket opens.
  handle.updateInterest({ add: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 0 }] })
  const iterator = handle.frames[Symbol.asyncIterator]()
  const pending = iterator.next()
  fixture.socket.open()
  await vi.waitFor(() => expect(sentMessages(fixture.socket)).toHaveLength(2))
  const [sub, interest1] = sentMessages(fixture.socket)
  expect(sub).toMatchObject({ kind: 'subscribe', method: 'subscribeStream', shellAfterSequence: 7 })
  expect(interest1).toMatchObject({
    kind: 'subscription.interest',
    add: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 0 }],
    remove: [],
  })

  // Live interest patch while open.
  handle.updateInterest({
    add: [{ sessionId: sessionB, interestGeneration: 1, afterSequence: 3 }],
    remove: [sessionA],
  })
  await vi.waitFor(() => expect(sentMessages(fixture.socket)).toHaveLength(3))
  expect(sentMessages(fixture.socket)[2]).toMatchObject({
    kind: 'subscription.interest',
    add: [{ sessionId: sessionB, interestGeneration: 1, afterSequence: 3 }],
    remove: [sessionA],
  })

  handle.close()
  expect(await pending).toMatchObject({ done: true })
  fixture.client.close()
})

test('reset: true snapshot resets the scope floor when server sequence is lower than client cursor', async () => {
  const fixture = rpcClientFixture()
  const handle = fixture.client.openStream({ shellAfterSequence: 500 })
  const iterator = handle.frames[Symbol.asyncIterator]()
  const first = iterator.next()
  fixture.socket.open()
  const subscription = await subscriptionMessage(fixture.socket)
  fixture.socket.deliver({
    kind: 'subscription.next',
    deliveryId: 1,
    subscriptionId: subscription.subscriptionId,
    item: {
      scope: { kind: 'shell' },
      kind: 'snapshot',
      reset: true,
      snapshot: {
        projects: [],
        worktrees: [],
        sessions: [],
        snapshotSequence: 5,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
    },
  })
  expect((await first).value).toMatchObject({
    scope: { kind: 'shell' },
    kind: 'snapshot',
    reset: true,
    snapshot: { snapshotSequence: 5 },
  })
  handle.close()
  fixture.client.close()
})

test('a dropped command is rejected without opening another socket or resending', async () => {
  const socket = new FakeOrchestrationSocket()
  const createSocket = vi.fn(() => socket)
  const fixture = rpcClientFixture({ createSocket })
  const result = fixture.client
    .dispatchCommand({
      type: 'project.create',
      commandId: v.parse(commandIdSchema, 'core-no-command-retry'),
      defaultModelSelection: null,
      title: 'Project',
      workspaceRoot: '/project',
    })
    .catch((error: unknown) => error)
  socket.open()
  await vi.waitFor(() => expect(socket.sent).toHaveLength(1))
  socket.serverClose({ code: 1006, wasClean: false })
  const failure = await result
  expect(failure).toMatchObject({ code: 'ORCHESTRATION_WS_CLOSED' })
  expect(isOrchestrationRpcServerError(failure)).toBe(false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(createSocket).toHaveBeenCalledTimes(1)
  expect(socket.sent).toHaveLength(1)
  fixture.client.close()
})

test.each([
  [{ status: 500 }, false],
  [{ status: 409 }, false],
  [{ status: 409, commandReceipt: 'rejected' }, true],
  [{ status: 500, commandReceipt: 'rejected' }, true],
] as const)(
  'a command error %j marks rejection only with a durable receipt',
  async (error, rejected) => {
    const fixture = rpcClientFixture()
    const result = fixture.client
      .dispatchCommand({
        type: 'project.create',
        commandId: v.parse(commandIdSchema, 'core-rejected-command'),
        defaultModelSelection: null,
        title: 'Project',
        workspaceRoot: '/project',
      })
      .catch((error: unknown) => error)
    fixture.socket.open()
    await vi.waitFor(() => expect(fixture.socket.sent).toHaveLength(1))
    const request = v.parse(orchestrationWsClientMessageSchema, JSON.parse(fixture.socket.sent[0]!))
    if (request.kind !== 'request') return expect.unreachable('Expected an RPC request')
    fixture.socket.deliver({
      kind: 'response',
      requestId: request.requestId,
      ok: false,
      error: { ...error, message: 'Command failed' },
    })
    const failure = await result
    expect(failure).toMatchObject({ message: 'Command failed' })
    expect(isOrchestrationRpcServerError(failure)).toBe(true)
    expect(isOrchestrationCommandRejection(failure)).toBe(rejected)
    fixture.client.close()
  },
)

test('abort unsubscribes immediately even while the consumer holds a yielded frame', async () => {
  const fixture = rpcClientFixture()
  const controller = new AbortController()
  const handle = fixture.client.openStream({ signal: controller.signal })
  const iterator = handle.frames[Symbol.asyncIterator]()
  const first = iterator.next()
  fixture.socket.open()
  const subscription = await subscriptionMessage(fixture.socket)
  fixture.socket.deliver({
    kind: 'subscription.next',
    deliveryId: 12,
    subscriptionId: subscription.subscriptionId,
    item: {
      scope: { kind: 'shell' },
      kind: 'snapshot',
      snapshot: {
        projects: [],
        worktrees: [],
        sessions: [],
        snapshotSequence: 7,
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
    },
  })
  await first
  controller.abort()
  expect(sentMessages(fixture.socket)).toContainEqual({
    kind: 'unsubscribe',
    subscriptionId: subscription.subscriptionId,
  })
  await iterator.return?.(undefined)
})

test('reports window presence after the handshake and on each change until closed', async () => {
  let focused = true
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const fixture = rpcClientFixture({
    presence: {
      focused: () => focused,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  })
  notify()
  const ready = fixture.client.ready()
  fixture.socket.open()
  await ready
  focused = false
  notify()
  notify()
  fixture.client.close()
  focused = true
  notify()

  expect(fixture.socket.sent.map((message) => JSON.parse(message))).toEqual([
    { kind: 'presence', focused: true },
    { kind: 'presence', focused: false },
  ])
  expect(listeners.size).toBe(0)
})

test('refreshes unchanged focused presence with the heartbeat', async () => {
  vi.useFakeTimers()
  const fixture = rpcClientFixture({ presence: { focused: () => true, subscribe: () => () => {} } })
  try {
    const ready = fixture.client.ready()
    fixture.socket.open()
    await ready
    vi.advanceTimersByTime(30_000)
    expect(sentMessages(fixture.socket).filter((message) => message.kind === 'presence')).toEqual([
      { kind: 'presence', focused: true },
      { kind: 'presence', focused: true },
    ])
  } finally {
    fixture.client.close()
    vi.useRealTimers()
  }
})

test('a server.update frame lands in the per-origin update state', async () => {
  const fixture = rpcClientFixture()
  const ready = fixture.client.ready()
  fixture.socket.open()
  await ready
  const update = {
    phase: 'serving',
    pending: { release: '20260925T120000Z-abc-l4', stagedAt: '2026-09-25T12:00:00.000Z' },
    liveCheck: null,
  }
  fixture.socket.deliver({ kind: 'server.update', update })

  expect(fixture.environments.getState().updateByOrigin[fixture.origin]).toEqual(update)
})

test('an unknown message kind is dropped quietly while a malformed known kind still warns', async () => {
  const fixture = rpcClientFixture()
  const ready = fixture.client.ready()
  fixture.socket.open()
  await ready
  fixture.socket.deliver({ kind: 'server.future-kind', payload: 1 })
  fixture.client.close()

  const quiet = connectionSummary(fixture.events)
  expect(quiet).toMatchObject({ level: 'info', 'message.unknownKindCount': 1 })
  expect(quiet).not.toHaveProperty('message.invalidCount')

  const malformed = rpcClientFixture()
  const malformedReady = malformed.client.ready()
  malformed.socket.open()
  await malformedReady
  malformed.socket.deliver({ kind: 'server.update', update: { phase: 'sleeping' } })
  malformed.client.close()

  expect(connectionSummary(malformed.events)).toMatchObject({
    level: 'warn',
    'message.invalidCount': 1,
    warning: 'Invalid orchestration WebSocket message.',
  })
  expect(malformed.environments.getState().updateByOrigin).toEqual({})
})

async function subscriptionMessage(socket: FakeOrchestrationSocket) {
  await vi.waitFor(() => expect(socket.sent).toHaveLength(1))
  const message = v.parse(orchestrationWsClientMessageSchema, JSON.parse(socket.sent[0]!))
  if (message.kind !== 'subscribe') return expect.unreachable('Expected the subscription frame')
  return message
}

function sentMessages(socket: FakeOrchestrationSocket) {
  return socket.sent.map((raw) => v.parse(orchestrationWsClientMessageSchema, JSON.parse(raw)))
}

function connectionSummary(events: ReadonlyArray<Record<string, unknown>>) {
  return events.find((event) => event.action === 'orchestration.ws.connection.summary')
}
