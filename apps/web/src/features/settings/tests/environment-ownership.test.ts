import { documentKey, settingsJsonDocument } from '@/lib/documents/utils/identity'
import { QueryClient } from '@tanstack/react-query'
import { afterEach } from 'vitest'

import { createEditorDocumentStore } from '@/features/editor/state/document/document-state'
import { useSettingsIntentStore } from '@/features/settings/state/intent-store'
import {
  failSettingsIntent,
  resetSettingsIntentStore,
  settingsIntentStatus,
  submitSettingsIntent,
} from '@workspace/client-core/settings/intent-store'
import { readLiveSettingsProjection } from '@/features/settings/state/live-projection'
import {
  disposeSettingsOwner,
  settingsDocumentKey,
  settingsOwnerFor,
} from '@/lib/settings-owner/state/owner-registry'
import { SettingsSyncService } from '@/features/settings/state/sync-service'
import { fetchSettings, saveSettings } from '@/lib/settings-owner/state/transport'
import {
  activeServerOrigin,
  getClient,
  setActiveServerOrigin,
  setClient,
} from '@/lib/environments/client'
import { registerEnvironmentQueryClient } from '@/lib/environments/state/query-clients'

import { createInProcessClient } from '../../../../test/client'
import { expect, test } from '../../../../test/fixtures'
import { createTestQueryClient } from '../../../../test/providers'
import { makeTestServer } from '../../../../test/server'

afterEach(() => resetSettingsIntentStore())

test('pending settings, acknowledgements and supersession belong to one query client', async ({
  client,
}) => {
  const secondServer = await makeTestServer({ filesystemWatch: false })
  const secondClient = createInProcessClient(secondServer)
  const first = createTestQueryClient()
  const second = new QueryClient()
  registerEnvironmentQueryClient(second, 'http://localhost:3412', secondClient)

  try {
    const [snapshotA, snapshotB] = await Promise.all([
      fetchSettings(undefined, client),
      fetchSettings(undefined, secondClient),
    ])
    first.setQueryData(settingsDocumentKey(first), snapshotA)
    second.setQueryData(settingsDocumentKey(second), snapshotB)
    const { entry } = submitSettingsIntent(settingsOwnerFor(first).intentScope, 'user', [
      { kind: 'set', key: 'editor.fontSize', value: 19 },
    ])

    expect(readLiveSettingsProjection(first)?.values['editor.fontSize']).toBe(19)
    expect(readLiveSettingsProjection(second)?.values['editor.fontSize']).toBe(
      snapshotB.values['editor.fontSize'],
    )

    const resultB = await saveSettings(entry.patch.request, secondClient)
    const streamAbortB = new AbortController()
    await settingsOwnerFor(second).superviseStream(streamAbortB.signal, {
      connect: async () =>
        (async function* () {
          yield {
            event: 'settings',
            data: {
              changedSettingIds: resultB.changedSettingIds,
              originMutationId: resultB.mutationId,
              snapshot: resultB.snapshot,
            },
          }
          streamAbortB.abort()
        })(),
    })
    expect(settingsIntentStatus(entry.intentId)).toBe('pending')

    failSettingsIntent(entry.intentId, 'request failed on A')
    submitSettingsIntent(settingsOwnerFor(second).intentScope, 'user', [
      { kind: 'set', key: 'editor.fontSize', value: 20 },
    ])
    expect(useSettingsIntentStore.getState().failed[0]).toMatchObject({
      patch: { owner: first },
      superseded: false,
    })
  } finally {
    first.clear()
    second.clear()
    await secondServer.cleanup()
  }
})

test('an unfinished raw save retries on its original server after a switch', async ({
  controlledClient,
}) => {
  const secondServer = await makeTestServer({ filesystemWatch: false })
  const secondClient = createInProcessClient(secondServer)
  const queryClient = createTestQueryClient()
  const documentStore = createEditorDocumentStore()
  const documentId = documentKey(settingsJsonDocument('user'))
  const before = await fetchSettings(undefined, controlledClient.client)
  const secondBefore = await fetchSettings(undefined, secondClient)
  const origin = activeServerOrigin()
  const service = new SettingsSyncService(documentStore, queryClient)
  documentStore.getState().ensureSettingsDocument(settingsJsonDocument('user'), {
    content: '{ "editor.fontSize": 21 }\n',
    revision: before.layers.find((layer) => layer.id === 'user')?.file?.revision ?? '',
  })
  controlledClient.controller.rejectNextSettingsRawWrite({
    code: 'settings.WRITE_CONTENDED',
    message: 'Retry this request',
    status: 503,
  })
  const save = service.save(documentStore.getState().getLiveEditorDocument(documentId)!)
  setActiveServerOrigin('http://localhost:3412')
  const previousClient = getClient()
  setClient(secondClient)

  try {
    await save

    expect(await controlledClient.controller.settingsRawWriteRequests()).toHaveLength(2)
    expect(
      (await fetchSettings(undefined, controlledClient.client)).values['editor.fontSize'],
    ).toBe(21)
    expect((await fetchSettings(undefined, getClient())).values['editor.fontSize']).toBe(
      secondBefore.values['editor.fontSize'],
    )
    expect(documentStore.getState().getLiveEditorDocument(documentId)?.buffer.isDirty()).toBe(false)
  } finally {
    setClient(previousClient)
    setActiveServerOrigin(origin)
    queryClient.clear()
    await secondServer.cleanup()
  }
})

test('disposing a web settings owner advances generation and parked owners keep zero query observers', async ({
  client,
}) => {
  const queryClient = createTestQueryClient()
  const confirmed = await fetchSettings(undefined, client)
  queryClient.setQueryData(settingsDocumentKey(queryClient), confirmed)

  const firstOwner = settingsOwnerFor(queryClient)
  const documentQuery = queryClient.getQueryCache().find({
    queryKey: settingsDocumentKey(queryClient),
    exact: true,
  })
  expect(documentQuery?.getObserversCount()).toBe(0)

  const firstAbort = new AbortController()
  await firstOwner.superviseStream(firstAbort.signal, {
    connect: async () =>
      (async function* () {
        yield {
          event: 'settings',
          data: {
            changedSettingIds: ['editor.fontSize'],
            snapshot: {
              ...confirmed,
              serverVersion: {
                epoch: confirmed.serverVersion.epoch,
                sequence: confirmed.serverVersion.sequence + 10,
              },
              values: { ...confirmed.values, 'editor.fontSize': 27 },
            },
          },
        }
        firstAbort.abort()
      })(),
  })
  expect(firstOwner.readSettingsMirror()['editor.fontSize']).toBe(27)

  disposeSettingsOwner(queryClient)
  const replacement = settingsOwnerFor(queryClient)
  expect(replacement).not.toBe(firstOwner)
  expect(replacement.generation).toBeGreaterThan(firstOwner.generation)

  const afterDisposeAbort = new AbortController()
  await firstOwner.superviseStream(afterDisposeAbort.signal, {
    connect: async () =>
      (async function* () {
        yield {
          event: 'settings',
          data: {
            changedSettingIds: ['editor.fontSize'],
            snapshot: {
              ...confirmed,
              serverVersion: {
                epoch: confirmed.serverVersion.epoch,
                sequence: confirmed.serverVersion.sequence + 20,
              },
              values: { ...confirmed.values, 'editor.fontSize': 31 },
            },
          },
        }
        afterDisposeAbort.abort()
      })(),
  })
  expect(replacement.readSettingsMirror()['editor.fontSize']).toBe(27)
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})
