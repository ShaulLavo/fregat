import { useIsMutating, useMutation } from '@tanstack/react-query'
import type { ProviderInstanceId } from '@workspace/contracts'
import { useEffect, useRef } from 'react'

import { settingsMutationKeys } from '@/features/settings/utils/mutation-keys'
import { saveProviderSecret } from '@/features/settings/utils/api'
import { assertEnvironmentWritable } from '@/lib/environments/state/availability'
import { clientForQueryClient, originForQueryClient } from '@/lib/environments/state/query-clients'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { useSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'
import { admitSettingsProviderSecretResult } from '@/lib/settings-owner/state/snapshot-admission'

type ProviderSecretActionInput = {
  readonly action: 'clear' | 'set'
  readonly variableName: string
}

/**
 * Writes or clears one declared provider credential through the dedicated secret route.
 * Keeps the transient secret value out of TanStack Query mutation variables and cache state.
 */
export function useProviderSecret(providerInstanceId: ProviderInstanceId) {
  const owner = useSettingsOwner()
  const pendingValuesRef = useRef(new Map<string, string>())

  useEffect(() => {
    const pendingValues = pendingValuesRef.current
    return () => {
      pendingValues.clear()
    }
  }, [])

  const mutationKey = settingsMutationKeys.providerSecret(providerInstanceId)
  const mutation = useMutation(
    {
      mutationKey,
      scope: { id: mutationKey.join(':') },
      mutationFn: async ({ action, variableName }: ProviderSecretActionInput) => {
        assertEnvironmentWritable(originForQueryClient(owner))
        const client = clientForQueryClient(owner)
        if (action === 'clear') {
          const result = await saveProviderSecret(
            { action: 'clear', providerInstanceId, target: 'user', variableName },
            client,
          )
          await admitSettingsProviderSecretResult(owner, result)
          return result
        }

        const value = pendingValuesRef.current.get(variableName) ?? ''
        pendingValuesRef.current.delete(variableName)
        if (value === '') {
          throw createClientInvariantError('Credential value was cleared before submission')
        }
        const result = await saveProviderSecret(
          { action: 'set', providerInstanceId, target: 'user', value, variableName },
          client,
        )
        await admitSettingsProviderSecretResult(owner, result)
        return result
      },
    },
    owner,
  )

  const pendingCount = useIsMutating({ mutationKey }, owner)

  function setCredential(variableName: string, value: string) {
    pendingValuesRef.current.set(variableName, value)
    return mutation.mutateAsync({ action: 'set', variableName })
  }

  function clearCredential(variableName: string) {
    pendingValuesRef.current.delete(variableName)
    return mutation.mutateAsync({ action: 'clear', variableName })
  }

  return {
    clearCredential,
    isPending: pendingCount > 0 || mutation.isPending,
    setCredential,
  }
}
