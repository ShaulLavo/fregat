import { queryOptions } from '@tanstack/react-query'
import { serverCapabilitiesSchema } from '@workspace/contracts'
import { safeParse } from 'valibot'

import type { Client } from '@/lib/environments/client'
import { createClientInvariantError, createRpcError } from '@/lib/errors/structured-errors'

export const nativePickerCapabilitiesKey = ['entry-picker', 'server-capabilities'] as const

export function nativePickerCapabilitiesOptions(client: Client) {
  return queryOptions({
    queryKey: nativePickerCapabilitiesKey,
    retry: false,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const response = await client.system.capabilities
        .get({ fetch: { signal } })
        .catch((error: unknown) => {
          throw createRpcError(error)
        })
      if (response.status === 404 || response.status === 501) return null
      if (response.error) throw createRpcError(response.error)
      const parsed = safeParse(serverCapabilitiesSchema, response.data)
      if (!parsed.success)
        throw createClientInvariantError('The server returned invalid picker capabilities.')
      return parsed.output
    },
  })
}
