import { beforeEach, onTestFinished } from 'vitest'
import { DEFAULT_SETTING_VALUES } from '@workspace/contracts'
import { inProcessOrchestrationSocketFactory } from '@workspace/client-core/test/in-process-orchestration-socket'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { writeBootMirror } from '@/lib/application/settings-boot-mirror'
import { currentRailEnvironments } from '@/features/chat-mode/state/rail-environments'
import { createEnvironmentConnections } from '@/state/environment-connections'
import { readConnectedMachines } from '@/state/connected-machines'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { SettingsOwnerProvider } from '@/features/settings/providers/owner-provider'
import { SettingsSyncService } from '@/features/settings/state/sync-service'
import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { documentKey, settingsJsonDocument } from '@/lib/documents/utils/identity'
import { fetchSettings } from '@/lib/settings-owner/state/transport'
import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { settingsDocumentKey, settingsOwnerFor } from '@/lib/settings-owner/state/owner-registry'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'
import { makeTestServer } from '../../../test/server'
import { expect, test } from '../../../test/fixtures'
import {
  createFederationHarness,
  registerFederatedProject,
} from '../../../test/factories/federation'
import {
  closeChatTransports,
  dispatchCommandForEnvironment,
  transportFor,
} from '@/lib/chat-session/state/active-transports'
import { readCachedEnvironmentBindings } from '@/lib/environments/state/binding-cache'
import { selectServerConnection } from '@workspace/client-core/environments/state/store'
import { createSessionLifecycleCommand } from '@workspace/client-core/chat/commands'
import { createObservedInProcessClient } from '../../../test/client'
import { installTestClient } from '../../../test/factories/client-binding'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { clientForQueryClient, queryClientFor } from '@/lib/environments/state/query-clients'
import {
  activeServerOrigin,
  getClient,
  setActiveServerOrigin,
  setClient,
  serverEndpoint,
} from '@/lib/environments/client'

beforeEach(() => localStorage.clear())

test('renaming a connected machine preserves its transport and updates its rail label', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  await waitFor(() => expect(transportFor(h.descriptorB.environmentId)?.closed).toBe(false))
  const transport = transportFor(h.descriptorB.environmentId)
  h.connections.configureMachines({
    remote: { kind: 'origin', url: h.originB, label: 'Renamed machine' },
  })
  expect(transportFor(h.descriptorB.environmentId)).toBe(transport)
  expect(useEnvironmentsStore.getState().entries[h.originB]?.label).toBe('Renamed machine')
})

test('editing a disconnected machine keeps it idle without reconnecting', async ({ server }) => {
  const h = await createFederationHarness(server)
  await h.connections.disconnectMachine('remote')
  expect(
    h.connections.store.getState().machines.find((entry) => entry.name === 'remote')?.phase,
  ).toBe('idle')
  h.connections.configureMachines({ remote: { kind: 'origin', url: 'http://localhost:37967' } })
  await Promise.resolve()
  expect(
    h.connections.store.getState().machines.find((entry) => entry.name === 'remote')?.phase,
  ).toBe('idle')
  expect(readConnectedMachines()).not.toContain('remote')
})

test('editing an endpoint retains its expected identity and cannot turn a primary alias failure into a primary outage', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  await h.connections.connectMachine('alias')
  const primaryTransport = transportFor(h.descriptorA.environmentId)
  h.connections.configureMachines({
    remote: { kind: 'origin', url: h.originB },
    alias: { kind: 'origin', url: h.originB },
  })
  await waitFor(() =>
    expect(
      h.connections.store.getState().machines.find((machine) => machine.name === 'alias')?.phase,
    ).toBe('identity-drift'),
  )
  expect(
    h.connections.store.getState().machines.find((machine) => machine.name === 'alias')
      ?.environmentId,
  ).toBe(h.descriptorA.environmentId)
  expect(useEnvironmentsStore.getState().entries[h.originA]?.phase).toBe('live')
  expect(transportFor(h.descriptorA.environmentId)).toBe(primaryTransport)
})

test('replacing a confirmed endpoint keeps its existing QueryClient and retained editor runtime', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  const alias = 'http://localhost:37903'
  const previousOrigin = activeServerOrigin()
  const previousClient = getClient()
  setActiveServerOrigin(alias)
  setClient(h.clientB)
  setActiveServerOrigin(previousOrigin)
  setClient(previousClient)
  h.application.activateEnvironment(h.originB)
  const editor = h.application.getSnapshot().editor
  const queryClient = queryClientFor(h.originB)
  const client = clientForQueryClient(queryClient)
  const previousTransport = transportFor(h.descriptorB.environmentId)
  h.connections.configureMachines({ remote: { kind: 'origin', url: alias } })
  await waitFor(() =>
    expect(
      h.connections.store.getState().machines.find((machine) => machine.name === 'remote')?.phase,
    ).toBe('live'),
  )
  expect(serverEndpoint(h.originB)).toBe(alias)
  expect(queryClientFor(h.originB)).toBe(queryClient)
  expect(clientForQueryClient(queryClient)).toBe(client)
  expect(h.application.getSnapshot().editor).toBe(editor)
  expect(transportFor(h.descriptorB.environmentId)).not.toBe(previousTransport)
  expect(previousTransport?.closed).toBe(true)
})

test('authoritative removal drops a remembered machine, and only an explicit re-add reconnects it', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  const project = await registerFederatedProject(h.serverB, h.clientB, 'B')
  await waitFor(() =>
    expect(
      useChatProjectionStore.getState().slices[h.descriptorB.environmentId]?.projectIds,
    ).toContain(project.projectId),
  )
  h.connections.stop()
  useChatProjectionStore.getState().dropEnvironment(h.descriptorB.environmentId)
  const config = { remote: { kind: 'origin', url: h.originB } } as const
  writeBootMirror({ ...DEFAULT_SETTING_VALUES, 'environments.machines': config })
  onTestFinished(() => writeBootMirror(DEFAULT_SETTING_VALUES))
  const created: string[] = []
  const restored = createEnvironmentConnections({
    createTransport: (origin) => {
      created.push(origin)
      const owner = origin === h.originA ? h.serverA : h.serverB
      return createChatSessionRuntime(origin, {
        createSocket: inProcessOrchestrationSocketFactory({
          app: owner.app,
          clientOrigin: owner.origin,
        }),
      })
    },
  })
  onTestFinished(() => restored.stop())
  expect(readConnectedMachines()).toEqual(['remote'])
  // Remembered, but not yet answered: the rail lists a machine once its socket
  // delivers a projection, never from anything restored off disk.
  expect(
    currentRailEnvironments().some(
      (environment) => environment.environmentId === h.descriptorB.environmentId,
    ),
  ).toBe(false)
  restored.configureMachines({})
  expect(readConnectedMachines()).toEqual([])
  expect(restored.store.getState().machines).toEqual([])
  expect(
    currentRailEnvironments().some(
      (environment) => environment.environmentId === h.descriptorB.environmentId,
    ),
  ).toBe(false)
  restored.start()
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(transportFor(h.descriptorA.environmentId)?.closed).toBe(false))
  expect(created).not.toContain(h.originB)
  restored.configureMachines(config)
  expect(readConnectedMachines()).toEqual([])
  expect(
    currentRailEnvironments().some(
      (environment) => environment.environmentId === h.descriptorB.environmentId,
    ),
  ).toBe(false)
  await restored.connectMachine('remote')
  await waitFor(() => expect(restored.store.getState().machines[0]?.phase).toBe('live'))
  expect(created).toContain(h.originB)
  expect(
    currentRailEnvironments().some(
      (environment) => environment.environmentId === h.descriptorB.environmentId,
    ),
  ).toBe(true)
})

test('a missing boot mirror keeps desired names pending until a configured settings projection arrives', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  const project = await registerFederatedProject(h.serverB, h.clientB, 'B')
  await waitFor(() =>
    expect(
      useChatProjectionStore.getState().slices[h.descriptorB.environmentId]?.projectIds,
    ).toContain(project.projectId),
  )
  h.connections.stop()
  useChatProjectionStore.getState().dropEnvironment(h.descriptorB.environmentId)
  writeBootMirror(DEFAULT_SETTING_VALUES)
  const restored = createEnvironmentConnections()
  onTestFinished(() => restored.stop())
  expect(restored.store.getState().machines).toEqual([])
  expect(readConnectedMachines()).toEqual(['remote'])
  expect(
    currentRailEnvironments().some(
      (environment) => environment.environmentId === h.descriptorB.environmentId,
    ),
  ).toBe(false)
  restored.configureMachines({ remote: { kind: 'origin', url: h.originB } })
  expect(readConnectedMachines()).toEqual(['remote'])
  // Configured is not connected: the transport is still closed, so the rail stays empty of it.
  expect(
    currentRailEnvironments().some(
      (environment) => environment.environmentId === h.descriptorB.environmentId,
    ),
  ).toBe(false)
  expect(transportFor(h.descriptorB.environmentId)?.closed).toBe(true)
})

test('cached primary reload stays connecting until fresh health replaces its closed transport and commands reach the owner', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  const project = await registerFederatedProject(h.serverA, h.clientA, 'reload-primary')
  await waitFor(() =>
    expect(useEnvironmentsStore.getState().entries[h.originA]?.phase).toBe('live'),
  )
  expect(
    readCachedEnvironmentBindings(['local']).map((binding) => binding.descriptor.environmentId),
  ).toContain(h.descriptorA.environmentId)
  h.connections.stop()
  h.application.dispose()
  closeChatTransports()
  useEnvironmentsStore.getState().forgetIdentity(h.originA)
  const health = Promise.withResolvers<void>()
  let healthReached = false
  const observed = createObservedInProcessClient(h.serverA, async (request) => {
    if (!new URL(request.url).pathname.endsWith('/health')) return
    healthReached = true
    await health.promise
  })
  const restoreClient = installTestClient(observed)
  onTestFinished(restoreClient)
  writeBootMirror(DEFAULT_SETTING_VALUES)
  const restored = createEnvironmentConnections({
    createTransport: (origin) =>
      createChatSessionRuntime(origin, {
        createSocket: inProcessOrchestrationSocketFactory({
          app: h.serverA.app,
          clientOrigin: h.serverA.origin,
        }),
      }),
  })
  onTestFinished(() => restored.stop())
  const placeholder = transportFor(h.descriptorA.environmentId)
  expect(placeholder?.closed).toBe(true)
  expect(useEnvironmentsStore.getState().entries[h.originA]?.phase).toBe('connecting')
  let liveWithClosedTransport = false
  const unsubscribe = useEnvironmentsStore.subscribe((state) => {
    if (state.entries[h.originA]?.phase !== 'live') return
    if (transportFor(h.descriptorA.environmentId)?.closed !== false) liveWithClosedTransport = true
  })
  onTestFinished(unsubscribe)
  const pin = createSessionLifecycleCommand(project.sessionId, { type: 'pin' })
  try {
    restored.start()
    await waitFor(() => expect(healthReached).toBe(true))
    expect(transportFor(h.descriptorA.environmentId)).toBe(placeholder)
    expect(useEnvironmentsStore.getState().entries[h.originA]?.phase).toBe('connecting')
    expect(selectServerConnection(useEnvironmentsStore.getState(), h.originA).phase).not.toBe(
      'connected',
    )
    await expect(
      dispatchCommandForEnvironment(h.descriptorA.environmentId, pin),
    ).rejects.toMatchObject({ code: 'ORCHESTRATION_RPC_CLOSED' })
    expect(
      (await h.clientA.orchestration['shell-snapshot'].get()).data!.sessions[0]!.pinnedAt,
    ).toBeNull()
    health.resolve()
    await waitFor(() =>
      expect(useEnvironmentsStore.getState().entries[h.originA]?.phase).toBe('live'),
    )
    expect(transportFor(h.descriptorA.environmentId)?.closed).toBe(false)
    expect(transportFor(h.descriptorA.environmentId)).not.toBe(placeholder)
    await dispatchCommandForEnvironment(h.descriptorA.environmentId, pin)
    expect(
      (await h.clientA.orchestration['shell-snapshot'].get()).data!.sessions[0]!.pinnedAt,
    ).not.toBeNull()
    await waitFor(() =>
      expect(
        currentRailEnvironments().find(
          (environment) => environment.environmentId === h.descriptorA.environmentId,
        )?.phase,
      ).toBe('live'),
    )
    expect(liveWithClosedTransport).toBe(false)
  } finally {
    health.resolve()
    unsubscribe()
    restored.stop()
  }
})

test('trustMachine disposes the old settings owner, rebinds consumers, blocks delayed prior reads, and fences queued writes', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  await h.clientB.settings.write.post({
    mutationId: 'old-machine-seed',
    target: 'user',
    operations: [{ kind: 'set', key: 'editor.fontSize', value: 27 }],
  })

  const queryClientB = queryClientFor(h.originB)
  const delayedRead = Promise.withResolvers<void>()
  const readReached = Promise.withResolvers<void>()
  const delayedWrite = Promise.withResolvers<void>()
  const writeReached = Promise.withResolvers<void>()
  let writeCount = 0
  let readGateArmed = true

  const observedB = createObservedInProcessClient(h.serverB, async (request) => {
    const pathname = new URL(request.url).pathname
    if (pathname === '/settings' && request.method === 'GET' && readGateArmed) {
      readGateArmed = false
      readReached.resolve()
      await delayedRead.promise
      return
    }
    if (pathname === '/settings/write') {
      writeCount += 1
      if (writeCount === 1) {
        writeReached.resolve()
        await delayedWrite.promise
      }
    }
  })
  registerEnvironmentQueryClient(queryClientB, h.originB, observedB)

  const wrapper = ({ children }: { readonly children: ReactNode }) => (
    <QueryClientProvider client={queryClientB}>
      <SettingsOwnerProvider queryClient={queryClientB}>{children}</SettingsOwnerProvider>
    </QueryClientProvider>
  )

  const consumer = renderHook(() => useSharedSettingsOwner(), { wrapper })
  const oldOwner = consumer.result.current
  expect(oldOwner).toBe(settingsOwnerFor(queryClientB))

  const pendingRefresh = oldOwner.refresh()
  const firstWrite = oldOwner.submit('user', [{ kind: 'set', key: 'editor.fontSize', value: 28 }])
  const queuedWrite = oldOwner.submit('user', [{ kind: 'set', key: 'editor.tabSize', value: 4 }])
  expect(firstWrite.kind).toBe('submitted')
  expect(queuedWrite.kind).toBe('submitted')

  try {
    await Promise.all([readReached.promise, writeReached.promise])

    await h.connections.trustMachine('remote')

    expect(oldOwner.isDisposed).toBe(true)
    await waitFor(() => {
      expect(consumer.result.current).not.toBe(oldOwner)
      expect(consumer.result.current.generation).toBeGreaterThan(oldOwner.generation)
    })

    // Release delayed prior-machine responses after trustMachine cleared the cache.
    delayedRead.resolve()
    delayedWrite.resolve()
    await Promise.allSettled([
      pendingRefresh,
      firstWrite.kind === 'submitted' ? firstWrite.settled : Promise.resolve(),
      queuedWrite.kind === 'submitted' ? queuedWrite.settled : Promise.resolve(),
    ])

    // Old machine snapshot must never repopulate the cleared cache, and queued write #2 must never reach transport.
    expect(queryClientB.getQueryData(settingsDocumentKey(queryClientB))).toBeUndefined()
    expect(writeCount).toBe(1)
    expect(oldOwner.submit('user', [{ kind: 'set', key: 'editor.fontSize', value: 30 }])).toEqual({
      kind: 'noop',
    })
    expect(writeCount).toBe(1)
  } finally {
    delayedRead.resolve()
    delayedWrite.resolve()
    consumer.unmount()
  }
})

test('retained SettingsSyncService fences pre-trustMachine queued raw saves and completes fresh saves on the replacement server', async ({
  server,
}) => {
  const h = await createFederationHarness(server)
  const replacementServer = await makeTestServer({ filesystemWatch: false })
  onTestFinished(() => replacementServer.cleanup())

  const queryClientB = queryClientFor(h.originB)
  const documentStore = createEditorDocumentStore()
  const settingsDocId = documentKey(settingsJsonDocument('user'))
  const syncService = new SettingsSyncService(documentStore, queryClientB)

  const delayedRawWrite = Promise.withResolvers<void>()
  const rawWriteReached = Promise.withResolvers<void>()
  let oldRawWriteCount = 0
  let replacementRawWriteCount = 0

  const oldObservedClient = createObservedInProcessClient(h.serverB, async (request) => {
    if (new URL(request.url).pathname !== '/settings/raw') return
    oldRawWriteCount += 1
    if (oldRawWriteCount === 2) {
      rawWriteReached.resolve()
      await delayedRawWrite.promise
    }
  })
  const replacementObservedClient = createObservedInProcessClient(
    replacementServer,
    async (request) => {
      if (new URL(request.url).pathname !== '/settings/raw') return
      replacementRawWriteCount += 1
    },
  )

  registerEnvironmentQueryClient(queryClientB, h.originB, oldObservedClient)
  const previousOrigin = activeServerOrigin()
  const previousClient = getClient()
  setActiveServerOrigin(h.originB)
  setClient(oldObservedClient)
  setActiveServerOrigin(previousOrigin)
  setClient(previousClient)

  const ensureDoc = (content: string, revision: string) => {
    documentStore.getState().deleteLiveEditorDocument(settingsDocId)
    documentStore.getState().ensureSettingsDocument(settingsJsonDocument('user'), {
      content,
      revision,
    })
    return documentStore.getState().getLiveEditorDocument(settingsDocId)!
  }

  try {
    await waitFor(() =>
      expect(useEnvironmentsStore.getState().entries[h.originB]?.phase).toBe('live'),
    )
    // (a) Pre-replacement raw save succeeds against the original remote server.
    const beforeOld = await fetchSettings(undefined, oldObservedClient)
    const oldRev0 = beforeOld.layers.find((layer) => layer.id === 'user')?.file?.revision ?? ''
    const savedBefore = await syncService.save(ensureDoc('{ "editor.fontSize": 21 }\n', oldRev0))
    expect(savedBefore).toBe(true)
    expect(oldRawWriteCount).toBe(1)
    expect((await fetchSettings(undefined, oldObservedClient)).values['editor.fontSize']).toBe(21)

    // (b) Start one in-flight raw save and queue a second raw save behind it before trustMachine.
    const oldRev1 =
      (await fetchSettings(undefined, oldObservedClient)).layers.find(
        (layer) => layer.id === 'user',
      )?.file?.revision ?? ''
    const inFlightSave = syncService
      .save(ensureDoc('{ "editor.fontSize": 22 }\n', oldRev1))
      .catch((error: unknown) => ({ error }))
    const queuedSave = syncService
      .save(ensureDoc('{ "editor.fontSize": 23 }\n', oldRev1))
      .catch((error: unknown) => ({ error }))
    await rawWriteReached.promise

    // Point the remote origin (both HTTP and WebSocket) at the replacement server and trust it.
    h.replaceRemoteServer(replacementServer)
    registerEnvironmentQueryClient(queryClientB, h.originB, replacementObservedClient)
    setActiveServerOrigin(h.originB)
    setClient(replacementObservedClient)
    setActiveServerOrigin(previousOrigin)
    setClient(previousClient)

    await h.connections.trustMachine('remote')
    delayedRawWrite.resolve()
    const [inFlightOutcome, queuedOutcome] = await Promise.all([inFlightSave, queuedSave])
    expect(inFlightOutcome).toMatchObject({ error: expect.anything() })
    expect(queuedOutcome).toMatchObject({ error: expect.anything() })
    await waitFor(() =>
      expect(useEnvironmentsStore.getState().entries[h.originB]?.phase).toBe('live'),
    )

    // Queued save #2 stayed fenced on the disposed owner: never hit old or replacement transport.
    expect(oldRawWriteCount).toBe(2)
    expect(replacementRawWriteCount).toBe(0)

    // (c) A fresh raw save through the SAME retained SettingsSyncService succeeds on the replacement server.
    const beforeReplacement = await fetchSettings(undefined, replacementObservedClient)
    const replacementRev =
      beforeReplacement.layers.find((layer) => layer.id === 'user')?.file?.revision ?? ''
    const savedAfter = await syncService.save(
      ensureDoc('{ "editor.fontSize": 29 }\n', replacementRev),
    )
    expect(savedAfter).toBe(true)
    expect(replacementRawWriteCount).toBe(1)
    expect(
      (await fetchSettings(undefined, replacementObservedClient)).values['editor.fontSize'],
    ).toBe(29)
  } finally {
    delayedRawWrite.resolve()
  }
})
