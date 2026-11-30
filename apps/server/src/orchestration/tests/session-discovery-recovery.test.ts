import { mkdir, symlink } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as v from 'valibot'
import { providerInstanceIdSchema, sessionIdSchema } from '@workspace/contracts'
import { SessionDiscoveryReconciler } from '../session-lifecycle/session-discovery'
import { discoveryFixture, discoveryHistory } from './factories/discovery'
import type { ProviderDiscoveredSession } from '../../provider/types'
import { closeTestApps, createTestApp } from '../../../test/server'
import { orchestrationForApp } from '../../app'
import { ClaudeProviderAdapter } from '../../provider/adapters/claude'
import { DEFAULT_CLAUDE_MODEL } from '../../provider/adapters/utils/claude-models'
import { ProviderAdapterRegistry } from '../../provider/provider-adapter-registry'
import { testSettingsOptions } from '../../settings/testing'

const instance = v.parse(providerInstanceIdSchema, 'claude-work')
const otherInstance = v.parse(providerInstanceIdSchema, 'claude-other')
const sessionId = v.parse(sessionIdSchema, '19ccf3c8-d1a9-4ae5-a2d4-456b9a772df3')
const sourceUpdatedAt = '2026-09-05T00:00:00.000Z'

function metadata(cwd: string | null): ProviderDiscoveredSession {
  return { sessionId, cwd, title: 'CLI session', sourceUpdatedAt, gitBranch: null }
}

describe('session discovery reconciliation', () => {
  it('imports a transcript through HTTP from an adopted Claude adapter without a driver', async () => {
    const fixture = await discoveryFixture()
    onTestFinished(async () => {
      await closeTestApps()
      await fixture.close()
    })
    const adapter = new ClaudeProviderAdapter({
      providerInstanceId: instance,
      env: {},
      attachmentsDir: path.join(fixture.root, 'attachments'),
      projectMcpApprovalsFile: path.join(fixture.root, 'mcp.json'),
      discoveryRunner: async () => [metadata(fixture.main)],
      historyRunner: async ({ request }) => ('usage' in request ? [] : discoveryHistory()),
    })
    const providerAdapterRegistry = new ProviderAdapterRegistry({
      adapters: [adapter],
      services: { cwd: fixture.main },
    })
    const origin = 'http://localhost:5173'
    const app = createTestApp({
      auth: { allowedOrigins: [origin] },
      settings: testSettingsOptions(fixture.root),
      watch: false,
      workspaceRoot: fixture.root,
      orchestration: { providerRuntime: true, providerAdapterRegistry },
    })
    const engine = orchestrationForApp(app)
    await engine.dispatchClientCommand({
      type: 'project.create',
      commandId: 'register-adopted-claude',
      title: 'Fixture project',
      workspaceRoot: fixture.main,
    })

    const response = await app.handle(
      new Request('http://local/orchestration/session-import', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ providerInstanceId: instance }),
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ imported: 1, skipped: {} })
    expect((await engine.readModelSnapshot()).sessions.get(sessionId)?.modelSelection).toEqual({
      providerInstanceId: instance,
      model: DEFAULT_CLAUDE_MODEL,
    })
  })

  it('retries a failed usage read while the imported messages remain unchanged', async () => {
    const fixture = await discoveryFixture()
    let reads = 0
    const reconciler = new SessionDiscoveryReconciler({
      ...fixture,
      dispatch: (command) => fixture.engine.dispatch(command),
      providerService: {
        ...fixture.providerHistory,
        discoveryInstances: () => [instance],
        discoverSessions: async () => [metadata(fixture.main)],
        importSessionUsage: async () => {
          reads += 1
          if (reads === 1) throw new TypeError('Fixture transcript temporarily unavailable')
          return 1
        },
      },
    })
    try {
      await fixture.register()
      await reconciler.scan()
      const first = await fixture.engine.shellSnapshot()
      await reconciler.scan()
      expect(reads).toBe(2)
      expect((await fixture.engine.shellSnapshot()).snapshotSequence).toBe(first.snapshotSequence)
      await reconciler.scan()
      expect(reads).toBe(2)
    } finally {
      await reconciler.close()
      await fixture.close()
    }
  })

  it('imports every session from one discovery call for all roots', async () => {
    const fixture = await discoveryFixture()
    const rows = Array.from({ length: 105 }, (_, index) => ({
      ...metadata(fixture.main),
      sessionId: v.parse(
        sessionIdSchema,
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      ),
    }))
    const calls: Array<readonly string[]> = []
    const reconciler = new SessionDiscoveryReconciler({
      ...fixture,
      dispatch: (command) => fixture.engine.dispatch(command),
      providerService: {
        ...fixture.providerHistory,
        discoveryInstances: () => [instance],
        discoverSessions: async ({ cwds }) => {
          calls.push(cwds)
          return rows
        },
      },
    })
    try {
      await fixture.register()
      expect(await reconciler.scan()).toMatchObject({ scanned: 105, imported: 105, skipped: {} })
      expect(calls).toEqual([[fixture.main]])
      expect(
        (await fixture.engine.readModelSnapshot()).sessions.get(rows[0]!.sessionId)?.modelSelection,
      ).toEqual({ providerInstanceId: instance, model: 'fixture-discovery-model' })
      expect(
        (await fixture.engine.shellSnapshot()).sessions.map((session) => session.id).sort(),
      ).toEqual(rows.map((row) => row.sessionId).sort())
    } finally {
      await reconciler.close()
      await fixture.close()
    }
  })

  it('revives a verified linked checkout after its project is reopened', async () => {
    const fixture = await discoveryFixture()
    const linked = path.join(fixture.root, 'linked')
    const reconciler = new SessionDiscoveryReconciler({
      ...fixture,
      dispatch: (command) => fixture.engine.dispatch(command),
      providerService: {
        ...fixture.providerHistory,
        discoveryInstances: () => [instance],
        discoverSessions: async () => [metadata(linked)],
      },
    })
    try {
      await fixture.initializeGit()
      await fixture.git('worktree', 'add', '-b', 'feature', linked)
      const main = await fixture.register()
      const initial = await fixture.register(linked)
      if (!main.result || !initial.result) throw new TypeError('Missing checkout registration')
      await fixture.engine.dispatchClientCommand({
        type: 'project.delete',
        commandId: 'retire-discovery-checkouts',
        projectId: main.result.projectId,
      })
      await fixture.register(fixture.main, 'reopen-discovery-project')
      expect(
        fixture.getReadModel().worktrees.get(initial.result.worktreeId)?.retiredAt,
      ).not.toBeNull()

      expect(await reconciler.scan()).toMatchObject({ imported: 1, skipped: {} })
      // A registration or revive hands the worktree to the lifecycle reactor, whose metadata
      // refresh commits after the scan returns; the snapshot is taken once that work is done.
      await fixture.engine.providerRuntimeIdle()
      const snapshot = await fixture.engine.shellSnapshot()
      expect(
        snapshot.worktrees.find((worktree) => worktree.id === initial.result?.worktreeId),
      ).toMatchObject({
        id: initial.result.worktreeId,
        kind: 'linked',
        ownership: 'external',
        registrationGeneration: 1,
      })
      expect(fixture.getReadModel().worktrees.get(initial.result.worktreeId)?.retiredAt).toBeNull()
      expect(snapshot.sessions[0]?.worktreeId).toBe(initial.result.worktreeId)
      const events = (await fixture.engine.replay({ afterSequence: 0 })).events
      expect(
        events.filter(
          (event) =>
            event.type === 'worktree.revived' && event.aggregateId === initial.result?.worktreeId,
        ),
      ).toHaveLength(1)
      await reconciler.scan()
      expect((await fixture.engine.shellSnapshot()).snapshotSequence).toBe(
        snapshot.snapshotSequence,
      )
    } finally {
      await reconciler.close()
      await fixture.close()
    }
  })

  it('imports once, refreshes changed metadata, and keeps deleted and cross-account identities closed', async () => {
    const fixture = await discoveryFixture()
    let row = metadata(fixture.main)
    let providerInstanceId = instance
    const reconciler = new SessionDiscoveryReconciler({
      ...fixture,
      dispatch: (command) => fixture.engine.dispatch(command),
      providerService: {
        ...fixture.providerHistory,
        discoveryInstances: () => [providerInstanceId],
        discoverSessions: async () => [row],
      },
    })
    try {
      await fixture.register()
      expect(await reconciler.scan()).toMatchObject({ imported: 1 })
      const first = await fixture.engine.shellSnapshot()
      expect(first.sessions).toHaveLength(1)
      expect(first.sessions[0]).toMatchObject({
        id: sessionId,
        title: 'CLI session',
        origin: 'discovered',
        runtime: null,
      })
      expect(await reconciler.scan()).toMatchObject({ imported: 0 })
      expect((await fixture.engine.shellSnapshot()).snapshotSequence).toBe(first.snapshotSequence)
      row = { ...row, title: 'Renamed in CLI', sourceUpdatedAt: '2026-09-05T01:00:00.000Z' }
      await reconciler.scan()
      expect((await fixture.engine.shellSnapshot()).sessions[0]?.title).toBe('Renamed in CLI')
      providerInstanceId = otherInstance
      expect(await reconciler.scan()).toMatchObject({
        skipped: { 'provider-instance-conflict': 1 },
      })
      providerInstanceId = instance
      await fixture.engine.dispatchClientCommand({
        type: 'session.delete',
        commandId: 'delete-discovered',
        sessionId,
      })
      expect(await reconciler.scan()).toMatchObject({ skipped: { 'deleted-session': 1 } })
      expect((await fixture.engine.shellSnapshot()).sessions).toEqual([])
    } finally {
      await reconciler.close()
      await fixture.close()
    }
  })

  it('canonicalizes cwd, chooses the nested registered checkout, and refuses reparenting or unknown directories', async () => {
    const fixture = await discoveryFixture()
    const nested = path.join(fixture.main, 'nested')
    const alias = path.join(fixture.root, 'alias')
    await mkdir(nested)
    await symlink(nested, alias)
    let row = metadata(alias)
    const reconciler = new SessionDiscoveryReconciler({
      ...fixture,
      dispatch: (command) => fixture.engine.dispatch(command),
      providerService: {
        ...fixture.providerHistory,
        discoveryInstances: () => [instance],
        discoverSessions: async () => [row],
      },
    })
    try {
      await fixture.register()
      const nestedRegistration = await fixture.register(nested)
      await reconciler.scan()
      expect((await fixture.engine.shellSnapshot()).sessions[0]?.worktreeId).toBe(
        nestedRegistration.result?.worktreeId,
      )
      row = metadata(fixture.main)
      expect(await reconciler.scan()).toMatchObject({ skipped: { 'session-reparent-conflict': 1 } })
      row = metadata(null)
      expect(await reconciler.scan()).toMatchObject({ skipped: { 'missing-cwd': 1 } })
      row = metadata(fixture.root)
      expect(await reconciler.scan()).toMatchObject({ skipped: { 'unknown-cwd': 1 } })
    } finally {
      await reconciler.close()
      await fixture.close()
    }
  })

  it('verifies an external Git worktree before registering it and converges repeated scans', async () => {
    const fixture = await discoveryFixture()
    const linked = path.join(fixture.root, 'linked')
    const reconciler = new SessionDiscoveryReconciler({
      ...fixture,
      dispatch: (command) => fixture.engine.dispatch(command),
      providerService: {
        ...fixture.providerHistory,
        discoveryInstances: () => [instance],
        discoverSessions: async () => [metadata(linked)],
      },
    })
    try {
      await fixture.initializeGit()
      await fixture.git('worktree', 'add', '-b', 'feature', linked)
      await fixture.register()
      expect(await reconciler.scan()).toMatchObject({ imported: 1, skipped: {} })
      await fixture.engine.providerRuntimeIdle()
      const first = await fixture.engine.shellSnapshot()
      expect(first.worktrees).toHaveLength(2)
      const worktree = first.worktrees.find((entry) => entry.canonicalPath === linked)
      expect(worktree).toMatchObject({ kind: 'linked', ownership: 'external', branch: 'feature' })
      expect(first.sessions[0]?.worktreeId).toBe(worktree?.id)
      await reconciler.scan()
      await fixture.engine.providerRuntimeIdle()
      expect((await fixture.engine.shellSnapshot()).snapshotSequence).toBe(first.snapshotSequence)
    } finally {
      await reconciler.close()
      await fixture.close()
    }
  })
})
