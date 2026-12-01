import {
  DEFAULT_SETTING_VALUES,
  providerInstanceIdSchema,
  type SettingsSnapshot,
} from '@workspace/contracts'
import * as v from 'valibot'
import { expect, test, vi } from 'vitest'
import type { Client } from '../../transport/client'
import { parseSettingsStream, writeProviderSecret } from '../write'

test('settings framing preserves event names and keeps null keepalives separate from snapshots', async () => {
  async function* events() {
    yield { event: 'heartbeat', data: null }
    yield { event: 'keepalive', data: null }
    yield { event: 'settings', data: { version: 3 } }
  }
  expect(await Array.fromAsync(parseSettingsStream(events()))).toEqual([
    { event: 'heartbeat', data: null },
    { event: 'keepalive', data: null },
    { event: 'settings', data: { version: 3 } },
  ])
})

test('writeProviderSecret posts to the dedicated provider-secret route and validates the redacted result', async () => {
  const snapshot: SettingsSnapshot = {
    diagnostics: [],
    layers: [{ id: 'user', present: true, raw: {} }],
    serverVersion: { epoch: 'epoch-a', sequence: 2 },
    values: { ...DEFAULT_SETTING_VALUES },
  }
  const post = vi.fn().mockResolvedValue({
    data: {
      appliedVersion: snapshot.serverVersion,
      changed: true,
      changedSettingIds: ['providers.instances'],
      snapshot,
    },
    error: null,
  })
  const client = { settings: { 'provider-secret': { post } } } as unknown as Client
  const providerInstanceId = v.parse(providerInstanceIdSchema, 'codex-work')

  const result = await writeProviderSecret({
    client,
    request: {
      action: 'set',
      providerInstanceId,
      target: 'user',
      value: 'sk-client-core-test',
      variableName: 'OPENAI_API_KEY',
    },
  })

  expect(post).toHaveBeenCalledWith(
    {
      action: 'set',
      providerInstanceId,
      target: 'user',
      value: 'sk-client-core-test',
      variableName: 'OPENAI_API_KEY',
    },
    { fetch: { signal: undefined } },
  )
  expect(result.changed).toBe(true)
  expect(result.changedSettingIds).toEqual(['providers.instances'])
})

test('writeProviderSecret propagates structured server errors', async () => {
  const post = vi.fn().mockResolvedValue({
    data: null,
    error: {
      status: 400,
      value: {
        code: 'settings.PROVIDER_SECRET_UNDECLARED',
        message: 'OPENAI_API_KEY is not declared on provider codex-work',
      },
    },
  })
  const client = { settings: { 'provider-secret': { post } } } as unknown as Client

  await expect(
    writeProviderSecret({
      client,
      request: {
        action: 'clear',
        providerInstanceId: v.parse(providerInstanceIdSchema, 'codex-work'),
        target: 'user',
        variableName: 'OPENAI_API_KEY',
      },
    }),
  ).rejects.toMatchObject({ code: 'settings.PROVIDER_SECRET_UNDECLARED' })
})
