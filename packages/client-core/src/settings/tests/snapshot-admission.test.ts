import { QueryClient } from '@tanstack/query-core'
import { DEFAULT_SETTING_VALUES, type SettingsSnapshot } from '@workspace/contracts'
import { afterEach, expect, test, vi } from 'vitest'
import { createSettingsSnapshotAdmission, type SettingsAdmissionHost } from '../snapshot-admission'
import { settingsKeys } from '../query-keys'
import {
  resetSettingsIntentStore,
  settingsIntentStatus,
  submitSettingsIntent,
  type SettingsIntentScope,
} from '../intent-store'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  resetSettingsIntentStore()
})

function snapshot(epoch: string, sequence = 0): SettingsSnapshot {
  return {
    diagnostics: [],
    layers: [{ id: 'user', present: false, raw: {} }],
    serverVersion: { epoch, sequence },
    values: { ...DEFAULT_SETTING_VALUES },
  }
}

function fixture(
  fetch: SettingsAdmissionHost['fetch'],
  batch: SettingsAdmissionHost['batch'] = (action) => action(),
  options: {
    readonly client?: QueryClient
    readonly environmentId?: string
    readonly ownerGeneration?: number
  } = {},
) {
  const client =
    options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const environmentId = options.environmentId ?? 'env-a'
  const ownerGeneration = options.ownerGeneration ?? 1
  const scope: SettingsIntentScope = { owner: client, environmentId, ownerGeneration }
  const documentKey = settingsKeys.document(environmentId)
  const invalidateProviders = vi.fn()
  const onSnapshotObserved = vi.fn()
  client.setQueryData(documentKey, snapshot('initial'))
  const admission = createSettingsSnapshotAdmission({
    queryClient: client,
    environmentId,
    ownerGeneration,
    fetch,
    batch,
    invalidateProviders,
    onSnapshotObserved,
  })
  cleanups.push(() => {
    admission.reset()
    if (!options.client) client.clear()
  })
  return { client, scope, documentKey, admission, invalidateProviders, onSnapshotObserved }
}

const event = (value: SettingsSnapshot) => ({ changedSettingIds: [], snapshot: value })

function deferredSnapshot() {
  let resolve: (value: SettingsSnapshot) => void = () => {}
  const promise = new Promise<SettingsSnapshot>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

test('concurrent unexpected epochs share recovery and successive changes read fresh evidence', async () => {
  const gate = deferredSnapshot()
  const fetch = vi
    .fn<SettingsAdmissionHost['fetch']>()
    .mockImplementationOnce(() => gate.promise)
    .mockResolvedValueOnce(snapshot('third'))
  const { client, documentKey, admission } = fixture(fetch)
  const first = admission.admitEvent(event(snapshot('second', 1)))
  const second = admission.admitEvent(event(snapshot('second', 2)))
  expect(fetch).toHaveBeenCalledTimes(1)
  gate.resolve(snapshot('second'))
  await Promise.all([first, second])
  expect(client.getQueryData<SettingsSnapshot>(documentKey)?.serverVersion).toEqual({
    epoch: 'second',
    sequence: 2,
  })
  await admission.admitEvent(event(snapshot('third', 1)))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(client.getQueryData<SettingsSnapshot>(documentKey)?.serverVersion.epoch).toBe('third')
})

test('admitProviderSecretResult updates the confirmed snapshot and invalidates providers', async () => {
  const { client, documentKey, admission, invalidateProviders } = fixture(vi.fn())
  const next = snapshot('initial', 1)

  const admitted = await admission.admitProviderSecretResult({
    appliedVersion: next.serverVersion,
    changed: true,
    changedSettingIds: ['providers.instances'],
    snapshot: next,
  })

  expect(admitted.admitted).toBe(true)
  expect(client.getQueryData<SettingsSnapshot>(documentKey)).toEqual(next)
  expect(invalidateProviders).toHaveBeenCalledTimes(1)
})

test('same-epoch delivery waits through recovery publication before acknowledging intent', async () => {
  const gate = deferredSnapshot()
  let duringPublication: Promise<unknown> | undefined
  let publishHook = () => {}
  const { scope, admission } = fixture(
    () => gate.promise,
    (publish) => {
      publish()
      publishHook()
    },
  )
  const intent = submitSettingsIntent(scope, 'user', [
    { kind: 'set', key: 'workbench.colorTheme', value: 'dark' },
  ]).entry
  const recovery = admission.admitEvent(event(snapshot('second', 1)))
  let settled = false
  const sameEpoch = admission
    .admitEvent({
      ...event(snapshot('initial', 1)),
      originMutationId: intent.intentId,
    })
    .then((result) => {
      settled = true
      return result
    })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(settingsIntentStatus(intent.intentId)).toBe('pending')
  publishHook = () => {
    publishHook = () => {}
    duringPublication = admission.admitEvent({
      ...event(snapshot('second')),
      originMutationId: intent.intentId,
    })
    expect(settingsIntentStatus(intent.intentId)).toBe('pending')
  }
  gate.resolve(snapshot('second'))
  await recovery
  expect((await sameEpoch).acknowledgedIntent).toBeNull()
  await duringPublication
  expect(settingsIntentStatus(intent.intentId)).toBe('acknowledged')
})

test('reset rejects stale recovery and cannot acknowledge its old update in the new lifetime', async () => {
  const gate = deferredSnapshot()
  const { client, scope, documentKey, admission } = fixture(() => gate.promise)
  const intent = submitSettingsIntent(scope, 'user', [
    { kind: 'set', key: 'workbench.colorTheme', value: 'dark' },
  ]).entry
  const stale = admission.admitEvent({
    ...event(snapshot('second', 1)),
    originMutationId: intent.intentId,
  })
  admission.reset()
  client.setQueryData(documentKey, snapshot('second', 10))
  gate.resolve(snapshot('second'))
  const result = await stale
  expect(result).toMatchObject({
    admitted: false,
    acknowledgedIntent: null,
    recoveryPending: false,
  })
  expect(settingsIntentStatus(intent.intentId)).toBe('pending')
  expect(client.getQueryData<SettingsSnapshot>(documentKey)?.serverVersion).toEqual({
    epoch: 'second',
    sequence: 10,
  })
  expect(client.getQueryCache().findAll({ queryKey: ['settings', 'recovery'] })).toHaveLength(0)
})

test('failed recovery retries and settles deferred acknowledgement with confirmed evidence', async () => {
  const recovered = snapshot('second', 1)
  const fetch = vi
    .fn<SettingsAdmissionHost['fetch']>()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(recovered)
  const { scope, admission } = fixture(fetch)
  const intent = submitSettingsIntent(scope, 'user', [
    { kind: 'set', key: 'workbench.colorTheme', value: 'dark' },
  ]).entry
  const update = { ...event(recovered), originMutationId: intent.intentId }
  const failed = await admission.admitEvent(update)
  expect(failed.recoveryPending).toBe(true)
  expect(settingsIntentStatus(intent.intentId)).toBe('pending')
  await admission.admitEvent(update)
  await expect(failed.confirmation).resolves.toMatchObject({ recoveryPending: false })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(settingsIntentStatus(intent.intentId)).toBe('acknowledged')
})

test('two environments sharing one QueryClient isolate documents, recovery, and intents', async () => {
  const sharedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  cleanups.push(() => sharedClient.clear())
  const fetchA = vi.fn<SettingsAdmissionHost['fetch']>().mockResolvedValue(snapshot('epoch-a', 2))
  const fetchB = vi.fn<SettingsAdmissionHost['fetch']>().mockResolvedValue(snapshot('epoch-b', 2))
  const envA = fixture(fetchA, undefined, {
    client: sharedClient,
    environmentId: 'env-a',
    ownerGeneration: 1,
  })
  const envB = fixture(fetchB, undefined, {
    client: sharedClient,
    environmentId: 'env-b',
    ownerGeneration: 2,
  })

  const intentA = submitSettingsIntent(envA.scope, 'user', [
    { kind: 'set', key: 'editor.fontSize', value: 19 },
  ]).entry
  const nextB = {
    ...snapshot('initial', 3),
    values: { ...DEFAULT_SETTING_VALUES, 'editor.fontSize': 24 },
  }

  // An event on env-b carrying env-a's mutationId must never acknowledge env-a's intent or touch env-a's cache.
  const admittedB = await envB.admission.admitEvent({
    changedSettingIds: ['editor.fontSize'],
    originMutationId: intentA.intentId,
    snapshot: nextB,
  })
  expect(admittedB.admitted).toBe(true)
  expect(admittedB.acknowledgedIntent).toBeNull()
  expect(settingsIntentStatus(intentA.intentId)).toBe('pending')
  expect(sharedClient.getQueryData<SettingsSnapshot>(envA.documentKey)?.serverVersion).toEqual({
    epoch: 'initial',
    sequence: 0,
  })
  expect(
    sharedClient.getQueryData<SettingsSnapshot>(envB.documentKey)?.values['editor.fontSize'],
  ).toBe(24)
})

test('a recovered update never moves the confirmed cache backward when a newer update lands first', async () => {
  const gate = deferredSnapshot()
  const fetch = vi.fn<SettingsAdmissionHost['fetch']>().mockImplementationOnce(() => gate.promise)
  let advancedAfterRecovery = false
  let queryClient: QueryClient | undefined
  let docKey: ReturnType<typeof settingsKeys.document> | undefined
  const { client, documentKey, admission } = fixture(fetch, (publish) => {
    publish()
    if (advancedAfterRecovery || !queryClient || !docKey) return
    const committed = queryClient.getQueryData<SettingsSnapshot>(docKey)
    if (committed?.serverVersion.epoch !== 'second' || committed.serverVersion.sequence !== 1)
      return
    // Recovery has already committed seq 1 and returned it; advance live cache to seq 3
    // before the waiting seq 2 update resumes from await recoverUnexpectedEpoch().
    advancedAfterRecovery = true
    queryClient.setQueryData(docKey, snapshot('second', 3))
  })
  queryClient = client
  docKey = documentKey

  const olderUpdate = admission.admitEvent(event(snapshot('second', 2)))
  gate.resolve(snapshot('second', 1))

  const olderResult = await olderUpdate
  expect(advancedAfterRecovery).toBe(true)
  expect(olderResult.admitted).toBe(false)
  expect(client.getQueryData<SettingsSnapshot>(documentKey)?.serverVersion).toEqual({
    epoch: 'second',
    sequence: 3,
  })
})

test('rejecting a stale update or unchanged refresh preserves query invalidation', async () => {
  const fetch = vi.fn<SettingsAdmissionHost['fetch']>().mockResolvedValue(snapshot('initial', 2))
  const { client, documentKey, admission } = fixture(fetch)
  client.setQueryData(documentKey, snapshot('initial', 3))
  await client.invalidateQueries({ queryKey: documentKey, refetchType: 'none' })
  expect(client.getQueryState(documentKey)?.isInvalidated).toBe(true)

  const staleEvent = await admission.admitEvent(event(snapshot('initial', 2)))
  expect(staleEvent.admitted).toBe(false)
  expect(client.getQueryState(documentKey)?.isInvalidated).toBe(true)

  const staleRefresh = await admission.refreshConfirmed()
  expect(staleRefresh.serverVersion).toEqual({ epoch: 'initial', sequence: 3 })
  expect(client.getQueryState(documentKey)?.isInvalidated).toBe(true)
})
