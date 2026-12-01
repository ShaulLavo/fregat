import { useIsMutating } from '@tanstack/react-query'
import type { ProviderInstanceId } from '@workspace/contracts'
import { settingsMutationKeys } from '@workspace/client-core/settings/mutation-keys'

import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { useSharedSettingsOwner } from '@/lib/settings-owner/hooks/use-settings-owner'

/**
 * Writes or clears one declared provider credential through the shared settings owner.
 * Keeps the transient secret value out of TanStack Query mutation variables and cache state.
 */
export function useProviderSecret(providerInstanceId: ProviderInstanceId) {
  const settingsOwner = useSharedSettingsOwner()
  const mutationKey = settingsMutationKeys.providerSecret(
    settingsOwner.environmentId,
    'user',
    providerInstanceId,
  )
  const pendingCount = useIsMutating({ mutationKey }, settingsOwner.queryClient)

  function setCredential(variableName: string, value: string) {
    if (value === '') {
      return Promise.reject(
        createClientInvariantError('Credential value was cleared before submission'),
      )
    }
    return settingsOwner.writeProviderSecret({
      action: 'set',
      providerInstanceId,
      target: 'user',
      value,
      variableName,
    })
  }

  function clearCredential(variableName: string) {
    return settingsOwner.writeProviderSecret({
      action: 'clear',
      providerInstanceId,
      target: 'user',
      variableName,
    })
  }

  return {
    clearCredential,
    isPending: pendingCount > 0,
    setCredential,
  }
}
