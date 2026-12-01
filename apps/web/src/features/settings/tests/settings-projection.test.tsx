import { getClient } from '@/lib/environments/client'
import { originForQueryClient } from '@/lib/environments/state/query-clients'
import { createSettingsSnapshotAdmission } from '@workspace/client-core/settings/snapshot-admission'
import {
  REDACTED_SETTINGS_VALUE,
  providerDriverKindSchema,
  providerInstanceIdSchema,
  type SettingsSnapshot,
} from '@workspace/contracts'
import * as v from 'valibot'
import { vi } from 'vitest'

import { expect, test } from '../../../../test/fixtures'
import { settingsSnapshot } from '../../../../test/factories/settings'
import { createTestQueryClient } from '../../../../test/providers'
import { providerQueryKeys } from '@/lib/requests/query-keys'
import { useSettingsIntentStore } from '@/features/settings/state/intent-store'
import {
  acknowledgeSettingsIntent,
  discardFailedSettingsIntent,
  failSettingsIntent,
  resetSettingsIntentStore,
  retrySettingsIntent,
  settingsIntentStatus,
  submitSettingsIntent,
} from '@workspace/client-core/settings/intent-store'
import { settingsDocumentKey, settingsOwnerFor } from '@/lib/settings-owner/state/owner-registry'
import { fetchSettings, saveSettings } from '@/lib/settings-owner/state/transport'
import { projectSettings } from '@workspace/client-core/settings/projection'

test('replays pending intents in one strict process-wide order', () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const first = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ]).entry
  const second = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'light' },
  ]).entry
  const third = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'system' },
  ]).entry

  const projected = projectSettings(settingsSnapshot(), useSettingsIntentStore.getState().active)

  expect(projected.values['workbench.colorTheme']).toBe('system')
  expect(projected.pendingMutationIds).toEqual([first.intentId, second.intentId, third.intentId])
  expect([first.sequence, second.sequence, third.sequence]).toEqual([1, 2, 3])
  resetSettingsIntentStore()
})

test('never exposes confirmed file text or revisions through projected layers', () => {
  resetSettingsIntentStore()
  const projected = projectSettings(settingsSnapshot(), [])

  expect(projected.layers.length).toBeGreaterThan(0)
  expect(projected.layers.every((layer) => !Object.hasOwn(layer, 'file'))).toBe(true)
})

test('rebases pending semantic intent over a newer confirmed snapshot', () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const pending = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'light' },
  ]).entry
  const confirmed = settingsSnapshot({
    sequence: 2,
    userRaw: { 'workbench.colorTheme': 'dark' },
    values: { 'workbench.colorTheme': 'dark' },
  })

  const projected = projectSettings(confirmed, useSettingsIntentStore.getState().active)

  expect(projected.values['workbench.colorTheme']).toBe('light')
  expect(projected.pendingMutationIds).toEqual([pending.intentId])
  expect(confirmed.values['workbench.colorTheme']).toBe('dark')
  resetSettingsIntentStore()
})

test('acknowledgement removes only its matching optimistic projection', () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const first = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ]).entry
  const second = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'editor.fontSize', kind: 'set', value: 18 },
  ]).entry

  acknowledgeSettingsIntent(first.intentId)
  const projected = projectSettings(settingsSnapshot(), useSettingsIntentStore.getState().active)

  expect(projected.acknowledgedMutationIds).toEqual([first.intentId])
  expect(projected.pendingMutationIds).toEqual([second.intentId])
  expect(projected.values['workbench.colorTheme']).toBe('system')
  expect(projected.values['editor.fontSize']).toBe(18)
  resetSettingsIntentStore()
})

test('provider projection preserves confirmed masks without writing them into raw config', () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const providerInstanceId = v.parse(providerInstanceIdSchema, 'codex-work')
  const driverKind = v.parse(providerDriverKindSchema, 'codex')
  const rawProvider = {
    driverKind,
    enabled: true,
    environment: [{ name: 'CODEX_TOKEN', value: '' }],
    providerInstanceId,
  }
  const confirmedProvider = {
    binaryPath: '',
    config: {},
    displayLabel: 'codex-work',
    driverKind,
    enabled: true,
    environment: [{ name: 'CODEX_TOKEN', value: REDACTED_SETTINGS_VALUE }],
    providerInstanceId,
  }
  submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    {
      enabled: false,
      kind: 'provider.setEnabled',
      providerInstanceId,
    },
  ])

  const projected = projectSettings(
    settingsSnapshot({
      userRaw: { 'providers.instances': [rawProvider] },
      values: { 'providers.instances': [confirmedProvider] },
    }),
    useSettingsIntentStore.getState().active,
  )

  expect(projected.values['providers.instances'][0]).toMatchObject({
    enabled: false,
    environment: [{ name: 'CODEX_TOKEN', value: REDACTED_SETTINGS_VALUE }],
  })
  expect(projected.layers[0]?.raw).toEqual({
    'providers.instances': [{ ...rawProvider, enabled: false }],
  })
  resetSettingsIntentStore()
})

test('failure removes only its intent and later same-resource intent supersedes stale Retry', () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const failedTheme = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ]).entry
  const failedFont = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'editor.fontSize', kind: 'set', value: 18 },
  ]).entry

  failSettingsIntent(failedTheme.intentId, { code: 'settings.WRITE_CONTENDED' })
  failSettingsIntent(failedFont.intentId, { code: 'transport.closed' })
  const winner = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'light' },
  ]).entry

  const failed = useSettingsIntentStore.getState().failed
  expect(failed.find((entry) => entry.intentId === failedTheme.intentId)).toMatchObject({
    superseded: true,
  })
  expect(failed.find((entry) => entry.intentId === failedFont.intentId)).toMatchObject({
    superseded: false,
  })
  expect(retrySettingsIntent(failedTheme.intentId)).toBeNull()

  const retriedFont = retrySettingsIntent(failedFont.intentId)
  expect(retriedFont?.intentId).toBe(failedFont.intentId)
  expect(retriedFont?.sequence).toBe(4)
  const projected = projectSettings(settingsSnapshot(), useSettingsIntentStore.getState().active)
  expect(projected.values['workbench.colorTheme']).toBe('light')
  expect(projected.values['editor.fontSize']).toBe(18)
  expect(projected.pendingMutationIds).toEqual([winner.intentId, failedFont.intentId])

  failSettingsIntent(failedFont.intentId, { code: 'transport.closed' })
  expect(discardFailedSettingsIntent(failedFont.intentId)).toBe(true)
  expect(
    useSettingsIntentStore
      .getState()
      .failed.some((entry) => entry.intentId === failedFont.intentId),
  ).toBe(false)
  resetSettingsIntentStore()
})

test('replays each intent only into its target layer across confirmed roots', () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const confirmed = settingsSnapshot({
    userRaw: { 'workbench.colorTheme': 'dark' },
    values: { 'workbench.colorTheme': 'light' },
    workspaceRaw: { 'workbench.colorTheme': 'light' },
  })
  submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'system' },
  ])

  const userOnly = projectSettings(confirmed, useSettingsIntentStore.getState().active)
  expect(userOnly.values['workbench.colorTheme']).toBe('light')
  // `system` is the registry default, and a value written back to its default is pruned.
  expect(userOnly.layers.find((layer) => layer.id === 'user')?.raw).toEqual({})
  expect(userOnly.layers.find((layer) => layer.id === 'workspace')?.raw).toEqual({
    'workbench.colorTheme': 'light',
  })

  submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'workspace', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ])
  const both = projectSettings(confirmed, useSettingsIntentStore.getState().active)
  expect(both.values['workbench.colorTheme']).toBe('dark')
  expect(confirmed.layers[0]?.raw).toEqual({ 'workbench.colorTheme': 'dark' })
  expect(confirmed.layers[1]?.raw).toEqual({ 'workbench.colorTheme': 'light' })
  resetSettingsIntentStore()
})

test('SSE acknowledgement filters its intent before newer SSE and late HTTP delivery', async () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const initial = settingsSnapshot({ epoch: 'ordered-epoch', sequence: 0 })
  queryClient.setQueryData(settingsDocumentKey(queryClient), initial)
  const { admission, scope } = makeAdmission(queryClient)
  const intent = submitSettingsIntent(scope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ]).entry
  const acknowledged = settingsSnapshot({
    epoch: 'ordered-epoch',
    sequence: 1,
    userRaw: { 'workbench.colorTheme': 'dark' },
    values: { 'workbench.colorTheme': 'dark' },
  })

  await admission.admitEvent({
    changedSettingIds: ['workbench.colorTheme'],
    originMutationId: intent.intentId,
    snapshot: acknowledged,
  })
  expect(projectSettings(acknowledged, useSettingsIntentStore.getState().active)).toMatchObject({
    acknowledgedMutationIds: [intent.intentId],
    pendingMutationIds: [],
  })

  const external = settingsSnapshot({
    epoch: 'ordered-epoch',
    sequence: 2,
    userRaw: { 'workbench.colorTheme': 'light' },
    values: { 'workbench.colorTheme': 'light' },
  })
  await admission.admitEvent({
    changedSettingIds: ['workbench.colorTheme'],
    snapshot: external,
  })
  const late = await admission.admitMutationResult({
    appliedVersion: acknowledged.serverVersion,
    changedSettingIds: ['workbench.colorTheme'],
    duplicate: false,
    mutationId: intent.intentId,
    snapshot: acknowledged,
  })

  expect(late.admitted).toBe(false)
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toEqual(external)
  expect(
    projectSettings(external, useSettingsIntentStore.getState().active).values[
      'workbench.colorTheme'
    ],
  ).toBe('light')
  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})

test('equal-version HTTP and SSE are no-ops and older same-epoch delivery is refused', async () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const current = settingsSnapshot({
    epoch: 'monotonic-epoch',
    sequence: 5,
    userRaw: { 'workbench.colorTheme': 'dark' },
    values: { 'workbench.colorTheme': 'dark' },
  })
  queryClient.setQueryData(settingsDocumentKey(queryClient), current)
  const { admission } = makeAdmission(queryClient)
  const equal = settingsSnapshot({
    epoch: 'monotonic-epoch',
    sequence: 5,
    userRaw: { 'workbench.colorTheme': 'light' },
    values: { 'workbench.colorTheme': 'light' },
  })

  const equalSse = await admission.admitEvent({
    changedSettingIds: ['workbench.colorTheme'],
    snapshot: equal,
  })
  expect(equalSse.admitted).toBe(false)
  expect(equalSse.acknowledgedIntent).toBeNull()
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBe(current)

  const equalHttp = await admission.admitMutationResult({
    appliedVersion: equal.serverVersion,
    changedSettingIds: ['workbench.colorTheme'],
    duplicate: false,
    mutationId: 'equal-http-delivery',
    snapshot: equal,
  })
  expect(equalHttp.admitted).toBe(false)
  expect(equalHttp.acknowledgedIntent).toBeNull()
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBe(current)

  const older = settingsSnapshot({
    epoch: 'monotonic-epoch',
    sequence: 4,
    userRaw: { 'workbench.colorTheme': 'system' },
    values: { 'workbench.colorTheme': 'system' },
  })
  const olderHttp = await admission.admitMutationResult({
    appliedVersion: older.serverVersion,
    changedSettingIds: ['workbench.colorTheme'],
    duplicate: false,
    mutationId: 'older-http-delivery',
    snapshot: older,
  })
  expect(olderHttp.admitted).toBe(false)
  expect(olderHttp.acknowledgedIntent).toBeNull()
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBe(current)

  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})

test('provider invalidation waits for relevant acknowledgement and is not repeated by late delivery', async () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const initial = settingsSnapshot({ epoch: 'provider-admission-epoch', sequence: 0 })
  queryClient.setQueryData(settingsDocumentKey(queryClient), initial)
  resetProviderQuery(queryClient)
  const { admission, scope } = makeAdmission(queryClient)
  const providerInstanceId = v.parse(providerInstanceIdSchema, 'codex-work')
  const intent = submitSettingsIntent(scope, 'user', [
    {
      enabled: false,
      kind: 'provider.setEnabled',
      providerInstanceId,
    },
  ]).entry

  expect(providerQueryIsInvalidated(queryClient)).toBe(false)
  await admission.admitEvent({
    changedSettingIds: ['editor.fontSize'],
    snapshot: settingsSnapshot({ epoch: 'provider-admission-epoch', sequence: 1 }),
  })
  expect(providerQueryIsInvalidated(queryClient)).toBe(false)

  const acknowledged = settingsSnapshot({
    epoch: 'provider-admission-epoch',
    sequence: 2,
  })
  const sse = await admission.admitEvent({
    changedSettingIds: ['providers.instances'],
    originMutationId: intent.intentId,
    snapshot: acknowledged,
  })
  expect(sse.acknowledgedIntent?.intentId).toBe(intent.intentId)
  expect(providerQueryIsInvalidated(queryClient)).toBe(true)

  resetProviderQuery(queryClient)
  const equalHttp = await admission.admitMutationResult({
    appliedVersion: acknowledged.serverVersion,
    changedSettingIds: ['providers.instances'],
    duplicate: false,
    mutationId: intent.intentId,
    snapshot: acknowledged,
  })
  expect(equalHttp.admitted).toBe(false)
  expect(equalHttp.acknowledgedIntent?.intentId).toBe(intent.intentId)
  expect(providerQueryIsInvalidated(queryClient)).toBe(false)

  resetProviderQuery(queryClient)
  const older = settingsSnapshot({ epoch: 'provider-admission-epoch', sequence: 1 })
  const olderHttp = await admission.admitMutationResult({
    appliedVersion: older.serverVersion,
    changedSettingIds: ['providers.instances'],
    duplicate: false,
    mutationId: intent.intentId,
    snapshot: older,
  })
  expect(olderHttp.admitted).toBe(false)
  expect(olderHttp.acknowledgedIntent?.intentId).toBe(intent.intentId)
  expect(providerQueryIsInvalidated(queryClient)).toBe(false)

  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})

test('unexpected-epoch provider recovery invalidates once after intent acknowledgement', async ({
  client,
}) => {
  expect(client).toBeDefined()
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    settingsSnapshot({ epoch: 'stale-provider-client-epoch', sequence: 7 }),
  )
  resetProviderQuery(queryClient)
  const { admission, scope } = makeAdmission(queryClient)
  const providerInstanceId = v.parse(providerInstanceIdSchema, 'recovered-provider')
  const driverKind = v.parse(providerDriverKindSchema, 'codex')
  const intent = submitSettingsIntent(scope, 'user', [
    {
      createIfMissing: { driverKind },
      enabled: true,
      kind: 'provider.setEnabled',
      providerInstanceId,
    },
  ]).entry
  const result = await saveSettings(intent.patch.request, getClient())
  const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')
  const invalidationStatuses: Array<ReturnType<typeof settingsIntentStatus>> = []
  let providerWasInvalidated = false
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] !== providerQueryKeys.all[0]) return

    const invalidated = event.query.state.isInvalidated
    if (!providerWasInvalidated && invalidated) {
      invalidationStatuses.push(settingsIntentStatus(intent.intentId))
    }
    providerWasInvalidated = invalidated
  })

  const admitted = await admission.admitMutationResult(result)
  const providerInvalidations = invalidateQueries.mock.calls.filter(
    ([filters]) => filters?.queryKey?.[0] === providerQueryKeys.all[0],
  )

  expect(admitted.acknowledgedIntent?.intentId).toBe(intent.intentId)
  expect(admitted.snapshot?.serverVersion).toEqual(result.snapshot.serverVersion)
  expect(providerInvalidations).toHaveLength(1)
  expect(invalidationStatuses).toEqual(['acknowledged'])
  expect(providerQueryIsInvalidated(queryClient)).toBe(true)

  unsubscribe()
  invalidateQueries.mockRestore()
  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})

test('a late earlier-started GET cannot retire the epoch established by a later read', async () => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const { admission } = makeAdmission(queryClient)
  const earlierRead = admission.beginRead()
  const laterRead = admission.beginRead()
  const epochB = settingsSnapshot({
    epoch: 'confirmed-later-read-epoch',
    sequence: 1,
    userRaw: { 'workbench.colorTheme': 'dark' },
    values: { 'workbench.colorTheme': 'dark' },
  })
  const acceptedB = admission.observeInitial(epochB, laterRead)
  queryClient.setQueryData(settingsDocumentKey(queryClient), acceptedB)

  const lateEpochA = settingsSnapshot({
    epoch: 'stale-earlier-read-epoch',
    sequence: 99,
    userRaw: { 'workbench.colorTheme': 'light' },
    values: { 'workbench.colorTheme': 'light' },
  })
  const acceptedLateA = admission.observeInitial(lateEpochA, earlierRead)
  queryClient.setQueryData(settingsDocumentKey(queryClient), acceptedLateA)
  expect(acceptedLateA).toBe(epochB)
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toBe(epochB)

  const nextB = settingsSnapshot({
    epoch: 'confirmed-later-read-epoch',
    sequence: 2,
    userRaw: { 'workbench.colorTheme': 'system' },
    values: { 'workbench.colorTheme': 'system' },
  })
  const event = await admission.admitEvent({
    changedSettingIds: ['workbench.colorTheme'],
    snapshot: nextB,
  })
  expect(event.admitted).toBe(true)
  expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toEqual(nextB)

  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})

test('unexpected epoch refetches confirmed state and keeps pending intent projected', async ({
  client,
}) => {
  expect(client).toBeDefined()
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  const retired = settingsSnapshot({
    epoch: 'retired-test-epoch',
    sequence: 8,
    userRaw: { 'editor.fontSize': 15 },
    values: { 'editor.fontSize': 15 },
  })
  queryClient.setQueryData(settingsDocumentKey(queryClient), retired)
  const { admission, scope } = makeAdmission(queryClient)
  const pending = submitSettingsIntent(scope, 'user', [
    { key: 'editor.fontSize', kind: 'set', value: 18 },
  ]).entry
  const surprising = settingsSnapshot({
    epoch: 'untrusted-event-epoch',
    sequence: 99,
    userRaw: { 'editor.fontSize': 72 },
    values: { 'editor.fontSize': 72 },
  })

  const admitted = await admission.admitEvent({
    changedSettingIds: ['editor.fontSize'],
    snapshot: surprising,
  })
  const fetched = await fetchSettings(undefined, getClient())
  const confirmed =
    queryClient.getQueryData<SettingsSnapshot>(settingsDocumentKey(queryClient)) ?? fetched

  expect(admitted.admitted).toBe(false)
  expect(confirmed.serverVersion.epoch).toBe(fetched.serverVersion.epoch)
  expect(confirmed.serverVersion.epoch).not.toBe(surprising.serverVersion.epoch)
  expect(
    projectSettings(confirmed, useSettingsIntentStore.getState().active).values['editor.fontSize'],
  ).toBe(18)

  const retiredDelivery = await admission.admitEvent({
    changedSettingIds: ['editor.fontSize'],
    originMutationId: pending.intentId,
    snapshot: retired,
  })
  expect(retiredDelivery.acknowledgedIntent).toBeNull()
  expect(useSettingsIntentStore.getState().active[0]?.status).toBe('pending')

  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})

function makeAdmission(queryClient: ReturnType<typeof createTestQueryClient>) {
  const environmentId = originForQueryClient(queryClient)
  const ownerGeneration = 1
  const scope = { owner: queryClient, environmentId, ownerGeneration }
  const admission = createSettingsSnapshotAdmission({
    queryClient,
    environmentId,
    ownerGeneration,
    batch: (action) => action(),
    fetch: (signal, options) => fetchSettings(signal, getClient(), options),
    invalidateProviders: () => {
      void queryClient.invalidateQueries({ queryKey: providerQueryKeys.all })
    },
  })
  return { admission, scope }
}

function resetProviderQuery(queryClient: ReturnType<typeof createTestQueryClient>) {
  queryClient.setQueryData(providerQueryKeys.list(), { providers: [] })
}

function providerQueryIsInvalidated(queryClient: ReturnType<typeof createTestQueryClient>) {
  return queryClient.getQueryState(providerQueryKeys.list())?.isInvalidated ?? false
}

test('failed epoch recovery keeps intent pending until active confirmed evidence settles it', async ({
  controlledClient,
}) => {
  resetSettingsIntentStore()
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    settingsSnapshot({ epoch: 'superseded-client-epoch', sequence: 4 }),
  )
  const { admission, scope } = makeAdmission(queryClient)
  const intent = submitSettingsIntent(scope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ]).entry
  const result = await saveSettings(intent.patch.request, getClient())
  controlledClient.controller.rejectNextSettingsRead({
    code: 'settings.READ_FAILED',
    message: 'Injected recovery failure',
    status: 503,
  })

  const deferred = await admission.admitMutationResult(result)
  expect(deferred.recoveryPending).toBe(true)
  expect(deferred.confirmation).toBeDefined()
  expect(useSettingsIntentStore.getState().active[0]?.status).toBe('pending')
  if (!deferred.confirmation) return

  await admission.refreshConfirmed()
  const settled = await deferred.confirmation
  expect(settled.snapshot?.serverVersion.epoch).toBe(result.snapshot.serverVersion.epoch)
  expect(settled.acknowledgedIntent?.intentId).toBe(intent.intentId)
  expect(useSettingsIntentStore.getState().active[0]?.status).toBe('acknowledged')

  admission.reset()
  resetSettingsIntentStore()
  queryClient.clear()
})
