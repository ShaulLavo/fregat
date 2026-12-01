import {
  orchestrationStreamFrameSequence,
  type OrchestrationStreamFrame,
  type OrchestrationStreamScope,
} from '@workspace/contracts'

export { orchestrationStreamFrameSequence }

export function orchestrationStreamScopeKey(scope: OrchestrationStreamScope) {
  if (scope.kind === 'shell') return 'shell'

  return `session:${scope.sessionId}:${scope.interestGeneration}`
}

type ScopeFloor = {
  lastSequence: number
  snapshotFloor: number
}

/**
 * Per-scope monotonic guard for multiplexed stream frames. A `reset: true`
 * snapshot resets that scope's sequence floor (used for ahead-cursor resets and
 * history replacements).
 */
export async function* guardOrchestrationStreamFrames(
  stream: AsyncIterable<OrchestrationStreamFrame>,
  initialFloors: ReadonlyMap<string, number> = new Map(),
) {
  const floors = new Map<string, ScopeFloor>()
  for (const [key, sequence] of initialFloors) {
    floors.set(key, { lastSequence: sequence, snapshotFloor: sequence })
  }

  for await (const frame of stream) {
    const key = orchestrationStreamScopeKey(frame.scope)
    const floor = floors.get(key) ?? { lastSequence: -1, snapshotFloor: -1 }
    floors.set(key, floor)

    if (frame.kind === 'overflow' || frame.kind === 'removed') {
      yield frame
      continue
    }

    const nextSequence = orchestrationStreamFrameSequence(frame)
    if (frame.kind === 'snapshot') {
      if (frame.reset || nextSequence > floor.snapshotFloor) {
        floor.snapshotFloor = nextSequence
        floor.lastSequence = nextSequence
        yield frame
      }
      continue
    }

    if (frame.kind === 'delta') {
      if (nextSequence <= floor.snapshotFloor || nextSequence <= floor.lastSequence) continue
      floor.lastSequence = nextSequence
      yield frame
      continue
    }

    // `synchronized` and `progress` advance coverage without dropping equal-sequence markers.
    if (nextSequence < floor.lastSequence) continue
    floor.lastSequence = nextSequence
    yield frame
  }
}
