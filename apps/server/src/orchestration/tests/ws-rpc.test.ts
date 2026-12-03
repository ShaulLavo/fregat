import { createShellWorkspace } from './factories/shell-workspace'
import { domainCommand } from './factories/engine'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  healthDescriptorSchema,
  ORCHESTRATION_WS_PROTOCOL_VERSION,
  sessionIdSchema,
} from '@workspace/contracts'
import { afterEach, expect, it } from 'vitest'
import * as v from 'valibot'
import { closeTestApps, createTestApp, createTestServer } from '../../../test/server'
import { createInProcessOrchestrationSocket } from '../../../test/orchestration-socket'
import { testSettingsOptions } from '../../settings/testing'

const origin = 'http://localhost:5173'
const roots: string[] = []

afterEach(async () => {
  await closeTestApps()
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

it('carries the same durable identity in health, the handshake, and serverConfig requests', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-identity-'))
  roots.push(root)
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
  })
  const response = await app.handle(new Request('http://local/health', { headers: { origin } }))
  const descriptor = v.parse(healthDescriptorSchema, await response.json())
  const socket = createInProcessOrchestrationSocket(app, origin)

  expect(socket.closes).toEqual([])
  expect(socket.messages[0]).toMatchObject({
    kind: 'connected',
    config: {
      environmentId: descriptor.environmentId,
      protocolVersion: ORCHESTRATION_WS_PROTOCOL_VERSION,
    },
  })

  socket.receive({ kind: 'request', method: 'serverConfig', requestId: 'config-request' })
  await expect.poll(() => socket.messages.length).toBe(2)
  expect(socket.messages[1]).toMatchObject({
    kind: 'response',
    ok: true,
    requestId: 'config-request',
    data: {
      environmentId: descriptor.environmentId,
      protocolVersion: ORCHESTRATION_WS_PROTOCOL_VERSION,
    },
  })
})

it('pushes the update state after the handshake and on every change, until the socket closes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-update-'))
  roots.push(root)
  const production = path.join(root, 'production')
  const server = createTestServer({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    update: { root: production, restart: () => {} },
    watch: false,
  })
  const socket = createInProcessOrchestrationSocket(server.app, origin)

  expect(socket.messages.map((message) => message.kind)).toEqual(['connected', 'server.update'])
  expect(socket.messages[1]).toEqual({
    kind: 'server.update',
    update: { phase: 'serving', pending: null, liveCheck: null },
  })

  const staged = path.join(production, 'releases', 'staged-release')
  await mkdir(staged, { recursive: true })
  await symlink(staged, path.join(production, 'pending'))
  server.services.update.reread('signal')
  server.services.update.reread('signal')

  expect(socket.messages.slice(2)).toEqual([
    {
      kind: 'server.update',
      update: {
        phase: 'serving',
        pending: { release: 'staged-release', stagedAt: expect.any(String) },
        liveCheck: null,
      },
    },
  ])

  socket.close()
  await rm(path.join(production, 'pending'))
  server.services.update.reread('signal')
  expect(socket.messages).toHaveLength(3)
})

it('closes rejected upgrades with 1008 and forwards the unauthorized reason', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-auth-'))
  roots.push(root)
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
  })

  for (const untrustedOrigin of [undefined, 'http://evil.localhost']) {
    const socket = createInProcessOrchestrationSocket(app, untrustedOrigin)
    expect(socket.messages).toEqual([])
    expect(socket.closes).toEqual([{ code: 1008, reason: 'unauthorized' }])
    socket.receive({ kind: 'request', method: 'serverConfig', requestId: 'unauthorized-request' })
    expect(socket.messages).toEqual([])
  }
})

it('authenticates WS upgrades before upgrade while keeping HTTP auth on descriptors', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-upgrade-'))
  roots.push(root)
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
  })

  const trustedUpgrade = await app.handle(
    new Request('http://local/orchestration/rpc', {
      headers: { origin, upgrade: 'websocket', connection: 'Upgrade' },
    }),
  )
  // In-process requests have no Bun socket to upgrade; this response proves the WS handler ran.
  expect(trustedUpgrade.status).toBe(400)
  expect(await trustedUpgrade.text()).toBe('Expected a websocket connection')

  const untrustedUpgrade = await app.handle(
    new Request('http://local/orchestration/rpc', {
      headers: { origin: 'http://evil.localhost', upgrade: 'websocket', connection: 'Upgrade' },
    }),
  )
  expect(untrustedUpgrade.status).toBe(403)

  const descriptor = await app.handle(
    new Request('http://local/health', {
      headers: { origin: 'http://evil.localhost' },
    }),
  )
  expect(descriptor.status).toBe(403)
})

it('waits for an exact delivery ACK and ignores stale ACKs after replacement', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-ack-'))
  roots.push(root)
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
  })
  const socket = createInProcessOrchestrationSocket(app, origin)
  socket.receive({
    kind: 'subscribe',
    method: 'subscribeStream',
    subscriptionId: 'stream-1',
    shellAfterSequence: 0,
    sessions: [],
  })
  await expect
    .poll(() => socket.messages.filter((message) => message.kind === 'subscription.next').length)
    .toBe(1)
  const first = socket.messages.find((message) => message.kind === 'subscription.next')!
  socket.receive({
    kind: 'subscription.ack',
    subscriptionId: 'stream-1',
    deliveryId: first.deliveryId + 1,
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(socket.messages.filter((message) => message.kind === 'subscription.next')).toHaveLength(1)
  socket.receive({
    kind: 'subscription.ack',
    subscriptionId: 'stream-1',
    deliveryId: first.deliveryId,
  })
  await expect
    .poll(() => socket.messages.filter((message) => message.kind === 'subscription.next').length)
    .toBe(2)
  socket.receive({
    kind: 'subscribe',
    method: 'subscribeStream',
    subscriptionId: 'stream-1',
    shellAfterSequence: 0,
    sessions: [],
  })
  await expect
    .poll(() => socket.messages.filter((message) => message.kind === 'subscription.next').length)
    .toBe(3)
  socket.receive({
    kind: 'subscription.ack',
    subscriptionId: 'stream-1',
    deliveryId: first.deliveryId,
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(socket.messages.filter((message) => message.kind === 'subscription.next')).toHaveLength(3)
  socket.receive({ kind: 'unsubscribe', subscriptionId: 'stream-1' })
})

it('isolates a scoped overflow on one session while keeping the multiplexed stream and shell alive', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-overflow-'))
  roots.push(root)
  const workspace = createShellWorkspace(2)
  const server = createTestServer({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
    orchestration: { database: workspace.database },
  })
  const engine = server.services.orchestration
  const socket = createInProcessOrchestrationSocket(server.app, origin)
  const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
  const sessionB = v.parse(sessionIdSchema, workspace.sessionIds[1]!)
  try {
    socket.receive({
      kind: 'subscribe',
      method: 'subscribeStream',
      subscriptionId: 'mux',
      shellAfterSequence: 0,
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 0 }],
    })
    // Drain initial shell + session A snapshots and synchronized markers (4 frames).
    let acked = 0
    await expect
      .poll(() => {
        const deliveries = socket.messages.filter((message) => message.kind === 'subscription.next')
        for (; acked < deliveries.length; acked += 1) {
          const delivery = deliveries[acked]!
          // Withhold ACK on session A's synchronized frame so session A cannot drain further frames.
          if (delivery.item.scope.kind === 'session' && delivery.item.kind === 'synchronized') {
            continue
          }
          socket.receive({
            kind: 'subscription.ack',
            subscriptionId: 'mux',
            deliveryId: delivery.deliveryId,
          })
        }
        return deliveries.length
      })
      .toBe(4)

    const heldSessionA = socket.messages.find(
      (message) =>
        message.kind === 'subscription.next' &&
        message.item.scope.kind === 'session' &&
        message.item.kind === 'synchronized',
    )!
    if (heldSessionA.kind !== 'subscription.next') return expect.unreachable()

    // Dispatch an oversized >8 MiB delta to session A while session A withholds ACK.
    const text = 'x'.repeat(8 * 1024 * 1024)
    await engine.dispatch(
      domainCommand({
        type: 'session.message.assistant.delta',
        commandId: 'oversized-delta-a',
        sessionId: sessionA,
        messageId: 'oversized-message-a',
        delta: text,
        createdAt: new Date().toISOString(),
      }),
    )

    // Meanwhile dispatch normal traffic to session B — shell continues receiving live deltas!
    await engine.dispatch(
      domainCommand({
        type: 'session.message.assistant.delta',
        commandId: 'normal-delta-b',
        sessionId: sessionB,
        messageId: 'normal-message-b',
        delta: 'session-b-live',
        createdAt: new Date().toISOString(),
      }),
    )

    // ACK the held session A delivery so session A can deliver its scoped overflow frame.
    socket.receive({
      kind: 'subscription.ack',
      subscriptionId: 'mux',
      deliveryId: heldSessionA.deliveryId,
    })

    await expect
      .poll(() =>
        socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'session' &&
            message.item.kind === 'overflow',
        ),
      )
      .toBe(true)

    // The socket and multiplexed subscription remain open (no close, no subscription.error).
    expect(socket.closes).toEqual([])
    expect(socket.messages.some((message) => message.kind === 'subscription.error')).toBe(false)

    // Re-add session A interest at generation 2 to recover canonical text on the same subscription.
    socket.receive({
      kind: 'subscription.interest',
      subscriptionId: 'mux',
      add: [{ sessionId: sessionA, interestGeneration: 2, afterSequence: 0 }],
      remove: [],
    })
    await expect
      .poll(() => {
        for (const message of socket.messages) {
          if (message.kind !== 'subscription.next') continue
          socket.receive({
            kind: 'subscription.ack',
            subscriptionId: 'mux',
            deliveryId: message.deliveryId,
          })
        }
        return socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'session' &&
            message.item.scope.interestGeneration === 2 &&
            message.item.kind === 'snapshot',
        )
      })
      .toBe(true)

    const recoveredSnapshot = socket.messages.find(
      (message) =>
        message.kind === 'subscription.next' &&
        message.item.scope.kind === 'session' &&
        message.item.scope.interestGeneration === 2 &&
        message.item.kind === 'snapshot',
    )!
    if (
      recoveredSnapshot.kind !== 'subscription.next' ||
      recoveredSnapshot.item.kind !== 'snapshot' ||
      !('page' in recoveredSnapshot.item.snapshot)
    ) {
      return expect.unreachable('expected recovered session snapshot')
    }
    const recoveredMessage = recoveredSnapshot.item.snapshot.page.rows.find(
      (row) => row.kind === 'message' && row.message.id === 'oversized-message-a',
    )
    expect(recoveredMessage?.kind === 'message' ? recoveredMessage.message.text : '').toBe(text)

    socket.receive({ kind: 'unsubscribe', subscriptionId: 'mux' })
  } finally {
    await closeTestApps()
    workspace.close()
  }
})

it('streams multi-chunk assistant message appends in O(N) wire bytes without resending accumulated text', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-stream-wire-'))
  roots.push(root)
  const workspace = createShellWorkspace(1)
  try {
    const server = createTestServer({
      workspaceRoot: root,
      settings: testSettingsOptions(root),
      watch: false,
      orchestration: { database: workspace.database },
    })
    const engine = server.services.orchestration
    const sessionId = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
    const socket = createInProcessOrchestrationSocket(server.app, origin)
    let seen = 0
    const detailFrames: unknown[] = []
    const drain = () => {
      while (seen < socket.messages.length) {
        const next = socket.messages[seen++]!
        if (next.kind !== 'subscription.next') continue
        if (next.item.scope.kind === 'session' && next.item.kind === 'delta') {
          detailFrames.push(next)
        }
        socket.receive({
          kind: 'subscription.ack',
          subscriptionId: 'wire',
          deliveryId: next.deliveryId,
        })
      }
    }

    socket.receive({
      kind: 'subscribe',
      method: 'subscribeStream',
      subscriptionId: 'wire',
      shellAfterSequence: 0,
      sessions: [{ sessionId, interestGeneration: 1, afterSequence: 0 }],
    })
    await expect
      .poll(() => {
        drain()
        return socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'session' &&
            message.item.kind === 'synchronized',
        )
      })
      .toBe(true)

    const chunk = 'x'.repeat(4_096)
    for (let index = 0; index < 128; index += 1) {
      await engine.dispatch(
        domainCommand({
          type: 'session.message.assistant.delta',
          commandId: `wire-chunk-${index}`,
          sessionId,
          messageId: 'wire-assistant-msg',
          delta: chunk,
          createdAt: '2026-05-24T00:00:00.000Z',
        }),
      )
      await expect
        .poll(() => {
          drain()
          return detailFrames.length
        })
        .toBe(index + 1)
    }

    const totalWireBytes = detailFrames.reduce<number>(
      (sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)),
      0,
    )
    const lastFrameBytes = Buffer.byteLength(JSON.stringify(detailFrames.at(-1)))
    expect(totalWireBytes).toBeLessThan(750_000)
    expect(lastFrameBytes).toBeLessThan(6_000)

    const snapshot = await engine.sessionDetailSnapshot(sessionId)
    const finalMessage = snapshot.page.rows.find(
      (row) => row.kind === 'message' && row.message.id === 'wire-assistant-msg',
    )
    expect(finalMessage?.kind === 'message' ? finalMessage.message.text.length : 0).toBe(
      128 * 4_096,
    )

    socket.receive({ kind: 'unsubscribe', subscriptionId: 'wire' })
  } finally {
    await closeTestApps()
    workspace.close()
  }
})

it('handles missing sessions per scope on initial subscribe and dynamic interest without failing the shared stream', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-missing-session-'))
  roots.push(root)
  const workspace = createShellWorkspace(1)
  try {
    const app = createTestApp({
      workspaceRoot: root,
      settings: testSettingsOptions(root),
      watch: false,
      orchestration: { database: workspace.database },
    })
    const socket = createInProcessOrchestrationSocket(app, origin)
    const missingA = v.parse(sessionIdSchema, '90000000-0000-4000-8000-000000000001')
    const missingB = v.parse(sessionIdSchema, '90000000-0000-4000-8000-000000000002')
    let acked = 0
    const ackAll = () => {
      while (acked < socket.messages.length) {
        const next = socket.messages[acked++]!
        if (next.kind !== 'subscription.next') continue
        socket.receive({
          kind: 'subscription.ack',
          subscriptionId: 'mux',
          deliveryId: next.deliveryId,
        })
      }
    }

    socket.receive({
      kind: 'subscribe',
      method: 'subscribeStream',
      subscriptionId: 'mux',
      shellAfterSequence: 0,
      sessions: [{ sessionId: missingA, interestGeneration: 1, afterSequence: 0 }],
    })
    await expect
      .poll(() => {
        ackAll()
        const hasShellSync = socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'shell' &&
            message.item.kind === 'synchronized',
        )
        const hasMissingRemoved = socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'session' &&
            message.item.scope.sessionId === missingA &&
            message.item.kind === 'removed',
        )
        return hasShellSync && hasMissingRemoved
      })
      .toBe(true)

    socket.receive({
      kind: 'subscription.interest',
      subscriptionId: 'mux',
      add: [{ sessionId: missingB, interestGeneration: 2, afterSequence: 0 }],
      remove: [],
    })
    await expect
      .poll(() => {
        ackAll()
        return socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'session' &&
            message.item.scope.sessionId === missingB &&
            message.item.kind === 'removed',
        )
      })
      .toBe(true)

    expect(socket.closes).toEqual([])
    expect(socket.messages.map((message) => message.kind)).not.toContain('subscription.error')
    socket.receive({ kind: 'unsubscribe', subscriptionId: 'mux' })
  } finally {
    await closeTestApps()
    workspace.close()
  }
})

it('emits scoped session removal instead of a deleted head delta when deleting with a held detail ACK', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-delete-held-ack-'))
  roots.push(root)
  const workspace = createShellWorkspace(2)
  try {
    const server = createTestServer({
      workspaceRoot: root,
      settings: testSettingsOptions(root),
      watch: false,
      orchestration: { database: workspace.database },
    })
    const engine = server.services.orchestration
    const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
    const socket = createInProcessOrchestrationSocket(server.app, origin)

    socket.receive({
      kind: 'subscribe',
      method: 'subscribeStream',
      subscriptionId: 'mux',
      shellAfterSequence: 0,
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 0 }],
    })

    let heldDetailDeliveryId: number | null = null
    let scanned = 0
    await expect
      .poll(() => {
        while (scanned < socket.messages.length) {
          const message = socket.messages[scanned++]!
          if (message.kind !== 'subscription.next') continue
          if (message.item.scope.kind === 'session' && message.item.kind === 'synchronized') {
            heldDetailDeliveryId = message.deliveryId
            continue
          }
          socket.receive({
            kind: 'subscription.ack',
            subscriptionId: 'mux',
            deliveryId: message.deliveryId,
          })
        }
        return heldDetailDeliveryId !== null
      })
      .toBe(true)

    await engine.dispatch(
      domainCommand({
        type: 'session.delete',
        commandId: 'delete-held-ack-session',
        sessionId: sessionA,
      }),
    )

    // Shell removal arrives even while detail ACK is still held.
    await expect
      .poll(() =>
        socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'shell' &&
            message.item.kind === 'delta' &&
            'removedSessionIds' in message.item.delta &&
            message.item.delta.removedSessionIds.includes(sessionA),
        ),
      )
      .toBe(true)

    socket.receive({
      kind: 'subscription.ack',
      subscriptionId: 'mux',
      deliveryId: heldDetailDeliveryId!,
    })

    await expect
      .poll(() =>
        socket.messages.some(
          (message) =>
            message.kind === 'subscription.next' &&
            message.item.scope.kind === 'session' &&
            message.item.scope.sessionId === sessionA &&
            message.item.kind === 'removed',
        ),
      )
      .toBe(true)

    const deletedHeadDeltas = socket.messages.filter(
      (message) =>
        message.kind === 'subscription.next' &&
        message.item.scope.kind === 'session' &&
        message.item.scope.sessionId === sessionA &&
        message.item.kind === 'delta' &&
        'head' in message.item.delta &&
        message.item.delta.head?.deletedAt !== null,
    )
    expect(deletedHeadDeltas).toHaveLength(0)
    socket.receive({ kind: 'unsubscribe', subscriptionId: 'mux' })
  } finally {
    await closeTestApps()
    workspace.close()
  }
})
