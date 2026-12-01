import { environmentIdSchema, healthDescriptorSchema } from '@workspace/contracts'
import * as v from 'valibot'
import { expect, test } from 'vitest'
import {
  createEnvironmentsStore,
  selectEnvironmentById,
  selectEnvironmentEntry,
  selectOriginForEnvironmentId,
  selectPrimaryEnvironment,
  selectServerConnection,
} from '../state/store'

test('separate clients own their active origin and slow-request bookkeeping', () => {
  const primaryOrigin = 'http://localhost:3001'
  const first = createEnvironmentsStore({ primaryOrigin })
  const second = createEnvironmentsStore({ primaryOrigin })

  first.getState().activate('http://localhost:3002')
  expect(second.getState().activeOrigin).toBe(primaryOrigin)

  first.getState().markSlowRequest(primaryOrigin, 'same-request-id')
  second.getState().markSlowRequest(primaryOrigin, 'same-request-id')
  expect(selectServerConnection(first.getState(), primaryOrigin).slowRequestCount).toBe(1)
  expect(selectServerConnection(second.getState(), primaryOrigin).slowRequestCount).toBe(1)

  first.getState().resetConnections()
  expect(selectServerConnection(second.getState(), primaryOrigin).slowRequestCount).toBe(1)
  second.getState().clearSlowRequest(primaryOrigin, 'same-request-id')
  expect(selectServerConnection(second.getState(), primaryOrigin).slowRequestCount).toBe(0)
})

test('a connection reset keeps the staged update the server last pushed', () => {
  const primaryOrigin = 'http://localhost:3001'
  const store = createEnvironmentsStore({ primaryOrigin })
  const update = { phase: 'restarting', pending: null, liveCheck: null } as const

  store.getState().recordServerUpdate(`${primaryOrigin}/`, update)
  store.getState().resetConnections(primaryOrigin)

  expect(store.getState().updateByOrigin[primaryOrigin]).toEqual(update)
})

test('environment selectors resolve primary and remote owners by identity', () => {
  const primaryOrigin = 'http://localhost:3001'
  const remoteOrigin = 'http://localhost:3002'
  const aliasOrigin = 'http://localhost:3003'
  const primaryId = v.parse(environmentIdSchema, '11111111-1111-4111-8111-111111111111')
  const remoteId = v.parse(environmentIdSchema, '22222222-2222-4222-8222-222222222222')
  const store = createEnvironmentsStore({ primaryOrigin })

  const descriptor = (environmentId: typeof primaryId, label: string) =>
    v.parse(healthDescriptorSchema, {
      ok: true,
      environmentId,
      label,
      protocolVersion: 10,
      serverVersion: '0.0.0',
      platform: { os: 'linux', arch: 'x64' },
    })

  store.getState().recordDescriptor(primaryOrigin, descriptor(primaryId, 'Primary'))
  store.getState().recordDescriptor(remoteOrigin, descriptor(remoteId, 'Remote'))
  store.getState().recordDescriptor(aliasOrigin, descriptor(primaryId, 'Alias'))

  const state = store.getState()
  expect(selectPrimaryEnvironment(state)?.origin).toBe(primaryOrigin)
  expect(selectEnvironmentEntry(state, `${remoteOrigin}/`)?.environmentId).toBe(remoteId)
  expect(selectEnvironmentById(state, primaryId)?.origin).toBe(primaryOrigin)
  expect(selectOriginForEnvironmentId(state, remoteId)).toBe(remoteOrigin)
  expect(
    selectOriginForEnvironmentId(
      state,
      v.parse(environmentIdSchema, '33333333-3333-4333-8333-333333333333'),
    ),
  ).toBeNull()
})
