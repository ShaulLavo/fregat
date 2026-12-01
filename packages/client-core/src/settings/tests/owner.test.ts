import { QueryClient } from '@tanstack/query-core'
import {
  DEFAULT_SETTING_VALUES,
  providerInstanceIdSchema,
  type ProviderSecretMutationRequest,
  type SettingsMutationRequest,
  type SettingsRawWriteRequest,
  type SettingsSnapshot,
} from '@workspace/contracts'
import * as v from 'valibot'
import { afterEach, expect, test, vi } from 'vitest'

import { resetSettingsIntentStore, settingsIntentStore } from '../intent-store'
import { createSettingsOwner, type SettingsOwner } from '../owner'
import { settingsKeys } from '../query-keys'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  resetSettingsIntentStore()
})

function makeSnapshot(
  epoch: string,
  sequence: number,
  fontSize = DEFAULT_SETTING_VALUES['editor.fontSize'],
): SettingsSnapshot {
  return {
    diagnostics: [],
    layers: [{ id: 'user', present: true, raw: { 'editor.fontSize': fontSize } }],
    serverVersion: { epoch, sequence },
    values: { ...DEFAULT_SETTING_VALUES, 'editor.fontSize': fontSize },
  }
}

function trackOwner<T extends SettingsOwner<SettingsSnapshot | undefined>>(owner: T): T {
  cleanups.push(() => owner.dispose())
  return owner
}

function makeQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  cleanups.push(() => queryClient.clear())
  return queryClient
}

test('injects host QueryClient without eager observers and leaves unrelated host queries intact on dispose', async () => {
  const queryClient = makeQueryClient()
  const fetch = vi.fn(async () => makeSnapshot('epoch-a', 1, 16))
  queryClient.setQueryData(['unrelated-host-query'], { ok: true })

  const owner = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-a',
      initialSnapshot: makeSnapshot('epoch-a', 0, 14),
      fetch,
    }),
  )

  const documentQuery = queryClient.getQueryCache().find({
    queryKey: settingsKeys.document('env-a'),
    exact: true,
  })
  expect(documentQuery?.getObserversCount()).toBe(0)

  // Parked owner must not refetch when active queries are refetched.
  await queryClient.refetchQueries({ type: 'active' })
  expect(fetch).not.toHaveBeenCalled()

  // Lazy store attaches listeners only while subscribed and detaches on last unsubscribe.
  const listener = vi.fn()
  const unsubscribe = owner.subscribe(listener)
  unsubscribe()

  owner.dispose()
  expect(queryClient.getQueryData(['unrelated-host-query'])).toEqual({ ok: true })
  expect(settingsIntentStore.getState().active).toHaveLength(0)
})

test('isolates two environments sharing one QueryClient across snapshots, intents, and subscribers', async () => {
  const queryClient = makeQueryClient()
  const gateA = Promise.withResolvers<void>()
  const writeA = vi.fn(async (request: SettingsMutationRequest) => {
    await gateA.promise
    return {
      appliedVersion: { epoch: 'epoch-a', sequence: 1 },
      changed: true,
      changedSettingIds: ['editor.fontSize'] as const,
      duplicate: false,
      mutationId: request.mutationId,
      snapshot: makeSnapshot('epoch-a', 1, 21),
    }
  })
  const writeB = vi.fn(async (request: SettingsMutationRequest) => ({
    appliedVersion: { epoch: 'epoch-b', sequence: 1 },
    changed: true,
    changedSettingIds: ['editor.fontSize'] as const,
    duplicate: false,
    mutationId: request.mutationId,
    snapshot: makeSnapshot('epoch-b', 1, 25),
  }))

  const ownerA = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-a',
      initialSnapshot: makeSnapshot('epoch-a', 0, 14),
      writeSemantic: writeA,
    }),
  )
  const ownerB = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-b',
      initialSnapshot: makeSnapshot('epoch-b', 0, 15),
      writeSemantic: writeB,
    }),
  )

  const listenerB = vi.fn()
  const unsubscribeB = ownerB.subscribe(listenerB)
  cleanups.push(unsubscribeB)

  const submissionA = ownerA.submit('user', [{ kind: 'set', key: 'editor.fontSize', value: 21 }])
  expect(submissionA.kind).toBe('submitted')
  expect(ownerA.getSnapshot().projection.values['editor.fontSize']).toBe(21)
  expect(ownerB.getSnapshot().projection.values['editor.fontSize']).toBe(15)
  expect(ownerB.getSnapshot().pendingCount).toBe(0)
  expect(listenerB).not.toHaveBeenCalled()

  // Environment B completes independently while Environment A is still in flight.
  const submissionB = ownerB.submit('user', [{ kind: 'set', key: 'editor.fontSize', value: 25 }])
  expect(submissionB.kind).toBe('submitted')
  if (submissionB.kind === 'submitted') expect(await submissionB.settled).toBe('acknowledged')
  expect(ownerB.readSettingsMirror()['editor.fontSize']).toBe(25)
  expect(ownerA.readSettingsMirror()['editor.fontSize']).toBe(14)

  gateA.resolve()
  if (submissionA.kind === 'submitted') expect(await submissionA.settled).toBe('acknowledged')
  expect(ownerA.readSettingsMirror()['editor.fontSize']).toBe(21)
  expect(ownerB.readSettingsMirror()['editor.fontSize']).toBe(25)
})

test('fences disposed owner generations so late reads, events, and queued writes cannot affect a newer owner', async () => {
  const queryClient = makeQueryClient()
  const slowRead = Promise.withResolvers<SettingsSnapshot>()
  const fetchOld = vi.fn(async () => slowRead.promise)
  const writeGate = Promise.withResolvers<void>()
  const writeStarted = Promise.withResolvers<void>()
  const writeOld = vi.fn(async (request: SettingsMutationRequest) => {
    writeStarted.resolve()
    await writeGate.promise
    return {
      appliedVersion: { epoch: 'epoch-1', sequence: 2 },
      changed: true,
      changedSettingIds: ['editor.fontSize'] as const,
      duplicate: false,
      mutationId: request.mutationId,
      snapshot: makeSnapshot('epoch-1', 2, 22),
    }
  })

  const oldOwner = createSettingsOwner({
    queryClient,
    environmentId: 'env-shared',
    initialSnapshot: makeSnapshot('epoch-1', 1, 14),
    fetch: fetchOld,
    writeSemantic: writeOld,
  })
  const oldRefresh = oldOwner.refresh()
  const streamAbort = new AbortController()
  const oldStream = oldOwner.superviseStream(streamAbort.signal, {
    connect: async () =>
      (async function* () {
        await slowRead.promise
        yield {
          event: 'settings',
          data: {
            changedSettingIds: ['editor.fontSize'],
            snapshot: makeSnapshot('epoch-stale', 99, 99),
          },
        }
      })(),
  })
  const firstWrite = oldOwner.submit('user', [{ kind: 'set', key: 'editor.fontSize', value: 22 }])
  const queuedWrite = oldOwner.submit('user', [{ kind: 'set', key: 'editor.tabSize', value: 4 }])
  expect(firstWrite.kind).toBe('submitted')
  expect(queuedWrite.kind).toBe('submitted')

  await writeStarted.promise
  oldOwner.dispose()

  const newOwner = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-shared',
      initialSnapshot: makeSnapshot('epoch-2', 5, 18),
    }),
  )
  expect(newOwner.generation).toBeGreaterThan(oldOwner.generation)

  writeGate.resolve()
  slowRead.resolve(makeSnapshot('epoch-1', 50, 50))
  await Promise.allSettled([oldRefresh, oldStream])
  if (firstWrite.kind === 'submitted') expect(await firstWrite.settled).toBe('discarded')
  if (queuedWrite.kind === 'submitted') expect(await queuedWrite.settled).toBe('discarded')

  // Queued second write from the disposed owner never reaches the transport.
  expect(writeOld).toHaveBeenCalledTimes(1)
  expect(queryClient.getQueryData<SettingsSnapshot>(settingsKeys.document('env-shared'))).toEqual(
    makeSnapshot('epoch-2', 5, 18),
  )
  expect(newOwner.readSettingsMirror()['editor.fontSize']).toBe(18)
})

test('retries semantic write when admission recovers a newer epoch and enforces monotonic sequence admission', async () => {
  const queryClient = makeQueryClient()
  let currentRead = makeSnapshot('epoch-2', 2, 14)
  const fetch = vi.fn(async () => currentRead)
  let calls = 0
  const writeSemantic = vi.fn(async (request: SettingsMutationRequest) => {
    calls += 1
    if (calls === 1) {
      return {
        appliedVersion: { epoch: 'epoch-stale', sequence: 1 },
        changed: true,
        changedSettingIds: ['editor.fontSize'] as const,
        duplicate: false,
        mutationId: request.mutationId,
        snapshot: makeSnapshot('epoch-stale', 1, 20),
      }
    }
    return {
      appliedVersion: { epoch: 'epoch-2', sequence: 3 },
      changed: true,
      changedSettingIds: ['editor.fontSize'] as const,
      duplicate: false,
      mutationId: request.mutationId,
      snapshot: makeSnapshot('epoch-2', 3, 20),
    }
  })

  const owner = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-retry',
      initialSnapshot: makeSnapshot('epoch-1', 1, 14),
      fetch,
      writeSemantic,
    }),
  )

  const submission = owner.submit('user', [{ kind: 'set', key: 'editor.fontSize', value: 20 }])
  expect(submission.kind).toBe('submitted')
  if (submission.kind === 'submitted') expect(await submission.settled).toBe('acknowledged')
  expect(writeSemantic).toHaveBeenCalledTimes(2)
  expect(owner.readSettingsMirror()['editor.fontSize']).toBe(20)

  // Stale lower sequence delivered via stream in the same epoch is rejected monotonically.
  const abort = new AbortController()
  currentRead = makeSnapshot('epoch-2', 3, 20)
  await owner.superviseStream(abort.signal, {
    connect: async () =>
      (async function* () {
        yield {
          event: 'settings',
          data: {
            changedSettingIds: ['editor.fontSize'],
            snapshot: makeSnapshot('epoch-2', 1, 12),
          },
        }
        abort.abort()
      })(),
  })
  expect(owner.readSettingsMirror()['editor.fontSize']).toBe(20)
})

test('a GET passing admission before cache commit never overwrites a newer snapshot in the cache', async () => {
  const queryClient = makeQueryClient()
  const fetch = vi.fn(async () => makeSnapshot('epoch-a', 2, 16))
  const owner = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-get-race',
      fetch,
    }),
  )

  const options = owner.documentQueryOptions()
  await queryClient.query({
    ...options,
    queryFn: async (context) => {
      const admitted = await options.queryFn(context)
      // readDocument + observeInitial already returned seq 2 before TanStack Query commits it.
      expect(admitted.serverVersion).toEqual({ epoch: 'epoch-a', sequence: 2 })
      queryClient.setQueryData(owner.documentKey, makeSnapshot('epoch-a', 3, 24))
      return admitted
    },
  })
  expect(
    queryClient.getQueryData<SettingsSnapshot>(settingsKeys.document('env-get-race'))
      ?.serverVersion,
  ).toEqual({ epoch: 'epoch-a', sequence: 3 })
  expect(owner.readSettingsMirror()['editor.fontSize']).toBe(24)
})

test('writeProviderSecret admits redacted snapshot, invalidates providers, and drops plaintext payload once transport starts', async () => {
  const queryClient = makeQueryClient()
  const invalidateProviders = vi.fn()
  const secretValue = 'sk-owner-never-cache-me-98765'
  const writeSecret = vi.fn(async (_request: ProviderSecretMutationRequest) => {
    const next = makeSnapshot('epoch-a', 2, 14)
    return {
      appliedVersion: next.serverVersion,
      changed: true,
      changedSettingIds: ['providers.instances'] as const,
      snapshot: next,
    }
  })

  const owner = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-secret',
      initialSnapshot: makeSnapshot('epoch-a', 1, 14),
      writeSecret,
      invalidateProviders,
    }),
  )

  const providerInstanceId = v.parse(providerInstanceIdSchema, 'codex-work')
  const result = await owner.writeProviderSecret({
    action: 'set',
    providerInstanceId,
    target: 'user',
    value: secretValue,
    variableName: 'OPENAI_API_KEY',
  })

  expect(result.changed).toBe(true)
  expect(invalidateProviders).toHaveBeenCalledTimes(1)
  expect(owner.getSnapshot().snapshot.serverVersion).toEqual({ epoch: 'epoch-a', sequence: 2 })

  const mutations = queryClient.getMutationCache().getAll()
  const serializedMutations = JSON.stringify(
    mutations.map((mutation) => ({
      mutationKey: mutation.options.mutationKey,
      variables: mutation.state.variables,
      data: mutation.state.data,
    })),
  )
  expect(serializedMutations).not.toContain(secretValue)

  // Re-invoking the settled cached mutationFn cannot recover the consumed secret payload.
  const cachedFn = mutations[0]?.options.mutationFn
  expect(cachedFn).toBeDefined()
  await expect(cachedFn?.(mutations[0]?.state.variables as never, {} as never)).rejects.toThrow(
    'Provider secret payload was already consumed',
  )
  expect(writeSecret).toHaveBeenCalledTimes(1)
})

test('writeRaw serializes raw writes under the environment scope and admits confirmed state', async () => {
  const queryClient = makeQueryClient()
  const writeRawText = vi.fn(async (request: SettingsRawWriteRequest) => ({
    appliedVersion: { epoch: 'epoch-a', sequence: 2 },
    changed: true,
    changedSettingIds: ['editor.fontSize'] as const,
    duplicate: false,
    snapshot: makeSnapshot('epoch-a', 2, 22),
    writeId: request.writeId,
  }))

  const owner = trackOwner(
    createSettingsOwner({
      queryClient,
      environmentId: 'env-raw',
      initialSnapshot: makeSnapshot('epoch-a', 1, 14),
      writeRawText,
    }),
  )

  const outcome = await owner.writeRaw('user', '{ "editor.fontSize": 22 }\n', 'rev-1', undefined, {
    writeId: 'raw-1',
  })

  expect(outcome.admission.admitted).toBe(true)
  expect(owner.readSettingsMirror()['editor.fontSize']).toBe(22)
})
