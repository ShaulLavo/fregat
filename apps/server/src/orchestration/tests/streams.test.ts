import serverPackage from '../../../package.json' with { type: 'json' }
import { describe, expect, it } from 'vitest'
import * as v from 'valibot'
import {
  ORCHESTRATION_RESUME_MAX_GAP,
  ORCHESTRATION_WS_PROTOCOL_VERSION,
  orchestrationStreamFrameSchema,
  orchestrationWsServerConfigSchema,
  sessionIdSchema,
  type OrchestrationSessionInterest,
  type OrchestrationStreamFrame,
} from '@workspace/contracts'
import {
  MultiplexedOrchestrationStream,
  OrchestrationStreamHub,
  OrchestrationStreams,
  sessionScopeKey,
} from '../streams'
import { orchestrationWsServerConfig } from '../ws-rpc'
import { readEnvironmentIdentity } from '../../db/environment-identity'
import {
  assistantDeltaEvent,
  createShellWorkspace,
  sessionDeletedEvent,
} from './factories/shell-workspace'

describe('projected shell and session stream deltas', () => {
  it('reads only the changed session on shell delta, not the whole workspace', async () => {
    const workspace = createShellWorkspace(40)
    const hub = new OrchestrationStreamHub()
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub,
    })
    const reader = await openStream(streams)

    workspace.resetQueryCount()
    const events = workspace.commit([
      assistantDeltaEvent('00000000-0000-4000-8000-000000000007', 'hello'),
    ])
    streams.publish(events)
    const frame = await reader.nextAndAck()

    expect(frame).toMatchObject({
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        upsertedSessions: [{ id: '00000000-0000-4000-8000-000000000007' }],
      },
    })
    // Constant targeted reads: never scales with the 40 sessions in the workspace.
    expect(workspace.queryCount()).toBeLessThan(12)
    reader.close()
    workspace.close()
  })

  it('coalesces a burst of queued shell deltas into a single shell delta frame while unacked', async () => {
    const workspace = createShellWorkspace(20)
    const hub = new OrchestrationStreamHub()
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub,
    })
    const reader = await openStream(streams)
    // Hold the first live delta unacked so subsequent deltas coalesce in the shell queue.
    streams.publish(
      workspace.commit([assistantDeltaEvent('00000000-0000-4000-8000-000000000007', 'first')]),
    )
    const first = await reader.nextWithoutAck()
    expect(first.frame.kind).toBe('delta')

    for (let index = 0; index < 20; index += 1) {
      streams.publish(
        workspace.commit([
          assistantDeltaEvent('00000000-0000-4000-8000-000000000007', `delta-${index}`),
        ]),
      )
    }

    reader.ack(first)
    const coalesced = await reader.nextAndAck()
    expect(coalesced).toMatchObject({
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        upsertedSessions: [{ id: '00000000-0000-4000-8000-000000000007' }],
      },
    })
    expect(reader.poll()).toBeNull()
    reader.close()
    workspace.close()
  })

  it('emits a removal when a session is deleted', async () => {
    const workspace = createShellWorkspace(4)
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub: new OrchestrationStreamHub(),
    })
    const reader = await openStream(streams)

    const events = workspace.commit([
      assistantDeltaEvent('00000000-0000-4000-8000-000000000002', 'about to go'),
      sessionDeletedEvent('00000000-0000-4000-8000-000000000002'),
    ])
    streams.publish(events)
    const frame = await reader.nextAndAck()

    expect(frame).toMatchObject({
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        removedSessionIds: ['00000000-0000-4000-8000-000000000002'],
      },
    })
    reader.close()
    workspace.close()
  })
})

describe('multiplexed stream resume, isolation, and progress watermarks', () => {
  it('resumes shell and session scopes from compact projected records without snapshotting', async () => {
    const workspace = createShellWorkspace(10)
    const hub = new OrchestrationStreamHub()
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub,
    })
    const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
    const sessionB = v.parse(sessionIdSchema, workspace.sessionIds[1]!)

    const first = workspace.commit([assistantDeltaEvent(sessionA, 'one')])
    const second = workspace.commit([assistantDeltaEvent(sessionB, 'two')])
    streams.publish(first)
    streams.publish(second)
    const cursor = first.at(-1)?.sequence ?? 0

    const stream = streams.openMultiplexedStream({
      shellAfterSequence: cursor,
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: cursor }],
    })
    const frames = drainReadyFrames(stream)
    const shellFrames = frames.filter((frame) => frame.scope.kind === 'shell')
    const sessionAFrames = frames.filter(
      (frame) => frame.scope.kind === 'session' && frame.scope.sessionId === sessionA,
    )

    expect(shellFrames.map((frame) => frame.kind)).toEqual(['delta', 'synchronized'])
    // Session A had no changes after `cursor`, so it resumes cleanly with synchronized only.
    expect(sessionAFrames).toEqual([
      {
        scope: { kind: 'session', sessionId: sessionA, interestGeneration: 1 },
        kind: 'synchronized',
        sequence: second.at(-1)?.sequence,
      },
    ])
    stream.close()
    workspace.close()
  })

  it('emits reset: true snapshot when client cursor is ahead of server head', () => {
    const workspace = createShellWorkspace(2)
    const hub = new OrchestrationStreamHub()
    hub.observeSequence(5)
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub,
    })
    const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)

    const stream = streams.openMultiplexedStream({
      shellAfterSequence: 500,
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 500 }],
    })
    const frames = drainReadyFrames(stream)
    const shellSnapshot = frames.find(
      (frame) => frame.scope.kind === 'shell' && frame.kind === 'snapshot',
    )
    const sessionSnapshot = frames.find(
      (frame) => frame.scope.kind === 'session' && frame.kind === 'snapshot',
    )

    expect(shellSnapshot).toMatchObject({ kind: 'snapshot', reset: true })
    expect(sessionSnapshot).toMatchObject({ kind: 'snapshot', reset: true })
    stream.close()
    workspace.close()
  })

  it('advances unrelated scope progress watermark past ORCHESTRATION_RESUME_MAX_GAP with zero budget cost', async () => {
    const workspace = createShellWorkspace(2)
    const hub = new OrchestrationStreamHub()
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub,
    })
    const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
    const sessionB = v.parse(sessionIdSchema, workspace.sessionIds[1]!)

    const reader = await openStream(streams, {
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 0 }],
    })

    // Generate > ORCHESTRATION_RESUME_MAX_GAP commits on session B only.
    const totalCommits = ORCHESTRATION_RESUME_MAX_GAP + 25
    let finalSequence = 0
    for (let index = 0; index < totalCommits; index += 1) {
      const committed = workspace.commit([assistantDeltaEvent(sessionB, `b-${index}`)])
      finalSequence = committed.at(-1)!.sequence
      streams.publish(committed)
    }

    // Drain shell + session A frames: session A receives a coalesced progress frame, never deltas.
    const frames = drainReadyFrames(reader.stream)
    const sessionAFrames = frames.filter(
      (frame) => frame.scope.kind === 'session' && frame.scope.sessionId === sessionA,
    )
    expect(sessionAFrames).toEqual([
      {
        scope: { kind: 'session', sessionId: sessionA, interestGeneration: 1 },
        kind: 'progress',
        sequence: finalSequence,
      },
    ])

    // Reconnecting session A with the progressed watermark resumes with zero snapshot!
    const resumed = streams.openMultiplexedStream({
      shellAfterSequence: finalSequence,
      sessions: [{ sessionId: sessionA, interestGeneration: 2, afterSequence: finalSequence }],
    })
    const resumedFrames = drainReadyFrames(resumed)
    expect(resumedFrames.filter((frame) => frame.scope.kind === 'session')).toEqual([
      {
        scope: { kind: 'session', sessionId: sessionA, interestGeneration: 2 },
        kind: 'synchronized',
        sequence: finalSequence,
      },
    ])

    resumed.close()
    reader.close()
    workspace.close()
  })

  it('isolates an over-budget import on session B from a stalled session A, while positive control overflows only session A', async () => {
    const workspace = createShellWorkspace(2)
    const hub = new OrchestrationStreamHub()
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.countedDatabase,
      hub,
    })
    const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
    const sessionB = v.parse(sessionIdSchema, workspace.sessionIds[1]!)

    const reader = await openStream(streams, {
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: 0 }],
      limits: { maxItems: 50, maxBytes: 64 * 1024 },
    })

    // Hold ACK on session A by delivering one delta and NOT acknowledging it.
    streams.publish(workspace.commit([assistantDeltaEvent(sessionA, 'hold-ack')]))
    let heldA: { scopeKey: string; deliveryId: number; frame: OrchestrationStreamFrame } | null =
      null
    for (;;) {
      const next = reader.poll()
      if (!next) break
      if (next.frame.scope.kind === 'session' && next.frame.scope.sessionId === sessionA) {
        heldA = next
        break
      }
      reader.ack(next)
    }
    expect(heldA?.frame.kind).toBe('delta')
    expect(reader.stream.scopeBudgetUsage(sessionScopeKey(sessionA))).toEqual({
      items: 0,
      bytes: 0,
    })

    // Push > 128 KiB of traffic onto unrelated session B while session A withholds ACK.
    const bigChunk = 'b'.repeat(32 * 1024)
    let afterBSequence = 0
    for (let index = 0; index < 6; index += 1) {
      const committed = workspace.commit([assistantDeltaEvent(sessionB, `${index}:${bigChunk}`)])
      afterBSequence = committed.at(-1)!.sequence
      streams.publish(committed)
    }

    // Session A budget must remain 0 bytes; shell stays connected with no overflow.
    expect(reader.stream.scopeBudgetUsage(sessionScopeKey(sessionA))).toEqual({
      items: 0,
      bytes: 0,
    })
    expect(reader.stream.isClosed).toBe(false)

    // Acknowledge session A -> receives coalesced progress watermark (not overflow!).
    reader.ack(heldA!)
    const postAckFrames = drainReadyFrames(reader.stream)
    const postAckA = postAckFrames.filter(
      (frame) => frame.scope.kind === 'session' && frame.scope.sessionId === sessionA,
    )
    expect(postAckA).toEqual([
      {
        scope: { kind: 'session', sessionId: sessionA, interestGeneration: 1 },
        kind: 'progress',
        sequence: afterBSequence,
      },
    ])

    // Positive control: hold ACK on session A and push > 64 KiB directly to session A.
    streams.publish(workspace.commit([assistantDeltaEvent(sessionA, 'trigger-hold')]))
    let heldA2: { scopeKey: string; deliveryId: number; frame: OrchestrationStreamFrame } | null =
      null
    for (;;) {
      const next = reader.poll()
      if (!next) break
      if (next.frame.scope.kind === 'session' && next.frame.scope.sessionId === sessionA) {
        heldA2 = next
        break
      }
      reader.ack(next)
    }
    expect(heldA2?.frame.kind).toBe('delta')
    for (let index = 0; index < 4; index += 1) {
      streams.publish(workspace.commit([assistantDeltaEvent(sessionA, `ov-${index}:${bigChunk}`)]))
    }
    reader.ack(heldA2!)
    const afterOverflow = drainReadyFrames(reader.stream)
    expect(
      afterOverflow.some(
        (frame) =>
          frame.scope.kind === 'session' &&
          frame.scope.sessionId === sessionA &&
          frame.kind === 'overflow',
      ),
    ).toBe(true)
    // Shell scope stayed healthy with no overflow.
    expect(
      afterOverflow.some((frame) => frame.scope.kind === 'shell' && frame.kind === 'overflow'),
    ).toBe(false)
    expect(reader.stream.isClosed).toBe(false)

    // Replacing session A interest recovers it cleanly on the same multiplexed stream.
    reader.stream.updateInterest({
      add: [{ sessionId: sessionA, interestGeneration: 2, afterSequence: 0 }],
    })
    const recovered = drainReadyFrames(reader.stream)
    expect(
      recovered.some(
        (frame) =>
          frame.scope.kind === 'session' &&
          frame.scope.sessionId === sessionA &&
          frame.scope.interestGeneration === 2 &&
          frame.kind === 'snapshot',
      ),
    ).toBe(true)

    reader.close()
    workspace.close()
  })
})

describe('resume plan', () => {
  it('classifies every cursor a snapshot has to answer', () => {
    const hub = new OrchestrationStreamHub()
    hub.observeSequence(50)

    expect(hub.resumePlan(0)).toMatchObject({ kind: 'snapshot', reason: 'no-cursor', reset: false })
    expect(hub.resumePlan(80)).toMatchObject({
      kind: 'snapshot',
      reason: 'cursor-ahead',
      reset: true,
    })
    expect(hub.resumePlan(10)).toMatchObject({
      kind: 'snapshot',
      reason: 'history-evicted',
      reset: false,
    })
    expect(hub.resumePlan(50)).toMatchObject({ kind: 'replay', records: [] })

    hub.observeSequence(ORCHESTRATION_RESUME_MAX_GAP + 200)
    expect(hub.resumePlan(50)).toMatchObject({
      kind: 'snapshot',
      reason: 'gap-too-large',
      reset: false,
    })
  })
})

describe('event replay bounds', () => {
  it('pages internal event store reads instead of decoding the whole log', () => {
    const workspace = createShellWorkspace(1)
    for (let index = 0; index < 1_100; index += 1) {
      workspace.eventStore.append([
        assistantDeltaEvent('00000000-0000-4000-8000-000000000000', `delta-${index}`),
      ])
    }

    const capped = workspace.eventStore.readAfter({ afterSequence: 0 })
    const paged = workspace.eventStore.readAfter({ afterSequence: 0, limit: 10 })
    const overAsked = workspace.eventStore.readAfter({ afterSequence: 0, limit: 100_000 })
    const nextPage = workspace.eventStore.readAfter({
      afterSequence: paged.at(-1)?.sequence ?? 0,
      limit: 10,
    })

    expect(capped).toHaveLength(1_000)
    expect(paged).toHaveLength(10)
    expect(overAsked).toHaveLength(1_000)
    expect(nextPage[0]?.sequence).toBe((paged.at(-1)?.sequence ?? 0) + 1)
    workspace.close()
  })
})

describe('connection handshake', () => {
  it('reports the server version and the protocol v10 limits a client resumes against', () => {
    const workspace = createShellWorkspace(0)
    const identity = readEnvironmentIdentity(workspace.database)
    const config = v.parse(orchestrationWsServerConfigSchema, orchestrationWsServerConfig(identity))

    expect(config.serverVersion).toBe(serverPackage.version)
    expect(config.protocolVersion).toBe(ORCHESTRATION_WS_PROTOCOL_VERSION)
    expect(config.capabilities).toEqual({ resume: true, synchronizedMarker: true })
    expect(config.limits).toEqual({ resumeMaxGap: ORCHESTRATION_RESUME_MAX_GAP })
    expect(config.environmentId).toBe(identity.id)
    expect(orchestrationWsServerConfig(identity).serverInstanceId).toBe(config.serverInstanceId)
    workspace.close()
  })

  it('enforces per-scope item budget during reconnect replay and tracks replay budget usage', () => {
    const workspace = createShellWorkspace(2)
    const hub = new OrchestrationStreamHub()
    const streams = new OrchestrationStreams(workspace.snapshots, {
      database: workspace.database,
      hub,
    })
    const sessionA = v.parse(sessionIdSchema, workspace.sessionIds[0]!)
    const baseSequence = workspace.snapshots.shellSnapshot().snapshotSequence
    hub.observeSequence(baseSequence)

    for (let index = 1; index <= 3; index += 1) {
      const events = workspace.commit([assistantDeltaEvent(sessionA, `chunk-${index}`)])
      streams.publish(events)
    }

    const overBudget = streams.openMultiplexedStream({
      shellAfterSequence: baseSequence,
      sessions: [{ sessionId: sessionA, interestGeneration: 1, afterSequence: baseSequence }],
      limits: { maxItems: 1, maxBytes: 1_000_000 },
    })
    try {
      const frames = drainReadyFrames(overBudget).filter(
        (frame) => frame.scope.kind === 'session' && frame.scope.sessionId === sessionA,
      )
      expect(frames.filter((frame) => frame.kind === 'delta').length).toBeLessThanOrEqual(1)
      expect(frames.some((frame) => frame.kind === 'snapshot' && frame.reset === true)).toBe(true)
    } finally {
      overBudget.close()
    }

    // When replay fits within budget (1 delta <= maxItems: 1), usage reflects the queued delta until drained.
    const withinBudget = streams.openMultiplexedStream({
      shellAfterSequence: baseSequence + 2,
      sessions: [{ sessionId: sessionA, interestGeneration: 2, afterSequence: baseSequence + 2 }],
      limits: { maxItems: 1, maxBytes: 1_000_000 },
    })
    try {
      const usageBefore = withinBudget.scopeBudgetUsage(sessionScopeKey(sessionA))
      expect(usageBefore?.items).toBe(1)
      expect(usageBefore?.bytes).toBeGreaterThan(0)
      const frames = drainReadyFrames(withinBudget).filter(
        (frame) => frame.scope.kind === 'session' && frame.scope.sessionId === sessionA,
      )
      expect(frames.map((frame) => frame.kind)).toEqual(['delta', 'synchronized'])
      expect(withinBudget.scopeBudgetUsage(sessionScopeKey(sessionA))).toEqual({
        items: 0,
        bytes: 0,
      })
    } finally {
      withinBudget.close()
      workspace.close()
    }
  })

  it('unregisters hub subscriber when constructor initialization throws', () => {
    const workspace = createShellWorkspace(1)
    const hub = new OrchestrationStreamHub()
    // Closing the database makes the constructor's initial shellSnapshot() throw.
    workspace.close()

    expect(() => new MultiplexedOrchestrationStream(hub, workspace.snapshots, {})).toThrow()
    expect(hub.subscriberCount).toBe(0)
  })
})

function drainReadyFrames(stream: MultiplexedOrchestrationStream): OrchestrationStreamFrame[] {
  const frames: OrchestrationStreamFrame[] = []
  let deliveryId = 1
  for (;;) {
    const ready = stream.pollNextReady()
    if (!ready) break
    const parsed = v.parse(orchestrationStreamFrameSchema, ready.frame)
    stream.markScopeInFlight(ready.scopeKey, deliveryId)
    stream.ackScope(ready.scopeKey, deliveryId)
    deliveryId += 1
    frames.push(parsed)
  }
  return frames
}

async function openStream(
  streams: OrchestrationStreams,
  options: {
    readonly shellAfterSequence?: number
    readonly sessions?: readonly OrchestrationSessionInterest[]
    readonly limits?: { readonly maxItems: number; readonly maxBytes: number }
  } = {},
) {
  const stream = streams.openMultiplexedStream(options)
  let nextDeliveryId = 1
  // Drain initial snapshot + synchronized frames across all initial scopes.
  const initial = drainReadyFrames(stream)
  expect(
    initial.some((frame) => frame.scope.kind === 'shell' && frame.kind === 'synchronized'),
  ).toBe(true)

  return {
    stream,
    close: () => stream.close(),
    poll: () => {
      const ready = stream.pollNextReady()
      if (!ready) return null
      const deliveryId = nextDeliveryId++
      stream.markScopeInFlight(ready.scopeKey, deliveryId)
      return {
        scopeKey: ready.scopeKey,
        deliveryId,
        frame: v.parse(orchestrationStreamFrameSchema, ready.frame),
      }
    },
    ack: (delivery: { scopeKey: string; deliveryId: number }) => {
      stream.ackScope(delivery.scopeKey, delivery.deliveryId)
    },
    nextWithoutAck: async () => {
      for (;;) {
        const ready = stream.pollNextReady()
        if (ready) {
          const deliveryId = nextDeliveryId++
          stream.markScopeInFlight(ready.scopeKey, deliveryId)
          return {
            scopeKey: ready.scopeKey,
            deliveryId,
            frame: v.parse(orchestrationStreamFrameSchema, ready.frame),
          }
        }
        await stream.waitForReady()
      }
    },
    nextAndAck: async () => {
      for (;;) {
        const ready = stream.pollNextReady()
        if (ready) {
          const deliveryId = nextDeliveryId++
          stream.markScopeInFlight(ready.scopeKey, deliveryId)
          stream.ackScope(ready.scopeKey, deliveryId)
          return v.parse(orchestrationStreamFrameSchema, ready.frame)
        }
        await stream.waitForReady()
      }
    },
  }
}
