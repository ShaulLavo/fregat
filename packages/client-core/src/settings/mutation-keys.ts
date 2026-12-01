import type {
  ProviderInstanceId,
  SettingsOperation,
  SettingsWriteTarget,
} from '@workspace/contracts'

export const settingsMutationKeys = {
  all: ['settings', 'mutation'] as const,
  writes: (environmentId: string) => ['settings', 'mutation', environmentId] as const,
  write: (
    environmentId: string,
    target: SettingsWriteTarget,
    operations: readonly SettingsOperation[],
  ) =>
    operations.some((operation) => operation.kind.startsWith('keybinding.'))
      ? (['settings', 'mutation', environmentId, target, 'keybindings'] as const)
      : (['settings', 'mutation', environmentId, target] as const),
  writeScope: (environmentId: string) => `settings-document:${environmentId}`,
  rawSave: (environmentId: string, target: SettingsWriteTarget, documentKey?: string) =>
    documentKey !== undefined
      ? (['settings', 'raw-save', environmentId, target, documentKey] as const)
      : (['settings', 'raw-save', environmentId, target] as const),
  rawSaveScope: (environmentId: string) => `settings.raw-save:${environmentId}`,
  providerSecret: (
    environmentId: string,
    target: SettingsWriteTarget,
    providerInstanceId: ProviderInstanceId,
  ) => ['settings', 'provider-secret', environmentId, target, providerInstanceId] as const,
  providerSecretScope: (
    environmentId: string,
    target: SettingsWriteTarget,
    providerInstanceId: ProviderInstanceId,
  ) => `settings.provider-secret:${environmentId}:${target}:${providerInstanceId}`,
}
