import { chatWorktree as fixtureWorktree } from '../../../../../test/factories/chat'
import { describe, expect, it } from 'vitest'
import { sessionIdSchema, type OrchestrationStreamFrame } from '@workspace/contracts'
import * as v from 'valibot'

import {
  guardOrchestrationStreamFrames,
  orchestrationStreamFrameSequence,
} from '@workspace/client-core/transport/utils/sequence'

describe('orchestration stream sequence guards', () => {
  it('reads sequence values from snapshots and stream deltas', () => {
    expect(orchestrationStreamFrameSequence(snapshotFrame(3))).toBe(3)
    expect(orchestrationStreamFrameSequence(shellDeltaFrame(5))).toBe(5)
  })

  it('rejects stale and duplicate stream frames', async () => {
    const accepted: number[] = []

    for await (const frame of guardOrchestrationStreamFrames(
      asyncItems([snapshotFrame(4), shellDeltaFrame(3), shellDeltaFrame(4), shellDeltaFrame(6)]),
    )) {
      const sequence = orchestrationStreamFrameSequence(frame)
      if (sequence !== null) accepted.push(sequence)
    }

    expect(accepted).toEqual([4, 6])
  })
})

function snapshotFrame(sequence: number): OrchestrationStreamFrame {
  return {
    scope: { kind: 'shell' },
    kind: 'snapshot',
    snapshot: {
      worktrees: [fixtureWorktree()],
      projects: [],
      snapshotSequence: sequence,
      sessions: [],
      updatedAt: '2026-05-24T00:00:00.000Z',
    },
  }
}

function shellDeltaFrame(sequence: number): OrchestrationStreamFrame {
  return {
    scope: { kind: 'shell' },
    kind: 'delta',
    delta: {
      sequence,
      upsertedProjects: [],
      removedProjectIds: [],
      upsertedWorktrees: [],
      removedWorktreeIds: [],
      upsertedSessions: [],
      removedSessionIds: [v.parse(sessionIdSchema, 'ad686244-5b2e-59be-805f-ef86eac80feb')],
    },
  }
}

async function* asyncItems<T>(items: T[]) {
  for (const item of items) {
    yield item
  }
}
