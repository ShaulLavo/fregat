import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { expect, test } from 'vitest'
import * as v from 'valibot'
import { isEvlogError } from '../../observability'
import {
  orchestrationCommandSchema,
  sessionIdSchema,
  type OrchestrationCommand,
} from '@workspace/contracts'
import * as schema from '../../db/schema'
import { initializePlatformDatabase } from '../../db/initialize'
import { commandAggregate } from '../command-receipts'
import { decideOrchestrationCommand } from '../decider'
import { OrchestrationEngine } from '../engine'
import { createEmptyReadModel } from '../read-model'
import { OrchestrationSnapshotQuery } from '../snapshot-query'
import { MANAGED_ID } from './factories/worktree-domain'
import { DOMAIN_AT, DOMAIN_IDS } from './factories/session-domain'

type LifecycleCommandType = Extract<
  OrchestrationCommand,
  { type: `worktree.${string}` | `terminal.lease.${string}` | 'session.worktree.release' }
>['type']
const lease = { terminalLeaseId: '8cd29f12-b782-4946-9ee1-9c911ec71b59', runtimeEpoch: 'epoch' }
const result = { operationId: 'operation', mode: 'safe' }
const evidence = {
  worktreeId: MANAGED_ID,
  canonicalPath: '/fixture',
  registrationGeneration: 0,
  repository: '/fixture/.git',
  administration: '/fixture/.git/worktrees/example',
  token: '8cd29f12-b782-4946-9ee1-9c911ec71b59',
}
const registration = {
  projectId: DOMAIN_IDS.project,
  canonicalPath: '/fixture',
  path: '/fixture',
  branch: null,
  registrationGeneration: 0,
  kind: 'linked',
  ownership: 'external',
  createdAt: DOMAIN_AT,
  updatedAt: DOMAIN_AT,
}

const commands = {
  'worktree.register': registration,
  'worktree.revive': { ...registration, retirementSequence: 1 },
  'worktree.retry': {},
  'worktree.cleanup': {},
  'worktree.force-cleanup': {
    authorization: { expectedHead: 'head', expectedStatusFingerprint: 'fingerprint' },
  },
  'worktree.retain': { verified: true },
  'worktree.adopt': { verified: true, branch: null, headCommit: 'head' },
  'worktree.release': {},
  'worktree.resolve-missing': {
    verified: true,
    authorization: {
      canonicalPath: '/fixture',
      registrationGeneration: 0,
      pathAbsent: true,
      adminAbsent: true,
    },
  },
  'worktree.create.complete': { operationId: 'operation', headCommit: 'head' },
  'worktree.checkout.bind': { operationId: 'operation', evidence },
  'worktree.create.fail': { operationId: 'operation', errorCode: 'git.FAILURE' },
  'worktree.cleanup.complete': result,
  'worktree.cleanup.blocked': { ...result, reason: 'dirty', changedFileCount: 1 },
  'worktree.cleanup.fail': { ...result, errorCode: 'git.FAILURE' },
  'worktree.mark-missing': {},
  'worktree.metadata.refresh': { expectedMetadataVersion: 0, branch: null, headCommit: null },
  'worktree.orphan.register': {
    projectId: DOMAIN_IDS.project,
    canonicalPath: '/fixture',
    path: '/fixture',
    branch: null,
    headCommit: null,
    registrationGeneration: 0,
    evidence,
    reason: 'unprojected-managed-path',
  },
  'worktree.pull-request.sync': { branch: 'main', pullRequest: { status: 'none' } },
  'worktree.setup.run': {},
  'worktree.setup.cancel': {},
  'worktree.setup.update': {
    setup: {
      name: 'setup',
      foreground: false,
      state: 'done',
      exitCode: 0,
      output: [],
      updatedAt: '2026-09-25T00:00:00.000Z',
    },
  },
  'session.worktree.release': {
    sessionId: DOMAIN_IDS.session,
    turnId: DOMAIN_IDS.turn,
    operationId: 'operation',
  },
  'terminal.lease.request': lease,
  'terminal.lease.claim': lease,
  'terminal.lease.activate': lease,
  'terminal.lease.terminate': lease,
  'terminal.lease.end': lease,
  'terminal.lease.mark-unknown': lease,
  'terminal.lease.adopt': { ...lease, fromRuntimeEpoch: 'stale-epoch' },
} satisfies Record<LifecycleCommandType, object>

test('every lifecycle command routes to an aggregate and produces events or a durable structured rejection', () => {
  for (const [type, payload] of Object.entries(commands)) {
    const command = v.parse(orchestrationCommandSchema, {
      commandId: `dispatch-${type}`,
      worktreeId: MANAGED_ID,
      type,
      ...payload,
    })
    expect(commandAggregate(command)).toEqual({
      kind: type.startsWith('session.') ? 'session' : 'worktree',
      id: type.startsWith('session.') ? DOMAIN_IDS.session : MANAGED_ID,
    })
    try {
      const events = decideOrchestrationCommand(command, createEmptyReadModel())
      expect(Array.isArray(events)).toBe(true)
    } catch (error) {
      expect(isEvlogError(error)).toBe(true)
      expect(error).toHaveProperty('status', expect.any(Number))
      expect(error).toHaveProperty('why', expect.any(String))
      expect(error).toHaveProperty('fix', expect.any(String))
    }
  }
})

test('cross-worktree commands validate whole worktree scope atomically without waiting on blocked session prep', async () => {
  const sqlite = new Database(':memory:', { create: true })
  const database = drizzle({ client: sqlite, schema })
  initializePlatformDatabase(database)
  const engine = new OrchestrationEngine(database)
  const blockedSession = v.parse(sessionIdSchema, '55555555-5555-4555-8555-555555555555')
  const worktreeSession = v.parse(sessionIdSchema, '66666666-6666-4666-8666-666666666666')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    await engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'project.create',
        commandId: 'wt-proj-create',
        projectId: DOMAIN_IDS.project,
        worktreeId: '20000000-0000-4000-8000-000000000001',
        title: 'Repo',
        workspaceRoot: '/fixture',
        canonicalPath: '/fixture',
        path: '',
        branch: 'main',
        registrationGeneration: 0,
        kind: 'current',
        ownership: 'protected',
        createdAt: DOMAIN_AT,
        updatedAt: DOMAIN_AT,
        intentFingerprint: 'wt-proj',
        repositoryKey: 'repo-wt',
        repositoryKind: 'git',
        repositoryIdentity: { source: 'path', canonical: '/fixture' },
        defaultModelSelection: null,
      }),
    )
    await engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'worktree.register',
        commandId: 'wt-linked-register',
        worktreeId: MANAGED_ID,
        projectId: DOMAIN_IDS.project,
        canonicalPath: '/fixture/wt-2',
        path: 'wt-2',
        branch: 'feature/wt-2',
        registrationGeneration: 0,
        kind: 'linked',
        ownership: 'external',
        createdAt: DOMAIN_AT,
        updatedAt: DOMAIN_AT,
      }),
    )
    await engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'session.create',
        commandId: 'wt-sess-1',
        sessionId: blockedSession,
        worktreeTarget: { kind: 'current', worktreeId: '20000000-0000-4000-8000-000000000001' },
        title: 'Blocked session',
        modelSelection: { providerInstanceId: 'codex', model: 'gpt-5-codex' },
        runtimeMode: 'full-access',
        interactionMode: 'default',
        createdAt: DOMAIN_AT,
      }),
    )
    await engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'session.create',
        commandId: 'wt-sess-2',
        sessionId: worktreeSession,
        worktreeTarget: { kind: 'current', worktreeId: MANAGED_ID },
        title: 'Worktree session',
        modelSelection: { providerInstanceId: 'codex', model: 'gpt-5-codex' },
        runtimeMode: 'full-access',
        interactionMode: 'default',
        createdAt: DOMAIN_AT,
      }),
    )

    // Hold blockedSession's per-session worker while worktree commands on MANAGED_ID run.
    const held = engine.sessionWorkers.enqueue(blockedSession, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise

    const refreshed = await engine.dispatch(
      v.parse(orchestrationCommandSchema, {
        type: 'worktree.metadata.refresh',
        commandId: 'wt-refresh-while-blocked',
        worktreeId: MANAGED_ID,
        expectedMetadataVersion: 0,
        branch: 'feature/wt-2-updated',
        headCommit: 'abc123',
      }),
    )
    expect(refreshed.deduped).toBe(false)
    expect((await engine.readModelSnapshot()).worktrees.get(MANAGED_ID)?.branch).toBe(
      'feature/wt-2-updated',
    )

    // Stale expectedMetadataVersion fails atomically inside the commit transaction.
    await expect(
      engine.dispatch(
        v.parse(orchestrationCommandSchema, {
          type: 'worktree.metadata.refresh',
          commandId: 'wt-refresh-stale',
          worktreeId: MANAGED_ID,
          expectedMetadataVersion: 0,
          branch: 'stale-branch',
          headCommit: 'def456',
        }),
      ),
    ).rejects.toThrow()

    release.resolve()
    await held
    expect(engine.sessionWorkers.workerCount()).toBe(0)
    expect(new OrchestrationSnapshotQuery(database).fullReadModel()).toEqual(
      await engine.readModelSnapshot(),
    )
  } finally {
    release.resolve()
    await engine.close()
    sqlite.close()
  }
})
