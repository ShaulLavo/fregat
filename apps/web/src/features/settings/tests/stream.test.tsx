import { getClient } from '@/lib/environments/client'
import type { QueryClient } from '@tanstack/react-query'
import { createTestQueryClient } from '../../../../test/providers'
import { renderHook, waitFor } from '@testing-library/react'
import { providerDriverKindSchema, providerInstanceIdSchema } from '@workspace/contracts'
import { createElement, type ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import * as v from 'valibot'

import { expect, test } from '../../../../test/fixtures'
import { providerQueryKeys } from '@/lib/requests/query-keys'
import { useSettingsProjection } from '@/lib/settings-owner/hooks/use-settings-projection'
import { useSettingsStream } from '@/features/settings/hooks/use-settings-stream'
import {
  resetSettingsIntentStore,
  submitSettingsIntent,
} from '@workspace/client-core/settings/intent-store'
import {
  disposeSettingsOwner,
  settingsDocumentKey,
  settingsOwnerFor,
} from '@/lib/settings-owner/state/owner-registry'
import { fetchSettings, saveSettings } from '@/lib/settings-owner/state/transport'
import {
  SETTINGS_STREAM_MAX_FAILURES,
  type SettingsStreamStop,
} from '@workspace/client-core/settings/stream'
import { recordClientLog } from '../../../../test/factories/client-log'

function wrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
}

test('lands a change made by another writer in this tab’s cache', async ({ client }) => {
  expect(client).toBeDefined()
  const queryClient = createTestQueryClient()
  const stream = renderHook(() => useSettingsStream(), { wrapper: wrapper(queryClient) })

  // Stands in for the other writer: a second window, or a hand-edit to the file.
  // Either way it reaches this tab over the stream, not by polling.
  await saveSettings(
    {
      mutationId: 'stream-external-theme',
      operations: [{ key: 'workbench.colorTheme', kind: 'set', value: 'dark' }],
      target: 'user',
    },
    getClient(),
  )

  await waitFor(() => {
    const cached = queryClient.getQueryData(settingsDocumentKey(queryClient))
    expect(cached).toMatchObject({ values: { 'workbench.colorTheme': 'dark' } })
  })

  stream.unmount()
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('first connection refetch closes the gap after the initial document GET', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  await saveSettings(
    {
      mutationId: 'controlled-stream-before-first-connect',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 23 }],
      target: 'user',
    },
    getClient(),
  )
  const abort = new AbortController()
  const supervisor = settingsOwnerFor(queryClient).superviseStream(abort.signal)

  await controller.waitForSettingsStreamRequest(1)
  await waitFor(() => expect(controller.settingsReadCount).toBeGreaterThanOrEqual(2))
  await waitFor(() => {
    expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toMatchObject({
      values: { 'editor.fontSize': 23 },
    })
  })

  abort.abort()
  await supervisor
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('a failed confirming refetch aborts the attempt and retries recovery', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  await saveSettings(
    {
      mutationId: 'controlled-stream-before-failed-refetch',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 24 }],
      target: 'user',
    },
    getClient(),
  )
  controller.rejectNextSettingsRead({
    code: 'settings.READ_FAILED',
    message: 'Injected stream recovery failure',
    status: 503,
  })
  const abort = new AbortController()
  let backoffCount = 0
  const supervisor = settingsOwnerFor(queryClient).superviseStream(abort.signal, {
    wait: async () => {
      backoffCount += 1
      return true
    },
  })

  await controller.waitForSettingsStreamRequest(2)
  await waitFor(() => expect(controller.settingsReadCount).toBeGreaterThanOrEqual(3))
  await waitFor(() => {
    expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toMatchObject({
      values: { 'editor.fontSize': 24 },
    })
  })
  expect(backoffCount).toBeGreaterThanOrEqual(1)

  abort.abort()
  await supervisor
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('refetches and reconnects a real SSE response without dropping projection', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  const confirmed = await fetchSettings(undefined, getClient())
  queryClient.setQueryData(settingsDocumentKey(queryClient), confirmed)
  resetSettingsIntentStore()
  const pending = submitSettingsIntent(settingsOwnerFor(queryClient).intentScope, 'user', [
    { key: 'workbench.colorTheme', kind: 'set', value: 'dark' },
  ]).entry
  const stream = renderHook(
    () => {
      useSettingsStream()
      return useSettingsProjection()
    },
    { wrapper: wrapper(queryClient) },
  )

  await saveSettings(
    {
      mutationId: 'controlled-stream-open',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 14 }],
      target: 'user',
    },
    getClient(),
  )
  await controller.waitForSettingsStreamAttempt(1)
  expect(stream.result.current?.values['workbench.colorTheme']).toBe('dark')
  expect(controller.terminateSettingsStream(1)).toBe(true)

  await controller.waitForSettingsStreamRequest(2)
  await waitFor(() => expect(controller.settingsReadCount).toBeGreaterThanOrEqual(2))
  await saveSettings(
    {
      mutationId: 'controlled-stream-reconnect',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 15 }],
      target: 'user',
    },
    getClient(),
  )
  await controller.waitForSettingsStreamAttempt(2)
  await waitFor(() => {
    expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toMatchObject({
      values: { 'editor.fontSize': 15 },
    })
  })
  expect(stream.result.current?.values['workbench.colorTheme']).toBe('dark')
  expect(stream.result.current?.pendingMutationIds).toEqual([pending.intentId])

  stream.unmount()
  disposeSettingsOwner(queryClient)
  resetSettingsIntentStore()
  queryClient.clear()
})

test('recovers a write made during reconnect backoff after opening the replacement stream', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  const abort = new AbortController()
  const backoffStarted = deferred<void>()
  const resumeBackoff = deferred<void>()
  const supervisor = settingsOwnerFor(queryClient).superviseStream(abort.signal, {
    wait: async (_delayMs, signal) => {
      backoffStarted.resolve()
      await resumeBackoff.promise
      return !signal.aborted
    },
  })

  await saveSettings(
    {
      mutationId: 'controlled-stream-before-backoff',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 20 }],
      target: 'user',
    },
    getClient(),
  )
  await controller.waitForSettingsStreamAttempt(1)
  expect(controller.terminateSettingsStream(1)).toBe(true)
  await backoffStarted.promise
  await saveSettings(
    {
      mutationId: 'controlled-stream-during-backoff',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 21 }],
      target: 'user',
    },
    getClient(),
  )
  resumeBackoff.resolve()

  await controller.waitForSettingsStreamRequest(2)
  await waitFor(() => {
    expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toMatchObject({
      values: { 'editor.fontSize': 21 },
    })
  })

  abort.abort()
  await supervisor
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('aborting reconnect backoff prevents another real SSE attempt', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  const abort = new AbortController()
  const backoffStarted = deferred<void>()
  const supervisor = settingsOwnerFor(queryClient).superviseStream(abort.signal, {
    wait: (_delayMs, signal) => {
      backoffStarted.resolve()
      if (signal.aborted) return Promise.resolve(false)

      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(false), { once: true })
      })
    },
  })

  await saveSettings(
    {
      mutationId: 'controlled-stream-abort',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 16 }],
      target: 'user',
    },
    getClient(),
  )
  await controller.waitForSettingsStreamAttempt(1)
  expect(controller.terminateSettingsStream(1)).toBe(true)
  await backoffStarted.promise

  abort.abort()
  await supervisor
  expect(controller.settingsStreamRequestCount).toBe(1)

  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('same-epoch recovery invalidates providers only when provider settings changed', async ({
  client,
}) => {
  expect(client).toBeDefined()
  const queryClient = createTestQueryClient()
  const initial = await fetchSettings(undefined, getClient())
  queryClient.setQueryData(settingsDocumentKey(queryClient), initial)
  queryClient.setQueryData(providerQueryKeys.list(), { providers: [] })

  await saveSettings(
    {
      mutationId: 'stream-unrelated-recovery',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 17 }],
      target: 'user',
    },
    getClient(),
  )
  const unrelated = await settingsOwnerFor(queryClient).refresh()
  expect(unrelated.serverVersion.epoch).toBe(initial.serverVersion.epoch)
  expect(queryClient.getQueryState(providerQueryKeys.list())?.isInvalidated).toBe(false)

  const providerInstanceId = v.parse(providerInstanceIdSchema, 'stream-provider')
  await saveSettings(
    {
      mutationId: 'stream-provider-recovery',
      operations: [
        {
          createIfMissing: {
            driverKind: v.parse(providerDriverKindSchema, 'codex'),
          },
          enabled: true,
          kind: 'provider.setEnabled',
          providerInstanceId,
        },
      ],
      target: 'user',
    },
    getClient(),
  )
  const providerUpdate = await settingsOwnerFor(queryClient).refresh()
  expect(providerUpdate.serverVersion.epoch).toBe(initial.serverVersion.epoch)
  expect(queryClient.getQueryState(providerQueryKeys.list())?.isInvalidated).toBe(true)

  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })

  return { promise, resolve }
}

test('restoring a suspended page reconnects settings and catches up with writes while away', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  const stream = renderHook(() => useSettingsStream(), { wrapper: wrapper(queryClient) })
  try {
    await controller.waitForSettingsStreamRequest(1)
    window.dispatchEvent(new Event('pagehide'))
    await saveSettings(
      {
        mutationId: 'write-while-page-suspended',
        target: 'user',
        operations: [{ kind: 'set', key: 'editor.fontSize', value: 22 }],
      },
      getClient(),
    )
    expect(controller.settingsStreamRequestCount).toBe(1)
    window.dispatchEvent(new Event('pageshow'))
    await controller.waitForSettingsStreamRequest(2)
    await waitFor(() =>
      expect(queryClient.getQueryData(settingsDocumentKey(queryClient))).toMatchObject({
        values: { 'editor.fontSize': 22 },
      }),
    )
  } finally {
    stream.unmount()
    disposeSettingsOwner(queryClient)
    queryClient.clear()
  }
})

test('a snapshot from a newer server stops the stream at once and says to reload', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const warn = recordClientLog('warn')
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  controller.answerSettingsReadsAsNewerServer()
  const stops: SettingsStreamStop[] = []
  let backoffCount = 0
  await settingsOwnerFor(queryClient).superviseStream(
    new AbortController().signal,
    {
      wait: async () => {
        backoffCount += 1
        return true
      },
    },
    (stop) => stops.push(stop),
  )

  expect(backoffCount).toBe(0)
  expect(controller.settingsReadCount).toBe(2)
  expect(stops).toEqual([
    expect.objectContaining({
      code: 'client.SETTINGS_SNAPSHOT_UNREADABLE',
      failureCount: 1,
      fix: 'Reload the tab to load the version the server runs.',
      reason: 'unreadable',
    }),
  ])
  // The read that failed logs at debug; the stream's one warn names the failure.
  expect(warn.events('settings.read')).toEqual([])
  expect(warn.events('settings.stream')).toEqual([
    expect.objectContaining({
      errorCode: 'client.SETTINGS_SNAPSHOT_UNREADABLE',
      failureCount: 1,
      outcome: 'gave-up',
      reason: 'unreadable',
    }),
  ])
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('a failing server logs one warn, then one info with the count when it recovers', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const warn = recordClientLog('warn')
  const info = recordClientLog('info')
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  controller.failSettingsReads({ code: 'settings.READ_FAILED', message: 'Down', status: 503 })
  const abort = new AbortController()
  let backoffCount = 0
  const supervisor = settingsOwnerFor(queryClient).superviseStream(abort.signal, {
    wait: async () => {
      backoffCount += 1
      if (backoffCount === 4) controller.failSettingsReads(null)
      return true
    },
  })

  await controller.waitForSettingsStreamRequest(5)
  expect(info.events('settings.stream')).toEqual([])
  await saveSettings(
    {
      mutationId: 'stream-proven-recovery',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 26 }],
      target: 'user',
    },
    getClient(),
  )
  await waitFor(() => expect(info.events('settings.stream')).toHaveLength(1), { timeout: 3_000 })
  expect(info.events('settings.stream')[0]).toMatchObject({ failureCount: 4, outcome: 'recovered' })
  expect(warn.events('settings.read')).toEqual([])
  expect(warn.events('settings.stream')).toEqual([
    expect.objectContaining({ errorStatus: 503, failureCount: 1, outcome: 'error' }),
  ])

  abort.abort()
  await supervisor
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('a server that never answers stops the stream after the retry budget', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const warn = recordClientLog('warn')
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(
    settingsDocumentKey(queryClient),
    await fetchSettings(undefined, getClient()),
  )
  controller.failSettingsReads({ code: 'settings.READ_FAILED', message: 'Down', status: 503 })
  const stops: SettingsStreamStop[] = []
  await settingsOwnerFor(queryClient).superviseStream(
    new AbortController().signal,
    { wait: async () => true },
    (stop) => stops.push(stop),
  )

  expect(stops).toEqual([
    expect.objectContaining({ failureCount: SETTINGS_STREAM_MAX_FAILURES, reason: 'unreachable' }),
  ])
  expect(warn.events('settings.stream').map((event) => event.outcome)).toEqual(['error', 'gave-up'])
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})

test('refresh after stream give-up stays read-only and never leaks an unowned stream past cleanup', async ({
  controlledClient,
}) => {
  const { controller } = controlledClient
  const queryClient = createTestQueryClient()
  const owner = settingsOwnerFor(queryClient)
  controller.answerSettingsReadsAsNewerServer(true)

  const view = renderHook(() => useSettingsStream(), { wrapper: wrapper(queryClient) })
  await waitFor(() => expect(owner.getSnapshot().streamStop?.reason).toBe('unreadable'))
  const streamRequestsAfterGiveUp = controller.settingsStreamRequestCount

  // A read-only refresh (such as after a raw conflict) updates confirmed state without restarting streaming.
  controller.answerSettingsReadsAsNewerServer(false)
  await owner.refresh()
  expect(controller.settingsStreamRequestCount).toBe(streamRequestsAfterGiveUp)
  expect(owner.getSnapshot().streamStop?.reason).toBe('unreadable')

  view.unmount()

  // Unmounting leaves zero background stream running for later server writes.
  await saveSettings(
    {
      mutationId: 'after-readonly-refresh-unmount',
      operations: [{ key: 'editor.fontSize', kind: 'set', value: 31 }],
      target: 'user',
    },
    getClient(),
  )
  await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 40))
  expect(controller.settingsStreamRequestCount).toBe(streamRequestsAfterGiveUp)
  expect(owner.readSettingsMirror()['editor.fontSize']).not.toBe(31)
  disposeSettingsOwner(queryClient)
  queryClient.clear()
})
