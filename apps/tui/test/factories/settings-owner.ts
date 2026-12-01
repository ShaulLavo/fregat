import { QueryClient } from '@tanstack/query-core'
import { createSettingsOwner } from '@workspace/client-core/settings/owner'
import { readSettings } from '@workspace/client-core/settings/read'
import type { Client } from '@workspace/client-core/transport/client'

export async function makeSettingsOwner(
  client: Client,
  options: {
    readonly environmentId?: string
    readonly queryClient?: QueryClient
  } = {},
) {
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } },
    })
  const owner = createSettingsOwner({
    queryClient,
    environmentId: options.environmentId ?? `tui-test-${crypto.randomUUID()}`,
    client,
    initialSnapshot: await readSettings({ client }),
    instanceId: 'settings-owner-test',
  })
  return owner
}
