import { orchestrationForApp, updateForApp } from '../../app'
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
import { closeTestApps, createTestApp } from '../../../test/server'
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
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    update: { root: production, restart: () => {} },
    watch: false,
  })
  const socket = createInProcessOrchestrationSocket(app, origin)

  expect(socket.messages.map((message) => message.kind)).toEqual(['connected', 'server.update'])
  expect(socket.messages[1]).toEqual({
    kind: 'server.update',
    update: { phase: 'serving', pending: null, liveCheck: null },
  })

  const staged = path.join(production, 'releases', 'staged-release')
  await mkdir(staged, { recursive: true })
  await symlink(staged, path.join(production, 'pending'))
  updateForApp(app).reread('signal')
  updateForApp(app).reread('signal')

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
  updateForApp(app).reread('signal')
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

it('lets WS upgrades reach socket authentication while the descriptor keeps HTTP auth', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'platform-ws-upgrade-'))
  roots.push(root)
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
  })

  for (const requestOrigin of [origin, 'http://evil.localhost']) {
    const upgrade = await app.handle(
      new Request('http://local/orchestration/rpc', {
        headers: { origin: requestOrigin, upgrade: 'websocket', connection: 'Upgrade' },
      }),
    )
    // In-process requests have no Bun socket to upgrade; this response proves the WS handler ran.
    expect(upgrade.status).toBe(400)
    expect(await upgrade.text()).toBe('Expected a websocket connection')
  }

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
  const app = createTestApp({
    workspaceRoot: root,
    settings: testSettingsOptions(root),
    watch: false,
    orchestration: { database: workspace.database },
  })
  const engine = orchestrationForApp(app)
  const socket = createInProcessOrchestrationSocket(app, origin)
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
