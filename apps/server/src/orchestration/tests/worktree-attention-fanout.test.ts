import { expect, test } from 'vitest'
import { OrchestrationStreams, type MultiplexedOrchestrationStream } from '../streams'
import { createWorktreeDomain, MANAGED_ID, SECOND_SESSION_ID } from './factories/worktree-domain'
import { DOMAIN_IDS, DOMAIN_MODEL } from './factories/session-domain'

test('a shared checkout becoming missing updates every session and cannot be acknowledged away', () => {
  const fixture = createWorktreeDomain()
  fixture.create()
  fixture.ready()
  fixture.dispatch({
    type: 'session.create',
    sessionId: SECOND_SESSION_ID,
    worktreeTarget: { kind: 'current', worktreeId: MANAGED_ID },
    title: 'Shared',
    modelSelection: DOMAIN_MODEL,
  })
  const events = fixture.dispatch({ type: 'worktree.mark-missing', worktreeId: MANAGED_ID })
  expect(events.filter((event) => event.type === 'session.worktree-blocked')).toHaveLength(2)
  fixture.dispatch({ type: 'session.settle', sessionId: DOMAIN_IDS.session })
  for (const session of fixture.snapshots.shellSnapshot().sessions)
    expect(session).toMatchObject({
      attentionState: 'needs-input',
      attentionReason: 'worktree',
      hasError: true,
    })
})

test('session deletion fans the durable provider-stop guard into the same atomic shell delta', () => {
  const fixture = createWorktreeDomain()
  fixture.create()
  fixture.ready()
  const streams = new OrchestrationStreams(fixture.snapshots, { database: fixture.database })
  const stream = streams.openMultiplexedStream()
  try {
    drainFrames(stream)
    streams.publish(fixture.dispatch({ type: 'session.delete', sessionId: DOMAIN_IDS.session }))
    const [delta] = drainFrames(stream)
    expect(delta).toMatchObject({
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        removedSessionIds: [DOMAIN_IDS.session],
        upsertedWorktrees: [
          {
            id: MANAGED_ID,
            cleanupEligibility: { reason: 'provider-stop-pending', nonDeletedSessionCount: 0 },
          },
        ],
      },
    })
  } finally {
    stream.close()
  }
})

test('reconnecting from before a deletion replays both the removal and worktree update atomically', () => {
  const fixture = createWorktreeDomain()
  fixture.create()
  fixture.ready()
  const streams = new OrchestrationStreams(fixture.snapshots, { database: fixture.database })
  const initialSequence = fixture.snapshots.shellSnapshot().snapshotSequence
  streams.observeSequence(initialSequence)
  const events = fixture.dispatch({ type: 'session.delete', sessionId: DOMAIN_IDS.session })
  streams.publish(events)

  const resumed = streams.openMultiplexedStream({ shellAfterSequence: initialSequence })
  try {
    const frames = drainFrames(resumed)
    expect(frames).toMatchObject([
      {
        scope: { kind: 'shell' },
        kind: 'delta',
        delta: {
          removedSessionIds: [DOMAIN_IDS.session],
          upsertedWorktrees: [
            { id: MANAGED_ID, cleanupEligibility: { reason: 'provider-stop-pending' } },
          ],
        },
      },
      { scope: { kind: 'shell' }, kind: 'synchronized', sequence: events.at(-1)!.sequence },
    ])
  } finally {
    resumed.close()
  }
})

test('batched commits preserve both deletion fanout and later unrelated session updates', () => {
  const fixture = createWorktreeDomain()
  fixture.create()
  fixture.ready()
  fixture.dispatch({
    type: 'session.create',
    sessionId: SECOND_SESSION_ID,
    worktreeTarget: { kind: 'current', worktreeId: DOMAIN_IDS.worktree },
    title: 'Other checkout',
    modelSelection: DOMAIN_MODEL,
  })
  const streams = new OrchestrationStreams(fixture.snapshots, { database: fixture.database })
  const stream = streams.openMultiplexedStream()
  try {
    drainFrames(stream)
    const deleted = fixture.dispatch({ type: 'session.delete', sessionId: DOMAIN_IDS.session })
    const unrelated = fixture.dispatch({ type: 'session.pin', sessionId: SECOND_SESSION_ID })
    streams.publish(deleted)
    streams.publish(unrelated)
    const [delta] = drainFrames(stream)
    expect(delta).toMatchObject({
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        sequence: unrelated.at(-1)!.sequence,
        removedSessionIds: [DOMAIN_IDS.session],
        upsertedWorktrees: [{ id: MANAGED_ID }],
        upsertedSessions: [{ id: SECOND_SESSION_ID }],
      },
    })
  } finally {
    stream.close()
  }
})

function drainFrames(stream: MultiplexedOrchestrationStream) {
  const frames = []
  let deliveryId = 1
  for (;;) {
    const next = stream.pollNextReady()
    if (!next) break
    stream.markScopeInFlight(next.scopeKey, deliveryId)
    stream.ackScope(next.scopeKey, deliveryId)
    deliveryId += 1
    frames.push(next.frame)
  }
  return frames
}
