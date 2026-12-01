import {
  orchestrationStreamFrameSchema,
  sessionIdSchema,
  type OrchestrationStreamFrame,
} from '@workspace/contracts'
import * as v from 'valibot'
import { expect, test } from 'vitest'
import { guardOrchestrationStreamFrames } from '../utils/sequence'

test('guards per-scope monotonicity, isolates scopes, and resets floor on reset: true snapshots', async () => {
  const sessionId = v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000002')
  const frames: OrchestrationStreamFrame[] = [
    {
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        sequence: 9,
        upsertedProjects: [],
        removedProjectIds: [],
        upsertedWorktrees: [],
        removedWorktreeIds: [],
        upsertedSessions: [],
        removedSessionIds: [],
      },
    },
    // Duplicate shell sequence 9 is dropped.
    {
      scope: { kind: 'shell' },
      kind: 'delta',
      delta: {
        sequence: 9,
        upsertedProjects: [],
        removedProjectIds: [],
        upsertedWorktrees: [],
        removedWorktreeIds: [],
        upsertedSessions: [],
        removedSessionIds: [],
      },
    },
    // Session scope at sequence 9 is independent of shell and kept.
    {
      scope: { kind: 'session', sessionId, interestGeneration: 1 },
      kind: 'progress',
      sequence: 9,
    },
    // Ahead-cursor reset snapshot drops floor back to 3 and is kept.
    {
      scope: { kind: 'shell' },
      kind: 'snapshot',
      reset: true,
      snapshot: {
        snapshotSequence: 3,
        projects: [],
        worktrees: [],
        sessions: [],
        updatedAt: '2026-09-05T00:00:00.000Z',
      },
    },
    // Subsequent sequence 4 after reset is accepted.
    {
      scope: { kind: 'shell' },
      kind: 'synchronized',
      sequence: 4,
    },
  ].map((row) => v.parse(orchestrationStreamFrameSchema, row))

  const result: OrchestrationStreamFrame[] = []
  for await (const frame of guardOrchestrationStreamFrames(
    (async function* () {
      for (const frame of frames) yield frame
    })(),
  )) {
    result.push(frame)
  }

  expect(result.map((frame) => `${frame.scope.kind}:${frame.kind}`)).toEqual([
    'shell:delta',
    'session:progress',
    'shell:snapshot',
    'shell:synchronized',
  ])
})
